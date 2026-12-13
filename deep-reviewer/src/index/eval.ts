import { join } from "node:path";
import type { ContextBundle, RepoIndex } from "./types.js";
import { intersectLabels, type KeyFileLabel, type LabelInput } from "./labeler.js";

export interface EvalRow {
  pr: string;
  /** The frozen labels, unchanged, so a dropped file stays visible. */
  keyFiles: string[];
  /** Labels that are in the index and were scored. */
  scoredKeyFiles?: string[];
  /** Labels dropped because the index does not contain the file. */
  droppedKeyFiles?: string[];
  top10: string[];
  hits: string[];
  firstKeyRank: number | null;
}

/** A key file is a hit when it appears in the first ten unique paths of the bundle. */
export function scoreContext(pr: string, keyFiles: string[], bundle: ContextBundle): EvalRow {
  const top10 = [...new Set(bundle.items.map((item) => item.path))].slice(0, 10);
  const unique = [...new Set(keyFiles)];
  const order = bundle.ordered ?? top10;
  const first = unique
    .map((path) => order.indexOf(path))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0];
  return {
    pr,
    keyFiles: unique,
    top10,
    hits: unique.filter((path) => top10.includes(path)),
    firstKeyRank: first === undefined ? null : first + 1,
  };
}

/** Recorded key files by PR, for a run that must not call the labeler again. */
export function labelsFrom(rows: { pr: string; keyFiles: string[] }[]): Map<string, string[]> {
  return new Map(rows.map((row) => [row.pr, row.keyFiles]));
}

/** The ledger file for a labeling run; an override keeps a dev run off the shared default. */
export function costLedgerPath(dataDir: string, labeler: string, override?: string): string {
  return override ?? join(dataDir, `cost-index-eval-${labeler.replaceAll(".", "-")}.jsonl`);
}

export interface EvalPoint {
  pr: string;
  commit: string;
  base: string;
  title: string;
  description: string;
}

export interface EvalDeps {
  buildIndex(commit: string): Promise<RepoIndex>;
  exportCommit(commit: string): Promise<{ dir: string; cleanup(): Promise<void> }>;
  diffBetween(base: string, commit: string): Promise<string>;
  label(input: LabelInput, pr: string): Promise<KeyFileLabel[]>;
  context(index: RepoIndex, diff: string, tree: string): Promise<ContextBundle>;
}

export interface EvalResultRow extends EvalRow {
  unclear: boolean;
  buildSeconds: number;
  warning?: string;
}

/** Requested PR keys the corpus does not contain, so a partial run cannot pass the gate. */
export function missingPoints(requested: Iterable<string>, found: Set<string>): string[] {
  return [...requested].filter((key) => !found.has(key));
}

export async function runIndexEval(deps: EvalDeps, points: EvalPoint[]): Promise<EvalResultRow[]> {
  const rows: EvalResultRow[] = [];
  for (const point of points) {
    const started = Date.now();
    const index = await deps.buildIndex(point.commit);
    const buildSeconds = (Date.now() - started) / 1000;
    const workspace = await deps.exportCommit(point.commit);
    try {
      const diff = await deps.diffBetween(point.base, point.commit);
      const input: LabelInput = { tree: workspace.dir, title: point.title, description: point.description, diffText: diff };
      const first = await deps.label(input, point.pr);
      const second = await deps.label(input, point.pr);
      const keyFiles = intersectLabels(first, second);
      const frozen = [...new Set(keyFiles.map((label) => label.path))];
      const indexed = keyFiles.filter((label) => index.files.some((file) => file.path === label.path));
      const scored = [...new Set(indexed.map((label) => label.path))];
      const dropped = frozen.filter((path) => !scored.includes(path));
      const rustWarning = index.warnings.find((warning) => warning.includes("rust parser unavailable"));
      if (rustWarning && keyFiles.some((label) => label.path.endsWith(".rs"))) {
        rows.push({ pr: point.pr, keyFiles: frozen, scoredKeyFiles: scored, droppedKeyFiles: dropped, top10: [], hits: [], firstKeyRank: null, unclear: true, buildSeconds, warning: rustWarning });
        continue;
      }
      if (indexed.length === 0) {
        rows.push({ pr: point.pr, keyFiles: frozen, scoredKeyFiles: [], droppedKeyFiles: dropped, top10: [], hits: [], firstKeyRank: null, unclear: true, buildSeconds });
        continue;
      }
      const bundle = await deps.context(index, diff, workspace.dir);
      const row = scoreContext(point.pr, scored, bundle);
      rows.push({ ...row, keyFiles: frozen, scoredKeyFiles: scored, droppedKeyFiles: dropped, unclear: false, buildSeconds });
    } finally {
      await workspace.cleanup();
    }
  }
  return rows;
}

