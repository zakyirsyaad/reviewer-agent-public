// Merges findings from every arm into candidate bugs, and hides their source for labelling.
// Labelling blind is what keeps the score from favouring the reviewer we built.
//
// The window can only say that findings are near each other. Whether they describe the same
// problem is the labeller's call, so a label may split a row by the indexes of its texts.

import { createHash } from "node:crypto";
import type { ArmFinding } from "./arms.js";
import { seededShuffle } from "./split.js";

export interface Candidate {
  /** A hash of the members, so a label stops matching when a candidate changes. */
  id: string;
  pr: string;
  /** The first commit a member was seen at. The bug is scored there. */
  commit: string;
  path: string;
  line: number | null;
  texts: string[];
  members: ArmFinding[];
}

export interface SheetRow {
  id: string;
  pr: string;
  path: string;
  line: number | null;
  texts: string[];
}

export type Label = "real" | "not_real" | "unclear";

export interface LabelPart {
  label: Label;
  crossFile: boolean;
  /** Indexes into the candidate's `texts`. Absent means all of them. */
  texts?: number[];
}

export type LabelFile = Record<string, LabelPart | LabelPart[]>;
type LabelEntry = LabelFile[string];

const DEFAULT_LINE_WINDOW = 10;

function toCandidate(members: ArmFinding[]): Candidate {
  const first = members[0] as ArmFinding;
  const keys = members.map((m) => `${m.arm}|${m.run}|${m.commit}|${m.side ?? "RIGHT"}|${m.line}|${m.text}`).sort();
  return {
    id: `c${createHash("sha1").update(`${first.pr}|${first.path}|${keys.join("\n")}`).digest("hex").slice(0, 12)}`,
    pr: first.pr,
    commit: first.commit,
    path: first.path,
    line: members.find((m) => m.line !== null)?.line ?? null,
    texts: [...new Set(members.map((m) => m.text))].sort(),
    members,
  };
}

/** Oldest commit first, so "first seen" means first in the PR's history. */
export function inHistoryOrder(findings: ArmFinding[], commits: string[]): ArmFinding[] {
  const position = new Map(commits.map((commit, i) => [commit, i]));
  return [...findings].sort((a, b) => (position.get(a.commit) ?? 0) - (position.get(b.commit) ?? 0));
}

/**
 * Pass findings in history order. They are grouped by PR, file and side, then clustered around
 * each cluster's lowest line. Commits are not kept apart: a bug is scored where it was first
 * seen, so its later sightings must join it, at the price of line numbers drifting a little.
 */
export function poolFindings(findings: ArmFinding[], lineWindow: number = DEFAULT_LINE_WINDOW): Candidate[] {
  const out: Candidate[] = [];
  const order = new Map(findings.map((finding, i) => [finding, i]));
  const firstSeen = (a: ArmFinding, b: ArmFinding): number => (order.get(a) ?? 0) - (order.get(b) ?? 0);
  for (const group of Map.groupBy(findings, (f) => `${f.pr}|${f.path}|${f.side ?? "RIGHT"}`).values()) {
    const lined = group.filter((f) => f.line !== null).sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    let cluster: ArmFinding[] = [];
    for (const finding of lined) {
      const anchor = cluster[0];
      if (anchor && (finding.line ?? 0) - (anchor.line ?? 0) > lineWindow) {
        out.push(toCandidate([...cluster].sort(firstSeen)));
        cluster = [];
      }
      cluster.push(finding);
    }
    if (cluster.length > 0) out.push(toCandidate([...cluster].sort(firstSeen)));
    for (const finding of group.filter((f) => f.line === null)) out.push(toCandidate([finding]));
  }
  return out;
}

export function blindSheet(candidates: Candidate[], seed: number): SheetRow[] {
  const sorted = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
  return seededShuffle(sorted, seed).map(({ id, pr, path, line, texts }) => ({ id, pr, path, line, texts }));
}

const partsOf = (entry: LabelEntry): LabelPart[] => (Array.isArray(entry) ? entry : [entry]);

function coversEachText(parts: LabelPart[], count: number): boolean {
  const indexes = parts.flatMap((part) => part.texts ?? Array.from({ length: count }, (_, i) => i));
  return (
    parts.every((part) => part.texts === undefined || part.texts.length > 0) &&
    indexes.length === count &&
    new Set(indexes).size === count &&
    indexes.every((index) => index >= 0 && index < count)
  );
}

/** The candidates as labelled, split where a label split them. Any gap stops the score. */
export function resolveLabels(candidates: Candidate[], file: LabelFile): { candidates: Candidate[]; labels: Map<string, { label: Label; crossFile: boolean }> } {
  const out: Candidate[] = [];
  const labels = new Map<string, { label: Label; crossFile: boolean }>();
  const unlabelled = candidates.filter((candidate) => !file[candidate.id]);
  if (unlabelled.length > 0) throw new Error(`${unlabelled.length} candidates have no label: label them, or pool was re-run after labelling`);
  for (const candidate of candidates) {
    const parts = partsOf(file[candidate.id] as LabelEntry);
    if (!coversEachText(parts, candidate.texts.length)) throw new Error(`the label of ${candidate.id} must cover each of its texts once`);
    parts.forEach((part, n) => {
      const chosen = new Set(part.texts?.map((index) => candidate.texts[index]) ?? candidate.texts);
      const piece = parts.length === 1 ? candidate : { ...toCandidate(candidate.members.filter((m) => chosen.has(m.text))), id: `${candidate.id}#${n}` };
      out.push(piece);
      labels.set(piece.id, { label: part.label, crossFile: part.crossFile });
    });
  }
  return { candidates: out, labels };
}

/** One label per text, for comparing two labellers who may have split a row differently. */
export function textLabels(entry: LabelEntry, count: number): Label[] {
  const parts = partsOf(entry);
  return Array.from({ length: count }, (_, i) => parts.find((part) => part.texts === undefined || part.texts.includes(i))?.label ?? "unclear");
}

export function cohenKappa(a: Label[], b: Label[]): number {
  if (a.length !== b.length || a.length === 0) throw new Error("kappa needs two equal, non-empty label lists");
  const total = a.length;
  const share = (labels: Label[], label: Label): number => labels.filter((value) => value === label).length / total;
  const observed = a.filter((label, i) => label === b[i]).length / total;
  const expected = (["real", "not_real", "unclear"] as Label[]).reduce((sum, label) => sum + share(a, label) * share(b, label), 0);
  return expected === 1 ? 1 : (observed - expected) / (1 - expected);
}
