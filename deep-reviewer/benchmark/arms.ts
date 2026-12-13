// One arm at one replay point. Both reviewers get the same title, description, rules and diff.
// Nothing here reaches GitHub: it reads local clones, and PR-Agent runs in plain-diff mode with
// no token and no hook.

import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Effort } from "../src/agent/effort.js";
import type { Finding } from "../src/agent/findings.js";
import { runReview } from "../src/agent/review.js";
import { parseUnifiedDiff, withoutFiles, type Side } from "../src/diff.js";
import type { ModelClient } from "../src/provider/client.js";
import type { ModelConfig } from "../src/provider/config.js";
import { BudgetExceeded, type Ledger, type Usage } from "../src/provider/ledger.js";
import { isDenied } from "../src/tools/guard.js";
import { commitDate, diffBetween, exportCommit, fileAt, type Workspace } from "../src/workspace/export.js";
import type { ReplayPoint } from "./corpus.js";
import { prKey } from "./split.js";

export type ScoredArm = "greptile" | "pr-agent" | "deep-reviewer";
/** `fix-commit` feeds the labelling pool and is never scored. */
export type Arm = ScoredArm | "fix-commit";

export interface ArmFinding {
  arm: Arm;
  run: number;
  pr: string;
  commit: string;
  path: string;
  line: number | null;
  /** Absent means RIGHT, the new code. */
  side?: Side;
  text: string;
  verdict: "CONFIRMED" | "PLAUSIBLE" | "REJECTED" | "NONE";
}

export interface PointResult {
  point: string;
  arm: ScoredArm;
  run: number;
  status: "complete" | "incomplete" | "failed" | "skipped";
  reason?: string;
  findings: ArmFinding[];
  seconds: number;
}

export interface ArmInput {
  diffText: string;
  rules: { path: string; text: string }[];
  reviewDate: string;
}

const RULE_FILES = ["CLAUDE.md", "AGENTS.md", "REVIEW.md"];
const EFFORT_SETTING = "reasoning_effort";
const PR_AGENT_MAX_FINDINGS = "20";
const PR_AGENT_TIMEOUT_MS = 1_800_000;
const FIX_WINDOW_DAYS = 14;
const PR_REFS = "refs/remotes/pull/*";
const FIX_SUBJECT = /\b(fix|bug|hotfix|revert)\b/i;
const MS_PER_DAY = 86_400_000;
const DEFAULT_PYTHON = join(dirname(fileURLToPath(import.meta.url)), "data", "pr-agent-venv", "bin", "python");

const run = promisify(execFile);
export const pointKey = (point: ReplayPoint): string => `${prKey(point)}@${point.commit}`;
const visibleDiff = (input: ArmInput): ReturnType<typeof withoutFiles> => withoutFiles(input.diffText, isDenied);

export async function prepareInput(point: ReplayPoint, repoPath: string): Promise<ArmInput> {
  const diffText = await diffBetween(repoPath, point.base, point.commit);
  const rules = await Promise.all(RULE_FILES.map(async (path) => ({ path, text: await fileAt(repoPath, point.base, path) })));
  return {
    diffText,
    rules: rules.flatMap((rule) => (rule.text === null ? [] : [{ path: rule.path, text: rule.text }])),
    reviewDate: await commitDate(repoPath, point.commit),
  };
}

function result(point: ReplayPoint, arm: ScoredArm, runNumber: number, started: number, rest: Pick<PointResult, "status" | "findings"> & { reason?: string }): PointResult {
  return { point: pointKey(point), arm, run: runNumber, seconds: (Date.now() - started) / 1000, ...rest };
}

const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function toArmFinding(point: ReplayPoint, runNumber: number, finding: Finding, verdict: ArmFinding["verdict"]): ArmFinding {
  return {
    arm: "deep-reviewer",
    run: runNumber,
    pr: prKey(point),
    commit: point.commit,
    path: finding.anchor.path,
    line: finding.anchor.line,
    side: finding.anchor.side,
    text: `${finding.title}: ${finding.explanation} ${finding.failure_scenario}`,
    verdict,
  };
}

