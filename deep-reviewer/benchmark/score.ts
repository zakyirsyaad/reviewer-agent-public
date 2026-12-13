// Turns labelled candidates into the figures G1 reads. For deep-reviewer the gate uses only
// CONFIRMED findings, the ones posted inline, for recall and false positives alike. Counting
// PLAUSIBLE for one and not the other would let unconfirmed guesses raise recall for free.

import type { ArmFinding, PointResult, ScoredArm } from "./arms.js";
import type { Candidate, Label } from "./pool.js";
import { seededRandom } from "./split.js";

export interface Metrics {
  recall: Record<ScoredArm, number>;
  recallAll: number;
  crossFileRecall: Record<ScoredArm, number>;
  crossFileBugs: number;
  fpPerPoint: Record<ScoredArm, number>;
  fpPerPointAll: number;
  rejectedReal: number;
  diffCi: { low: number; high: number };
}

export type GateOutcome = "pass" | "inconclusive" | "fail_recall" | "fail_false_positives" | "fail_cost";

type Labels = Map<string, { label: Label; crossFile: boolean }>;
type Counted = (finding: ArmFinding) => boolean;

const ARMS: ScoredArm[] = ["greptile", "pr-agent", "deep-reviewer"];
const GREPTILE_RECALL_MARGIN = 0.05;
const BOOTSTRAP_RESAMPLES = 10_000;
const INTERVAL_LOW = 0.025;
const INTERVAL_HIGH = 0.975;

const inline: Counted = (f) => f.verdict === "CONFIRMED" || f.verdict === "NONE";
const reported: Counted = (f) => f.verdict !== "REJECTED";

const mean = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

/** Run numbers that count for an arm at a commit. Greptile has one recorded run and no results. */
function eligibleRuns(arm: ScoredArm, pointKey: string, results: PointResult[]): number[] {
  if (arm === "greptile") return [1];
  const runs = results.filter((r) => r.arm === arm && r.point === pointKey && r.status !== "skipped").map((r) => r.run);
  return [...new Set(runs)];
}

function bugRecall(arm: ScoredArm, bug: Candidate, results: PointResult[], counted: Counted): number | null {
  const runs = eligibleRuns(arm, `${bug.pr}@${bug.commit}`, results);
  if (runs.length === 0) return null;
  const caught = runs.filter((run) => bug.members.some((m) => m.arm === arm && m.run === run && m.commit === bug.commit && counted(m)));
  return caught.length / runs.length;
}

function perPrRecall(arm: ScoredArm, bugs: Candidate[], results: PointResult[], counted: Counted): Map<string, number> {
  const out = new Map<string, number>();
  for (const [pr, members] of Map.groupBy(bugs, (bug) => bug.pr)) {
    const values = members.flatMap((bug) => bugRecall(arm, bug, results, counted) ?? []);
    if (values.length > 0) out.set(pr, mean(values));
  }
  return out;
}

const armRecall = (arm: ScoredArm, bugs: Candidate[], results: PointResult[], counted: Counted = inline): number =>
  mean([...perPrRecall(arm, bugs, results, counted).values()]);

const distinctPoints = (results: PointResult[]): number => new Set(results.map((r) => r.point)).size;

/** A failed run saw nothing, so it stays out of the denominator instead of reading as clean. */
function falsePositives(arm: ScoredArm, noise: Candidate[], results: PointResult[], counted: Counted): number {
  const flagged = (run: number): number => noise.filter((c) => c.members.some((m) => m.arm === arm && m.run === run && counted(m))).length;
  const reviewed = results.filter((r) => r.status !== "skipped");
  if (arm === "greptile") {
    const points = distinctPoints(reviewed);
    return points === 0 ? 0 : flagged(1) / points;
  }
  const finished = reviewed.filter((r) => r.arm === arm && r.status !== "failed");
  const perRun = [...Map.groupBy(finished, (r) => r.run)].map(([run, list]) => flagged(run) / distinctPoints(list));
  return mean(perRun);
}

