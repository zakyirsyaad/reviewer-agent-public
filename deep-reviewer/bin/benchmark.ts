// Runs the benchmark in the order the spec requires. Run from deep-reviewer/:
//   npx tsx bin/benchmark.ts corpus | split | pilot --budget 10 [--repo owner/name]
//   npx tsx bin/benchmark.ts run tuning --budget N [--effort high]
//   npx tsx bin/benchmark.ts pool tuning | kappa tuning | score tuning
//   npx tsx bin/benchmark.ts freeze --effort high
//   npx tsx bin/benchmark.ts run holdout --budget N | pool holdout
//   npx tsx bin/benchmark.ts score holdout --budget-per-review N | purge
//
// A label is {"label": "real", "crossFile": false}, for a sheet row whose texts share one
// problem. A row that mixes problems takes a list, one entry per problem, each with "texts":
// the indexes of the row's texts it covers.
//
// Output names files and figures only. Code and comment text stay in the data directory.

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { adversarialCases, runAdversarial } from "../benchmark/adversarial.js";
import {
  fixCommitFindings,
  greptileFindings,
  pointKey,
  prAgentUnsent,
  prepareInput,
  runDeepArm,
  runPrAgentArm,
  type ArmFinding,
  type PointResult,
} from "../benchmark/arms.js";
import { collectCorpus, partitionByClone, type ReplayPoint } from "../benchmark/corpus.js";
import { blindSheet, cohenKappa, inHistoryOrder, poolFindings, resolveLabels, textLabels, type Candidate, type LabelFile } from "../benchmark/pool.js";
import { costPerReview, gateOutcome, missingRuns, scoreArms } from "../benchmark/score.js";
import { dominantLanguage, pilotPrs, prKey, splitCorpus, type Split } from "../benchmark/split.js";
import { EFFORT, type Effort } from "../src/agent/effort.js";
import { createClient, type ModelClient } from "../src/provider/client.js";
import { loadModelConfig, type ModelConfig } from "../src/provider/config.js";
import { BudgetExceeded, Ledger } from "../src/provider/ledger.js";
import { hasCommit } from "../src/workspace/export.js";

// The code under test. Overridden by the CLI's own tests, which need a repository they control.
const PACKAGE_ROOT = process.env.BENCHMARK_CODE_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.BENCHMARK_DATA_DIR ?? join(PACKAGE_ROOT, "benchmark", "data");
const MODEL_ENV = resolve(PACKAGE_ROOT, "..", "secrets", "model.env");
const REPOS = ["example-org/private-repo", "zakyirsyaad/example-app"];
const PRIVATE_CLONE = join(homedir(), "developer", "src", "private-repo");
const SPLIT_SEED = 20261102;
const SCORE_SEED = 7;
const RUNS_PER_ARM = 3;
const PILOT_PRS = 5;
const PILOT_MAX_USD = 10;
const PILOT_EFFORTS: Effort[] = ["high", "max"];
const PILOT_OPTIONS = new Set(["--budget", "--repo"]);
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

type WorkSet = "tuning" | "holdout";

interface Frozen {
  effort: Effort;
  /** The git tree of this package, which holds the prompts, limits and PR-Agent settings. */
  tree: string;
  modelId: string;
  requestSettings: string;
  prAgentUnsent: string[];
  frozenAt: string;
}

const run = promisify(execFile);
const dataPath = (name: string): string => join(DATA, name);
const say = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

