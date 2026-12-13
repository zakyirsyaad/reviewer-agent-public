import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, updateIndex } from "../src/index/build.js";
import { suite } from "./harness.js";

const t = suite("index-build", 7);
const repo = mkdtempSync(join(tmpdir(), "index-build-"));
const git = (...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
const status = (): string => git("status", "--porcelain").trim();
const put = (path: string, body: string): void => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), body);
};

git("init");
git("config", "user.email", "index@test");
git("config", "user.name", "index");
put("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true }, include: ["src"] }));
put("src/a.ts", "export function rewindSession(): void {}\n");
put("src/b.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');
put("src/a.test.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');
put("src/keep.ts", "export function keep(): void {}\n");
put("src/é.ts", "export const oldName = 1;\n");
git("add", "-A");
git("commit", "-m", "first");
const firstSha = git("rev-parse", "HEAD").trim();

put("src/a.ts", "export function rewindSession(): number { return 1; }\n");
put("src/é.ts", "export const newName = 2;\n");
unlinkSync(join(repo, "src/b.ts"));
git("add", "-A");
git("commit", "-m", "second");
const secondSha = git("rev-parse", "HEAD").trim();

put("src/c.ts", "export const c = 3;\n");
git("add", "-A");
git("commit", "-m", "third");
const thirdSha = git("rev-parse", "HEAD").trim();

t.section("a full build");
{
  const first = await buildIndex(repo, firstSha, { repo: "test/repo" });
  t.expect("the commit is recorded", first.commit, firstSha);
  t.expect("the repo name is recorded", first.repo, "test/repo");
  t.expect("a clean build has no warnings", first.warnings, []);
  t.expect("the source is indexed", first.files.map((file) => file.path).sort(), ["src/a.test.ts", "src/a.ts", "src/b.ts", "src/keep.ts", "src/é.ts"]);
  t.expect("symbols are indexed", first.symbols.some((symbol) => symbol.name === "rewindSession"), true);
  t.expect("edges are indexed", first.edges.some((edge) => edge.kind === "tests"), true);
  t.expect("the working tree is untouched", status(), "");
  const again = await buildIndex(repo, firstSha, { repo: "test/repo" });
  t.expect("two builds agree except the timestamp", { ...again, generatedAt: first.generatedAt }, first);
}

t.section("an incremental update");
{
  const first = await buildIndex(repo, firstSha, { repo: "test/repo" });
  const updated = await updateIndex(repo, firstSha, secondSha, first, { repo: "test/repo" });
  t.expect("the changed file is still there", updated.files.some((file) => file.path === "src/a.ts"), true);
  t.expect("the deleted file is gone", updated.files.some((file) => file.path === "src/b.ts"), false);
  t.expect("the deleted file has no symbols", updated.symbols.some((symbol) => symbol.path === "src/b.ts"), false);
  t.expect("the renamed symbol is re-parsed", updated.symbols.some((symbol) => symbol.path === "src/é.ts" && symbol.name === "newName"), true);
  t.expect("the old symbol is gone", updated.symbols.some((symbol) => symbol.name === "oldName"), false);
  t.expect("the new commit is recorded", updated.commit, secondSha);
  t.expect("the working tree is untouched", status(), "");
}

t.section("a new file can change an import");
{
  const other = mkdtempSync(join(tmpdir(), "index-build-import-"));
  const gitOther = (...args: string[]): string => execFileSync("git", ["-C", other, ...args], { encoding: "utf8" });
  const putOther = (path: string, body: string): void => {
    mkdirSync(join(other, path, ".."), { recursive: true });
    writeFileSync(join(other, path), body);
  };
  gitOther("init");
  gitOther("config", "user.email", "index@test");
  gitOther("config", "user.name", "index");
  putOther("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true }, include: ["src"] }));
  putOther("src/pkg/index.ts", "export const pkg = 1;\n");
  putOther("src/b.ts", 'import { pkg } from "./pkg";\nexport const b = pkg;\n');
  gitOther("add", "-A");
  gitOther("commit", "-m", "base");
  const base = gitOther("rev-parse", "HEAD").trim();
  putOther("src/pkg.ts", "export const pkg = 2;\n");
  gitOther("add", "-A");
  gitOther("commit", "-m", "head");
  const head = gitOther("rev-parse", "HEAD").trim();
  const baseIndex = await buildIndex(other, base, { repo: "test/import" });
  const headIndex = await updateIndex(other, base, head, baseIndex, { repo: "test/import" });
  const b = headIndex.files.find((file) => file.path === "src/b.ts");
  t.expect("an unchanged file re-resolves its import", b?.imports.find((item) => item.specifier === "./pkg")?.resolved, "src/pkg.ts");
  rmSync(other, { recursive: true, force: true });
}

t.section("an index built at another base");
{
  const first = await buildIndex(repo, firstSha, { repo: "test/repo" });
  const updated = await updateIndex(repo, secondSha, thirdSha, first, { repo: "test/repo" });
  const renamed = updated.symbols.find((symbol) => symbol.path === "src/é.ts");
  t.expect("the base is checked before previous symbols are reused", renamed?.name, "newName");
}

t.section("an index whose hash does not match the head");
{
  const first = await buildIndex(repo, firstSha, { repo: "test/repo" });
  const stale = {
    ...first,
    files: first.files.map((file) => (file.path === "src/keep.ts" ? { ...file, hash: "stale" } : file)),
    symbols: [
      ...first.symbols.filter((symbol) => symbol.path !== "src/keep.ts"),
      { id: "src/keep.ts#staleName@1", name: "staleName", kind: "function" as const, path: "src/keep.ts", startLine: 1, endLine: 1, exported: true },
    ],
  };
  const updated = await updateIndex(repo, firstSha, secondSha, stale, { repo: "test/repo" });
  t.expect("a hash mismatch reparses the file", updated.symbols.some((symbol) => symbol.path === "src/keep.ts" && symbol.name === "keep"), true);
  t.expect("the stale symbol is gone", updated.symbols.some((symbol) => symbol.name === "staleName"), false);
}

t.section("a rust build");
{
  const rustRepo = mkdtempSync(join(tmpdir(), "index-build-rust-"));
  const gitRust = (...args: string[]): string => execFileSync("git", ["-C", rustRepo, ...args], { encoding: "utf8" });
  const putRust = (path: string, body: string): void => {
    mkdirSync(join(rustRepo, path, ".."), { recursive: true });
    writeFileSync(join(rustRepo, path), body);
  };
  gitRust("init");
  gitRust("config", "user.email", "index@test");
  gitRust("config", "user.name", "index");
  putRust("Cargo.toml", '[package]\nname = "fixture"\n');
  putRust("src/lib.rs", "pub mod a;\n");
  putRust("src/a.rs", "pub fn target() {}\n");
  putRust("src/main.ts", "export const x = 1;\n");
  gitRust("add", "-A");
  gitRust("commit", "-m", "base");
  const rustBase = gitRust("rev-parse", "HEAD").trim();
  putRust("src/a.rs", "pub fn target() {}\npub fn second() {}\n");
  gitRust("add", "-A");
  gitRust("commit", "-m", "head");
  const rustHead = gitRust("rev-parse", "HEAD").trim();

  const built = await buildIndex(rustRepo, rustBase, { repo: "test/rust" });
  t.expect("a rust file is indexed", built.files.some((file) => file.path === "src/a.rs" && file.language === "rust"), true);
  t.expect("a rust symbol is indexed", built.symbols.some((symbol) => symbol.name === "target" && symbol.kind === "function"), true);

  const missing = await buildIndex(rustRepo, rustBase, { repo: "test/rust", rust: null });
  t.expect("a missing parser warns", missing.warnings.some((warning) => warning.includes("rust parser unavailable")), true);
  t.expect("ts is still indexed", missing.files.some((file) => file.path === "src/main.ts"), true);

  const updated = await updateIndex(rustRepo, rustBase, rustHead, built, { repo: "test/rust" });
  t.expect("an incremental update reparses rust", updated.symbols.some((symbol) => symbol.name === "second"), true);
  rmSync(rustRepo, { recursive: true, force: true });
}

t.section("a commit that is not in the clone");
{
  let missing = "";
  try {
    await buildIndex(repo, "0000000", { repo: "test/repo" });
  } catch (error) {
    missing = String(error);
  }
  t.expect("a missing commit is refused", missing.includes("not in the clone"), true);
}

rmSync(repo, { recursive: true, force: true });
t.finish();
