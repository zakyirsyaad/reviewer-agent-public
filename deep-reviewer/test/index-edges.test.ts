import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCrateRoots } from "../src/index/cargo.js";
import { buildEdges } from "../src/index/edges.js";
import { loadRustParser, parseRustFile } from "../src/index/rust.js";
import { createCompiler, parseSourceFile } from "../src/index/symbols.js";
import { suite } from "./harness.js";

const t = suite("index-edges", 4);
const tree = mkdtempSync(join(tmpdir(), "index-edges-"));
const put = (path: string, body: string): void => {
  mkdirSync(join(tree, path, ".."), { recursive: true });
  writeFileSync(join(tree, path), body);
};

put(
  "tsconfig.json",
  JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
    include: ["src"],
  }),
);
put("src/a.ts", "export function rewindSession(): void {}\n");
put("src/b.ts", 'import { rewindSession } from "./a";\nimport { p } from "pkg";\nrewindSession();\n');
put("src/a.test.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');
put("src/store.ts", "export class Store {\n  save(): void {\n    helper();\n  }\n}\nexport function helper(): void {}\n");
put("src/pair.ts", "export const a = 1, b = 2;\n");
put("src/use-pair.ts", 'import { b } from "./pair";\nexport const value = b;\n');
put("Cargo.toml", '[package]\nname = "fixture"\n');
put("src/lib.rs", "pub mod a;\npub mod b;\npub mod c;\n");
put("src/a.rs", "pub fn target() {}\n");
put("src/b.rs", 'use crate::a::target;\npub fn caller() { target(); only_other(); }\n');
put("src/c.rs", "pub fn same() {}\npub fn other() { same(); }\npub fn same() {}\n");
put("src/a_test.rs", 'use crate::a::target;\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() { super::target(); }\n}\n');
put("other/Cargo.toml", '[package]\nname = "other"\n');
put("other/src/lib.rs", "pub fn only_other() {}\n");
put("src/web/helper.ts", "export function target(): void {}\n");
put("node_modules/pkg/index.d.ts", "export const p: number;\n");

const compiler = createCompiler(tree, ["src/a.ts", "src/b.ts", "src/a.test.ts", "src/store.ts", "src/pair.ts", "src/use-pair.ts"]);

t.section("edges");
{
  const parsedA = parseSourceFile(tree, "src/a.ts", compiler);
  const parsedB = parseSourceFile(tree, "src/b.ts", compiler);
  const parsedTest = parseSourceFile(tree, "src/a.test.ts", compiler);
  const target = parsedA.symbols.find((s) => s.name === "rewindSession");
  if (!target) throw new Error("missing symbol");
  const edges = buildEdges(compiler, [parsedA, parsedB, parsedTest]);
  t.expect("a call points at the callee", edges.some((e) => e.from === "src/b.ts#file" && e.to === target.id && e.kind === "calls"), true);
  t.expect("an import edge joins the files", edges.some((e) => e.from === "src/b.ts#file" && e.to === "src/a.ts#file" && e.kind === "imports"), true);
  t.expect("a test file tests the module it imports", edges.some((e) => e.from === "src/a.test.ts#file" && e.to === "src/a.ts#file" && e.kind === "tests"), true);
  t.expect("a package import makes no edge", edges.some((e) => e.to.includes("node_modules")), false);
  t.expect("edges are unique", new Set(edges.map((e) => JSON.stringify(e))).size, edges.length);
}

t.section("nested and same-line symbols");
{
  const parsedStore = parseSourceFile(tree, "src/store.ts", compiler);
  const parsedPair = parseSourceFile(tree, "src/pair.ts", compiler);
  const parsedUse = parseSourceFile(tree, "src/use-pair.ts", compiler);
  const edges = buildEdges(compiler, [parsedStore, parsedPair, parsedUse]);
  t.expect("a call inside a method belongs to the method", edges.some((e) => e.kind === "calls" && e.from.startsWith("src/store.ts#save@")), true);
  t.expect("a same-line declaration targets its own name", edges.some((e) => e.to === "src/pair.ts#b@1"), true);
  t.expect("and not the first symbol on that line", edges.some((e) => e.to === "src/pair.ts#a@1"), false);
}

t.section("without a compiler");
{
  const parsedA = parseSourceFile(tree, "src/a.ts", null);
  const parsedB = parseSourceFile(tree, "src/b.ts", null);
  const edges = buildEdges(null, [parsedA, parsedB]);
  t.expect("imports still make edges", edges.some((e) => e.kind === "imports"), true);
  t.expect("calls are not invented", edges.some((e) => e.kind === "calls"), false);
}

t.section("rust edges");
{
  const parser = loadRustParser();
  if (!parser) throw new Error("rust parser unavailable");
  const roots = readCrateRoots(tree);
  const parsed = ["src/lib.rs", "src/a.rs", "src/b.rs", "src/c.rs", "src/a_test.rs", "other/src/lib.rs"].map((path) => parseRustFile(tree, path, roots, parser)).concat([parseSourceFile(tree, "src/web/helper.ts", null)]);
  const edges = buildEdges(null, parsed, roots);
  t.expect("a unique call becomes an edge", edges.some((e) => e.from === "src/b.rs#caller@2" && e.to === "src/a.rs#target@1" && e.kind === "calls"), true);
  t.expect("an ambiguous call makes no edge", edges.some((e) => e.from.startsWith("src/c.rs#") && e.kind === "calls"), false);
  t.expect("a rust test file tests what it imports", edges.some((e) => e.from === "src/a_test.rs#file" && e.to === "src/a.rs#file" && e.kind === "tests"), true);
  t.expect("a call does not cross crates", edges.some((e) => e.to === "other/src/lib.rs#only_other@1"), false);
  t.expect("a TypeScript symbol with the same name is not a target", edges.some((e) => e.to === "src/web/helper.ts#target@1"), false);
}

rmSync(tree, { recursive: true, force: true });
t.finish();
