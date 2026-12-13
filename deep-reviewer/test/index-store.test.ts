import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIndex, saveIndex, sortIndex } from "../src/index/store.js";
import type { RepoIndex } from "../src/index/types.js";
import { suite } from "./harness.js";

const t = suite("index-store", 4);
const dir = mkdtempSync(join(tmpdir(), "index-store-"));
const index: RepoIndex = {
  schemaVersion: 2,
  repo: "test/repo",
  commit: "abc",
  generatedAt: "2026-12-11T00:00:00.000Z",
  warnings: ["rust parser unavailable: test; .rs files were skipped"],
  files: [
    { path: "src/b.ts", language: "ts", hash: "2", lines: 2, imports: [] },
    { path: "src/a.ts", language: "ts", hash: "1", lines: 1, imports: [] },
  ],
  symbols: [
    { id: "src/b.ts#b@1", name: "b", kind: "function", path: "src/b.ts", startLine: 1, endLine: 1, exported: true },
    { id: "src/a.ts#a@1", name: "a", kind: "function", path: "src/a.ts", startLine: 1, endLine: 1, exported: true },
  ],
  edges: [
    { from: "src/b.ts#file", to: "src/a.ts#a@1", kind: "imports" },
    { from: "src/a.ts#file", to: "src/b.ts#file", kind: "imports" },
  ],
};

t.section("canonical order");
{
  const sorted = sortIndex(index);
  t.expect("files sort by path", sorted.files.map((file) => file.path), ["src/a.ts", "src/b.ts"]);
  t.expect("symbols sort by path then line", sorted.symbols.map((symbol) => symbol.id), ["src/a.ts#a@1", "src/b.ts#b@1"]);
  t.expect("edges sort by from then to", sorted.edges.map((edge) => edge.from), ["src/a.ts#file", "src/b.ts#file"]);
}

t.section("code-unit order");
{
  const mixed = sortIndex({
    ...index,
    files: [
      { path: "src/ä.ts", language: "ts", hash: "3", lines: 1, imports: [] },
      { path: "src/z.ts", language: "ts", hash: "4", lines: 1, imports: [] },
    ],
  });
  t.expect("z sorts before ä by code unit, not by locale", mixed.files.map((file) => file.path), ["src/z.ts", "src/ä.ts"]);
}

t.section("round trip");
{
  const path = join(dir, "index.json");
  await saveIndex(index, path);
  const loaded = await loadIndex(path);
  t.expect("the index comes back", loaded, sortIndex(index));
  t.expect("warnings survive the round trip", loaded.warnings, index.warnings);
  const text = readFileSync(path, "utf8");
  t.expect("no absolute root is written", text.includes(dir), false);
  t.expect("the file ends with a newline", text.endsWith("\n"), true);
}

t.section("a schema the build does not know");
{
  let missing = "";
  try {
    await loadIndex(join(dir, "missing.json"));
  } catch (error) {
    missing = String(error);
  }
  t.expect("a missing file is an error", missing.includes("not found"), true);
  const old = join(dir, "old.json");
  writeFileSync(old, JSON.stringify({ ...index, schemaVersion: 1 }));
  let schema = "";
  try {
    await loadIndex(old);
  } catch (error) {
    schema = String(error);
  }
  t.expect("a schema-1 index is refused", schema.includes("schema 1"), true);
}

rmSync(dir, { recursive: true, force: true });
t.finish();
