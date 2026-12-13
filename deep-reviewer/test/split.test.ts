// The frozen split: stable for a seed, whole PRs on one side, every stratum on both sides.

import type { ReplayPoint } from "../benchmark/corpus.js";
import { dominantLanguage, pilotPrs, splitCorpus } from "../benchmark/split.js";
import { suite } from "./harness.js";

const t = suite("split", 3);

const point = (repo: string, pr: number, commit: string): ReplayPoint => ({
  repo,
  pr,
  commit,
  base: "b",
  title: "",
  description: "",
  reviewedAt: "",
  mergedAt: null,
  threads: [],
});

// 43 PRs, as in the real corpus shape: most in one repo, some with two replay points.
const points: ReplayPoint[] = [];
for (let pr = 1; pr <= 31; pr += 1) {
  points.push(point("o/private-repo", pr, `t${pr}`));
  if (pr % 3 === 0) points.push(point("o/private-repo", pr, `t${pr}b`));
}
for (let pr = 1; pr <= 12; pr += 1) points.push(point("o/example-app", pr, `z${pr}`));

const lang = (pr: string): string => (Number(pr.split("#")[1]) % 2 === 0 ? ".rs" : ".ts");
const repoOf = (pr: string): string => pr.split("#")[0] ?? "";

t.section("the split");
{
  const split = splitCorpus(points, 7, lang);
  t.expect("the same seed gives the same split", splitCorpus(points, 7, lang), split);
  t.expect("another seed differs", JSON.stringify(splitCorpus(points, 8, lang).holdout) === JSON.stringify(split.holdout), false);
  t.expect("a PR is never on both sides", split.holdout.filter((pr) => split.tuning.includes(pr)), []);
  t.expect("every PR is placed once", split.tuning.length + split.holdout.length, 43);
  t.expect("about 40% is held out", split.holdout.length, 17);
  t.expect("each repo is on both sides", new Set(split.holdout.map(repoOf)).size, 2);
  t.expect("each language is on both sides", new Set(split.holdout.map(lang)).size, 2);
  t.expect("the seed is recorded", split.seed, 7);
}

t.section("the pilot's PRs");
{
  const tuning = ["o/private-repo#1", "o/private-repo#2", "o/private-repo#3", "o/example-app#7", "o/example-app#8", "o/example-app2#9"];
  t.expect("a repo limits the pilot to it", pilotPrs(tuning, 5, "o/example-app"), ["o/example-app#7", "o/example-app#8"]);
  t.expect("the count still holds", pilotPrs(tuning, 1, "o/example-app"), ["o/example-app#7"]);
  t.expect("with no repo it takes the first ones", pilotPrs(tuning, 2), ["o/private-repo#1", "o/private-repo#2"]);
  t.expect("an unknown repo gives none, not all", pilotPrs(tuning, 5, "o/none"), []);
}

t.section("language");
{
  const diff = [
    "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1,2 @@", " x", "+y", "+z",
    "diff --git a/b.rs b/b.rs", "--- a/b.rs", "+++ b/b.rs", "@@ -1 +1 @@", "-x", "+y",
  ].join("\n");
  const ts = [diff, "diff --git a/c.ts b/c.ts", "--- a/c.ts", "+++ b/c.ts", "@@ -1 +1 @@", "-x", "+y"].join("\n");
  t.expect("language is the most-changed extension", dominantLanguage(ts), ".ts");
  t.expect("a file with no extension is 'other'", dominantLanguage("diff --git a/Makefile b/Makefile\n--- a/Makefile\n+++ b/Makefile\n@@ -1 +1 @@\n-x\n+y\n"), "other");
  t.expect("an empty diff is 'other'", dominantLanguage(""), "other");
}

t.finish();
