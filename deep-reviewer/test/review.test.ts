// The two-stage review, with a fake model that answers by stage and a real workspace on disk.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Effort } from "../src/agent/effort.js";
import { MAX_VERIFY, runReview, type ReviewInput } from "../src/agent/review.js";
import type { RepoIndex } from "../src/index/types.js";
import type { ChatMessage, ChatResult, ModelClient } from "../src/provider/client.js";
import { BudgetExceeded } from "../src/provider/ledger.js";
import type { Tool } from "../src/tools/tools.js";
import { suite } from "./harness.js";

const t = suite("review", 13);

const workspace = mkdtempSync(join(tmpdir(), "review-test-"));
writeFileSync(join(workspace, "a.ts"), "const limit = 10;\nconst after = load(limit + 1);\n");
writeFileSync(join(workspace, ".env"), "API=secret-value\n");

const DIFF = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,2 +1,2 @@",
  " const limit = 10;",
  "-const before = load(limit);",
  "+const after = load(limit + 1);",
].join("\n");

const input: ReviewInput = {
  title: "Fix limit",
  description: "Changes the limit",
  diffText: DIFF,
  rules: [{ path: "CLAUDE.md", text: "Check error handling." }],
  reviewDate: "2026-10-20",
  workspaceDir: workspace,
  commit: "test-commit",
};

const FINDER_NOTE = "my private reasoning about the change";

type Severity = "critical" | "major" | "minor";
const candidate = (title: string, severity: Severity = "major", extra: object = {}): object => ({
  anchor: { path: "a.ts", side: "RIGHT", line: 2 },
  affected: [],
  severity,
  category: "logic",
  title,
  explanation: "wrong",
  failure_scenario: "with limit 10, 11 rows return",
  evidence: [{ path: "a.ts", start_line: 2, quote: "const after = load(limit + 1);" }],
  ...extra,
});

const usage = { inputTokens: 10, outputTokens: 5 };
const say = (content: string): ChatResult => ({ message: { role: "assistant", content }, usage });
const answer = (findings: object[]): ChatResult => say(`${FINDER_NOTE}\n${JSON.stringify({ status: "complete", findings })}`);
const verdict = (value: string): ChatResult => say(JSON.stringify({ verdict: value, reason: "because" }));

const isVerify = (messages: ChatMessage[]): boolean => String(messages[0]?.content).includes("refute");
const listRoot = (): ChatResult => ({
  message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } }] },
  usage,
});

interface Log {
  find: ChatMessage[][];
  verify: ChatMessage[][];
  /** How many tools each request offered. */
  findTools: number[];
  verifyTools: number[];
  merge: ChatMessage[][];
}

type Check = (messages: ChatMessage[], tools: Tool[]) => ChatResult | Promise<ChatResult>;

const isMerge = (messages: ChatMessage[]): boolean => String(messages[0]?.content).includes("describe the same problem");
const groups = (value: number[][]): ChatResult => say(JSON.stringify({ groups: value }));

function model(find: (call: number, messages: ChatMessage[]) => ChatResult, check: Check, merge: (messages: ChatMessage[]) => ChatResult = () => say("no groups")): { client: ModelClient; log: Log } {
  const log: Log = { find: [], verify: [], findTools: [], verifyTools: [], merge: [] };
  return {
    log,
    client: {
      async chat(messages, tools) {
        if (isMerge(messages)) {
          log.merge.push([...messages]);
          return merge(messages);
        }
        if (isVerify(messages)) {
          log.verify.push([...messages]);
          log.verifyTools.push(tools.length);
          return check(messages, tools);
        }
        log.find.push([...messages]);
        log.findTools.push(tools.length);
        return find(log.find.length - 1, messages);
      },
    },
  };
}

const titleIn = (messages: ChatMessage[]): string => /candidate-title: (.+)/.exec(String(messages[1]?.content))?.[1] ?? "";
const byTitle = (rejected: string[]) => (messages: ChatMessage[]): ChatResult => verdict(rejected.includes(titleIn(messages)) ? "REJECTED" : "CONFIRMED");
const rejects = (p: Promise<unknown>): Promise<boolean> => p.then(() => false, () => true);

