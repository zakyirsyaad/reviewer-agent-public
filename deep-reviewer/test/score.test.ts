// Pooling, labels and the gate, on small data with hand-computed answers.

import type { ArmFinding, PointResult, ScoredArm } from "../benchmark/arms.js";
import { blindSheet, cohenKappa, inHistoryOrder, poolFindings, resolveLabels, textLabels, type Candidate, type Label, type LabelFile } from "../benchmark/pool.js";
import { costPerReview, gateOutcome, missingRuns, scoreArms, type Metrics } from "../benchmark/score.js";
import { suite } from "./harness.js";

const t = suite("score", 7);

const PR = "o/r#1";
const hit = (arm: ArmFinding["arm"], run: number, line: number | null, verdict: ArmFinding["verdict"] = "NONE", pr = PR, commit = "c1"): ArmFinding => ({
  arm,
  run,
  pr,
  commit,
  path: "a.ts",
  line,
  text: `${arm} ${line}`,
  verdict,
});
const done = (arm: ScoredArm, run: number, status: PointResult["status"] = "complete", pr = PR, commit = "c1"): PointResult => ({
  point: `${pr}@${commit}`,
  arm,
  run,
  status,
  findings: [],
  seconds: 1,
});

interface Scored {
  candidates: Candidate[];
  labels: Map<string, { label: Label; crossFile: boolean }>;
}

/** Each entry is one bug: its findings, spaced apart so they do not pool together. */
function scored(bugs: { findings: ArmFinding[]; label: Label; crossFile?: boolean }[]): Scored {
  const spaced = bugs.flatMap((bug, i) => bug.findings.map((f) => ({ ...f, line: (i + 1) * 100, path: f.path })));
  const candidates = poolFindings(spaced);
  const labels = new Map<string, { label: Label; crossFile: boolean }>();
  candidates.forEach((candidate) => {
    const bug = bugs[((candidate.line ?? 100) / 100) - 1];
    labels.set(candidate.id, { label: bug?.label ?? "unclear", crossFile: bug?.crossFile ?? false });
  });
  return { candidates, labels };
}

const metrics = (s: Scored, results: PointResult[], prs = [PR]): Metrics => scoreArms(s.candidates, s.labels, results, prs, 11);

t.section("pooling");
{
  const pool = poolFindings([hit("greptile", 1, 10), hit("pr-agent", 1, 12), hit("deep-reviewer", 1, 200)]);
  t.expect("same file and near lines pool together", pool.length, 2);
  t.expect("the pool keeps its members", pool[0]?.members.length, 2);
  const edge = [hit("greptile", 1, 1), hit("pr-agent", 1, 11), hit("deep-reviewer", 1, 22)];
  t.expect("10 lines away is near, 11 is not", poolFindings(edge).length, 2);
  t.expect("another PR never pools", poolFindings([hit("greptile", 1, 1), hit("pr-agent", 1, 1, "NONE", "o/r#2")]).length, 2);
  t.expect("a finding with no line stands alone", poolFindings([hit("greptile", 1, null), hit("pr-agent", 1, 1)]).length, 2);
  t.expect("the first commit seen is the one scored", poolFindings([hit("greptile", 1, 1, "NONE", PR, "c1"), hit("pr-agent", 1, 1, "NONE", PR, "c2")])[0]?.commit, "c1");
  t.expect("ids are stable", poolFindings(edge)[0]?.id, poolFindings([...edge].reverse())[0]?.id);
  const run = [hit("greptile", 1, 100), hit("deep-reviewer", 1, 106, "CONFIRMED"), hit("deep-reviewer", 2, 112, "CONFIRMED")];
  t.expect("nearness is measured from a cluster's first line, so a run of findings does not chain", poolFindings(run).length, 2);
  t.expect("the two sides of a diff are different numberings", poolFindings([hit("deep-reviewer", 1, 5), { ...hit("deep-reviewer", 2, 5), side: "LEFT" }]).length, 2);
  const seenLater = hit("greptile", 1, 1, "NONE", PR, "c2");
  const seenFirst = hit("deep-reviewer", 1, 1, "CONFIRMED", PR, "c1");
  t.expect("the first commit seen follows history, not the order of the arms", poolFindings(inHistoryOrder([seenLater, seenFirst], ["c1", "c2"]))[0]?.commit, "c1");

  const sheet = blindSheet(pool, 3);
  t.expect("the sheet hides the source", Object.keys(sheet[0] ?? {}).sort(), ["id", "line", "path", "pr", "texts"]);
  t.expect("the sheet is seeded", blindSheet(pool, 3), sheet);
}

