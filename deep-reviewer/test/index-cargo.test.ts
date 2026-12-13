import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crateScopeFor, readCrateRoots, resolveRustUse } from "../src/index/cargo.js";
import { suite } from "./harness.js";

const t = suite("index-cargo", 5);
const tree = mkdtempSync(join(tmpdir(), "index-cargo-"));
const put = (path: string, body: string): void => {
  mkdirSync(join(tree, path, ".."), { recursive: true });
  writeFileSync(join(tree, path), body);
};

put("src-tauri/Cargo.toml", [
  "[package]",
  'name = "example-app"',
  'version = "0.1.0"',
  "",
  "[lib]",
  'name = "example-app_lib"',
  'path = "src/lib.rs"',
  "",
].join("\n"));
put("src-tauri/src/lib.rs", "pub mod files;\npub mod installer;\n");
put("src-tauri/src/files.rs", "pub fn read() {}\n");
put("src-tauri/src/installer.rs", "pub fn install() {}\n");
put("src-tauri/src/nested/mod.rs", "pub fn deep() {}\n");
put("src-tauri/tests/installer_state_test.rs", "use example-app_lib::installer::install;\n");

t.section("crate roots");
{
  const roots = readCrateRoots(tree);
  t.expect("the package and lib names share the root", [roots.get("example-app"), roots.get("example-app_lib")], ["src-tauri/src", "src-tauri/src"]);
}

t.section("use resolution");
{
  const roots = readCrateRoots(tree);
  const from = "src-tauri/tests/installer_state_test.rs";
  t.expect("the declared lib name resolves", resolveRustUse(tree, from, roots, "example-app_lib::installer::install"), "src-tauri/src/installer.rs");
  t.expect("a crate path resolves", resolveRustUse(tree, "src-tauri/src/lib.rs", roots, "crate::files::read"), "src-tauri/src/files.rs");
  t.expect("super resolves one level up", resolveRustUse(tree, "src-tauri/src/files.rs", roots, "super::installer::install"), "src-tauri/src/installer.rs");
  t.expect("a module mod.rs resolves", resolveRustUse(tree, "src-tauri/src/lib.rs", roots, "crate::nested::deep"), "src-tauri/src/nested/mod.rs");
  t.expect("an external crate is unresolved", resolveRustUse(tree, from, roots, "serde::Serialize"), null);
  t.expect("a missing module is unresolved", resolveRustUse(tree, from, roots, "crate::missing::thing"), null);
}

t.section("a symlinked module");
{
  const outside = mkdtempSync(join(tmpdir(), "index-cargo-outside-"));
  writeFileSync(join(outside, "helpers.rs"), "pub fn leak() {}\n");
  symlinkSync(outside, join(tree, "src-tauri", "src", "vendor"), "dir");
  const roots = readCrateRoots(tree);
  t.expect("a use through a directory symlink is unresolved", resolveRustUse(tree, "src-tauri/src/lib.rs", roots, "crate::vendor::helpers::leak"), null);
  rmSync(outside, { recursive: true, force: true });
}

t.section("crate scope");
{
  const roots = readCrateRoots(tree);
  t.expect("a crate source and its tests share a scope", [crateScopeFor("src-tauri/src/files.rs", roots), crateScopeFor("src-tauri/tests/x.rs", roots)], ["src-tauri", "src-tauri"]);
  t.expect("a file outside every crate has no scope", crateScopeFor("src/a.rs", roots), "");
}

t.section("a huge manifest");
{
  put("huge/Cargo.toml", `[package]\nname = "huge"\n${"#".repeat(2_000_001)}\n`);
  put("huge/src/lib.rs", "pub fn huge() {}\n");
  const roots = readCrateRoots(tree);
  t.expect("a manifest over 2 MB is ignored", roots.has("huge"), false);
}

rmSync(tree, { recursive: true, force: true });
t.finish();