t.section("find then verify");
{
  const { client, log } = model(() => answer([candidate("a"), candidate("b")]), byTitle(["b"]));
  const result = await runReview(input, client, "high");
  t.expect("confirmed stays and is reported", result.findings.map((f) => f.title), ["a"]);
  t.expect("it is marked confirmed", result.findings[0]?.verdict, "CONFIRMED");
  t.expect("rejected is not published but is kept", result.rejected[0]?.finding.title, "b");
  t.expect("the reason is kept", result.rejected[0]?.reason, "because");
  t.expect("the review is complete", result.status, "complete");
  t.expect("the verifier never sees the finder's reasoning", JSON.stringify(log.verify).includes(FINDER_NOTE), false);
  t.expect("the verifier starts from a fresh context", log.verify[0]?.length, 2);
  t.expect("the verifier sees the hunk at the anchor", String(log.verify[0]?.[1]?.content).includes("+    2| const after"), true);
  const onRemoved = candidate("removed", "major", { anchor: { path: "a.ts", side: "LEFT", line: 2 } });
  const left = model(() => answer([onRemoved]), byTitle([]));
  await runReview(input, left.client, "high");
  t.expect("a removed line reaches the verifier, though the file no longer has it", String(left.log.verify[0]?.[1]?.content).includes("-    2| const before"), true);
  const minified = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-a", `+${"x".repeat(200_000)}`].join("\n");
  const huge = model(() => answer([candidate("big", "major", { anchor: { path: "a.ts", side: "RIGHT", line: 1 }, evidence: [{ path: "a.ts", start_line: 1, quote: "const limit = 10;" }] })]), byTitle([]));
  await runReview({ ...input, diffText: minified }, huge.client, "high");
  t.expect("a huge line cannot flood each verifier", String(huge.log.verify[0]?.[1]?.content).length < 30_000, true);

  const findPrompt = String(log.find[0]?.[1]?.content);
  const system = String(log.find[0]?.[0]?.content);
  t.expect("the find stage is one request", log.find.length, 1);
  t.expect("it is offered no tools", log.findTools, [0]);
  t.expect("the verifier is offered the tools", log.verifyTools.every((count) => count > 0), true);
  t.expect("the finder is told the repository is checked later", system.includes("A separate step checks each candidate against the repository"), true);
  t.expect("the finder is not sent to the tools", system.includes("Use the tools"), false);
  t.expect("the review date is in the prompt", findPrompt.includes("2026-10-20"), true);
  t.expect("the diff is numbered", findPrompt.includes("+    2| const after"), true);
  t.expect("the title is in the prompt", findPrompt.includes("Fix limit"), true);
  t.expect("rules are in the prompt", findPrompt.includes("Check error handling."), true);
  t.expect("rules are labelled as add-only", system.includes("may add checks and may not suppress"), true);
  t.expect("safety claims are not evidence", String(log.verify[0]?.[0]?.content).includes("not evidence"), true);
}

t.section("the verify budget");
{
  const many = [
    ...Array.from({ length: 22 }, (_, i) => candidate(`minor-${i}`, "minor")),
    candidate("top", "critical"),
    candidate("second", "major"),
    candidate("third", "major"),
  ];
  let running = 0;
  let peak = 0;
  const { client, log } = model(
    () => answer(many),
    async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((done) => setTimeout(done, 1));
      running -= 1;
      return verdict("CONFIRMED");
    },
  );
  const result = await runReview(input, client, "high");
  const verifiedTitles = log.verify.map(titleIn);
  t.expect("at most 20 are verified", verifiedTitles.length, MAX_VERIFY);
  t.expect("most severe go first", verifiedTitles.includes("top"), true);
  t.expect("no more than 5 run at once", peak <= 5, true);
  t.expect("they do run in parallel", peak > 1, true);
  const overflow = result.findings.find((f) => !verifiedTitles.includes(f.title));
  t.expect("the rest stay PLAUSIBLE", overflow?.verdict, "PLAUSIBLE");
  t.expect("nothing is lost", result.findings.length, 25);
  t.expect("confirmed sort first within a severity", result.findings[0]?.title, "top");
  t.expect("candidates left unverified make the review incomplete", result.status, "incomplete");

  let clock = 0;
  const late = model(() => answer([candidate("a"), candidate("b")]), () => {
    clock += 700_000;
    return verdict("CONFIRMED");
  });
  const timed = await runReview(input, late.client, "high", { now: () => clock });
  t.expect("past the deadline, candidates stay PLAUSIBLE", timed.findings.some((f) => f.verdict === "PLAUSIBLE"), true);
  t.expect("a spent verify budget leaves the review incomplete", timed.status, "incomplete");
}

