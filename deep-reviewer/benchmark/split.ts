// Splits PRs into a tuning set and a hold-out, before anything is labelled. Whole PRs stay on
// one side, because one PR can hold many threads and would otherwise leak across the split.

import { parseUnifiedDiff } from "../src/diff.js";
import type { ReplayPoint } from "./corpus.js";

export interface Split {
  seed: number;
  tuning: string[];
  holdout: string[];
}

const HOLDOUT_SHARE = 0.4;

export const prKey = (point: Pick<ReplayPoint, "repo" | "pr">): string => `${point.repo}#${point.pr}`;

export function dominantLanguage(diffText: string): string {
  const changed = new Map<string, number>();
  for (const file of parseUnifiedDiff(diffText)) {
    const extension = /\.[A-Za-z0-9]+$/.exec(file.path)?.[0] ?? "other";
    const lines = file.patch.split("\n").filter((line) => /^[+-]/.test(line)).length;
    changed.set(extension, (changed.get(extension) ?? 0) + lines);
  }
  const ranked = [...changed.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked[0]?.[0] ?? "other";
}

/** mulberry32: small, seeded, and stable across runs and machines. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(items: T[], seed: number): T[] {
  const random = seededRandom(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** PRs sort by repo, so without `repo` the first one fills the pilot. */
export function pilotPrs(tuning: string[], count: number, repo?: string): string[] {
  return tuning.filter((pr) => repo === undefined || pr.startsWith(`${repo}#`)).slice(0, count);
}

export function splitCorpus(points: ReplayPoint[], seed: number, language: (pr: string) => string): Split {
  const prs = [...new Set(points.map(prKey))].sort();
  const strata = Map.groupBy(prs, (pr) => `${pr.split("#")[0]} ${language(pr)}`);
  const target = Math.round(prs.length * HOLDOUT_SHARE);

  // Each stratum gets its rounded-down share, then the largest remainders take what is left.
  const shares = [...strata.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, members]) => ({ name, members, exact: members.length * HOLDOUT_SHARE, take: Math.floor(members.length * HOLDOUT_SHARE) }));
  const assigned = shares.reduce((sum, share) => sum + share.take, 0);
  const byRemainder = [...shares].sort((a, b) => b.exact - b.take - (a.exact - a.take) || a.name.localeCompare(b.name));
  byRemainder.slice(0, target - assigned).forEach((share) => {
    share.take += 1;
  });

  const holdout = shares.flatMap((share, index) => seededShuffle(share.members, seed + index).slice(0, share.take));
  const held = new Set(holdout);
  return { seed, tuning: prs.filter((pr) => !held.has(pr)), holdout: [...holdout].sort() };
}