export async function runDeepArm(point: ReplayPoint, repoPath: string, client: ModelClient, effort: Effort, runNumber: number): Promise<PointResult> {
  const started = Date.now();
  let workspace: Workspace | undefined;
  try {
    const input = await prepareInput(point, repoPath);
    if (parseUnifiedDiff(visibleDiff(input).text).length === 0) {
      return result(point, "deep-reviewer", runNumber, started, { status: "skipped", reason: "empty diff", findings: [] });
    }
    workspace = await exportCommit(repoPath, point.commit);
    const review = await runReview({ ...input, title: point.title, description: point.description, workspaceDir: workspace.dir, commit: point.commit }, client, effort);
    // Only CONFIRMED counts in G1, so these runs would score as misses. A failed run is redone on resume.
    if (review.verifyErrors > 0) {
      return result(point, "deep-reviewer", runNumber, started, { status: "failed", reason: `${review.verifyErrors} verifier calls failed`, findings: [] });
    }
    const findings = [
      ...[...review.findings, ...review.unplaced].map((finding) => toArmFinding(point, runNumber, finding, finding.verdict)),
      ...review.rejected.map((item) => toArmFinding(point, runNumber, item.finding, "REJECTED")),
    ];
    return result(point, "deep-reviewer", runNumber, started, { status: review.status, findings });
  } catch (error) {
    if (error instanceof BudgetExceeded) throw error;
    return result(point, "deep-reviewer", runNumber, started, { status: "failed", reason: failure(error), findings: [] });
  } finally {
    await workspace?.cleanup();
  }
}

/** The text deep-reviewer gets as prompt fields, for PR-Agent's only free-form input. */
export function prAgentInstructions(point: ReplayPoint, input: ArmInput): string {
  const rules = input.rules.map((rule) => `--- ${rule.path} ---\n${rule.text}`).join("\n");
  return `Review date: ${input.reviewDate}.\nPull request title: ${point.title}\nPull request description:\n${point.description}\nRepository rules:\n${rules}`;
}

export function prAgentEnv(config: ModelConfig, extraInstructions: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const model = `openai/${config.modelId}`;
  const effort = config.extraBody[EFFORT_SETTING];
  return {
    // A minimal environment on purpose: PYTHONPATH would load the check hook, and a token would reach GitHub.
    PATH: base.PATH,
    HOME: base.HOME,
    OPENAI__KEY: config.apiKey,
    OPENAI__API_BASE: config.apiBase,
    CONFIG__MODEL: model,
    CONFIG__FALLBACK_MODELS: JSON.stringify([model]),
    CONFIG__CUSTOM_MODEL_MAX_TOKENS: "1000000",
    CONFIG__MAX_MODEL_TOKENS: "1000000",
    CONFIG__AI_TIMEOUT: "900",
    ...(typeof effort === "string" ? { CONFIG__REASONING_EFFORT: effort, CONFIG__ADDITIONAL_REASONING_EFFORT_MODELS: JSON.stringify([model]) } : {}),
    LITELLM__CUSTOM_LLM_PROVIDER: "openai",
    LITELLM__FORCE_STREAMING_CUSTOM_LLM_PROVIDER: "openai",
    LITELLM__FORCE_STREAMING_API_BASE_SUBSTRINGS: JSON.stringify([new URL(config.apiBase).host]),
    // OpenCode Go rejects a request without a session header, and LiteLLM does not add one.
    OPENAI_CUSTOM_HEADERS: "x-opencode-session: pr-agent-benchmark\nUser-Agent: pr-agent/0.48.0",
    PR_REVIEWER__NUM_MAX_FINDINGS: PR_AGENT_MAX_FINDINGS,
    // Otherwise security issues go to a free-text field with no file or line, and are lost to scoring.
    PR_REVIEWER__REQUIRE_SECURITY_REVIEW: "false",
    PR_REVIEWER__EXTRA_INSTRUCTIONS: extraInstructions,
  };
}

/** Settings deep-reviewer sends that PR-Agent has no way to send. The benchmark reports them. */
export function prAgentUnsent(config: ModelConfig): string[] {
  return Object.keys(config.extraBody).filter((key) => key !== EFFORT_SETTING);
}

/** `-P` keeps the export off `sys.path`, so no repository file can stand in for a module. */
export function prAgentArgs(diffPath: string, jsonPath: string): string[] {
  return ["-P", "-m", "pr_agent.cli", "--diff-file", diffPath, "--json-output", jsonPath, "review"];
}

interface PrAgentIssue {
  relevant_file?: string;
  issue_header?: string;
  issue_content?: string;
  start_line?: number | string;
}