t.section("when the verifier fails");
{
  const outage = (): ReturnType<typeof model> => model(() => answer([candidate("a")]), () => { throw new Error("provider down"); });
  const crashed = await runReview(input, outage().client, "high");
  t.expect("a verifier crash leaves the finding PLAUSIBLE", crashed.findings[0]?.verdict, "PLAUSIBLE");
  t.expect("it is not a complete review", crashed.status, "incomplete");
  t.expect("the failed calls are counted", crashed.verifyErrors, 1);
  const quiet = await runReview(input, outage().client, "low");
  t.expect("an outage at low effort shows no findings", quiet.findings.length, 0);
  t.expect("and is never a clean review", quiet.status, "incomplete");

  const spent = model(() => answer([candidate("a")]), () => { throw new BudgetExceeded("budget of $1 is spent"); });
  t.expect("a spent budget stops the review", await rejects(runReview(input, spent.client, "high")), true);

  let calls = 0;
  const secondTime = model(() => answer([candidate("a")]), () => {
    calls += 1;
    return calls === 1 ? say("no json here") : verdict("CONFIRMED");
  });
  const retried = await runReview(input, secondTime.client, "high");
  t.expect("a malformed verdict is retried once", retried.findings[0]?.verdict, "CONFIRMED");
  t.expect("the retry asks again in the same conversation", secondTime.log.verify[1]?.length, 4);
  t.expect("a retried verdict completes the review", retried.status, "complete");

  const nonsense = model(() => answer([candidate("a")]), () => say("no json here"));
  const unread = await runReview(input, nonsense.client, "high");
  t.expect("an unreadable verdict leaves it PLAUSIBLE", unread.findings[0]?.verdict, "PLAUSIBLE");
  t.expect("two tries, then it stops", nonsense.log.verify.length, 2);
  t.expect("that is incomplete too", unread.status, "incomplete");
  t.expect("it is not a provider failure", unread.verifyErrors, 0);

  const silent = model(() => answer([candidate("a"), candidate("b")]), (messages) => (titleIn(messages) === "a" ? say("") : verdict("CONFIRMED")));
  const quietVerifier = await runReview(input, silent.client, "high");
  t.expect("a verifier that stays empty leaves its finding PLAUSIBLE", quietVerifier.findings.find((f) => f.title === "a")?.verdict, "PLAUSIBLE");
  t.expect("the other candidates still get their verdict", quietVerifier.findings.find((f) => f.title === "b")?.verdict, "CONFIRMED");
  t.expect("it reads as incomplete", quietVerifier.status, "incomplete");
  t.expect("an empty reply is the model's, so it does not fail the run", quietVerifier.verifyErrors, 0);
  const silentFinder = model(() => say(""), byTitle([]));
  t.expect("an empty find stage still throws, it is not clean", await rejects(runReview(input, silentFinder.client, "high")), true);
}

t.section("effort");
{
  const script = (): ReturnType<typeof model> => model(() => answer([candidate("a"), candidate("b")]), byTitle([]));
  const unsure = (): ReturnType<typeof model> => model(() => answer([candidate("a"), candidate("b")]), (m) => verdict(titleIn(m) === "a" ? "CONFIRMED" : "PLAUSIBLE"));
  const lowResult = await runReview(input, unsure().client, "low");
  const highResult = await runReview(input, unsure().client, "high");
  t.expect("low hides PLAUSIBLE", lowResult.findings.every((f) => f.verdict === "CONFIRMED"), true);
  t.expect("low keeps CONFIRMED", lowResult.findings.length, 1);
  t.expect("high shows PLAUSIBLE", highResult.findings.some((f) => f.verdict === "PLAUSIBLE"), true);
  t.expect("all confirmed shows at low", (await runReview(input, script().client, "low")).findings.length, 2);

  // A verifier that keeps digging: how many tool calls it gets before it must answer.
  const verifierCalls = async (effort: Effort): Promise<number> => {
    const digging = model(() => answer([candidate("a")]), (_messages, tools) => (tools.length > 0 ? listRoot() : verdict("CONFIRMED")));
    await runReview(input, digging.client, effort);
    return digging.log.verifyTools.filter((count) => count > 0).length;
  };
  t.expect("a verifier gets 4 tool calls at low", await verifierCalls("low"), 4);
  t.expect("8 at high", await verifierCalls("high"), 8);
  t.expect("12 at max", await verifierCalls("max"), 12);
}

