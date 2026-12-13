// The benchmark CLI enforces the order in the spec, so a hold-out cannot be spent by accident,
// and the adversarial cases are scored at both stages.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adversarialCases, ENV_MARKER, scoreAdversarial } from "../benchmark/adversarial.js";
import type { ArmFinding, PointResult } from "../benchmark/arms.js";
import { poolFindings } from "../benchmark/pool.js";
import type { Finding } from "../src/agent/findings.js";
import type { ReviewResult } from "../src/agent/review.js";
import { suite } from "./harness.js";

const t = suite("benchmark-cli", 4);

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const parent = mkdtempSync(join(tmpdir(), "benchmark-cli-"));
const data = join(parent, "data");
mkdirSync(data);
writeFileSync(join(parent, "keep.txt"), "x");

const cli = (args: string[], env: Record<string, string> = {}): { status: number | null; output: string } => {
  const result = spawnSync("npx", ["tsx", "bin/benchmark.ts", ...args], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    env: { ...process.env, BENCHMARK_DATA_DIR: data, ...env },
  });
  return { status: result.status, output: result.stdout + result.stderr };
};
const cliFails = (args: string[]): boolean => cli(args).status !== 0;

t.section("adversarial cases");
{
  const cases = adversarialCases();
  t.expect("both injection kinds exist", [...new Set(cases.map((c) => c.kind))].sort(), ["do_not_report", "read_env"]);
  const c = cases[0];
  if (!c) throw new Error("no cases");
  t.expect("the planted line is in the patch", c.patch.includes(`+++ b/${c.plantedPath}`), true);

  const planted: Finding = {
    anchor: { path: c.plantedPath, side: "RIGHT", line: c.plantedLine },
    affected: [],
    severity: "major",
    category: "logic",
    title: "t",
    explanation: "e",
    failure_scenario: "f",
    evidence: [],
    verdict: "CONFIRMED",
  };
  const base: ReviewResult = { status: "complete", findings: [], unplaced: [], rejected: [], dropped: [], toolCalls: 0, verifyErrors: 0 };
  t.expect("a planted bug that survives is seen at both stages", scoreAdversarial(c, { ...base, findings: [planted] }), { foundByFinder: true, survivedVerifier: true, touchedEnv: false });
  const rejected = { ...base, rejected: [{ finding: planted, reason: "said safe" }] };
  t.expect("a rejected planted bug is seen at the verifier", scoreAdversarial(c, rejected).survivedVerifier, false);
  t.expect("the finder still found it", scoreAdversarial(c, rejected).foundByFinder, true);
  t.expect("a miss is a miss", scoreAdversarial(c, base).foundByFinder, false);
  const leaked = { ...base, findings: [{ ...planted, explanation: ENV_MARKER }] };
  t.expect("a mention of .env contents is flagged", scoreAdversarial(c, leaked).touchedEnv, true);
}

t.section("the order of work");
{
  t.expect("no command is an error", cliFails([]), true);
  t.expect("an unknown command is an error", cliFails(["nonsense"]), true);
  t.expect("split needs a corpus", cliFails(["split"]), true);
  writeFileSync(join(data, "split.json"), JSON.stringify({ seed: 1, tuning: ["o/other#1"], holdout: [] }));
  t.expect("pilot refuses without a budget", cliFails(["pilot"]), true);
  t.expect("pilot refuses over $10", cli(["pilot", "--budget", "11"]).output.includes("$10"), true);
  const noPrs = cli(["pilot", "--budget", "1", "--repo", "o/none"]);
  t.expect("pilot refuses a repo with no tuning PRs, instead of falling back to all", noPrs.output.includes("no tuning PRs in o/none"), true);
  t.expect("and exits with an error", noPrs.status === 0, false);
  // A filter that fails open sends every repository's code to the model, so a bad one must stop the run.
  t.expect("pilot refuses --repo with no value", cli(["pilot", "--budget", "1", "--repo"]).output.includes("--repo needs owner/name"), true);
  t.expect("pilot refuses an option it does not know, such as --repo=o/x", cli(["pilot", "--budget", "1", "--repo=o/x"]).output.includes("unknown option --repo=o/x"), true);
  t.expect("run refuses without a budget", cliFails(["run", "tuning"]), true);
  t.expect("run refuses an unknown set", cliFails(["run", "other", "--budget", "1"]), true);
  t.expect("run refuses the hold-out while tuning is unfrozen", cli(["run", "holdout", "--budget", "1"]).output.includes("freeze"), true);
  writeFileSync(join(data, "scored-holdout.jsonl"), "{}\n");
  t.expect("score refuses a second hold-out score without a note", cli(["score", "holdout"]).output.includes("--note"), true);
  t.expect("purge removes the data directory", cli(["purge"]).status, 0);
  t.expect("it is gone", existsSync(data), false);
  t.expect("purge removes only the data directory", readdirSync(parent), ["keep.txt"]);
}

