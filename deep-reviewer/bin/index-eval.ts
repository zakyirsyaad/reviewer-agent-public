import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIndex } from "../src/index/build.js";
import { buildContext } from "../src/index/context.js";
import { costLedgerPath, labelsFrom, missingPoints, runIndexEval, type EvalPoint } from "../src/index/eval.js";
import { labelKeyFiles, type KeyFileLabel } from "../src/index/labeler.js";
import type { ContextBundle, RepoIndex } from "../src/index/types.js";
import { createClient } from "../src/provider/client.js";
import { loadModelConfig, type ModelConfig } from "../src/provider/config.js";
import { Ledger } from "../src/provider/ledger.js";
import { diffBetween, exportCommit } from "../src/workspace/export.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.BENCHMARK_DATA_DIR ?? join(PACKAGE_ROOT, "benchmark", "data");

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function flagsOf(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("--")) die(`unexpected argument ${arg}`);
    const name = arg.slice(2);
    if (name === "dry-run") {
      flags.set(name, "true");
      continue;
    }
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      flags.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const value = args[index + 1];
    if (value === undefined) die(`${arg} needs a value`);
    flags.set(arg.slice(2), value as string);
    index += 1;
  }
  return flags;
}

function required(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value === "") die(`--${name} is required`);
  return value;
}

function numberFlag(flags: Map<string, string>, name: string, fallback?: number): number {
  const raw = flags.get(name);
  if (raw === undefined) {
    if (fallback !== undefined) return fallback;
    die(`--${name} is required`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) die(`--${name} must be a non-negative number`);
  return value;
}

const flags = flagsOf(process.argv.slice(2));
const dryRun = flags.has("dry-run");
const requested = new Set(required(flags, "prs").split(",").map((value) => value.trim()).filter(Boolean));
const labelsPath = flags.get("labels");
const fixed = labelsPath
  ? labelsFrom((JSON.parse(readFileSync(labelsPath, "utf8")) as { rows?: { pr: string; keyFiles: string[] }[] }).rows ?? [])
  : null;
if (fixed) {
  for (const key of requested) {
    const files = fixed.get(key);
    if (!files || files.length === 0) die(`labels file has no key files for ${key}`);
  }
}
const labeler = dryRun ? "dry-run" : fixed ? "fixed" : flags.get("labeler") ?? "deepseek-v4-pro";
const maxToolCalls = dryRun ? 12 : numberFlag(flags, "max-tool-calls", 12);
const budget = dryRun || fixed ? 0 : numberFlag(flags, "budget");
const out = flags.get("out") ?? join(DATA, "index-eval.json");

const corpus = dryRun ? [] : JSON.parse(readFileSync(join(DATA, "corpus.json"), "utf8")) as {
  repo: string;
  pr: number;
  commit: string;
  base: string;
  title: string;
  description: string;
}[];
const repos = dryRun ? {} as Record<string, string> : JSON.parse(readFileSync(join(DATA, "repos.json"), "utf8")) as Record<string, string>;

const chosen = new Map<string, EvalPoint>();
if (dryRun) {
  for (const key of requested) chosen.set(key, { pr: key, commit: "dry-run", base: "dry-run", title: "dry-run", description: "dry-run" });
} else {
  for (const point of corpus) {
    const key = `${point.repo}#${point.pr}`;
    if (!requested.has(key)) continue;
    chosen.set(key, { pr: key, commit: point.commit, base: point.base, title: point.title, description: point.description });
  }
}
const points = [...chosen.values()];
const missing = missingPoints(requested, new Set(chosen.keys()));
if (missing.length > 0) die(`no corpus points for ${missing.join(", ")}`);
const repo = points[0]?.pr.split("#")[0] ?? "";
if (points.some((point) => point.pr.split("#")[0] !== repo)) die("this evaluation runs one repository at a time");
const repoPath = dryRun ? "" : repos[repo] ?? "";
if (!dryRun && !repoPath) die(`no local clone for ${repo} in repos.json`);

let client: ReturnType<typeof createClient> | null = null;
let ledger: Ledger | null = null;
if (!dryRun && !fixed) {
  const prices: Record<string, [number, number]> = {
    "deepseek-v4.1-flash": [0.15, 0.6],
    "deepseek-v4-pro": [1.74, 3.48],
  };
  const price = prices[labeler];
  if (!price) die(`unknown labeler model ${labeler}`);
  const config: ModelConfig = {
    ...loadModelConfig(join(PACKAGE_ROOT, "..", "secrets", "model.env")),
    modelId: labeler,
    priceInput: price[0],
    priceOutput: price[1],
  };
  const costPath = costLedgerPath(DATA, labeler, flags.get("cost"));
  ledger = new Ledger(costPath, config.priceInput, config.priceOutput, budget);
  client = createClient(config, ledger);
}

const fakeLabel = async (): Promise<KeyFileLabel[]> => [
  { path: "src/App.tsx", reason: "dry run", confidence: "high" },
];
const fakeIndex: RepoIndex = {
  schemaVersion: 2,
  warnings: [],
  repo,
  commit: "dry-run",
  generatedAt: new Date().toISOString(),
  files: [],
  symbols: [],
  edges: [],
};
const fakeBundle: ContextBundle = { commit: "dry-run", items: [], text: "", truncated: false, chars: 0 };

const deps = dryRun
  ? {
      buildIndex: async () => fakeIndex,
      exportCommit: async () => ({ dir: PACKAGE_ROOT, cleanup: async () => {} }),
      diffBetween: async () => "",
      label: fakeLabel,
      context: async () => fakeBundle,
    }
  : {
      buildIndex: (commit: string) => buildIndex(repoPath, commit, { repo }),
      exportCommit: (commit: string) => exportCommit(repoPath, commit),
      diffBetween: (base: string, commit: string) => diffBetween(repoPath, base, commit),
      label: (input: Parameters<typeof labelKeyFiles>[0], pr: string) =>
        fixed
          ? Promise.resolve((fixed.get(pr) ?? []).map((path) => ({ path, reason: "fixed", confidence: "high" as const })))
          : labelKeyFiles(input, client as NonNullable<typeof client>, { maxToolCalls }),
      context: (index: RepoIndex, diff: string, tree: string) =>
        buildContext(index, diff, tree, { maxFiles: 24, maxChars: 60_000 }),
    };

const rows = await runIndexEval(deps, points);
const result = {
  generatedAt: new Date().toISOString(),
  labeler: dryRun ? "dry-run" : labeler,
  budget,
  labelCost: ledger?.totalUsd() ?? 0,
  rows,
};
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);

for (const row of rows) {
  const verdict = row.unclear ? `unclear${row.warning ? ` (${row.warning})` : ""}` : row.hits.length > 0 ? "HIT" : "MISS";
  console.log(`${row.pr} ${verdict} key=${row.keyFiles.join(",") || "-"} top10=${row.top10.join(",") || "-"} build=${row.buildSeconds.toFixed(1)}s`);
}
const scored = rows.filter((row) => !row.unclear);
const hits = scored.filter((row) => row.hits.length > 0).length;
const needed = Math.max(1, requested.size - 1);
console.log(`${hits}/${scored.length} hit; label cost $${(ledger?.totalUsd() ?? 0).toFixed(3)}; wrote ${out}`);
process.exitCode = dryRun || (scored.length === requested.size && hits >= needed) ? 0 : 1;