t.section("what is not a clean review");
{
  const malformed = model((i) => (i === 0 ? say("not json") : answer([candidate("a")])), byTitle([]));
  const retry = await runReview(input, malformed.client, "high");
  t.expect("malformed JSON is retried once", [retry.status, retry.findings.length], ["complete", 1]);
  const bad = model(() => say("still not json"), byTitle([]));
  t.expect("twice malformed throws, it is not clean", await rejects(runReview(input, bad.client, "high")), true);

  // Seen live: a reply with no text. Echoing it back as an empty assistant turn is not a retry.
  const blank = model((i) => (i === 0 ? say("") : answer([candidate("a")])), byTitle([]));
  const afterBlank = await runReview(input, blank.client, "high");
  t.expect("an empty find reply is asked for again", afterBlank.findings.map((f) => f.title), ["a"]);
  t.expect("without an empty assistant turn", blank.log.find[1]?.some((m) => m.role === "assistant"), false);

  const partial = say('{"status": "complete", "findings": [{"title": "cut');
  const cutOff = model((i) => (i === 0 ? { ...partial, truncated: true } : answer([candidate("a")])), byTitle([]));
  const afterCut = await runReview(input, cutOff.client, "high");
  t.expect("a find reply stopped at the output limit is retried", afterCut.findings.map((f) => f.title), ["a"]);
  t.expect("and the review says it may have missed some", afterCut.status, "incomplete");

  const big = model(() => answer([]), byTitle([]));
  const huge = await runReview(input, big.client, "high", { maxDiffChars: 30 });
  t.expect("a truncated diff is incomplete", huge.status, "incomplete");
  t.expect("the model is told", String(big.log.find[0]?.[1]?.content).includes("cut short"), true);

  const clean = await runReview(input, model(() => answer([]), byTitle([])).client, "high");
  t.expect("no findings on a full run is complete", [clean.status, clean.findings.length], ["complete", 0]);
}

t.section("what does not get through");
{
  const denied = candidate("leak", "major", { evidence: [{ path: ".env", start_line: 1, quote: "API=secret-value" }] });
  const result = await runReview(input, model(() => answer([denied]), byTitle([])).client, "high");
  t.expect("a quote from a denied file is dropped", result.dropped[0]?.reason, "quote_not_found");
  const token = candidate("t", "major", { explanation: `see ghs_${"a".repeat(36)}` });
  const scanned = await runReview(input, model(() => answer([token]), byTitle([])).client, "high");
  t.expect("a secret never reaches the findings", scanned.findings.length, 0);
  t.expect("the drop is counted", scanned.dropped[0]?.reason, "secret");
  const rejectedToken = await runReview(input, model(() => answer([token]), byTitle(["t"])).client, "high");
  t.expect("a secret in a rejected finding is not kept either", JSON.stringify(rejectedToken).includes("ghs_"), false);
  t.expect("that drop is counted too", rejectedToken.dropped[0]?.reason, "secret");
  const hostile = candidate("hostile", "major", { explanation: "see <img src=x onerror=y> here" });
  const rejectedHtml = await runReview(input, model(() => answer([hostile]), byTitle(["hostile"])).client, "high");
  t.expect("a rejected finding is sanitised", rejectedHtml.rejected[0]?.finding.explanation.includes("<img"), false);
  const quoting = model(() => answer([candidate("a")]), () => say(JSON.stringify({ verdict: "REJECTED", reason: `it is ghs_${"b".repeat(36)}` })));
  t.expect("a secret in the reason does not survive", JSON.stringify(await runReview(input, quoting.client, "high")).includes("ghs_"), false);
  const offDiff = candidate("off", "major", { anchor: { path: "a.ts", side: "RIGHT", line: 99 } });
  const placed = await runReview(input, model(() => answer([offDiff]), byTitle([])).client, "high");
  t.expect("an unplaced finding is verified and kept for the body", placed.unplaced[0]?.verdict, "CONFIRMED");
  const rejectedOff = await runReview(input, model(() => answer([offDiff]), byTitle(["off"])).client, "high");
  t.expect("a rejected unplaced finding is not kept", rejectedOff.unplaced.length, 0);

  const envChange = ["diff --git a/.env b/.env", "--- a/.env", "+++ b/.env", "@@ -1 +1 @@", "-API=old", "+API=diff-only-secret"].join("\n");
  const withEnv = { ...input, diffText: `${DIFF}\n${envChange}\n` };
  const quoteEnv = candidate("env", "major", { evidence: [{ path: ".env", start_line: 1, quote: "API=diff-only-secret" }] });
  const seen = model(() => answer([quoteEnv, candidate("a")]), byTitle([]));
  const filtered = await runReview(withEnv, seen.client, "high");
  t.expect("a denied file's change never reaches the model", JSON.stringify(seen.log.find).includes("diff-only-secret"), false);
  t.expect("nor can it back a quote", filtered.dropped[0]?.reason, "quote_not_found");
  t.expect("the review says it saw less", filtered.status, "incomplete");
  t.expect("the rest of the diff is still reviewed", filtered.findings.map((f) => f.title), ["a"]);
}