/** Resampled by PR, since threads in one PR are not independent of each other. */
function bootstrapDiff(deep: Map<string, number>, base: Map<string, number>, seed: number): Metrics["diffCi"] {
  const differences = [...deep.keys()].filter((pr) => base.has(pr)).map((pr) => (deep.get(pr) ?? 0) - (base.get(pr) ?? 0));
  if (differences.length === 0) return { low: 0, high: 0 };
  const random = seededRandom(seed);
  const samples = Array.from({ length: BOOTSTRAP_RESAMPLES }, () =>
    mean(differences.map(() => differences[Math.floor(random() * differences.length)] ?? 0)),
  ).sort((a, b) => a - b);
  const at = (share: number): number => samples[Math.min(samples.length - 1, Math.floor(share * samples.length))] ?? 0;
  return { low: at(INTERVAL_LOW), high: at(INTERVAL_HIGH) };
}

const byArm = (value: (arm: ScoredArm) => number): Record<ScoredArm, number> =>
  Object.fromEntries(ARMS.map((arm) => [arm, value(arm)])) as Record<ScoredArm, number>;

export function scoreArms(candidates: Candidate[], labels: Labels, results: PointResult[], prs: string[], seed: number): Metrics {
  const inScope = new Set(prs);
  const scoped = candidates.filter((c) => inScope.has(c.pr));
  const scopedResults = results.filter((r) => inScope.has(r.point.split("@")[0] ?? ""));
  const labelled = (label: Label): Candidate[] => scoped.filter((c) => labels.get(c.id)?.label === label);
  const real = labelled("real");
  const noise = labelled("not_real");
  const crossFile = real.filter((c) => labels.get(c.id)?.crossFile);
  return {
    recall: byArm((arm) => armRecall(arm, real, scopedResults)),
    recallAll: armRecall("deep-reviewer", real, scopedResults, reported),
    crossFileRecall: byArm((arm) => armRecall(arm, crossFile, scopedResults)),
    crossFileBugs: crossFile.length,
    fpPerPoint: byArm((arm) => falsePositives(arm, noise, scopedResults, inline)),
    fpPerPointAll: falsePositives("deep-reviewer", noise, scopedResults, reported),
    rejectedReal: real.filter((c) => c.members.some((m) => m.verdict === "REJECTED")).length,
    diffCi: bootstrapDiff(
      perPrRecall("deep-reviewer", real, scopedResults, inline),
      perPrRecall("pr-agent", real, scopedResults, inline),
      seed,
    ),
  };
}

/** Spec section 4. Conditions are checked in order: recall, false positives, cost. */
export function gateOutcome(m: Metrics, cost: number, budgetPerReview: number): GateOutcome {
  const deep = m.recall["deep-reviewer"];
  // With no cross-file bugs the condition has no data, which says nothing about repo awareness.
  const crossFileKnown = m.crossFileBugs > 0;
  const recallHolds =
    deep > m.recall["pr-agent"] &&
    deep + GREPTILE_RECALL_MARGIN + Number.EPSILON >= m.recall.greptile &&
    (!crossFileKnown || m.crossFileRecall["deep-reviewer"] > m.crossFileRecall["pr-agent"]);
  if (!recallHolds) return "fail_recall";
  if (m.fpPerPoint["deep-reviewer"] > m.fpPerPoint.greptile) return "fail_false_positives";
  if (cost > budgetPerReview) return "fail_cost";
  return m.diffCi.low > 0 && crossFileKnown ? "pass" : "inconclusive";
}

/** A failed attempt is in the spend but is no review, so a retry cannot lower the figure. */
export function costPerReview(spentUsd: number, results: PointResult[]): number {
  const finished = results.filter((r) => r.arm === "deep-reviewer" && (r.status === "complete" || r.status === "incomplete")).length;
  return spentUsd / Math.max(finished, 1);
}

/** Runs with no result at all. A failed or skipped run is present: it was tried, and scores as such. */
export function missingRuns(points: string[], results: PointResult[], runsPerArm: number): string[] {
  const present = new Set(results.map((r) => `${r.point} ${r.arm} run ${r.run}`));
  const wanted = points.flatMap((point) =>
    (["deep-reviewer", "pr-agent"] as ScoredArm[]).flatMap((arm) =>
      Array.from({ length: runsPerArm }, (_, i) => `${point} ${arm} run ${i + 1}`),
    ),
  );
  return wanted.filter((run) => !present.has(run));
}
