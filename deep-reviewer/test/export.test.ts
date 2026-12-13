// Exporting a commit for the agent: no git metadata reaches it, and the source repository
// is only read.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffBetween, exportCommit, fileAt, hasCommit } from "../src/workspace/export.js";
import { suite } from "./harness.js";

const t = suite("export", 4);

const repo = mkdtempSync(join(tmpdir(), "export-test-"));
const git = (...args: string[]): string =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

git("init", "-q", "-b", "main");
writeFileSync(join(repo, "a.txt"), "one\n");
writeFileSync(join(repo, "CLAUDE.md"), "base rules\n");
writeFileSync(join(repo, ".env"), "API=value\n");
symlinkSync(".env", join(repo, "config.ts"));
git("add", ".");
git("commit", "-q", "-m", "first");
const base = git("rev-parse", "HEAD");
writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
writeFileSync(join(repo, "CLAUDE.md"), "head rules\n");
git("commit", "-q", "-am", "second");
const head = git("rev-parse", "HEAD");
writeFileSync(join(repo, "dirty.txt"), "left as it was\n");

const statusBefore = git("status", "--porcelain");
const logBefore = git("log", "--oneline");

t.section("export");
const exported = await exportCommit(repo, base);
{
  t.expect("no .git in the export", existsSync(join(exported.dir, ".git")), false);
  t.expect("files are from that commit", readFileSync(join(exported.dir, "a.txt"), "utf8"), "one\n");
  t.expect("untracked files are not exported", existsSync(join(exported.dir, "dirty.txt")), false);
  t.expect("a symlink is not exported, so nothing can follow it to a denied file", readdirSync(exported.dir).includes("config.ts"), false);
}

t.section("reading history");
{
  const diff = await diffBetween(repo, base, head);
  t.expect("three-dot diff from the base", diff.includes("+two"), true);
  t.expect("rules read from the base commit", await fileAt(repo, base, "CLAUDE.md"), "base rules\n");
  t.expect("a missing file is null", await fileAt(repo, base, "nope.md"), null);
  t.expect("a commit in the clone is found", await hasCommit(repo, head), true);
  t.expect("a commit it lacks is not", await hasCommit(repo, "1".repeat(40)), false);
}

t.section("the source repository and cleanup");
{
  t.expect("the source working tree is untouched", git("status", "--porcelain"), statusBefore);
  t.expect("the source history is untouched", git("log", "--oneline"), logBefore);
  await exported.cleanup();
  t.expect("cleanup removes the export", existsSync(exported.dir), false);
  let failed = false;
  await exportCommit(repo, "0000000000000000000000000000000000000000").catch(() => {
    failed = true;
  });
  t.expect("an unknown commit fails", failed, true);
}

t.section("repeated exports");
{
  // tar can close before git archive does; a run that reads git's exit code too early fails.
  const outcomes = await Promise.all(
    Array.from({ length: 300 }, async () => {
      const copy = await exportCommit(repo, base).catch(() => null);
      await copy?.cleanup();
      return copy !== null;
    }),
  );
  t.expect("every export succeeds", outcomes.filter((ok) => !ok).length, 0);
}

rmSync(repo, { recursive: true, force: true });
t.finish();