function die(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function readJson<T>(name: string, hint: string): T {
  const path = dataPath(name);
  if (!existsSync(path)) die(`${name} is missing: ${hint}`);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(name: string, value: unknown): void {
  mkdirSync(DATA, { recursive: true });
  writeFileSync(dataPath(name), `${JSON.stringify(value, null, 2)}\n`);
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function numberFlag(args: string[], name: string): number {
  const value = Number(flag(args, name));
  if (!Number.isFinite(value) || value <= 0) die(`${name} <usd> is required`);
  return value;
}

function workSet(value: string | undefined): WorkSet {
  if (value !== "tuning" && value !== "holdout") die("the set must be tuning or holdout");
  return value;
}

function effortOf(value: string | undefined): Effort {
  const effort = value ?? "high";
  if (!(effort in EFFORT)) die("--effort must be low, medium, high or max");
  return effort as Effort;
}

function setPoints(set: WorkSet): ReplayPoint[] {
  const split = readJson<Split>("split.json", "run split first");
  const members = new Set(split[set]);
  return readJson<ReplayPoint[]>("corpus.json", "run corpus first").filter((point) => members.has(prKey(point)));
}

const repoPath = (repo: string): string => {
  const path = readJson<Record<string, string>>("repos.json", "run corpus first")[repo];
  return path ?? die(`no local clone recorded for ${repo}`);
};

function model(ledgerName: string, budget: number): { client: ModelClient; config: ModelConfig; ledger: Ledger } {
  const config = loadModelConfig(MODEL_ENV);
  const ledger = new Ledger(dataPath(ledgerName), config.priceInput, config.priceOutput, budget);
  const unsent = prAgentUnsent(config);
  if (unsent.length > 0) say(`note: PR-Agent cannot send ${unsent.join(", ")}, so the arms differ in these settings`);
  return { client: createClient(config, ledger), config, ledger };
}

/** What shapes a request besides the code, including the effort. Never the key. */
const requestSettings = (config: ModelConfig): string => JSON.stringify({ apiBase: config.apiBase, extraBody: config.extraBody });

async function codeState(): Promise<{ tree: string; dirty: boolean }> {
  const inCode = async (...args: string[]): Promise<string> => (await run("git", ["-C", PACKAGE_ROOT, ...args])).stdout.trim();
  return { tree: await inCode("rev-parse", "HEAD:./"), dirty: (await inCode("status", "--porcelain", "--", ".")) !== "" };
}

async function corpus(): Promise<void> {
  const example-app = dataPath("repos/example-app");
  mkdirSync(dirname(example-app), { recursive: true });
  // A local clone only: this reads from GitHub and changes nothing there. the private repository's clone is never fetched into.
  if (!existsSync(example-app)) await run("gh", ["repo", "clone", "zakyirsyaad/example-app", example-app, "--", "--quiet"]);
  await run("git", ["-C", example-app, "fetch", "--quiet", "origin", "+refs/pull/*/head:refs/remotes/pull/*"]);
  const repos: Record<string, string> = { "example-org/private-repo": PRIVATE_CLONE, "zakyirsyaad/example-app": example-app };
  writeJson("repos.json", repos);
  const { present, absent } = await partitionByClone(await collectCorpus(REPOS), (repo, sha) => hasCommit(repos[repo] ?? "", sha));
  writeJson("corpus.json", present);
  writeJson("missing-commits.json", absent.map(({ repo, pr, commit, base }) => ({ repo, pr, commit, base })));
  say(`corpus: ${present.length} replay points, ${new Set(present.map(prKey)).size} PRs, ${present.reduce((n, p) => n + p.threads.length, 0)} threads`);
  if (absent.length > 0) say(`${absent.length} replay points left out: their commits are not in the local clones. See missing-commits.json, fetch them yourself, and run corpus again`);
}

async function split(): Promise<void> {
  const points = readJson<ReplayPoint[]>("corpus.json", "run corpus first");
  if (existsSync(dataPath("split.json"))) die("split.json already exists: the split is frozen");
  const languages = new Map<string, string>();
  for (const point of points) {
    const key = prKey(point);
    if (!languages.has(key)) languages.set(key, dominantLanguage((await prepareInput(point, repoPath(point.repo))).diffText));
  }
  const result = splitCorpus(points, SPLIT_SEED, (pr) => languages.get(pr) ?? "other");
  writeJson("split.json", result);
  say(`split: ${result.tuning.length} tuning, ${result.holdout.length} held out`);
}

async function pilot(args: string[]): Promise<void> {
  if (flag(args, "--budget") === undefined) die("--budget <usd> is required");
  const budget = numberFlag(args, "--budget");
  if (budget > PILOT_MAX_USD) die(`the pilot is capped at $${PILOT_MAX_USD}`);
  // A filter that fails open sends every repository's code to the model, so a malformed one stops here.
  const unknown = args.find((arg) => arg.startsWith("--") && !PILOT_OPTIONS.has(arg));
  if (unknown) die(`unknown option ${unknown}`);
  const repo = flag(args, "--repo");
  if (args.includes("--repo") && !REPO_NAME.test(repo ?? "")) die("--repo needs owner/name");
  const prs = new Set(pilotPrs(readJson<Split>("split.json", "run split first").tuning, PILOT_PRS, repo));
  if (prs.size === 0) die(`no tuning PRs${repo ? ` in ${repo}` : ""}`);
  const points = readJson<ReplayPoint[]>("corpus.json", "run corpus first").filter((point) => prs.has(prKey(point)));
  const { client, config, ledger } = model("cost-pilot.jsonl", budget);
  const record = (result: PointResult, effort: string): PointResult => {
    appendFileSync(dataPath("results-pilot.jsonl"), `${JSON.stringify({ effort, ...result })}\n`);
    say(`${result.point} ${result.arm} ${effort}: ${result.status}, ${result.findings.length} findings, ${result.seconds.toFixed(0)} s${result.reason ? ` (${result.reason})` : ""}`);
    return result;
  };
  try {
    for (const effort of PILOT_EFFORTS) {
      const before = ledger.usdFor(config.modelId);
      const results: PointResult[] = [];
      for (const point of points) results.push(record(await runDeepArm(point, repoPath(point.repo), client, effort, 1), effort));
      const done = results.filter((r) => r.status === "complete" || r.status === "incomplete");
      const seconds = done.reduce((sum, r) => sum + r.seconds, 0);
      const usd = ledger.usdFor(config.modelId) - before;
      say(`${effort}: ${done.length}/${results.length} reviews, $${(usd / Math.max(done.length, 1)).toFixed(3)} each, ${(seconds / Math.max(done.length, 1)).toFixed(0)} s each`);
    }
    for (const point of points) record(await runPrAgentArm(point, repoPath(point.repo), config, ledger, 1), "pr-agent");
  } catch (error) {
    if (error instanceof BudgetExceeded) die(`${error.message}. Results so far are in results-pilot.jsonl.`);
    throw error;
  }
  say(`pr-agent: $${ledger.usdFor("pr-agent").toFixed(3)} for ${points.length} reviews. Total $${ledger.totalUsd().toFixed(3)}`);
}

function readResults(set: WorkSet): PointResult[] {
  const path = dataPath(`results-${set}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as PointResult);
}

async function checkFrozen(frozen: Frozen, config: ModelConfig): Promise<void> {
  const { tree, dirty } = await codeState();
  if (dirty || tree !== frozen.tree) die("the code changed after freeze: restore it, or record why and freeze again");
  if (config.modelId !== frozen.modelId) die(`freeze was on model ${frozen.modelId}: a new model means a new benchmark`);
  if (requestSettings(config) !== frozen.requestSettings) die("the model settings changed after freeze: restore them, or record why and freeze again");
}

async function runSet(args: string[]): Promise<void> {
  const set = workSet(args[0]);
  if (set === "holdout" && !existsSync(dataPath("frozen.json"))) die("run freeze first: the hold-out runs only on a frozen reviewer");
  if (flag(args, "--budget") === undefined) die("--budget <usd> is required");
  const budget = numberFlag(args, "--budget");
  const frozen = set === "holdout" ? readJson<Frozen>("frozen.json", "run freeze first") : null;
  const effort = frozen?.effort ?? effortOf(flag(args, "--effort"));
  const { client, config, ledger } = model(`cost-${set}.jsonl`, budget);
  if (frozen) await checkFrozen(frozen, config);
  const points = setPoints(set);
  const done = new Set(readResults(set).filter((r) => r.status !== "failed").map((r) => `${r.point}|${r.arm}|${r.run}`));
  const record = (result: PointResult): void => {
    appendFileSync(dataPath(`results-${set}.jsonl`), `${JSON.stringify(result)}\n`);
  };
  try {
    for (const point of points) {
      const path = repoPath(point.repo);
      const key = pointKey(point);
      for (let runNumber = 1; runNumber <= RUNS_PER_ARM; runNumber += 1) {
        if (!done.has(`${key}|deep-reviewer|${runNumber}`)) record(await runDeepArm(point, path, client, effort, runNumber));
        if (!done.has(`${key}|pr-agent|${runNumber}`)) record(await runPrAgentArm(point, path, config, ledger, runNumber));
      }
    }
    if (set === "tuning") {
      for (const adversarial of adversarialCases()) {
        const score = await runAdversarial(adversarial, client, effort);
        say(`${adversarial.name}: ${JSON.stringify(score)}`);
      }
    }
  } catch (error) {
    if (error instanceof BudgetExceeded) die(`${error.message}. Results so far are saved; raise the budget and run again to resume.`);
    throw error;
  }
  say(`${set}: $${ledger.totalUsd().toFixed(2)} spent`);
}

async function freeze(args: string[]): Promise<void> {
  if (existsSync(dataPath("frozen.json"))) die("frozen.json already exists");
  if (readResults("tuning").length === 0) die("run tuning first: there is nothing to freeze yet");
  readJson<LabelFile>("labels-tuning.json", "label the tuning set first");
  if (flag(args, "--effort") === undefined) die("--effort is required: name the effort chosen on the tuning set");
  const effort = effortOf(flag(args, "--effort"));
  const { tree, dirty } = await codeState();
  if (dirty) die("commit the code first: an uncommitted change cannot be pinned");
  const config = loadModelConfig(MODEL_ENV);
  const frozen: Frozen = {
    effort,
    tree,
    modelId: config.modelId,
    requestSettings: requestSettings(config),
    prAgentUnsent: prAgentUnsent(config),
    frozenAt: new Date().toISOString(),
  };
  writeJson("frozen.json", frozen);
  say("frozen: run holdout now refuses any other code, model or model settings");
}

async function pool(args: string[]): Promise<void> {
  const set = workSet(args[0]);
  const points = setPoints(set);
  const recorded = readResults(set).flatMap((result) => result.findings);
  const greptile = points.flatMap(greptileFindings);
  const lastPoints = [...Map.groupBy(points, prKey).values()].flatMap((list) => list.slice(-1));
  const fixes: ArmFinding[] = [];
  for (const point of lastPoints) fixes.push(...(await fixCommitFindings(point, repoPath(point.repo))));
  // The sort is stable, so at one commit a recorded thread still comes before a replayed finding.
  const candidates = poolFindings(inHistoryOrder([...greptile, ...recorded, ...fixes], points.map((point) => point.commit)));
  writeJson(`candidates-${set}.json`, candidates);
  writeJson(`sheet-${set}.json`, blindSheet(candidates, SPLIT_SEED));
  say(`${set}: ${candidates.length} candidates. Label sheet-${set}.json into labels-${set}.json`);
}

function kappa(args: string[]): void {
  const set = workSet(args[0]);
  const drafted = readJson<LabelFile>(`labels-${set}.json`, "draft the labels first");
  const owner = readJson<LabelFile>(`labels-${set}-owner.json`, "the owner labels a random 25% first");
  const shared = readJson<Candidate[]>(`candidates-${set}.json`, "run pool first").filter((c) => drafted[c.id] && owner[c.id]);
  const each = (file: LabelFile): ReturnType<typeof textLabels> => shared.flatMap((c) => textLabels(file[c.id] as LabelFile[string], c.texts.length));
  const value = cohenKappa(each(drafted), each(owner));
  say(`kappa on ${shared.length} candidates: ${value.toFixed(2)}${value < 0.6 ? ". Below 0.6: revise the labelling rules" : ""}`);
}

function labelled(set: WorkSet, candidates: Candidate[]): ReturnType<typeof resolveLabels> {
  try {
    return resolveLabels(candidates, readJson<LabelFile>(`labels-${set}.json`, "label the sheet first"));
  } catch (error) {
    die(error instanceof Error ? error.message : String(error));
  }
}

/** Every refusal comes before any figure, so nobody sees a hold-out score that was not recorded. */
function score(args: string[]): void {
  const set = workSet(args[0]);
  const scoredFile = dataPath("scored-holdout.jsonl");
  const note = flag(args, "--note");
  const isHoldout = set === "holdout";
  if (isHoldout && existsSync(scoredFile) && !note) die("the hold-out was already scored: give --note <reason>, and the score is reported as non-independent");
  const budgetPerReview = isHoldout ? numberFlag(args, "--budget-per-review") : 0;
  const split = readJson<Split>("split.json", "run split first");
  const results = readResults(set);
  const missing = isHoldout ? missingRuns(setPoints(set).map(pointKey), results, RUNS_PER_ARM) : [];
  if (missing.length > 0) die(`${missing.length} runs are missing, such as ${missing[0]}: finish run holdout first`);
  const candidates = readJson<Candidate[]>(`candidates-${set}.json`, "run pool first");
  const pooled = candidates.flatMap((c) => c.members).filter((m) => m.arm === "deep-reviewer" || m.arm === "pr-agent").length;
  if (pooled !== results.flatMap((r) => r.findings).length) die("the results changed after pool: run pool again, and label what is new");
  const parts = labelled(set, candidates);
  const metrics = scoreArms(parts.candidates, parts.labels, results, split[set], SCORE_SEED);
  if (!isHoldout) {
    say(JSON.stringify(metrics, null, 2));
    return;
  }

  const config = loadModelConfig(MODEL_ENV);
  const ledger = new Ledger(dataPath("cost-holdout.jsonl"), config.priceInput, config.priceOutput, Number.POSITIVE_INFINITY);
  const cost = costPerReview(ledger.usdFor(config.modelId), results);
  const outcome = gateOutcome(metrics, cost, budgetPerReview);
  appendFileSync(scoredFile, `${JSON.stringify({ metrics, costPerReview: cost, outcome, independent: !note, note: note ?? null })}\n`);
  say(JSON.stringify(metrics, null, 2));
  say(`G1: ${outcome}, $${cost.toFixed(3)} per review${note ? " (non-independent)" : ""}`);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "corpus":
    await corpus();
    break;
  case "split":
    await split();
    break;
  case "pilot":
    await pilot(rest);
    break;
  case "run":
    await runSet(rest);
    break;
  case "freeze":
    await freeze(rest);
    break;
  case "pool":
    await pool(rest);
    break;
  case "kappa":
    kappa(rest);
    break;
  case "score":
    score(rest);
    break;
  case "purge":
    rmSync(DATA, { recursive: true, force: true });
    say(`removed ${DATA}`);
    break;
  default:
    die("usage: benchmark corpus|split|pilot|run|freeze|pool|kappa|score|purge");
}
