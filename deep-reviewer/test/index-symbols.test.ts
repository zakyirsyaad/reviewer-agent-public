import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCompiler, parseSourceFile } from "../src/index/symbols.js";
import { ToolRefused } from "../src/tools/guard.js";
import { suite } from "./harness.js";

const t = suite("index-symbols", 7);
const tree = mkdtempSync(join(tmpdir(), "index-symbols-"));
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
put(
  "src/a.ts",
  [
    "export function rewindSession(): void {}",
    "export class Store {",
    "  save(): void {}",
    "}",
    "export const LIMIT = 1;",
    "export interface Options { x: number }",
    "export type Id = string;",
    "export enum Mode { A, B }",
    "",
  ].join("\n"),
);
put("src/b.ts", 'import { rewindSession } from "./a";\nimport { p } from "pkg";\nrewindSession();\n');
put("src/index.ts", 'export * from "./a";\n');
put("node_modules/pkg/index.d.ts", "export const p: number;\n");

const compiler = createCompiler(tree, ["src/a.ts", "src/b.ts", "src/index.ts"]);

t.section("symbols");
{
  t.expect("the compiler is created", compiler !== null, true);
  const parsed = parseSourceFile(tree, "src/a.ts", compiler);
  t.expect("function and class are symbols", parsed.symbols.filter((s) => s.kind === "function" || s.kind === "class").length >= 2, true);
  t.expect("methods are symbols", parsed.symbols.some((s) => s.kind === "method"), true);
  t.expect("types and interfaces are symbols", parsed.symbols.some((s) => s.kind === "type") && parsed.symbols.some((s) => s.kind === "interface"), true);
  t.expect("the exported function is marked", parsed.symbols.find((s) => s.name === "rewindSession")?.exported, true);
}

t.section("imports");
{
  const b = parseSourceFile(tree, "src/b.ts", compiler);
  t.expect("a relative import resolves", b.file.imports.find((i) => i.specifier === "./a")?.resolved, "src/a.ts");
  t.expect("a package import does not resolve into node_modules", b.file.imports.find((i) => i.specifier === "pkg")?.resolved, null);
}

t.section("determinism");
{
  t.expect("the same commit parses identically", parseSourceFile(tree, "src/a.ts", compiler), parseSourceFile(tree, "src/a.ts", compiler));
}

t.section("re-exports");
{
  const barrel = parseSourceFile(tree, "src/index.ts", compiler);
  t.expect("a re-export is an import edge", barrel.file.imports.find((item) => item.specifier === "./a")?.resolved, "src/a.ts");
}

t.section("a symlinked tsconfig");
{
  const outside = mkdtempSync(join(tmpdir(), "index-symbols-config-"));
  const safe = mkdtempSync(join(tmpdir(), "index-symbols-tree-"));
  writeFileSync(join(outside, "config.json"), JSON.stringify({ compilerOptions: { target: "ES2022" } }));
  mkdirSync(join(safe, "src"), { recursive: true });
  writeFileSync(join(safe, "src/a.ts"), "export const a = 1;\n");
  symlinkSync(join(outside, "config.json"), join(safe, "tsconfig.json"));
  t.expect("a symlinked tsconfig is not followed", createCompiler(safe, ["src/a.ts"]), null);
  rmSync(outside, { recursive: true, force: true });
  rmSync(safe, { recursive: true, force: true });
}

t.section("a directory symlink");
{
  const outside = mkdtempSync(join(tmpdir(), "index-symbols-outside-"));
  const linked = mkdtempSync(join(tmpdir(), "index-symbols-linked-"));
  writeFileSync(join(outside, "helpers.ts"), "export const leaked = 1;\n");
  writeFileSync(
    join(linked, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" },
      include: ["src"],
    }),
  );
  mkdirSync(join(linked, "src"), { recursive: true });
  symlinkSync(outside, join(linked, "src", "vendor"), "dir");
  writeFileSync(join(linked, "src/a.ts"), 'import { leaked } from "./vendor/helpers";\nexport const value = leaked;\n');
  const parsed = parseSourceFile(linked, "src/a.ts", null);
  t.expect("an import through a directory symlink does not resolve", parsed.file.imports.find((item) => item.specifier === "./vendor/helpers")?.resolved, null);
  const outsideCompiler = createCompiler(linked, ["src/a.ts"]);
  t.expect("the host does not read through a directory symlink", outsideCompiler?.program.getSourceFile(join(realpathSync(linked), "src/vendor/helpers.ts")), undefined);
  let refused = false;
  try {
    parseSourceFile(linked, "src/vendor/helpers.ts", null);
  } catch (error) {
    refused = error instanceof ToolRefused;
  }
  t.expect("a source through a symlink is refused by the guard", refused, true);
  rmSync(outside, { recursive: true, force: true });
  rmSync(linked, { recursive: true, force: true });
}

t.section("a file above the size cap");
{
  const big = mkdtempSync(join(tmpdir(), "index-symbols-big-"));
  mkdirSync(join(big, "src"), { recursive: true });
  writeFileSync(
    join(big, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" },
      include: ["src"],
    }),
  );
  writeFileSync(join(big, "src/big.ts"), `export const big = "${"x".repeat(2_100_000)}";\n`);
  writeFileSync(join(big, "src/a.ts"), 'import { big } from "./big";\nexport const size = big.length;\n');
  const oversized = createCompiler(big, ["src/a.ts"]);
  t.expect("the compiler host does not read an oversized file", oversized?.program.getSourceFile(join(realpathSync(big), "src/big.ts")), undefined);
  rmSync(big, { recursive: true, force: true });
}

rmSync(tree, { recursive: true, force: true });
t.finish();