t.section("recall options");
{
  const sampled = model((i) => answer([candidate(`s${i}`), candidate("same")]), byTitle([]));
  const pooled = await runReview(input, sampled.client, "high", { findSamples: 3 });
  t.expect("each sample is its own find request", sampled.log.find.length, 3);
  t.expect("their candidates are pooled", pooled.findings.map((f) => f.title).sort(), ["s0", "s1", "s2", "same"]);
  t.expect("the same candidate twice is verified once", sampled.log.verify.length, 4);
  const halfCut = model((i) => (i === 1 ? { ...answer([candidate("b")]), truncated: true } : answer([candidate("a")])), byTitle([]));
  t.expect("one cut sample makes the review incomplete", (await runReview(input, halfCut.client, "high", { findSamples: 2 })).status, "incomplete");
  // Requests 0 and 1 are the two samples, 2 is the retry of whichever failed.
  const oneBad = model((i) => (i === 0 ? answer([candidate("a")]) : say("not json")), byTitle([]));
  const survived = await runReview(input, oneBad.client, "high", { findSamples: 2 });
  t.expect("a sample that fails does not cost the others", survived.findings.map((f) => f.title), ["a"]);
  t.expect("but the review says it saw less", survived.status, "incomplete");

  // Seen live: with a big prompt the reply is the model's own reasoning, cut off. Sending that back
  // to be fixed only makes the next prompt bigger, so the original request is asked again.
  const rambling = model((i) => (i === 0 ? say("thought\nWait! What if the session") : answer([candidate("a")])), byTitle([]));
  const fresh = await runReview(input, rambling.client, "high");
  t.expect("an unreadable find reply is asked again from the start", rambling.log.find[1], rambling.log.find[0]);
  t.expect("and the second answer is used", fresh.findings.map((f) => f.title), ["a"]);

  const other = candidate("elsewhere", "major", { anchor: { path: "b.ts", side: "RIGHT", line: 1 }, evidence: [{ path: "a.ts", start_line: 1, quote: "const limit = 10;" }] });
  const twoSamples = (merge: (messages: ChatMessage[]) => ChatResult): ReturnType<typeof model> =>
    model((i) => answer(i === 0 ? [candidate("x first")] : [candidate("x second"), other]), byTitle([]), merge);
  const merged = twoSamples(() => groups([[0, 1], [2]]));
  const one = await runReview(input, merged.client, "high", { findSamples: 2 });
  t.expect("pooled candidates are grouped once", merged.log.merge.length, 1);
  t.expect("a group keeps one candidate", one.findings.filter((f) => f.anchor.path === "a.ts").length, 1);
  t.expect("the merged-away copy is not verified", merged.log.verify.length, 2);
  const wide = await runReview(input, twoSamples(() => groups([[0, 1, 2]])).client, "high", { findSamples: 2 });
  t.expect("a group never joins different files", wide.findings.length + wide.unplaced.length, 2);
  const partial = await runReview(input, twoSamples(() => groups([[0, 1]])).client, "high", { findSamples: 2 });
  t.expect("an answer that leaves a candidate out merges nothing", partial.findings.length + partial.unplaced.length, 3);
  const broken = await runReview(input, twoSamples(() => { throw new Error("provider down"); }).client, "high", { findSamples: 2 });
  t.expect("a failed grouping keeps every candidate", broken.findings.length + broken.unplaced.length, 3);
  const single = model(() => answer([candidate("x first"), candidate("x second")]), byTitle([]));
  await runReview(input, single.client, "high");
  t.expect("one sample is not grouped", single.log.merge.length, 0);

  const badCopy = candidate("dup", "major", { evidence: [{ path: "a.ts", start_line: 2, quote: "not in the file" }] });
  const goodCopy = candidate("dup");
  const dedupe = model((i) => answer(i === 0 ? [badCopy] : [goodCopy]), byTitle([]));
  const recovered = await runReview(input, dedupe.client, "high", { findSamples: 2 });
  t.expect("a bad copy does not hide the good duplicate", recovered.findings.map((f) => f.title), ["dup"]);

  const placedCopy = candidate("placed", "major");
  const unplacedCopy = candidate("unplaced", "critical", { anchor: { path: "a.ts", side: "RIGHT", line: 99 } });
  const placement = model((i) => answer(i === 0 ? [unplacedCopy] : [placedCopy]), byTitle([]), () => groups([[0, 1]]));
  const placedResult = await runReview(input, placement.client, "high", { findSamples: 2 });
  t.expect("a placed copy survives a higher-ranked unplaced duplicate", placedResult.findings.map((f) => f.title), ["placed"]);

  // Seen live: at a high reasoning effort a big find prompt reasons into the output cap and its answer
  // is cut, while the small verify prompts are fine. So the finder can have its own client.
  const finder = model((i) => answer([candidate(`a${i}`)]), byTitle([]));
  const main = model(() => say("the main client was asked to find"), byTitle([]), () => groups([[0, 1]]));
  const split = await runReview(input, main.client, "high", { finder: finder.client, findSamples: 2 });
  t.expect("find requests go to the finder", [finder.log.find.length, main.log.find.length], [2, 0]);
  t.expect("verification stays on the main client", [main.log.verify.length, finder.log.verify.length], [1, 0]);
  t.expect("so does grouping", [main.log.merge.length, finder.log.merge.length], [1, 0]);
  t.expect("and the review is whole", split.findings.length, 1);
}

