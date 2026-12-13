import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCrateRoots } from "../src/index/cargo.js";
import { loadRustParser, parseRustFile, rustLoadFailure } from "../src/index/rust.js";
import { suite } from "./harness.js";

const t = suite("index-rust", 5);
const tree = mkdtempSync(join(tmpdir(), "index-rust-"));
const put = (path: string, body: string): void => {
  mkdirSync(join(tree, path, ".."), { recursive: true });
  writeFileSync(join(tree, path), body);
};

put("Cargo.toml", '[package]\nname = "fixture"\n\n[lib]\nname = "fixture_core"\n');
put("src/lib.rs", "pub mod files;\npub mod store;\n");
put("src/files.rs", [
  "pub struct Store { items: Vec<u32> }",
  "pub trait Save { fn save(&mut self); }",
  "impl Save for Store {",
  "    fn save(&mut self) { helper(); }",
  "}",
  "pub fn helper() {}",
  "",
].join("\n"));
put("src/store.rs", [
  "use crate::files::helper;",
  "use fixture_core::files::Store;",
  "use serde::Serialize;",
  "pub fn run() { helper(); }",
  "#[cfg(test)]",
  "mod tests {",
  "    #[test]",
  "    fn works() { super::run(); }",
  "}",
  "",
].join("\n"));

const roots = readCrateRoots(tree);
const parser = loadRustParser();

t.section("symbols");
{
  if (!parser) throw new Error("rust parser unavailable");
  const parsed = parseRustFile(tree, "src/files.rs", roots, parser);
  t.expect("struct, trait, method and function are symbols", [...new Set(parsed.symbols.map((s) => s.kind))].sort(), ["function", "method", "struct", "trait"]);
  t.expect("pub is exported", parsed.symbols.find((s) => s.name === "helper")?.exported, true);
}

t.section("imports and calls");
{
  if (!parser) throw new Error("rust parser unavailable");
  const parsed = parseRustFile(tree, "src/store.rs", roots, parser);
  const resolved = parsed.file.imports.map((i) => [i.specifier, i.resolved]);
  t.expect("a crate import resolves", resolved, [
    ["crate::files::helper", "src/files.rs"],
    ["fixture_core::files::Store", "src/files.rs"],
    ["serde::Serialize", null],
  ]);
  t.expect("a call records its enclosing symbol and name", parsed.rust?.calls.filter((call) => call.name === "helper"), [{ name: "helper", from: "src/store.rs#run@4" }]);
  t.expect("cfg(test) marks the file", parsed.rust?.test, true);
}

t.section("test files are parsed, not text-matched");
{
  put("src/mentioned.rs", '// #[cfg(test)] appears in docs\npub const MARKER: &str = "#[cfg(test)]";\npub fn plain() {}\n');
  put("src/helper_test.rs", "pub fn help() {}\n");
  put("tests/integration.rs", "pub fn check() {}\n");
  const parse = (path: string) => parseRustFile(tree, path, roots, parser as NonNullable<typeof parser>);
  t.expect("a comment or string mention is not a test", parse("src/mentioned.rs").rust?.test, false);
  t.expect("a _test.rs file is a test", parse("src/helper_test.rs").rust?.test, true);
  t.expect("a file under tests/ is a test", parse("tests/integration.rs").rust?.test, true);
}

t.section("a missing parser");
{
  const saved = process.env.DEEP_REVIEWER_RUST;
  process.env.DEEP_REVIEWER_RUST = "off";
  const fresh = loadRustParser();
  t.expect("the loader returns null", fresh, null);
  if (saved === undefined) delete process.env.DEEP_REVIEWER_RUST;
  else process.env.DEEP_REVIEWER_RUST = saved;
  t.expect(
    "the same commit parses identically",
    parseRustFile(tree, "src/store.rs", roots, parser as NonNullable<typeof parser>),
    parseRustFile(tree, "src/store.rs", roots, parser as NonNullable<typeof parser>),
  );
}

t.section("a failing loader");
{
  const result = loadRustParser(() => {
    throw new Error("no native build");
  });
  t.expect("a load failure returns null", result, null);
  t.expect("the failure reason is kept", rustLoadFailure().includes("no native build"), true);
  t.expect("the injected failure does not poison the cache", loadRustParser(), parser);
}

rmSync(tree, { recursive: true, force: true });
t.finish();
