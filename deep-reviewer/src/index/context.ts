import { parseUnifiedDiff } from "../diff.js";
import { isDenied } from "../tools/guard.js";
import { order } from "./order.js";
import { readSourceFile } from "./sources.js";
import { isTestPath } from "./test-path.js";
import type { ContextBundle, ContextItem, IndexedEdge, RepoIndex } from "./types.js";

export interface ContextOptions {
  maxFiles?: number;
  maxChars?: number;
}

interface Candidate {
  path: string;
  reason: string;
  score: number;
  startLine?: number;
  endLine?: number;
}

function hunkRanges(patch: string): { start: number; count: number }[] {
  const ranges: { start: number; count: number }[] = [];
  for (const line of patch.split("\n")) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    const oldStart = Number(match[1]);
    const oldCount = Number(match[2] ?? "1");
    const newStart = Number(match[3]);
    const newCount = Number(match[4] ?? "1");
    // A pure deletion has no new-side lines, so the removed symbols sit at the old range.
    ranges.push(newCount === 0 ? { start: oldStart, count: oldCount } : { start: newStart, count: newCount });
  }
  return ranges;
}

function render(path: string, reason: string, body: string, startLine = 1, endLine = body.split("\n").length): string {
  const lines = body.split("\n");
  const from = Math.max(1, startLine);
  const to = Math.min(lines.length, endLine);
  return `--- ${path} (${reason}) ---\n${lines
    .slice(from - 1, to)
    .map((line, index) => `${from + index}| ${line}`)
    .join("\n")}`;
}

const HUB_WEIGHT = 0.05;
const HUB_CAP = 0.6;
const TEST_FILE_WEIGHT = 0.5;
const MAX_TEST_ITEMS = 2;
const SOURCE_HUB_WEIGHT = 0.2;
const SOURCE_HUB_CAP = 0.9;
const SOURCE_HUB_THRESHOLD = 3.2;