t.section("recall");
{
  const both = scored([
    { label: "real", findings: [hit("deep-reviewer", 1, 0, "CONFIRMED"), hit("greptile", 1, 0)] },
    { label: "real", findings: [hit("deep-reviewer", 1, 0, "PLAUSIBLE")] },
  ]);
  const m = metrics(both, [done("deep-reviewer", 1)]);
  t.expect("recall counts CONFIRMED only for the gate", m.recall["deep-reviewer"], 0.5);
  t.expect("PLAUSIBLE counts only in recallAll", m.recallAll, 1);
  t.expect("recorded Greptile threads count", m.recall.greptile, 0.5);

  const partial = metrics(
    scored([{ label: "real", findings: [hit("pr-agent", 1, 0), hit("pr-agent", 2, 0)] }]),
    [done("pr-agent", 1), done("pr-agent", 2), done("pr-agent", 3)],
  );
  t.expect("recall is the share of runs that caught a bug", partial.recall["pr-agent"], 2 / 3);

  const perPr = scored([
    { label: "real", findings: [hit("greptile", 1, 0)] },
    { label: "real", findings: [hit("greptile", 1, 0, "NONE", "o/r#2")] },
    { label: "real", findings: [hit("pr-agent", 1, 0, "NONE", "o/r#2")] },
  ]);
  t.expect("recall is averaged per PR", metrics(perPr, [], [PR, "o/r#2"]).recall.greptile, 0.75);

  const fromFix = metrics(scored([{ label: "real", findings: [hit("fix-commit", 1, 0)] }]), [done("deep-reviewer", 1)]);
  t.expect("a fix-commit bug counts in every arm's recall", fromFix.recall.greptile, 0);

  const withUnclear = metrics(
    scored([
      { label: "real", findings: [hit("greptile", 1, 0)] },
      { label: "unclear", findings: [hit("pr-agent", 1, 0)] },
    ]),
    [],
  );
  t.expect("unclear bugs are left out of recall", withUnclear.recall.greptile, 1);

  const caught = scored([{ label: "real", findings: [hit("deep-reviewer", 1, 0, "CONFIRMED")] }]);
  t.expect("skipped runs do not count against recall", metrics(caught, [done("deep-reviewer", 1), done("deep-reviewer", 2, "skipped")]).recall["deep-reviewer"], 1);
  const missed = scored([{ label: "real", findings: [hit("greptile", 1, 0)] }]);
  t.expect("failed runs count as misses", metrics(missed, [done("deep-reviewer", 1, "failed")]).recall["deep-reviewer"], 0);
  const later = scored([{ label: "real", findings: [hit("greptile", 1, 0, "NONE", PR, "c1"), hit("deep-reviewer", 1, 0, "CONFIRMED", PR, "c2")] }]);
  t.expect("a bug is scored at the commit first seen", metrics(later, [done("deep-reviewer", 1, "complete", PR, "c1"), done("deep-reviewer", 1, "complete", PR, "c2")]).recall["deep-reviewer"], 0);

  const cross = metrics(
    scored([
      { label: "real", crossFile: true, findings: [hit("deep-reviewer", 1, 0, "CONFIRMED")] },
      { label: "real", crossFile: false, findings: [hit("pr-agent", 1, 0)] },
    ]),
    [done("deep-reviewer", 1), done("pr-agent", 1)],
  );
  t.expect("cross-file recall uses only cross-file bugs", [cross.crossFileRecall["deep-reviewer"], cross.crossFileRecall["pr-agent"]], [1, 0]);
  t.expect("the number of cross-file bugs is reported", cross.crossFileBugs, 1);
}

