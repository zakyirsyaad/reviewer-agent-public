import { appendPoints, pointsFor } from "../benchmark/index-points.js";
import { suite } from "./harness.js";

const t = suite("index-points", 2);

t.section("points from read-only data");
{
  const calls: string[][] = [];
  const deps = {
    read: async (_args: string[]) =>
      JSON.stringify({ number: 402, title: "fix: x", body: "why", head: { sha: "head402" }, base: { sha: "basesha" }, merged_at: "2026-12-01T00:00:00Z" }),
    git: (args: string[]) => {
      calls.push(args);
      return args[0] === "merge-base" ? "base402\n" : "";
    },
  };
  const points = await pointsFor(deps, "zakyirsyaad/example-app", [402]);
  t.expect("the point records the pr", points[0]?.pr, 402);
  t.expect("the point records the head", points[0]?.commit, "head402");
  t.expect("the point uses the merge base", points[0]?.base, "base402");
  t.expect("the body becomes the description", points[0]?.description, "why");
  t.expect("the base branch is fetched", calls.some((call) => call.join(" ") === "fetch origin main"), true);
  t.expect("the pull request head is fetched", calls.some((call) => call.join(" ") === "fetch origin refs/pull/402/head"), true);
  t.expect("the merge base starts from the recorded base sha", calls.some((call) => call.join(" ") === "merge-base basesha head402"), true);
  const emptyBase = {
    read: deps.read,
    git: (args: string[]) => (args[0] === "merge-base" ? "head402\n" : ""),
  };
  let refused = "";
  try {
    await pointsFor(emptyBase, "zakyirsyaad/example-app", [402]);
  } catch (error) {
    refused = String(error);
  }
  t.expect("a base that equals the head is refused", refused.includes("no merge base"), true);
}

t.section("appending without duplicates");
{
  const first = { repo: "r", pr: 1, commit: "c", base: "b", title: "t", description: "d", reviewedAt: "x", mergedAt: null, threads: [] as never[] };
  const second = { ...first, pr: 2 };
  t.expect("a new point is appended", appendPoints([first], [second]).map((point) => point.pr), [1, 2]);
  t.expect("an existing point is replaced", appendPoints([first], [{ ...first, title: "new" }]).map((point) => point.title), ["new"]);
}
t.finish();