interface PrAgentReview {
  review?: { key_issues_to_review?: PrAgentIssue[] | string };
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Values come from the model's YAML: block scalars keep a trailing newline, and numbers can be text. */
export function parsePrAgentReview(json: unknown, point: ReplayPoint, runNumber: number): ArmFinding[] {
  const issues = (json as PrAgentReview).review?.key_issues_to_review;
  if (!Array.isArray(issues)) return [];
  return issues.map((issue) => {
    const line = Number(issue.start_line);
    return {
      arm: "pr-agent",
      run: runNumber,
      pr: prKey(point),
      commit: point.commit,
      path: (issue.relevant_file ?? "").trim(),
      line: Number.isInteger(line) && line > 0 ? line : null,
      text: `${(issue.issue_header ?? "Issue").trim()}: ${(issue.issue_content ?? "").trim()}`,
      verdict: "NONE",
    };
  });
}

export function prAgentUsage(json: unknown): Usage {
  const usage = (json as PrAgentReview).usage;
  return { inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0 };
}

function runCli(python: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((done, fail) => {
    const child = spawn(python, args, { cwd, env, stdio: "ignore", timeout: PR_AGENT_TIMEOUT_MS });
    child.on("error", fail);
    child.on("close", done);
  });
}

export async function runPrAgentArm(
  point: ReplayPoint,
  repoPath: string,
  config: ModelConfig,
  ledger: Ledger,
  runNumber: number,
  python: string = DEFAULT_PYTHON,
): Promise<PointResult> {
  const started = Date.now();
  let workspace: Workspace | undefined;
  let scratch: string | undefined;
  try {
    const input = await prepareInput(point, repoPath);
    const { text: diffText, omitted } = visibleDiff(input);
    if (parseUnifiedDiff(diffText).length === 0) {
      return result(point, "pr-agent", runNumber, started, { status: "skipped", reason: "empty diff", findings: [] });
    }
    ledger.ensureBudget();
    workspace = await exportCommit(repoPath, point.commit);
    scratch = await mkdtemp(join(tmpdir(), "deep-reviewer-pr-agent-"));
    // Plain-diff mode reads whole files only under a .git root. This one is empty: no remote, no token.
    await run("git", ["-C", workspace.dir, "init", "-q"]);
    const diffPath = join(scratch, "changes.diff");
    const jsonPath = join(scratch, "review.json");
    await writeFile(diffPath, diffText);
    const env = prAgentEnv(config, prAgentInstructions(point, input), process.env);
    const code = await runCli(python, prAgentArgs(diffPath, jsonPath), workspace.dir, env);
    if (code !== 0) return result(point, "pr-agent", runNumber, started, { status: "failed", reason: `PR-Agent exited with ${code}`, findings: [] });
    const review = JSON.parse(await readFile(jsonPath, "utf8")) as unknown;
    ledger.add(prAgentUsage(review), "pr-agent");
    const status = omitted.length > 0 ? "incomplete" : "complete";
    return result(point, "pr-agent", runNumber, started, { status, findings: parsePrAgentReview(review, point, runNumber) });
  } catch (error) {
    if (error instanceof BudgetExceeded) throw error;
    return result(point, "pr-agent", runNumber, started, { status: "failed", reason: failure(error), findings: [] });
  } finally {
    await workspace?.cleanup();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

export function greptileFindings(point: ReplayPoint): ArmFinding[] {
  return point.threads.map((thread) => ({
    arm: "greptile",
    run: 1,
    pr: prKey(point),
    commit: point.commit,
    path: thread.path,
    line: thread.line,
    side: thread.side,
    text: thread.body,
    verdict: "NONE",
  }));
}

/** Fixes soon after merge, in files the PR touched, are bugs that review may have missed. */
export async function fixCommitFindings(point: ReplayPoint, repoPath: string): Promise<ArmFinding[]> {
  if (!point.mergedAt) return [];
  const touched = new Set(parseUnifiedDiff(await diffBetween(repoPath, point.base, point.commit)).map((file) => file.path));
  const until = new Date(Date.parse(point.mergedAt) + FIX_WINDOW_DAYS * MS_PER_DAY).toISOString();
  // Refs fetched from PRs include work that was never merged, which is not a fix to anything.
  const { stdout } = await run("git", ["-C", repoPath, "log", `--exclude=${PR_REFS}`, "--all", `--since=${point.mergedAt}`, `--until=${until}`, "--format=%H%x09%s"], {
    maxBuffer: 50_000_000,
  });
  const fixes = stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([, subject]) => FIX_SUBJECT.test(subject ?? ""));
  const found: ArmFinding[] = [];
  for (const [sha = "", subject = ""] of fixes) {
    const shown = await run("git", ["-C", repoPath, "show", "--format=", "--unified=0", sha], { maxBuffer: 50_000_000 });
    for (const file of parseUnifiedDiff(shown.stdout)) {
      if (!touched.has(file.path)) continue;
      const hunks = file.patch.split("\n").flatMap((line) => /^@@ -(\d+)/.exec(line)?.[1] ?? []);
      found.push(
        ...hunks.map((line) => ({
          arm: "fix-commit" as const,
          run: 1,
          pr: prKey(point),
          commit: point.commit,
          path: file.path,
          line: Number(line),
          text: subject,
          verdict: "NONE" as const,
        })),
      );
    }
  }
  return found;
}
