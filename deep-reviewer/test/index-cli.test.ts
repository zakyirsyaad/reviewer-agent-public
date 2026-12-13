import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { suite } from "./harness.js";

const t = suite("index-cli", 5);
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const parent = mkdtempSync(join(tmpdir(), "index-cli-"));
const repo = join(parent, "repo");
const data = join(parent, "data");
mkdirSync(repo);
mkdirSync(data);
const git = (...args: string[]): string => {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
};
const put = (path: string, body: string): void => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), body);
};
const cli = (args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync("npx", ["tsx", "bin/index.ts", ...args], { cwd: PACKAGE_ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};
const evalCli = (args: string[], dataDir: string): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync("npx", ["tsx", "bin/index-eval.ts", ...args], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    env: { ...process.env, BENCHMARK_DATA_DIR: dataDir },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

git("init");
git("config", "user.email", "index@test");
git("config", "user.name", "index");
put("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true }, include: ["src"] }));
put("src/a.ts", "export function rewindSession(): void {}\n");
put("src/b.ts", 'import { rewindSession } from "./a";\nrewindSession();\n');
git("add", "-A");
git("commit", "-m", "first");
const firstSha = git("rev-parse", "HEAD").trim();
put("src/a.ts", "export function rewindSession(): number { return 1; }\n");
git("add", "-A");
git("commit", "-m", "second");
const secondSha = git("rev-parse", "HEAD").trim();
put("src/rust.rs", "pub fn r() {}\n");
git("add", "-A");
git("commit", "-m", "rust");
const rustSha = git("rev-parse", "HEAD").trim();
const indexPath = join(data, "index.json");
const updatedPath = join(data, "updated.json");
const diffPath = join(data, "change.diff");
writeFileSync(diffPath, ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-export function rewindSession(): void {}", "+export function rewindSession(): number { return 1; }", ""].join("\n"));

t.section("commands");
{
  const built = cli(["build", "--repo", repo, "--commit", firstSha, "--out", indexPath, "--name", "test/repo"]);
  t.expect("build writes an index", built.status, 0);
  t.expect("the index exists", existsSync(indexPath), true);
  t.expect("the index names the repo", JSON.parse(readFileSync(indexPath, "utf8")).repo, "test/repo");
  const context = cli(["context", "--index", indexPath, "--tree", repo, "--commit", firstSha, "--diff", diffPath]);
  t.expect("context prints JSON", JSON.parse(context.stdout).commit, firstSha);
  t.expect("stats counts files", cli(["stats", "--index", indexPath]).stdout.includes("files"), true);
  const updated = cli(["update", "--repo", repo, "--base", firstSha, "--head", secondSha, "--in", indexPath, "--out", updatedPath, "--name", "test/repo"]);
  t.expect("update writes a new index", updated.status, 0);
  t.expect("update records the new commit", JSON.parse(readFileSync(updatedPath, "utf8")).commit, secondSha);
}

t.section("the eval dry run");
{
  const empty = join(parent, "empty-data");
  mkdirSync(empty);
  const dry = evalCli(["--dry-run", "--prs", "o/r#1"], empty);
  t.expect("dry-run does not need corpus data", dry.status, 0);
}

t.section("a missing rust parser");
{
  const out = join(data, "rust-index.json");
  const missing = cli(["build", "--repo", repo, "--commit", rustSha, "--out", out], { DEEP_REVIEWER_RUST: "off" });
  t.expect("build fails without the parser", missing.status === 0, false);
  t.expect("the warning is printed", `${missing.stdout}${missing.stderr}`.includes("rust parser unavailable"), true);
  const allowed = cli(["build", "--repo", repo, "--commit", rustSha, "--out", out, "--allow-missing-rust"], { DEEP_REVIEWER_RUST: "off" });
  t.expect("the flag allows the build", allowed.status, 0);
  t.expect("stats prints the warning", cli(["stats", "--index", out]).stdout.includes("rust parser unavailable"), true);
}

t.section("the eval fixed labels");
{
  const evalData = join(parent, "eval-data");
  mkdirSync(evalData);
  writeFileSync(
    join(evalData, "corpus.json"),
    JSON.stringify([{ repo: "o/r", pr: 1, commit: secondSha, base: firstSha, title: "t", description: "d" }]),
  );
  writeFileSync(join(evalData, "repos.json"), JSON.stringify({ "o/r": repo }));
  writeFileSync(join(evalData, "labels.json"), JSON.stringify({ rows: [{ pr: "o/r#1", keyFiles: ["src/a.ts"] }] }));
  const out = join(evalData, "eval.json");
  const fixed = evalCli(["--labels", join(evalData, "labels.json"), "--prs", "o/r#1", "--out", out], evalData);
  t.expect("the fixed run reports a hit", fixed.status, 0);
  const row = JSON.parse(readFileSync(out, "utf8")).rows[0];
  t.expect("the recorded labels are used", row.keyFiles, ["src/a.ts"]);
  t.expect("the fixed run reports its labeler", JSON.parse(readFileSync(out, "utf8")).labeler, "fixed");
  writeFileSync(join(evalData, "partial-labels.json"), JSON.stringify({ rows: [] }));
  const partial = evalCli(["--labels", join(evalData, "partial-labels.json"), "--prs", "o/r#1", "--out", join(evalData, "partial.json")], evalData);
  t.expect("a labels file missing the pr fails", `${partial.stdout}${partial.stderr}`.includes("o/r#1"), true);
  writeFileSync(join(evalData, "empty-labels.json"), JSON.stringify({ rows: [{ pr: "o/r#1", keyFiles: [] }] }));
  const empty = evalCli(["--labels", join(evalData, "empty-labels.json"), "--prs", "o/r#1", "--out", join(evalData, "empty.json")], evalData);
  t.expect("labels with no key files fail", `${empty.stdout}${empty.stderr}`.includes("no key files"), true);
}

t.section("errors");
{
  t.expect("a missing argument fails", cli(["build", "--repo", repo]).status === 0, false);
  t.expect("an unknown command fails", cli(["nonsense"]).status === 0, false);
}

rmSync(parent, { recursive: true, force: true });
t.finish();