/** Context for a diff: the changed files, then their callers, importers and tests, one item per file. */
export async function buildContext(
  index: RepoIndex,
  diffText: string,
  tree: string,
  options: ContextOptions = {},
): Promise<ContextBundle> {
  const maxFiles = options.maxFiles ?? 12;
  const maxChars = options.maxChars ?? 60_000;
  const candidates = new Map<string, Candidate>();
  const add = (path: string, reason: string, score: number, startLine?: number, endLine?: number): void => {
    if (path === "" || isDenied(path)) return;
    const old = candidates.get(path);
    if (!old || score < old.score) candidates.set(path, { path, reason, score, startLine, endLine });
  };

  const outImports = new Map<string, Set<string>>();
  for (const edge of index.edges) {
    if (edge.kind !== "imports") continue;
    const from = edge.from.split("#")[0] ?? "";
    const to = edge.to.split("#")[0] ?? "";
    if (from === "" || to === "") continue;
    const set = outImports.get(from) ?? new Set<string>();
    set.add(to);
    outImports.set(from, set);
  }
  const hub = (path: string): number => Math.min(HUB_CAP, HUB_WEIGHT * Math.log2(1 + (outImports.get(path)?.size ?? 0)));

  const byTarget = new Map<string, IndexedEdge[]>();
  const bySource = new Map<string, IndexedEdge[]>();
  for (const edge of index.edges) {
    const targets = byTarget.get(edge.to) ?? [];
    targets.push(edge);
    byTarget.set(edge.to, targets);
    const sources = bySource.get(edge.from) ?? [];
    sources.push(edge);
    bySource.set(edge.from, sources);
  }

  const seedIds = new Set<string>();
  for (const file of parseUnifiedDiff(diffText)) {
    const ranges = hunkRanges(file.patch);
    for (const symbol of index.symbols) {
      if (symbol.path !== file.path) continue;
      const touched = ranges.some((range) => symbol.startLine <= range.start + range.count - 1 && symbol.endLine >= range.start);
      if (touched) seedIds.add(symbol.id);
    }
    seedIds.add(`${file.path}#file`);
  }

  const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  const pairRefs = new Map<string, number>();
  for (const edge of index.edges) {
    if (edge.kind !== "references") continue;
    const a = edge.from.split("#")[0] ?? "";
    const b = edge.to.split("#")[0] ?? "";
    if (a === "" || b === "") continue;
    const key = pairKey(a, b);
    pairRefs.set(key, (pairRefs.get(key) ?? 0) + 1);
  }
  /**
   * Per-edge path cost. References are the counted strength signal: a file pair connected
   * by more than one reference discount that hop by 10% per extra edge, floor 50%.
   * Calls stay undiscounted: a callee hop is already cheap, and discounting it floods
   * the bundle with callees (measured on the dev set).
   */
  const edgeCost = (kind: IndexedEdge["kind"], outgoing: boolean, a: string, b: string): number => {
    const discount = Math.max(0.5, 1 - 0.1 * ((pairRefs.get(pairKey(a, b)) ?? 1) - 1));
    if (kind === "calls") return outgoing ? 0.15 : 0.0;
    if (kind === "references") return 0.1 * discount;
    if (kind === "imports") return outgoing ? 0.4 : 0.5;
    return 0.5;
  };
  const sourcePenalty = (path: string): number =>
    Math.min(SOURCE_HUB_CAP, SOURCE_HUB_WEIGHT * Math.max(0, Math.log2(1 + (outImports.get(path)?.size ?? 0)) - SOURCE_HUB_THRESHOLD));

  const expand = (costs: Map<string, number>, exclude: Set<string>): Map<string, number> => {
    const next = new Map<string, number>();
    for (const [id, baseCost] of costs) {
      for (const edge of [...(byTarget.get(id) ?? []), ...(bySource.get(id) ?? [])]) {
        const outgoing = edge.from === id;
        const other = outgoing ? edge.to : edge.from;
        const path = other.split("#")[0] ?? "";
        if (path === "") continue;
        const sourcePath = id.split("#")[0] ?? "";
        const hop = edgeCost(edge.kind, outgoing, sourcePath, path) + (outgoing ? sourcePenalty(sourcePath) : 0);
        const total = baseCost + hop;
        const symbol = other.split("#")[1]?.split("@").length === 2 ? index.symbols.find((entry) => entry.id === other) : undefined;
        const name = id.endsWith("#file") ? id.slice(0, -"#file".length) : id.split("#")[1]?.split("@")[0] ?? "file";
        const reason =
          edge.kind === "tests"
            ? outgoing ? `tested by ${name}` : `test of ${name}`
            : edge.kind === "calls"
              ? outgoing ? `callee of ${name}` : `caller of ${name}`
              : edge.kind === "imports"
                ? outgoing ? `imported by ${name}` : `imports ${name}`
                : `references ${name}`;
        add(path, reason, total + hub(path) + (isTestPath(path) ? TEST_FILE_WEIGHT : 0), symbol?.startLine, symbol?.endLine);
        if (exclude.has(other)) continue;
        const prior = next.get(other);
        if (prior === undefined || total < prior) next.set(other, total);
      }
    }
    return next;
  };
  const seeds = new Map<string, number>();
  for (const id of seedIds) seeds.set(id, 0);
  const direct = expand(seeds, new Set());
  const second = new Map([...direct].filter(([id]) => !seedIds.has(id)));
  expand(second, new Set([...seedIds, ...direct.keys()]));

  const ordered = [...candidates.values()].sort((a, b) => a.score - b.score || order(a.path, b.path));
  const items: ContextItem[] = [];
  let text = "";
  let truncated = false;
  let testItems = 0;
  for (const candidate of ordered) {
    if (items.length >= maxFiles) {
      truncated = true;
      break;
    }
    if (isTestPath(candidate.path) && testItems >= MAX_TEST_ITEMS) {
      truncated = true;
      continue;
    }
    let body: string;
    try {
      body = await readSourceFile(tree, candidate.path);
    } catch {
      continue;
    }
    const lines = body.split("\n");
    const start = candidate.startLine ?? 1;
    const end = candidate.endLine ?? lines.length;
    const full = render(candidate.path, candidate.reason, body, 1, lines.length);
    let block = full;
    let itemStart = 1;
    let itemEnd = lines.length;
    if (text.length + full.length > maxChars) {
      const range = render(candidate.path, candidate.reason, body, start, end);
      if ((start !== 1 || end !== lines.length) && text.length + range.length <= maxChars) {
        block = range;
        itemStart = start;
        itemEnd = end;
      } else {
        truncated = true;
        continue;
      }
    }
    items.push({
      path: candidate.path,
      startLine: itemStart,
      endLine: itemEnd,
      reason: candidate.reason,
      rank: candidate.score,
      text: block,
    });
    if (isTestPath(candidate.path)) testItems += 1;
    text += (text === "" ? "" : "\n\n") + block;
  }

  return { commit: index.commit, items, text, truncated, chars: text.length, ordered: ordered.map((candidate) => candidate.path) };
}

export function sliceContext(bundle: ContextBundle, paths: string[]): ContextBundle {
  const keep = new Set(paths);
  const items = bundle.items.filter((item) => keep.has(item.path));
  const text = items.map((item) => item.text).join("\n\n");
  return {
    ...bundle,
    items,
    text,
    chars: text.length,
    truncated: bundle.truncated || items.length !== bundle.items.length,
  };
}