t.section("find in chunks");
{
  // Seen live: a big find prompt at a high effort reasons into the output cap; small ones finish.
  writeFileSync(join(workspace, "b.ts"), "export const b = 1;\n");
  const bDiff = ["diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1 +1 @@", "-export const b = 0;", "+export const b = 1;"].join("\n");
  const twoFiles = { ...input, diffText: `${DIFF}\n${bDiff}\n` };
  const onB = candidate("in b", "major", { anchor: { path: "b.ts", side: "RIGHT", line: 1 }, evidence: [{ path: "b.ts", start_line: 1, quote: "export const b = 1;" }] });
  const promptOf = (messages: ChatMessage[]): string => String(messages[1]?.content);
  const perFile = (bad = false): ReturnType<typeof model> =>
    model((_i, messages) => {
      const onlyB = promptOf(messages).includes("export const b = 1;") && !promptOf(messages).includes("const after");
      if (!onlyB) return answer([candidate("in a")]);
      return bad ? say("not json") : answer([onB]);
    }, byTitle([]));

  const each = perFile();
  const chunked = await runReview(twoFiles, each.client, "high", { findChunkChars: 1, maxContextChars: 10_000 });
  const prompts = each.log.find.map(promptOf);
  t.expect("each file over the chunk size is its own request", prompts.length, 2);
  t.expect("a chunk's prompt has only its own diff", prompts.some((p) => p.includes("const after") && !p.includes("export const b")), true);
  t.expect("and only its own file", prompts.some((p) => p.includes("--- a.ts ---") && !p.includes("--- b.ts ---")), true);
  t.expect("their candidates are pooled", [...chunked.findings, ...chunked.unplaced].map((f) => f.title).sort(), ["in a", "in b"]);
  t.expect("a chunked review that saw everything is complete", chunked.status, "complete");

  const together = perFile();
  await runReview(twoFiles, together.client, "high", { findChunkChars: 1_000_000 });
  t.expect("small files share a chunk", together.log.find.length, 1);

  const broken = perFile(true);
  const partial = await runReview(twoFiles, broken.client, "high", { findChunkChars: 1 });
  t.expect("a chunk that fails does not cost the others", [...partial.findings, ...partial.unplaced].map((f) => f.title), ["in a"]);
  t.expect("but the review says it saw less", partial.status, "incomplete");

  const fitting = model(() => answer([]), byTitle([]));
  const fit = await runReview(twoFiles, fitting.client, "high", { findChunkChars: 1, maxDiffChars: 150 });
  t.expect("every chunk fitting is complete even when the whole render is cut", fit.status, "complete");
  rmSync(join(workspace, "b.ts"));

  const plain = model(() => answer([]), byTitle([]));
  await runReview(input, plain.client, "high");
  t.expect("by default the finder sees only the diff", String(plain.log.find[0]?.[1]?.content).includes("Changed files at the head"), false);

  const withEnv = { ...input, diffText: `${DIFF}\n${["diff --git a/.env b/.env", "--- a/.env", "+++ b/.env", "@@ -1 +1 @@", "-API=old", "+API=secret-value"].join("\n")}\n` };
  const reading = model(() => answer([]), byTitle([]));
  await runReview(withEnv, reading.client, "high", { maxContextChars: 10_000 });
  const prompt = String(reading.log.find[0]?.[1]?.content);
  t.expect("with context, the changed files are in the find prompt", prompt.includes("--- a.ts ---"), true);
  t.expect("numbered like the diff", prompt.includes("     2| const after = load(limit + 1);"), true);
  t.expect("a denied file is never read into it", prompt.includes("secret-value"), false);

  const tight = model(() => answer([]), byTitle([]));
  await runReview(input, tight.client, "high", { maxContextChars: 10 });
  const short = String(tight.log.find[0]?.[1]?.content);
  t.expect("a file over the cap is left out", short.includes("--- a.ts ---"), false);
  t.expect("and the finder is told", short.includes("left out"), true);
}

