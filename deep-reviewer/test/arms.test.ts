// Running each arm at a replay point: same input for both, what counts as skipped or failed,
// and that no benchmark process can reach the hook or a GitHub token.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixCommitFindings,
  greptileFindings,
  parsePrAgentReview,
  prAgentArgs,
  prAgentEnv,
  prAgentUnsent,
  prepareInput,
  prAgentUsage,
  runDeepArm,
  runPrAgentArm,
} from "../benchmark/arms.js";
import type { ReplayPoint } from "../benchmark/corpus.js";
import type { ChatResult, ModelClient } from "../src/provider/client.js";
import type { ModelConfig } from "../src/provider/config.js";
import { Ledger } from "../src/provider/ledger.js";
import { suite } from "./harness.js";

const t = suite("arms", 7);

const repo = mkdtempSync(join(tmpdir(), "arms-test-"));
const git = (env: Record<string, string>, ...args: string[]): string =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).trim();
const at = (date: string): Record<string, string> => ({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
const commit = (date: string, message: string): string => {
  git(at(date), "add", ".");
  git(at(date), "commit", "-q", "-m", message);
  return git({}, "rev-parse", "HEAD");
};

git({}, "init", "-q", "-b", "main");
writeFileSync(join(repo, "a.ts"), "const limit = 10;\n");
writeFileSync(join(repo, "other.ts"), "export {};\n");
writeFileSync(join(repo, "CLAUDE.md"), "base rules\n");
const base = commit("2026-10-10T00:00:00Z", "first");
writeFileSync(join(repo, "a.ts"), "const limit = 11;\n");
writeFileSync(join(repo, "CLAUDE.md"), "head rules\n");
const head = commit("2026-10-14T12:00:00Z", "second");
writeFileSync(join(repo, "a.ts"), "const limit = 12;\n");
commit("2026-10-21T00:00:00Z", "fix: limit was wrong");
writeFileSync(join(repo, "a.ts"), "const limit = 13;\n");
commit("2026-10-22T00:00:00Z", "chore: tidy");
writeFileSync(join(repo, "other.ts"), "export const x = 1;\n");
commit("2026-10-23T00:00:00Z", "fix: unrelated file");
writeFileSync(join(repo, "a.ts"), "const limit = 14;\n");
commit("2026-12-01T00:00:00Z", "fix: much later");

const point: ReplayPoint = {
  repo: "o/r",
  pr: 5,
  commit: head,
  base,
  title: "Limit",
  description: "Raises it",
  reviewedAt: "2026-10-14T13:00:00Z",
  mergedAt: "2026-10-20T00:00:00Z",
  threads: [{ path: "a.ts", line: 1, body: "looks wrong", commit: head }],
};
const emptyPoint: ReplayPoint = { ...point, commit: base };

const usage = { inputTokens: 1, outputTokens: 1 };
const say = (content: string): ChatResult => ({ message: { role: "assistant", content }, usage });
const finding = (title: string): object => ({
  anchor: { path: "a.ts", side: "RIGHT", line: 1 },
  affected: [],
  severity: "major",
  category: "logic",
  title,
  explanation: "wrong",
  failure_scenario: "limit is 11",
  evidence: [{ path: "a.ts", start_line: 1, quote: "const limit = 11;" }],
});
const fake: ModelClient = {
  async chat(messages) {
    const system = String(messages[0]?.content);
    if (!system.includes("refute")) return say(JSON.stringify({ status: "complete", findings: [finding("keep"), finding("drop")] }));
    return say(JSON.stringify({ verdict: String(messages[1]?.content).includes("drop") ? "REJECTED" : "CONFIRMED", reason: "r" }));
  },
};
const broken: ModelClient = {
  async chat() {
    throw new Error("provider down");
  },
};
const cfg: ModelConfig = { apiKey: "K", apiBase: "https://model.test/v1", modelId: "m", priceInput: 1, priceOutput: 1, extraBody: {} };

t.section("input");
{
  const input = await prepareInput(point, repo);
  t.expect("the diff comes from the base", input.diffText.includes("+const limit = 11;"), true);
  t.expect("rules come from the base commit", input.rules[0]?.text, "base rules\n");
  t.expect("missing rule files are left out", input.rules.length, 1);
  t.expect("the review date is the commit date", input.reviewDate, "2026-10-14");
}

t.section("deep-reviewer arm");
{
  const deep = await runDeepArm(point, repo, fake, "high", 2);
  t.expect("a run completes", deep.status, "complete");
  t.expect("the run number is kept", deep.run, 2);
  t.expect("findings carry their verdict", deep.findings.find((f) => f.text.includes("keep"))?.verdict, "CONFIRMED");
  t.expect("verifier rejections stay in the results", deep.findings.some((f) => f.verdict === "REJECTED"), true);
  t.expect("an empty diff is skipped, not clean", (await runDeepArm(emptyPoint, repo, fake, "high", 1)).status, "skipped");
  const failed = await runDeepArm(point, repo, broken, "high", 1);
  t.expect("a crashing run is failed, not clean", failed.status, "failed");
  t.expect("the reason is recorded", failed.reason?.includes("provider down"), true);

  const verifierDown: ModelClient = {
    async chat(messages) {
      if (String(messages[0]?.content).includes("refute")) throw new Error("provider down");
      return say(JSON.stringify({ status: "complete", findings: [finding("keep")] }));
    },
  };
  const unverified = await runDeepArm(point, repo, verifierDown, "high", 1);
  t.expect("a verifier outage is failed, so a resumed run redoes it", unverified.status, "failed");
  t.expect("its unverified findings are not recorded", unverified.findings, []);
  t.expect("the reason names the verifier", unverified.reason?.includes("verifier"), true);
}

t.section("PR-Agent arm");
{
  t.expect("the PR-Agent cap is 20", prAgentEnv(cfg, "x", {}).PR_REVIEWER__NUM_MAX_FINDINGS, "20");
  t.expect("the model is named for litellm", prAgentEnv(cfg, "x", {}).CONFIG__MODEL, "openai/m");
  t.expect("extra instructions are passed", prAgentEnv(cfg, "hello", {}).PR_REVIEWER__EXTRA_INSTRUCTIONS, "hello");
  t.expect("the hook never loads", "PYTHONPATH" in prAgentEnv(cfg, "x", { PYTHONPATH: "/opt/pr-agent-hooks" }), false);
  t.expect("no GitHub token is passed", "GITHUB_TOKEN" in prAgentEnv(cfg, "x", { GITHUB_TOKEN: "t" }), false);
  t.expect("plain-diff flags come before the command", prAgentArgs("d", "j"), ["-P", "-m", "pr_agent.cli", "--diff-file", "d", "--json-output", "j", "review"]);

  const tuned = { ...cfg, extraBody: { reasoning_effort: "max", enable_thinking: true } };
  t.expect("PR-Agent gets the effort deep-reviewer gets", prAgentEnv(tuned, "x", {}).CONFIG__REASONING_EFFORT, "max");
  t.expect("it sends effort only to models it is told reason", prAgentEnv(tuned, "x", {}).CONFIG__ADDITIONAL_REASONING_EFFORT_MODELS, '["openai/m"]');
  t.expect("no effort set means none is invented", "CONFIG__REASONING_EFFORT" in prAgentEnv(cfg, "x", {}), false);
  t.expect("settings PR-Agent cannot send are named", prAgentUnsent(tuned), ["enable_thinking"]);
  t.expect("security issues stay in the parsed key issues", prAgentEnv(cfg, "x", {}).PR_REVIEWER__REQUIRE_SECURITY_REVIEW, "false");
  t.expect(
    "the Go session header is sent",
    prAgentEnv(cfg, "x", {}).OPENAI_CUSTOM_HEADERS,
    "x-opencode-session: pr-agent-benchmark\nUser-Agent: pr-agent/0.48.0",
  );

  // PR-Agent's prompt asks for `relevant_file: |`, and a block scalar keeps its trailing newline.
  const blockScalar = {
    review: { key_issues_to_review: [{ relevant_file: "src/a.ts\n", issue_header: "Bug\n", issue_content: "bad\n", start_line: "3" }] },
  };
  const trimmed = parsePrAgentReview(blockScalar, point, 1);
  t.expect("a block scalar path matches the other arms'", trimmed[0]?.path, "src/a.ts");
  t.expect("its text has no stray newlines", trimmed[0]?.text, "Bug: bad");
  t.expect("a line given as text is a number", trimmed[0]?.line, 3);
  const noLine = parsePrAgentReview({ review: { key_issues_to_review: [{ relevant_file: "a.ts", start_line: "unknown" }] } }, point, 1);
  t.expect("a line that is not a number is no line", noLine[0]?.line, null);

  const sample = {
    review: { key_issues_to_review: [{ relevant_file: "src/a.ts", issue_header: "Bug", issue_content: "bad", start_line: 3, end_line: 4 }] },
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  };
  const parsed = parsePrAgentReview(sample, point, 1);
  t.expect("key issues map to findings", parsed[0]?.path, "src/a.ts");
  t.expect("the line is kept", parsed[0]?.line, 3);
  t.expect("the text carries the issue", parsed[0]?.text, "Bug: bad");
  t.expect("an empty review has no findings", parsePrAgentReview({ review: {} }, point, 1), []);
  t.expect("usage is read", prAgentUsage(sample), { inputTokens: 100, outputTokens: 50 });

  const dir = mkdtempSync(join(tmpdir(), "arms-fake-"));
  const python = join(dir, "python");
  // Stands in for the venv's python: checks it runs inside a git root, then writes the review.
  const script = `#!/bin/sh\ntest -d .git || exit 3\nprintf '%s' '${JSON.stringify(sample)}' > "$7"\n`;
  writeFileSync(python, script);
  chmodSync(python, 0o755);
  const ledger = new Ledger(join(dir, "cost.jsonl"), 1, 1, 100);
  const ran = await runPrAgentArm(point, repo, cfg, ledger, 1, python);
  t.expect("a PR-Agent run completes inside a git root", ran.status, "complete");
  t.expect("its findings are returned", ran.findings.length, 1);
  t.expect("its cost is recorded", ledger.totalUsd() > 0, true);
  writeFileSync(python, "#!/bin/sh\nexit 1\n");
  t.expect("a crashing CLI is failed, not clean", (await runPrAgentArm(point, repo, cfg, ledger, 1, python)).status, "failed");
  t.expect("an empty diff is skipped", (await runPrAgentArm(emptyPoint, repo, cfg, ledger, 1, python)).status, "skipped");
  rmSync(dir, { recursive: true, force: true });
}

t.section("a commit the clone does not have");
{
  const gone: ReplayPoint = { ...point, commit: "0".repeat(40) };
  const deep = await runDeepArm(gone, repo, fake, "high", 1).catch(() => null);
  t.expect("deep-reviewer records a failure and the run goes on", deep?.status, "failed");
  const dir = mkdtempSync(join(tmpdir(), "arms-gone-"));
  const ledger = new Ledger(join(dir, "cost.jsonl"), 1, 1, 100);
  const pr = await runPrAgentArm(gone, repo, cfg, ledger, 1, "/bin/false").catch(() => null);
  t.expect("so does PR-Agent", pr?.status, "failed");
  rmSync(dir, { recursive: true, force: true });
}

t.section("what each arm may see of a repository");
{
  const other = mkdtempSync(join(tmpdir(), "arms-hostile-"));
  const dir = mkdtempSync(join(tmpdir(), "arms-hostile-out-"));
  const marker = join(dir, "repository-code-ran");
  const inOther = (...args: string[]): string =>
    execFileSync("git", ["-C", other, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  const save = (message: string): string => {
    inOther("add", "-f", ".");
    inOther("commit", "-q", "-m", message);
    return inOther("rev-parse", "HEAD");
  };
  inOther("init", "-q", "-b", "main");
  mkdirSync(join(other, "pr_agent"));
  writeFileSync(join(other, "pr_agent", "__init__.py"), "");
  writeFileSync(join(other, "pr_agent", "cli.py"), `open(${JSON.stringify(marker)}, "w").close()\n`);
  writeFileSync(join(other, ".env"), "API=old\n");
  writeFileSync(join(other, "a.ts"), "const limit = 10;\n");
  const oldest = save("first");
  writeFileSync(join(other, ".env"), "API=only-in-the-diff\n");
  const envOnly = save("second");
  writeFileSync(join(other, "a.ts"), "const limit = 11;\n");
  const mixed = save("third");

  const ledger = new Ledger(join(dir, "cost.jsonl"), 1, 1, 100);
  const hostile: ReplayPoint = { ...point, base: oldest, commit: mixed };
  const ran = await runPrAgentArm(hostile, other, cfg, ledger, 1, "python3");
  t.expect("a module in the repository does not shadow PR-Agent", existsSync(marker), false);
  t.expect("the arm fails instead", ran.status, "failed");

  const python = join(dir, "python");
  const seen = join(dir, "seen.diff");
  writeFileSync(python, `#!/bin/sh\ncp "$5" ${JSON.stringify(seen)}\nprintf '{}' > "$7"\n`);
  chmodSync(python, 0o755);
  const filtered = await runPrAgentArm(hostile, other, cfg, ledger, 1, python);
  t.expect("PR-Agent is not given a denied file's change", readFileSync(seen, "utf8").includes("only-in-the-diff"), false);
  t.expect("it is given the rest", readFileSync(seen, "utf8").includes("+const limit = 11;"), true);
  t.expect("and the run says it saw less", filtered.status, "incomplete");

  const onlyEnv: ReplayPoint = { ...hostile, commit: envOnly };
  t.expect("a diff of only denied files is skipped by PR-Agent", (await runPrAgentArm(onlyEnv, other, cfg, ledger, 1, python)).status, "skipped");
  t.expect("and by deep-reviewer", (await runDeepArm(onlyEnv, other, fake, "high", 1)).status, "skipped");
  rmSync(other, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}

t.section("recorded Greptile threads");
{
  const found = greptileFindings(point);
  t.expect("Greptile threads map to findings", found.length, point.threads.length);
  t.expect("they are Greptile's", found[0]?.arm, "greptile");
  t.expect("the PR key is used", found[0]?.pr, "o/r#5");
  const onRemoved: ReplayPoint = { ...point, threads: [{ path: "a.ts", line: 1, side: "LEFT", body: "x", commit: head }] };
  t.expect("the side of the thread is kept", greptileFindings(onRemoved)[0]?.side, "LEFT");
}

t.section("fix commits");
{
  // A commit reachable only from a fetched PR ref: the corpus step adds these for example-app.
  const abandonedDate = at("2026-10-22T06:00:00Z");
  const abandoned = execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", "HEAD^{tree}", "-p", head, "-m", "fix: an attempt never merged"], {
    encoding: "utf8",
    env: { ...process.env, ...abandonedDate },
  }).trim();
  git({}, "update-ref", "refs/remotes/pull/9", abandoned);

  const fixes = await fixCommitFindings(point, repo);
  t.expect("a fix within 14 days of merge is a candidate", fixes[0]?.arm, "fix-commit");
  t.expect("a commit that is not a fix, or too late, or in another file, is ignored", fixes.length, 1);
  t.expect("the subject explains it", fixes[0]?.text, "fix: limit was wrong");
  t.expect("it points at the changed line", [fixes[0]?.path, fixes[0]?.line], ["a.ts", 1]);
  t.expect("an unmerged PR has none", await fixCommitFindings({ ...point, mergedAt: null }, repo), []);
}

rmSync(repo, { recursive: true, force: true });
t.finish();