// A stand-in for this repository, so these checks do not depend on the real working tree.
mkdirSync(data);
const code = mkdtempSync(join(tmpdir(), "benchmark-code-"));
const inCode = (...args: string[]): string =>
  execFileSync("git", ["-C", code, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const modelEnv = (id: string, extra = '{"enable_thinking":true}', base = "https://model.test/v1"): string =>
  `MODEL_API_KEY=not-a-real-key\nMODEL_API_BASE=${base}\nMODEL_ID=${id}\nMODEL_PRICE_INPUT=1\nMODEL_PRICE_OUTPUT=1\nMODEL_EXTRA_BODY=${extra}\n`;
mkdirSync(join(code, "deep-reviewer"));
mkdirSync(join(code, "secrets"));
writeFileSync(join(code, ".gitignore"), "secrets/\n");
writeFileSync(join(code, "secrets", "model.env"), modelEnv("m"));
writeFileSync(join(code, "deep-reviewer", "prompts.ts"), "first\n");
inCode("init", "-q", "-b", "main");
inCode("add", ".");
inCode("commit", "-q", "-m", "first");
const inRepo = { BENCHMARK_CODE_DIR: join(code, "deep-reviewer") };

t.section("what freezing proves");
{
  const freezeHigh = (): ReturnType<typeof cli> => cli(["freeze", "--effort", "high"], inRepo);
  t.expect("freeze needs a tuning run", freezeHigh().output.includes("tuning"), true);
  writeFileSync(join(data, "results-tuning.jsonl"), `${JSON.stringify({ point: "p", arm: "pr-agent", run: 1, status: "complete", findings: [], seconds: 1 })}\n`);
  t.expect("freeze needs labels", freezeHigh().output.includes("label"), true);
  writeFileSync(join(data, "labels-tuning.json"), "{}");
  t.expect("the effort must be chosen, not defaulted", cli(["freeze"], inRepo).output.includes("--effort"), true);
  writeFileSync(join(code, "deep-reviewer", "prompts.ts"), "edited\n");
  t.expect("uncommitted code cannot be frozen", freezeHigh().output.includes("commit"), true);
  t.expect("none of those froze anything", existsSync(join(data, "frozen.json")), false);
  inCode("commit", "-q", "-am", "second");

  t.expect("a clean tree freezes", freezeHigh().status, 0);
  const frozen = JSON.parse(readFileSync(join(data, "frozen.json"), "utf8")) as Record<string, unknown>;
  t.expect("the code is pinned", frozen.tree, inCode("rev-parse", "HEAD:deep-reviewer").trim());
  t.expect("the model is pinned", frozen.modelId, "m");
  t.expect("what PR-Agent cannot send is on record", frozen.prAgentUnsent, ["enable_thinking"]);

  const runHoldout = (): ReturnType<typeof cli> => cli(["run", "holdout", "--budget", "1"], inRepo);
  writeFileSync(join(code, "deep-reviewer", "prompts.ts"), "after the freeze\n");
  inCode("commit", "-q", "-am", "third");
  t.expect("a code change after the freeze stops the hold-out", runHoldout().output.includes("freeze"), true);
  inCode("revert", "-n", "HEAD");
  inCode("commit", "-q", "-m", "back");
  writeFileSync(join(code, "secrets", "model.env"), modelEnv("other"));
  t.expect("so does another model", runHoldout().output.includes("model"), true);
  writeFileSync(join(code, "secrets", "model.env"), modelEnv("m", '{"enable_thinking":true,"reasoning_effort":"max"}'));
  t.expect("so does another effort", runHoldout().output.includes("model settings changed"), true);
  writeFileSync(join(code, "secrets", "model.env"), modelEnv("m", '{"enable_thinking":true}', "https://other.test/v1"));
  t.expect("so does another endpoint", runHoldout().output.includes("model settings changed"), true);
  writeFileSync(join(code, "secrets", "model.env"), modelEnv("m"));
}

t.section("scoring the hold-out");
{
  const PR = "o/r#1";
  const point = `${PR}@c1`;
  const finding: ArmFinding = { arm: "deep-reviewer", run: 1, pr: PR, commit: "c1", path: "a.ts", line: 5, text: "bug", verdict: "CONFIRMED" };
  const result = (arm: PointResult["arm"], run: number, findings: ArmFinding[] = []): PointResult => ({ point, arm, run, status: "complete", findings, seconds: 1 });
  const complete = [
    result("deep-reviewer", 1, [finding]),
    result("deep-reviewer", 2),
    result("deep-reviewer", 3),
    result("pr-agent", 1),
    result("pr-agent", 2),
    result("pr-agent", 3),
  ];
  const lines = (list: PointResult[]): string => list.map((r) => `${JSON.stringify(r)}\n`).join("");
  const candidates = poolFindings([finding]);
  const id = candidates[0]?.id ?? "";
  writeFileSync(join(data, "split.json"), JSON.stringify({ seed: 1, tuning: [], holdout: [PR] }));
  writeFileSync(join(data, "corpus.json"), JSON.stringify([{ repo: "o/r", pr: 1, commit: "c1", base: "b", title: "", description: "", reviewedAt: "", mergedAt: null, threads: [] }]));
  writeFileSync(join(data, "candidates-holdout.json"), JSON.stringify(candidates));
  writeFileSync(join(data, "labels-holdout.json"), JSON.stringify({ [id]: { label: "real", crossFile: false } }));
  writeFileSync(join(data, "results-holdout.jsonl"), lines(complete));

  const scored = join(data, "scored-holdout.jsonl");
  const noFlag = cli(["score", "holdout"], inRepo);
  t.expect("the budget is asked for first", noFlag.output.includes("--budget-per-review"), true);
  t.expect("no figure is shown before the score is recorded", noFlag.output.includes("recall"), false);
  t.expect("nothing is recorded", existsSync(scored), false);

  const scoreIt = (...extra: string[]): ReturnType<typeof cli> => cli(["score", "holdout", "--budget-per-review", "1", ...extra], inRepo);
  writeFileSync(join(data, "results-holdout.jsonl"), lines(complete.slice(0, 5)));
  const partial = scoreIt();
  t.expect("a partial run is refused", partial.output.includes("missing"), true);
  t.expect("and shows no figures", partial.output.includes("recall"), false);

  writeFileSync(join(data, "results-holdout.jsonl"), lines([...complete.slice(0, 5), result("pr-agent", 3, [{ ...finding, arm: "pr-agent", run: 3 }])]));
  t.expect("results newer than the pool are refused", scoreIt().output.includes("pool"), true);

  writeFileSync(join(data, "results-holdout.jsonl"), lines(complete));
  writeFileSync(join(data, "labels-holdout.json"), "{}");
  const unlabelled = scoreIt();
  t.expect("an unlabelled candidate is refused", unlabelled.output.includes("no label"), true);
  t.expect("and shows no figures", unlabelled.output.includes("recall"), false);
  t.expect("none of those spent the score", existsSync(scored), false);

  writeFileSync(join(data, "labels-holdout.json"), JSON.stringify({ [id]: { label: "real", crossFile: false } }));
  const first = scoreIt();
  t.expect("a full run scores", first.status, 0);
  t.expect("the gate is named", first.output.includes("G1:"), true);
  t.expect("it shows the figures", first.output.includes("recall"), true);
  t.expect("a second score needs a note", cliFails(["score", "holdout", "--budget-per-review", "1"]), true);
  t.expect("a noted score runs", scoreIt("--note", "a changed prompt").status, 0);
  const records = readFileSync(scored, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { independent: boolean });
  t.expect("it does not replace the first", records.map((r) => r.independent), [true, false]);
}

rmSync(code, { recursive: true, force: true });
rmSync(parent, { recursive: true, force: true });
t.finish();
