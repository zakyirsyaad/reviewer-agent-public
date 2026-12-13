import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costLedgerPath, labelsFrom, missingPoints, runIndexEval, scoreContext } from "../src/index/eval.js";
import type { ContextBundle, RepoIndex } from "../src/index/types.js";
import { suite } from "./harness.js";

const t = suite("index-eval", 5);
const bundle: ContextBundle = {
  commit: "abc",
  items: [{ path: "src/lib/a.ts", startLine: 1, endLine: 2, reason: "caller", rank: 1, text: "1| x" }],
  text: "1| x",
  truncated: false,
  chars: 4,
};

t.section("scoring");
{
  t.expect("a key file in the top ten is a hit", scoreContext("o/r#1", ["src/lib/a.ts"], bundle).hits, ["src/lib/a.ts"]);
  t.expect("a missing key file is a miss", scoreContext("o/r#1", ["src/lib/b.ts"], bundle).hits, []);
  t.expect("the row names the PR", scoreContext("o/r#1", ["src/lib/a.ts"], bundle).pr, "o/r#1");
  t.expect("the top ten is deduped", scoreContext("o/r#1", [], bundle).top10, ["src/lib/a.ts"]);
}

t.section("requested points");
{
  t.expect("a requested pr missing from the corpus is reported", missingPoints(["o/r#1", "o/r#2"], new Set(["o/r#1"])), ["o/r#2"]);
  t.expect("nothing is missing when every pr is found", missingPoints(["o/r#1"], new Set(["o/r#1"])), []);
}

t.section("labels and first key rank");
{
  const ordered = { ...bundle, ordered: ["src/lib/a.ts", "src/lib/b.ts"] };
  t.expect("the first key file has a rank", scoreContext("o/r#1", ["src/lib/b.ts"], ordered).firstKeyRank, 2);
  t.expect("no key file in the order is null", scoreContext("o/r#1", ["src/lib/z.ts"], ordered).firstKeyRank, null);
  t.expect("labels map by pr", labelsFrom([{ pr: "o/r#1", keyFiles: ["src/lib/a.ts"] }]).get("o/r#1"), ["src/lib/a.ts"]);
}

t.section("the evaluation runner");
{
  const tree = mkdtempSync(join(tmpdir(), "index-eval-"));
  const index: RepoIndex = {
    schemaVersion: 2,
    warnings: [],
    repo: "o/r",
    commit: "abc",
    generatedAt: "2026-12-11T00:00:00.000Z",
    files: [{ path: "src/lib/a.ts", language: "ts", hash: "a", lines: 1, imports: [] }],
    symbols: [],
    edges: [],
  };
  const point = { pr: "o/r#1", commit: "abc", base: "base", title: "t", description: "d" };
  const seen: string[] = [];
  const deps = {
    buildIndex: async () => index,
    exportCommit: async () => ({ dir: tree, cleanup: async () => {} }),
    diffBetween: async () => "diff",
    label: async (_input: { tree: string }, pr: string) => {
      seen.push(pr);
      return [{ path: "src/lib/a.ts", reason: "caller", confidence: "high" as const }];
    },
    context: async () => bundle,
  };
  const rows = await runIndexEval(deps, [point]);
  t.expect("a hit is recorded", rows[0]?.hits, ["src/lib/a.ts"]);
  t.expect("a clear row is not unclear", rows[0]?.unclear, false);
  t.expect("the runner passes the pr to the labeler", seen[0], "o/r#1");
  const warned = await runIndexEval(
    {
      ...deps,
      buildIndex: async () => ({ ...index, warnings: ["rust parser unavailable: no native build; .rs files were skipped"] }),
      label: async () => [{ path: "src/a.rs", reason: "fixed", confidence: "high" as const }],
    },
    [point],
  );
  t.expect("a rust key file without a rust parser is unclear", warned[0]?.unclear, true);
  t.expect("and the warning is kept", warned[0]?.warning?.includes("rust parser unavailable"), true);
  const empty = await runIndexEval({ ...deps, label: async () => [] }, [point]);
  t.expect("an empty intersection is unclear", empty[0]?.unclear, true);
  const partial = await runIndexEval(
    {
      ...deps,
      label: async () => [
        { path: "src/lib/a.ts", reason: "r", confidence: "high" as const },
        { path: "docs/design/tokens.json", reason: "r", confidence: "high" as const },
      ],
    },
    [point],
  );
  t.expect("a key file outside the index is dropped", partial[0]?.keyFiles, ["src/lib/a.ts", "docs/design/tokens.json"]);
  t.expect("the dropped file is recorded", partial[0]?.droppedKeyFiles, ["docs/design/tokens.json"]);
  t.expect("only the indexed file is scored", partial[0]?.scoredKeyFiles, ["src/lib/a.ts"]);
  const unindexed = await runIndexEval(
    { ...deps, label: async () => [{ path: "docs/design/tokens.json", reason: "r", confidence: "high" as const }] },
    [point],
  );
  t.expect("a row whose key files are all unindexed is unclear", unindexed[0]?.unclear, true);
  t.expect("the unindexed labels are kept", unindexed[0]?.keyFiles, ["docs/design/tokens.json"]);
  rmSync(tree, { recursive: true, force: true });
}

t.section("the ledger path");
{
  t.expect("the default ledger names the labeler", costLedgerPath("/data", "deepseek-v4.1-flash"), "/data/cost-index-eval-deepseek-v4-1-flash.jsonl");
  t.expect("an override wins", costLedgerPath("/data", "deepseek-v4.1-flash", "/data/dev.jsonl"), "/data/dev.jsonl");
}

t.finish();