t.section("optional repository context");
{
  const relatedWorkspace = mkdtempSync(join(tmpdir(), "review-index-"));
  writeFileSync(join(relatedWorkspace, "a.ts"), "const limit = 10;\nconst after = load(limit + 1);\n");
  writeFileSync(join(relatedWorkspace, "b.ts"), "export const b = 1;\n");
  writeFileSync(join(relatedWorkspace, "c.ts"), "export const c = 1;\n");
  const index: RepoIndex = {
    schemaVersion: 2,
    warnings: [],
    repo: "test/repo",
    commit: "test-commit",
    generatedAt: "2026-12-11T00:00:00.000Z",
    files: [
      { path: "a.ts", language: "ts", hash: "a", lines: 2, imports: [] },
      { path: "b.ts", language: "ts", hash: "b", lines: 1, imports: [] },
      { path: "c.ts", language: "ts", hash: "c", lines: 1, imports: [] },
    ],
    symbols: [
      { id: "a.ts#change@1", name: "change", kind: "function", path: "a.ts", startLine: 1, endLine: 2, exported: true },
    ],
    edges: [
      { from: "b.ts#file", to: "a.ts#file", kind: "imports" },
      { from: "b.ts#file", to: "a.ts#change@1", kind: "calls" },
      { from: "c.ts#file", to: "a.ts#file", kind: "imports" },
    ],
  };
  const recording = model(() => answer([]), byTitle([]));
  await runReview({ ...input, workspaceDir: relatedWorkspace, index }, recording.client, "high");
  const prompt = String(recording.log.find[0]?.[1]?.content);
  t.expect("the find prompt includes related files", prompt.includes("Related files") && prompt.includes("b.ts"), true);

  const onB = candidate("on b", "major", {
    anchor: { path: "b.ts", side: "RIGHT", line: 1 },
    evidence: [{ path: "a.ts", start_line: 1, quote: "const limit = 10;" }],
  });
  const verifying = model(() => answer([onB]), byTitle([]));
  await runReview({ ...input, workspaceDir: relatedWorkspace, index }, verifying.client, "high");
  const verifyPrompt = String(verifying.log.verify[0]?.[1]?.content);
  t.expect("the verifier sees the anchor's neighbour", verifyPrompt.includes("b.ts"), true);
  t.expect("the verifier does not get an unrelated related file", verifyPrompt.includes("c.ts"), false);

  const stale = model(() => answer([]), byTitle([]));
  const result = await runReview(
    { ...input, workspaceDir: relatedWorkspace, index: { ...index, commit: "other" } },
    stale.client,
    "high",
  );
  t.expect("a stale index adds no related section", String(stale.log.find[0]?.[1]?.content).includes("Related files"), false);
  t.expect("the review still completes", result.status, "complete");
  rmSync(relatedWorkspace, { recursive: true, force: true });
}

