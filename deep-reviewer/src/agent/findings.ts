// Model output is not trusted to be right about the code. A finding survives only if its
// evidence really exists, and it can be placed on a line GitHub accepts a comment on.

import { anchorMap, type DiffFile, type Side } from "../diff.js";

export type Verdict = "CONFIRMED" | "PLAUSIBLE";

export interface Finding {
  anchor: { path: string; side: Side; line: number };
  affected: { path: string; line: number }[];
  severity: "critical" | "major" | "minor";
  category: "logic" | "cross-file" | "security" | "data" | "concurrency" | "other";
  title: string;
  explanation: string;
  failure_scenario: string;
  evidence: { path: string; start_line: number; quote: string }[];
  verdict: Verdict;
}

export interface ValidationContext {
  files: DiffFile[];
  diffText: string;
  readFile(path: string): string | null;
}

export interface Dropped {
  reason: string;
  title: string;
}

export interface Validated {
  kept: Finding[];
  unplaced: Finding[];
  dropped: Dropped[];
}

const SEVERITIES = ["critical", "major", "minor"];
const CATEGORIES = ["logic", "cross-file", "security", "data", "concurrency", "other"];
const SIDES = ["LEFT", "RIGHT"];
const VERDICT_RANK: Record<Verdict, number> = { CONFIRMED: 0, PLAUSIBLE: 1 };

export function parseFindings(text: string): { status: "complete"; findings: unknown[] } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { findings?: unknown };
    return Array.isArray(parsed.findings) ? { status: "complete", findings: parsed.findings } : null;
  } catch {
    return null;
  }
}

const isText = (value: unknown): value is string => typeof value === "string";
const isLine = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;

function isEvidence(value: unknown): value is Finding["evidence"][number] {
  const item = value as Finding["evidence"][number] | null;
  return isText(item?.path) && isLine(item?.start_line) && isText(item?.quote) && item.quote.trim() !== "";
}

function isLocation(value: unknown): value is Finding["affected"][number] {
  const item = value as Finding["affected"][number] | null;
  return isText(item?.path) && isLine(item?.line);
}

function isShaped(value: unknown): value is Omit<Finding, "verdict"> {
  const item = value as Finding | null;
  return (
    typeof item === "object" &&
    item !== null &&
    isText(item.anchor?.path) &&
    SIDES.includes(item.anchor?.side) &&
    isLine(item.anchor?.line) &&
    (item.affected === undefined || (Array.isArray(item.affected) && item.affected.every(isLocation))) &&
    SEVERITIES.includes(item.severity) &&
    CATEGORIES.includes(item.category) &&
    isText(item.title) &&
    isText(item.explanation) &&
    isText(item.failure_scenario) &&
    Array.isArray(item.evidence) &&
    item.evidence.every(isEvidence)
  );
}

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The diff as code: without the +/-/space column, so a quote can span diff lines. */
function diffBody(diffText: string): string {
  return diffText
    .split("\n")
    .map((line) => (/^[+\- ]/.test(line) ? line.slice(1) : line))
    .join("\n");
}

export function validateFindings(raw: unknown[], ctx: ValidationContext): Validated {
  const anchors = anchorMap(ctx.files);
  const body = normalize(diffBody(ctx.diffText));
  const quoted = (item: Finding["evidence"][number]): boolean => {
    const quote = normalize(item.quote);
    return body.includes(quote) || normalize(ctx.readFile(item.path) ?? "").includes(quote);
  };

  const result: Validated = { kept: [], unplaced: [], dropped: [] };
  for (const item of raw) {
    if (!isShaped(item)) {
      const title = (item as { title?: unknown } | null)?.title;
      result.dropped.push({ reason: "malformed", title: isText(title) ? title : "" });
    } else if (item.failure_scenario.trim() === "") {
      result.dropped.push({ reason: "no_failure_scenario", title: item.title });
    } else if (item.evidence.length === 0) {
      result.dropped.push({ reason: "no_evidence", title: item.title });
    } else if (!item.evidence.every(quoted)) {
      result.dropped.push({ reason: "quote_not_found", title: item.title });
    } else {
      // Only the verify stage can confirm, whatever the finder claimed.
      const finding: Finding = { ...item, affected: item.affected ?? [], verdict: "PLAUSIBLE" };
      const placed = anchors.get(item.anchor.path)?.[item.anchor.side].has(item.anchor.line) ?? false;
      (placed ? result.kept : result.unplaced).push(finding);
    }
  }
  return result;
}

export function rankFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict],
  );
}
