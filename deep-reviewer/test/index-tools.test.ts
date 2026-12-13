import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoIndex } from "../src/index/types.js";
import { createTools } from "../src/tools/tools.js";
import { suite } from "./harness.js";

const t = suite("index-tools", 2);
const root = mkdtempSync(join(tmpdir(), "index-tools-"));
const put = (path: string, body: string): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), body);
};
put("src/a.ts", "export function rewindSession(): void {}\n");
put("src/b.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');

const index: RepoIndex = {
  schemaVersion: 2,
  warnings: [],
  repo: "test/repo",
  commit: "abc",
  generatedAt: "2026-12-11T00:00:00.000Z",
  files: [
    { path: "src/a.ts", language: "ts", hash: "a", lines: 1, imports: [] },
    { path: "src/b.ts", language: "ts", hash: "b", lines: 2, imports: [{ specifier: "./a", resolved: "src/a.ts" }] },
  ],
  symbols: [
    { id: "src/a.ts#rewindSession@1", name: "rewindSession", kind: "function", path: "src/a.ts", startLine: 1, endLine: 1, exported: true },
  ],
  edges: [
    { from: "src/b.ts#file", to: "src/a.ts#rewindSession@1", kind: "calls" },
    { from: "src/b.ts#file", to: ".env#file", kind: "imports" },
  ],
};

t.section("find_references");
{
  const find = createTools(root, { index, commit: "abc" }).find((tool) => tool.name === "find_references");
  if (!find) throw new Error("missing find_references");
  const found = await find.run({ symbol: "rewindSession" });
  t.expect("a caller is returned", found.includes("src/b.ts"), true);
  t.expect("a denied path is never returned", found.includes(".env"), false);
  t.expect("a path and line find the same symbol", (await find.run({ path: "src/a.ts", line: 1 })).includes("src/b.ts"), true);
  t.expect("an unknown symbol has no references", (await find.run({ symbol: "nope" })).startsWith("no references"), true);
}

t.section("a stale index");
{
  const stale = createTools(root, { index, commit: "other" }).find((tool) => tool.name === "find_references");
  if (!stale) throw new Error("missing find_references");
  t.expect("a stale index refuses", (await stale.run({ symbol: "rewindSession" })).startsWith("the repository index is not available"), true);
}

rmSync(root, { recursive: true, force: true });
t.finish();
