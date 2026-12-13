// The benchmark corpus: the wrapper that keeps GitHub access read-only, and how recorded
// Greptile reviews become replay points.

import { buildReplayPoints, descriptionAt, partitionByClone, type RawPr } from "../benchmark/corpus.js";
import { ghRead, isReadOnly, WriteRefused } from "../benchmark/gh.js";
import { suite } from "./harness.js";

const t = suite("corpus", 3);

t.section("read-only GitHub access");
{
  t.expect("POST is refused", isReadOnly(["api", "-X", "POST", "repos/a/b/issues"]), false);
  t.expect("joined -XPOST is refused", isReadOnly(["api", "-XPOST", "repos/a/b/issues"]), false);
  t.expect("--method PATCH is refused", isReadOnly(["api", "--method", "PATCH", "x"]), false);
  t.expect("--method=DELETE is refused", isReadOnly(["api", "--method=DELETE", "x"]), false);
  t.expect("a body field is refused, as it turns gh api into POST", isReadOnly(["api", "x", "-f", "a=b"]), false);
  t.expect("--input is refused", isReadOnly(["api", "x", "--input", "f"]), false);
  t.expect("a GraphQL mutation is refused", isReadOnly(["api", "graphql", "-f", "query=mutation { x }"]), false);
  t.expect("a mutation after a comment is refused", isReadOnly(["api", "graphql", "-f", "query=# hi\nmutation { x }"]), false);
  t.expect("a GraphQL query passes the guard", isReadOnly(["api", "graphql", "-f", "query=query { x }"]), true);
  t.expect("a query with variables passes", isReadOnly(["api", "graphql", "-f", "query=query($n:Int!) { x }", "-F", "n=1"]), true);
  t.expect("a plain GET passes", isReadOnly(["api", "repos/a/b/pulls/1/comments", "--paginate"]), true);
  t.expect("an explicit GET passes", isReadOnly(["api", "-X", "GET", "x"]), true);
  t.expect("other gh commands are refused", isReadOnly(["pr", "comment", "1", "--body", "x"]), false);
  const refused = await ghRead(["pr", "merge", "1"]).then(() => null, (error: unknown) => error);
  t.expect("ghRead refuses before running anything", refused instanceof WriteRefused, true);
}

t.section("descriptions as of review time");
{
  // GitHub lists edits newest first; each `diff` is the whole text after that edit.
  const edits = [
    { editedAt: "2026-10-15T00:00:00Z", diff: "final" },
    { editedAt: "2026-10-13T00:00:00Z", diff: "early" },
  ];
  t.expect("description is taken as of review time", descriptionAt("final", edits, "2026-10-14T00:00:00Z"), "early");
  t.expect("after the last edit it is the newest", descriptionAt("final", edits, "2026-10-16T00:00:00Z"), "final");
  t.expect("before any edit it is the oldest known", descriptionAt("final", edits, "2026-10-01T00:00:00Z"), "early");
  t.expect("with no edits it is the current text", descriptionAt("only", [], "2026-10-14T00:00:00Z"), "only");
}

t.section("replay points");
{
  const raw: RawPr = {
    repo: "o/r",
    pr: 7,
    title: "T",
    body: "B",
    baseRefOid: "base-oid",
    headRefOid: "c9",
    mergedAt: "2026-10-20T00:00:00Z",
    edits: [],
    commits: [
      { oid: "c1", committedAt: "2026-10-10T00:00:00Z" },
      { oid: "c2", committedAt: "2026-10-11T00:00:00Z" },
    ],
    threads: [
      { path: "a.ts", line: 3, body: "one", commit: "c1", createdAt: "2026-10-10T01:00:00Z" },
      { path: "b.ts", line: null, body: "two", commit: "c2", createdAt: "2026-10-11T01:00:00Z" },
      { path: "c.ts", line: 9, body: "three", commit: "c1", createdAt: "2026-10-10T02:00:00Z" },
    ],
    summaryCommentAt: "2026-10-10T01:00:00Z",
  };
  const points = buildReplayPoints([raw]);
  t.expect("threads group by original commit", points.map((p) => p.commit), ["c1", "c2"]);
  t.expect("each commit keeps its threads", points[0]?.threads.length, 2);
  t.expect("base comes from baseRefOid", points[0]?.base, "base-oid");
  t.expect("reviewedAt is the first thread at that commit", points[0]?.reviewedAt, "2026-10-10T01:00:00Z");
  t.expect("merge time is kept", points[0]?.mergedAt, "2026-10-20T00:00:00Z");

  const [clean] = buildReplayPoints([{ ...raw, pr: 8, threads: [] }]);
  t.expect("a no-thread PR becomes one point at its first reviewed head", clean?.commit, "c1");
  t.expect("it has no threads", clean?.threads.length, 0);
  const [late] = buildReplayPoints([{ ...raw, pr: 9, threads: [], summaryCommentAt: "2026-10-12T00:00:00Z" }]);
  t.expect("the commit is the latest one before the comment", late?.commit, "c2");
  const none = buildReplayPoints([{ ...raw, threads: [], summaryCommentAt: null }]);
  t.expect("no thread and no comment gives no point", none.length, 0);
  const onRemoved = buildReplayPoints([{ ...raw, threads: [{ path: "a.ts", line: 3, side: "LEFT", body: "one", commit: "c1", createdAt: "2026-10-10T01:00:00Z" }] }]);
  t.expect("a thread keeps the side of the diff it is on", onRemoved[0]?.threads[0]?.side, "LEFT");

  const held = new Set(["base-oid", "c1"]);
  const { present, absent } = await partitionByClone(points, async (_repo, sha) => held.has(sha));
  t.expect("a point the clone can replay is kept", present.map((p) => p.commit), ["c1"]);
  t.expect("one it cannot is set apart", absent.map((p) => p.commit), ["c2"]);
  const noBase = await partitionByClone(points, async (_repo, sha) => sha !== "base-oid");
  t.expect("the base must be there too", noBase.absent.length, 2);
}

t.finish();
