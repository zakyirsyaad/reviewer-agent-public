import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContext, sliceContext } from "../src/index/context.js";
import type { RepoIndex } from "../src/index/types.js";
import { suite } from "./harness.js";

const t = suite("index-context", 14);
const tree = mkdtempSync(join(tmpdir(), "index-context-"));
const put = (path: string, body: string): void => {
  mkdirSync(join(tree, path, ".."), { recursive: true });
  writeFileSync(join(tree, path), body);
};
const rankOf = (ordered: string[], path: string): number => {
  const index = ordered.indexOf(path);
  t.expect(`${path} is a candidate`, index >= 0, true);
  return index;
};

put("src/a.ts", "export function rewindSession(): number { return 1; }\n");
put("src/b.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');
put("src/a.test.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');
put("src/z.ts", "export const z = 1;\n");
put("src/ä.ts", "export const ae = 1;\n");
put(".env", "SECRET=1\n");

const index: RepoIndex = {
  schemaVersion: 2,
  warnings: [],
  repo: "test/repo",
  commit: "abc",
  generatedAt: "2026-12-11T00:00:00.000Z",
  files: [
    { path: "src/a.ts", language: "ts", hash: "a", lines: 1, imports: [] },
    { path: "src/b.ts", language: "ts", hash: "b", lines: 2, imports: [{ specifier: "./a", resolved: "src/a.ts" }] },
    { path: "src/a.test.ts", language: "ts", hash: "t", lines: 2, imports: [{ specifier: "./a", resolved: "src/a.ts" }] },
    { path: ".env", language: "ts", hash: "e", lines: 1, imports: [] },
  ],
  symbols: [
    { id: "src/a.ts#rewindSession@1", name: "rewindSession", kind: "function", path: "src/a.ts", startLine: 1, endLine: 1, exported: true },
  ],
  edges: [
    { from: "src/b.ts#file", to: "src/a.ts#rewindSession@1", kind: "calls" },
    { from: "src/a.test.ts#file", to: "src/a.ts#rewindSession@1", kind: "calls" },
    { from: "src/a.test.ts#file", to: "src/a.ts#file", kind: "tests" },
    { from: "src/b.ts#file", to: "src/a.ts#file", kind: "imports" },
    { from: "src/b.ts#file", to: ".env#file", kind: "imports" },
  ],
};

const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-export function rewindSession(): void {}",
  "+export function rewindSession(): number { return 1; }",
  "",
].join("\n");

t.section("context from a diff");
{
  const bundle = await buildContext(index, diff, tree, { maxFiles: 10, maxChars: 20_000 });
  const paths = bundle.items.map((item) => item.path);
  t.expect("the caller is in context", paths.includes("src/b.ts"), true);
  t.expect("the test is in context", paths.includes("src/a.test.ts"), true);
  t.expect("one item per file", new Set(paths).size, paths.length);
  t.expect("each item has numbered text", bundle.items.every((item) => item.text.includes("|")), true);
  t.expect("each item names its reason", bundle.items.every((item) => item.reason.length > 0), true);
  t.expect("a denied path is never returned", paths.includes(".env"), false);
}

t.section("budgets");
{
  const one = await buildContext(index, diff, tree, { maxFiles: 1 });
  t.expect("maxFiles is respected", one.items.length, 1);
  const small = await buildContext(index, diff, tree, { maxChars: 40 });
  t.expect("a small budget truncates", small.truncated, true);
}

t.section("a hub seed does not flood the bundle");
{
  const deps = Array.from({ length: 50 }, (_, index) => `dep${index}`);
  for (const name of ["seedA", "seedB", "mid2", "target", ...deps]) put(`src/${name}.ts`, `export const ${name} = 1;\n`);
  const floodIndex: RepoIndex = {
    ...index,
    files: ["seedA", "seedB", "mid2", "target", ...deps].map((name) => ({
      path: `src/${name}.ts`,
      language: "ts" as const,
      hash: name,
      lines: 1,
      imports: [],
    })),
    symbols: [],
    edges: [
      ...deps.map((name) => ({ from: "src/seedA.ts#file", to: `src/${name}.ts#file`, kind: "imports" as const })),
      { from: "src/seedB.ts#file", to: "src/mid2.ts#file", kind: "imports" },
      { from: "src/mid2.ts#file", to: "src/target.ts#file", kind: "imports" },
    ],
  };
  const floodDiff = [
    "diff --git a/src/seedA.ts b/src/seedA.ts",
    "--- a/src/seedA.ts",
    "+++ b/src/seedA.ts",
    "@@ -1 +1 @@",
    "-export const seedA = 1;",
    "+export const seedA = 2;",
    "diff --git a/src/seedB.ts b/src/seedB.ts",
    "--- a/src/seedB.ts",
    "+++ b/src/seedB.ts",
    "@@ -1 +1 @@",
    "-export const seedB = 1;",
    "+export const seedB = 2;",
    "",
  ].join("\n");
  const bundle = await buildContext(floodIndex, floodDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  const ordered = bundle.ordered ?? [];
  t.expect("a two-hop file beats the fifty dependencies of a hub seed", ordered.indexOf("src/target.ts") < ordered.indexOf("src/dep0.ts"), true);
}

t.section("two-hop references beat a direct import");
{
  for (const name of ["seedV", "midV", "targetV", "depV", "refD"]) put(`src/${name}.ts`, `export const ${name} = 1;\n`);
  const chain: RepoIndex = {
    ...index,
    files: ["seedV", "midV", "targetV", "depV", "refD"].map((name) => ({ path: `src/${name}.ts`, language: "ts" as const, hash: name, lines: 1, imports: [] })),
    symbols: [],
    edges: [
      { from: "src/seedV.ts#file", to: "src/midV.ts#file", kind: "references" },
      { from: "src/midV.ts#file", to: "src/targetV.ts#file", kind: "references" },
      { from: "src/seedV.ts#file", to: "src/refD.ts#file", kind: "references" },
      { from: "src/seedV.ts#file", to: "src/depV.ts#file", kind: "imports" },
    ],
  };
  const chainDiff = [
    "diff --git a/src/seedV.ts b/src/seedV.ts", "--- a/src/seedV.ts", "+++ b/src/seedV.ts",
    "@@ -1 +1 @@", "-export const seedV = 1;", "+export const seedV = 2;", "",
  ].join("\n");
  const bundle = await buildContext(chain, chainDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  const ordered = bundle.ordered ?? [];
  t.expect("references > references beats a direct import", rankOf(ordered, "src/targetV.ts") < rankOf(ordered, "src/depV.ts"), true);
  t.expect("a direct reference beats a direct import", rankOf(ordered, "src/refD.ts") < rankOf(ordered, "src/depV.ts"), true);
}

t.section("repeated symbol edges and a hub seed");
{
  const names = ["seedH", "aRef", "zRef", "eRef", "fRef", "midH", "targetH"];
  for (const name of names) put(`src/${name}.ts`, `export const ${name} = 1;\n`);
  const extra = Array.from({ length: 50 }, (_, i) => `hubD${i}`);
  for (const name of extra) put(`src/${name}.ts`, `export const ${name} = 1;\n`);
  const repeated: RepoIndex = {
    ...index,
    files: [...names, ...extra].map((name) => ({ path: `src/${name}.ts`, language: "ts" as const, hash: name, lines: 1, imports: [] })),
    symbols: [],
    edges: [
      { from: "src/aRef.ts#file", to: "src/seedH.ts#file", kind: "references" },
      ...Array.from({ length: 5 }, () => ({ from: "src/zRef.ts#file", to: "src/seedH.ts#file", kind: "references" as const })),
      ...Array.from({ length: 8 }, () => ({ from: "src/eRef.ts#file", to: "src/seedH.ts#file", kind: "references" as const })),
      ...Array.from({ length: 20 }, () => ({ from: "src/fRef.ts#file", to: "src/seedH.ts#file", kind: "references" as const })),
      { from: "src/seedH.ts#file", to: "src/midH.ts#file", kind: "imports" },
      { from: "src/midH.ts#file", to: "src/targetH.ts#file", kind: "imports" },
      ...extra.map((name) => ({ from: "src/seedH.ts#file", to: `src/${name}.ts#file`, kind: "imports" as const })),
    ],
  };
  const repeatedDiff = [
    "diff --git a/src/seedH.ts b/src/seedH.ts", "--- a/src/seedH.ts", "+++ b/src/seedH.ts",
    "@@ -1 +1 @@", "-export const seedH = 1;", "+export const seedH = 2;", "",
  ].join("\n");
  const bundle = await buildContext(repeated, repeatedDiff, tree, { maxFiles: 60, maxChars: 200_000 });
  const ordered = bundle.ordered ?? [];
  t.expect("five references beat one where the path order opposes it", rankOf(ordered, "src/zRef.ts") < rankOf(ordered, "src/aRef.ts"), true);
  const floorA = bundle.items.find((item) => item.path === "src/eRef.ts")?.rank;
  const floorB = bundle.items.find((item) => item.path === "src/fRef.ts")?.rank;
  t.expect("the discount stops at 50%", floorA === 0.05 && floorB === 0.05, true);
  const midRef = bundle.items.find((item) => item.path === "src/zRef.ts")?.rank ?? 0;
  t.expect("five references discount to 0.06", Math.abs(midRef - 0.06) < 1e-9, true);
  const target = bundle.items.find((item) => item.path === "src/targetH.ts");
  t.expect("a hub intermediate's penalty is charged once on its hop", (target?.rank ?? 0) > 1.25 && (target?.rank ?? 0) < 1.35, true);
}

t.section("cycles stay at two hops");
{
  const names = ["seedS", "cycA", "cycB", "cycC"];
  for (const name of names) put(`src/${name}.ts`, `export const ${name} = 1;\n`);
  const cycle: RepoIndex = {
    ...index,
    files: names.map((name) => ({ path: `src/${name}.ts`, language: "ts" as const, hash: name, lines: 1, imports: [] })),
    symbols: [],
    edges: [
      { from: "src/seedS.ts#file", to: "src/cycA.ts#file", kind: "references" },
      { from: "src/cycA.ts#file", to: "src/cycB.ts#file", kind: "references" },
      { from: "src/cycB.ts#file", to: "src/cycA.ts#file", kind: "references" },
      { from: "src/cycB.ts#file", to: "src/cycC.ts#file", kind: "references" },
    ],
  };
  const cycleDiff = [
    "diff --git a/src/seedS.ts b/src/seedS.ts", "--- a/src/seedS.ts", "+++ b/src/seedS.ts",
    "@@ -1 +1 @@", "-export const seedS = 1;", "+export const seedS = 2;", "",
  ].join("\n");
  const bundle = await buildContext(cycle, cycleDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  const ordered = bundle.ordered ?? [];
  t.expect("a cycle is a candidate", rankOf(ordered, "src/cycB.ts") >= 0, true);
  t.expect("a third hop is not reached", ordered.includes("src/cycC.ts"), false);
}

t.section("the test cap");
{
  const capNames = ["seed", "t1.test", "t2.test", "t3.test", "t4.test"];
  for (const name of capNames) put(`src/cap-${name}.ts`, `export const ${name.replaceAll(".", "_")} = 1;\n`);
  const capDiff = [
    "diff --git a/src/cap-seed.ts b/src/cap-seed.ts",
    "--- a/src/cap-seed.ts",
    "+++ b/src/cap-seed.ts",
    "@@ -1 +1 @@",
    "-export const seed = 1;",
    "+export const seed = 2;",
    "",
  ].join("\n");
  const capIndex: RepoIndex = {
    ...index,
    files: capNames.map((name) => ({ path: `src/cap-${name}.ts`, language: "ts" as const, hash: name, lines: 1, imports: [] })),
    symbols: [],
    edges: ["t1.test", "t2.test", "t3.test", "t4.test"].map((name) => ({
      from: `src/cap-${name}.ts#file`,
      to: "src/cap-seed.ts#file",
      kind: "tests" as const,
    })),
  };
  const bundle = await buildContext(capIndex, capDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  const tests = bundle.items.filter((item) => /src\/cap-t\d\.test\.ts$/.test(item.path));
  t.expect("at most two test files enter", tests.length, 2);
  t.expect("the cap truncates", bundle.truncated, true);
  t.expect("the excluded tests stay in the order", (bundle.ordered ?? []).filter((path) => /src\/cap-t\d\.test\.ts$/.test(path)).length, 4);
}

t.section("an oversized candidate is skipped");
{
  const big = Array.from({ length: 2000 }, (_, index) => `const filler${index} = ${index};`);
  put("src/oversized.ts", `${big.join("\n")}\n`);
  put("src/small.ts", "export const small = 1;\n");
  const oversizeIndex: RepoIndex = {
    ...index,
    files: [
      ...index.files,
      { path: "src/oversized.ts", language: "ts", hash: "o", lines: 2000, imports: [] },
      { path: "src/small.ts", language: "ts", hash: "s", lines: 1, imports: [] },
    ],
    edges: [
      ...index.edges,
      { from: "src/oversized.ts#file", to: "src/a.ts#rewindSession@1", kind: "calls" },
      { from: "src/a.ts#file", to: "src/small.ts#file", kind: "imports" },
    ],
  };
  const bundle = await buildContext(oversizeIndex, diff, tree, { maxFiles: 10, maxChars: 1200 });
  const paths = bundle.items.map((item) => item.path);
  t.expect("the oversized file is skipped", paths.includes("src/oversized.ts"), false);
  t.expect("a later small file still enters", paths.includes("src/small.ts"), true);
  t.expect("the skip truncates", bundle.truncated, true);
  t.expect("the text stays within the budget", bundle.chars <= 1200, true);
}

t.section("slicing");
{
  const bundle = await buildContext(index, diff, tree, { maxFiles: 10, maxChars: 20_000 });
  const sliced = sliceContext(bundle, ["src/b.ts"]);
  t.expect("a slice keeps only matching items", sliced.items.map((item) => item.path), ["src/b.ts"]);
  t.expect("a slice keeps the commit", sliced.commit, bundle.commit);
}

t.section("an order independent of locale");
{
  const mixed: RepoIndex = {
    ...index,
    files: [
      ...index.files,
      { path: "src/z.ts", language: "ts", hash: "z", lines: 1, imports: [] },
      { path: "src/ä.ts", language: "ts", hash: "ae", lines: 1, imports: [] },
    ],
    edges: [
      ...index.edges,
      { from: "src/a.ts#file", to: "src/z.ts#file", kind: "imports" },
      { from: "src/a.ts#file", to: "src/ä.ts#file", kind: "imports" },
    ],
  };
  const bundle = await buildContext(mixed, diff, tree, { maxFiles: 10, maxChars: 20_000 });
  const paths = bundle.items.map((item) => item.path);
  t.expect(
    "equal ranks break ties by code unit",
    paths.includes("src/ä.ts") && paths.indexOf("src/z.ts") < paths.indexOf("src/ä.ts"),
    true,
  );
}

t.section("a deletion-only hunk seeds the removed symbol");
{
  put("src/helper.ts", "export const helper = 1;\n");
  const deletion: RepoIndex = {
    ...index,
    files: [...index.files, { path: "src/helper.ts", language: "ts", hash: "h", lines: 1, imports: [] }],
    symbols: [
      ...index.symbols,
      { id: "src/a.ts#removed@2", name: "removed", kind: "function", path: "src/a.ts", startLine: 2, endLine: 2, exported: false },
    ],
    edges: [...index.edges, { from: "src/a.ts#removed@2", to: "src/helper.ts#file", kind: "calls" }],
  };
  const deletionDiff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2,1 +2,0 @@",
    "-const removed = 1;",
    "",
  ].join("\n");
  const bundle = await buildContext(deletion, deletionDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  t.expect("the removed symbol expands to its callers", bundle.items.some((item) => item.path === "src/helper.ts"), true);
}

t.section("weighted ranking");
{
  put("src/seed.ts", "export const seed = 2;\n");
  for (const name of ["test.test", "caller", "dependency", "hub", "mid", "test2.test", "importer", "inline", "shared"]) {
    put(`src/${name}.ts`, `export const ${name.replaceAll(".", "_")} = 1;\n`);
  }
  const ranked: RepoIndex = {
    schemaVersion: 2,
    repo: "test/repo",
    commit: "abc",
    generatedAt: "2026-12-11T00:00:00.000Z",
    warnings: [],
    files: ["seed", "test.test", "caller", "dependency", "hub", "mid", "test2.test", "importer", "inline", "shared"].map((name) => ({
      path: `src/${name}.ts`,
      language: "ts" as const,
      hash: name,
      lines: 1,
      imports: [],
    })),
    symbols: [],
    edges: [
      { from: "src/test.test.ts#file", to: "src/seed.ts#file", kind: "tests" },
      { from: "src/test.test.ts#file", to: "src/seed.ts#file", kind: "imports" },
      { from: "src/caller.ts#file", to: "src/seed.ts#file", kind: "calls" },
      { from: "src/seed.ts#file", to: "src/dependency.ts#file", kind: "imports" },
      { from: "src/hub.ts#file", to: "src/seed.ts#file", kind: "calls" },
      ...Array.from({ length: 50 }, (_, index) => ({
        from: "src/hub.ts#file",
        to: `src/other${index}.ts#file`,
        kind: "imports" as const,
      })),
      { from: "src/seed.ts#file", to: "src/mid.ts#file", kind: "imports" },
      { from: "src/test2.test.ts#file", to: "src/mid.ts#file", kind: "tests" },
      { from: "src/importer.ts#file", to: "src/seed.ts#file", kind: "imports" },
      { from: "src/inline.ts#file", to: "src/seed.ts#file", kind: "tests" },
      { from: "src/seed.ts#file", to: "src/shared.ts#file", kind: "imports" },
      ...Array.from({ length: 30 }, (_, index) => ({
        from: `src/user${index}.ts#file`,
        to: "src/shared.ts#file",
        kind: "imports" as const,
      })),
    ],
  };
  const seedDiff = [
    "diff --git a/src/seed.ts b/src/seed.ts",
    "--- a/src/seed.ts",
    "+++ b/src/seed.ts",
    "@@ -1 +1 @@",
    "-export const seed = 1;",
    "+export const seed = 2;",
    "",
  ].join("\n");
  const bundle = await buildContext(ranked, seedDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  const ordered = bundle.ordered ?? [];
  const at = (path: string): number => rankOf(ordered, path);
  const reason = (path: string): string => bundle.items.find((item) => item.path === path)?.reason ?? "";
  t.expect("a dependency says who imports it", reason("src/dependency.ts"), "imported by src/seed.ts");
  t.expect("an importer says what it imports", reason("src/importer.ts"), "imports src/seed.ts");
  t.expect("a caller names the seed file", reason("src/caller.ts"), "caller of src/seed.ts");
  t.expect("a test names the seed file", reason("src/test.test.ts"), "test of src/seed.ts");
  t.expect("a caller ranks first", at("src/caller.ts"), 0);
  t.expect("a caller beats a dependency", at("src/caller.ts") < at("src/dependency.ts"), true);
  t.expect("a caller hub still beats an import dependency", at("src/hub.ts") < at("src/dependency.ts"), true);
  t.expect("a hub ranks below a direct importer", at("src/hub.ts") < at("src/importer.ts"), true);
  t.expect("a test ranks below a direct importer", at("src/importer.ts") < at("src/test.test.ts"), true);
  t.expect("an inline test file is not demoted", at("src/caller.ts") < at("src/inline.ts") && at("src/inline.ts") < at("src/test.test.ts"), true);
  t.expect("a two-hop test ranks below a direct test", at("src/test.test.ts") < at("src/test2.test.ts"), true);
  const one = await buildContext(ranked, seedDiff, tree, { maxFiles: 1, maxChars: 20_000 });
  t.expect("ordered lists candidates beyond the cut", (one.ordered ?? []).length > 1, true);
  const again = await buildContext(ranked, seedDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  t.expect("two builds order identically", again.ordered, bundle.ordered);
  t.expect("two builds render identically", again.text, bundle.text);
  const importsOnly: RepoIndex = {
    ...ranked,
    edges: ranked.edges.filter((edge) => !(edge.from === "src/test.test.ts#file" && edge.kind === "tests")),
  };
  const alt = await buildContext(importsOnly, seedDiff, tree, { maxFiles: 10, maxChars: 20_000 });
  const altOrdered = alt.ordered ?? [];
  t.expect("a test reached only by imports is still demoted", altOrdered.indexOf("src/importer.ts") < altOrdered.indexOf("src/test.test.ts"), true);
}

t.section("a deleted file");
{
  const deleted = [
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-export const gone = 1;",
    "",
  ].join("\n");
  const bundle = await buildContext(index, deleted, tree, { maxFiles: 10, maxChars: 20_000 });
  t.expect("the commit survives", bundle.commit, "abc");
  t.expect("the bundle is empty", bundle.items.length, 0);
}

t.section("a symbol range in a large file");
{
  const bigLines = Array.from({ length: 2000 }, (_, index) => {
    const line = index + 1;
    if (line === 100) return "export function bigSymbol(): void {";
    if (line > 100 && line < 110) return `  const value${line} = ${line};`;
    if (line === 110) return "}";
    return `// filler ${line}`;
  });
  writeFileSync(join(tree, "src/big.ts"), `${bigLines.join("\n")}\n`);
  const bigIndex: RepoIndex = {
    ...index,
    files: [...index.files, { path: "src/big.ts", language: "ts", hash: "big", lines: 2000, imports: [] }],
    symbols: [
      ...index.symbols,
      { id: "src/big.ts#bigSymbol@100", name: "bigSymbol", kind: "function", path: "src/big.ts", startLine: 100, endLine: 110, exported: true },
    ],
    edges: [...index.edges, { from: "src/big.ts#bigSymbol@100", to: "src/a.ts#rewindSession@1", kind: "calls" }],
  };
  const bundle = await buildContext(bigIndex, diff, tree, { maxFiles: 10, maxChars: 1000 });
  const big = bundle.items.find((item) => item.path === "src/big.ts");
  t.expect("the symbol range starts at the symbol", big?.startLine, 100);
  t.expect("the symbol range ends at the symbol", big?.endLine, 110);
  t.expect("a range that fits does not truncate", bundle.truncated, false);
  t.expect("the range is rendered with numbers", big?.text.includes("100|"), true);
}

rmSync(tree, { recursive: true, force: true });
t.finish();