t.section("labels split what the window merged");
{
  const cluster = poolFindings([{ ...hit("greptile", 1, 100), text: "real bug" }, { ...hit("deep-reviewer", 1, 106, "CONFIRMED"), text: "noise" }]);
  const id = cluster[0]?.id ?? "";
  t.expect("near findings form one row", cluster[0]?.texts, ["noise", "real bug"]);
  const split: LabelFile = { [id]: [{ label: "real", crossFile: false, texts: [1] }, { label: "not_real", crossFile: false, texts: [0] }] };
  const parts = resolveLabels(cluster, split);
  const m = scoreArms(parts.candidates, parts.labels, [done("deep-reviewer", 1)], [PR], 11);
  t.expect("each part keeps only its own arm's credit", [m.recall.greptile, m.recall["deep-reviewer"]], [1, 0]);
  t.expect("the noise counts as a false positive", m.fpPerPoint["deep-reviewer"], 1);
  const whole = resolveLabels(cluster, { [id]: { label: "real", crossFile: true } });
  t.expect("one label covers the whole row", [whole.candidates.length, whole.labels.get(id)], [1, { label: "real", crossFile: true }]);
  const refused = (file: LabelFile): boolean => {
    try {
      resolveLabels(cluster, file);
      return false;
    } catch {
      return true;
    }
  };
  t.expect("a candidate with no label stops the score", refused({}), true);
  t.expect("so does a text left out of a split", refused({ [id]: [{ label: "real", crossFile: false, texts: [1] }] }), true);
  t.expect("so does a text labelled twice", refused({ [id]: [{ label: "real", crossFile: false, texts: [0, 1] }, { label: "real", crossFile: false, texts: [1] }] }), true);
  t.expect("so does an empty part", refused({ [id]: [{ label: "real", crossFile: false, texts: [] }, { label: "real", crossFile: false, texts: [0, 1] }] }), true);
  t.expect("agreement compares each text", textLabels(split[id] as LabelFile[string], 2), ["not_real", "real"]);
  t.expect("a whole label covers each text", textLabels({ label: "real", crossFile: false }, 2), ["real", "real"]);
}

t.section("false positives and rejections");
{
  const noise = scored([
    { label: "not_real", findings: [hit("deep-reviewer", 1, 0, "CONFIRMED")] },
    { label: "not_real", findings: [hit("deep-reviewer", 1, 0, "PLAUSIBLE")] },
    { label: "real", findings: [hit("deep-reviewer", 1, 0, "REJECTED")] },
  ]);
  const results = [done("deep-reviewer", 1, "complete", PR, "c1"), done("deep-reviewer", 1, "complete", PR, "clean")];
  const m = metrics(noise, results);
  t.expect("a clean run still counts as a point", m.fpPerPoint["deep-reviewer"], 0.5);
  t.expect("all verdicts are reported apart", m.fpPerPointAll, 1);
  t.expect("a real bug the verifier rejected is counted", m.rejectedReal, 1);
  t.expect("a rejection is not a detection", m.recall["deep-reviewer"], 0);
  t.expect("a rejected false positive is not one", metrics(scored([{ label: "not_real", findings: [hit("deep-reviewer", 1, 0, "REJECTED")] }]), results).fpPerPointAll, 0);
  const flaky = metrics(
    scored([{ label: "not_real", findings: [hit("deep-reviewer", 1, 0, "CONFIRMED")] }]),
    [done("deep-reviewer", 1, "complete", PR, "c1"), done("deep-reviewer", 1, "failed", PR, "c2")],
  );
  t.expect("a failed run is not a clean point", flaky.fpPerPoint["deep-reviewer"], 1);
  t.expect("Greptile's points are all the reviewed ones", metrics(scored([{ label: "not_real", findings: [hit("greptile", 1, 0)] }]), [done("deep-reviewer", 1, "complete", PR, "c1"), done("deep-reviewer", 1, "failed", PR, "c2")]).fpPerPoint.greptile, 0.5);
}

t.section("agreement and the interval");
{
  const perfect: Label[] = ["real", "not_real"];
  t.expect("perfect agreement is kappa 1", cohenKappa(perfect, perfect), 1);
  const x: Label[] = ["real", "real", "real", "real", "real", "not_real", "not_real", "not_real", "not_real", "not_real"];
  const y: Label[] = ["real", "real", "real", "not_real", "not_real", "real", "not_real", "not_real", "not_real", "not_real"];
  t.expect("known kappa", cohenKappa(x, y).toFixed(2), "0.40");

  const prs = ["o/r#1", "o/r#2", "o/r#3", "o/r#4"];
  const bugs = prs.flatMap((pr) => [{ label: "real" as Label, findings: [hit("deep-reviewer", 1, 0, "CONFIRMED", pr)] }]);
  const results = prs.flatMap((pr) => [done("deep-reviewer", 1, "complete", pr), done("pr-agent", 1, "complete", pr)]);
  const a = scored(bugs);
  const first = scoreArms(a.candidates, a.labels, results, prs, 5);
  t.expect("the interval is reproducible", scoreArms(a.candidates, a.labels, results, prs, 5).diffCi, first.diffCi);
  t.expect("a certain gain has a tight interval", first.diffCi, { low: 1, high: 1 });
  const none = metrics({ candidates: [], labels: new Map() }, []);
  t.expect("no bugs gives a zero interval", none.diffCi, { low: 0, high: 0 });
}