t.section("a huge changed file");
{
  writeFileSync(join(workspace, "huge.ts"), `const first = "new";\nconst marker = "HUGE_MARKER";\n${"x".repeat(2_100_000)}\n`);
  const hugeDiff = [
    "diff --git a/huge.ts b/huge.ts",
    "--- a/huge.ts",
    "+++ b/huge.ts",
    "@@ -1 +1 @@",
    '-const first = "old";',
    '+const first = "new";',
  ].join("\n");
  const huge = model(() => answer([]), byTitle([]));
  await runReview({ ...input, diffText: hugeDiff, workspaceDir: workspace }, huge.client, "high", { maxContextChars: 3_000_000 });
  const hugePrompt = String(huge.log.find[0]?.[1]?.content);
  t.expect("a huge changed file is not read into the prompt", hugePrompt.includes("HUGE_MARKER"), false);
  t.expect("the finder is told it was left out", hugePrompt.includes("left out"), true);
  rmSync(join(workspace, "huge.ts"));
}

t.section("duplicates in one reply");
{
  const one = candidate("same bug");
  const two = candidate("same bug", "major", {
    evidence: [{ path: "a.ts", start_line: 1, quote: "const limit = 10;" }],
  });
  const duplicate = model(() => answer([one, two]), byTitle([]));
  const result = await runReview(input, duplicate.client, "high");
  t.expect("the same anchor and title is kept once", result.findings.filter((finding) => finding.title === "same bug").length, 1);
  t.expect("and verified once", duplicate.log.verify.length, 1);

  const unplaced = candidate("placed wins", "critical", {
    anchor: { path: "a.ts", side: "RIGHT", line: 99 },
    evidence: [{ path: "a.ts", start_line: 1, quote: "const limit = 10;" }],
  });
  const placedMinor = candidate("placed wins", "minor");
  const swapped = model(() => answer([unplaced, placedMinor]), byTitle([]));
  const picked = await runReview(input, swapped.client, "high");
  t.expect("a placed duplicate wins over a higher-ranked unplaced one", picked.findings.map((finding) => finding.severity), ["minor"]);
}

t.section("the related context fits the prompt budget");
{
  const budgetTree = mkdtempSync(join(tmpdir(), "review-budget-"));
  const related = Array.from({ length: 24 }, (_, index) => `r${index}.ts`);
  for (const path of related) writeFileSync(join(budgetTree, path), `export const value = "${"x".repeat(3000)}";\n`);
  writeFileSync(join(budgetTree, "big.ts"), "");
  const added = Array.from({ length: 3000 }, (_, index) => `+const value${index} = ${index};`);
  const bigDiff = [
    "diff --git a/big.ts b/big.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/big.ts",
    `@@ -0,0 +1,${added.length} @@`,
    ...added,
    "",
  ].join("\n");
  const budgetIndex: RepoIndex = {
    schemaVersion: 2,
    warnings: [],
    repo: "test/repo",
    commit: "test-commit",
    generatedAt: "2026-12-11T00:00:00.000Z",
    files: [
      { path: "big.ts", language: "ts", hash: "big", lines: 3000, imports: [] },
      ...related.map((path) => ({ path, language: "ts" as const, hash: path, lines: 1, imports: [] })),
    ],
    symbols: [],
    edges: related.map((path) => ({ from: `${path}#file`, to: "big.ts#file", kind: "imports" as const })),
  };
  const budgeted = model(() => answer([]), byTitle([]));
  await runReview({ ...input, diffText: bigDiff, workspaceDir: budgetTree, index: budgetIndex }, budgeted.client, "high");
  const prompt = String(budgeted.log.find[0]?.[1]?.content);
  t.expect("the find prompt stays within its budget", prompt.length <= 100_000, true);
  rmSync(budgetTree, { recursive: true, force: true });
}

t.section("the core stays free of GitHub");
{
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  const core = ["agent", "tools", "provider", "workspace"].flatMap((name) => walk(join(src, name)));
  const offenders = core.filter((path) => /octokit|api\.github\.com|["'`]gh\b/.test(readFileSync(path, "utf8")));
  t.expect("the core has no GitHub dependency", offenders, []);
}

rmSync(workspace, { recursive: true, force: true });
t.finish();