t.section("the gate");
{
  const zero = { greptile: 0, "pr-agent": 0, "deep-reviewer": 0 };
  const good: Metrics = {
    recall: { greptile: 0.6, "pr-agent": 0.3, "deep-reviewer": 0.6 },
    recallAll: 0.7,
    crossFileRecall: { ...zero, "pr-agent": 0.1, "deep-reviewer": 0.4 },
    crossFileBugs: 3,
    fpPerPoint: { greptile: 1, "pr-agent": 0.5, "deep-reviewer": 0.8 },
    fpPerPointAll: 2,
    rejectedReal: 0,
    diffCi: { low: 0.1, high: 0.5 },
  };
  t.expect("all conditions hold", gateOutcome(good, 1, 2), "pass");
  t.expect("exactly 5 points under Greptile still passes", gateOutcome({ ...good, recall: { ...good.recall, greptile: 0.65 } }, 1, 2), "pass");
  t.expect("interval spans zero", gateOutcome({ ...good, diffCi: { low: -0.1, high: 0.5 } }, 1, 2), "inconclusive");
  const worse = { ...good, recall: { ...good.recall, "deep-reviewer": 0.2 }, diffCi: { low: -0.3, high: 0 } };
  t.expect("worse than PR-Agent", gateOutcome(worse, 1, 2), "fail_recall");
  t.expect("more than 5 points under Greptile", gateOutcome({ ...good, recall: { ...good.recall, greptile: 0.7 } }, 1, 2), "fail_recall");
  t.expect("cross-file not above PR-Agent", gateOutcome({ ...good, crossFileRecall: { ...zero, "pr-agent": 0.4, "deep-reviewer": 0.4 } }, 1, 2), "fail_recall");
  t.expect("too many false positives", gateOutcome({ ...good, fpPerPoint: { ...good.fpPerPoint, "deep-reviewer": 1.1 } }, 1, 2), "fail_false_positives");
  t.expect("over budget", gateOutcome(good, 3, 2), "fail_cost");
  t.expect("recall failure wins over cost", gateOutcome(worse, 3, 2), "fail_recall");
  const noCrossFile = { ...good, crossFileRecall: zero, crossFileBugs: 0 };
  t.expect("no cross-file bug to compare is not a recall failure", gateOutcome(noCrossFile, 1, 2), "inconclusive");
  t.expect("a real recall failure still fails without them", gateOutcome({ ...worse, crossFileRecall: zero, crossFileBugs: 0 }, 1, 2), "fail_recall");
  t.expect("cost still fails without them", gateOutcome(noCrossFile, 3, 2), "fail_cost");
}

t.section("a hold-out run that is not finished");
{
  const key = (commit: string): string => `${PR}@${commit}`;
  const all = (["deep-reviewer", "pr-agent"] as ScoredArm[]).flatMap((arm) => [1, 2].map((run) => done(arm, run)));
  t.expect("every run of every arm at every point is present", missingRuns([key("c1")], all, 2), []);
  t.expect("a missing run is named", missingRuns([key("c1")], all.slice(1), 2), [`${key("c1")} deep-reviewer run 1`]);
  t.expect("a failed run is present: it scores as a miss", missingRuns([key("c1")], [...all.slice(1), done("deep-reviewer", 1, "failed")], 2), []);
  t.expect("a skipped point is present", missingRuns([key("c1")], [...all.slice(1), done("deep-reviewer", 1, "skipped")], 2), []);

  const finished = [done("deep-reviewer", 1), done("deep-reviewer", 2, "incomplete"), done("pr-agent", 1)];
  t.expect("cost is shared across finished reviews", costPerReview(6, finished), 3);
  const retried = [...finished, done("deep-reviewer", 3, "failed"), done("deep-reviewer", 3, "failed"), done("deep-reviewer", 4, "skipped")];
  t.expect("a failed attempt adds cost and no review", costPerReview(6, retried), 3);
  t.expect("no finished review is no division by zero", costPerReview(6, []), 6);
}

t.finish();
