// Reads a commit out of a local clone without changing it. An export holds only tracked files
// at that commit, so no `.git` directory, and with it no remote URL or token, reaches the agent.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_OUTPUT_BYTES = 200_000_000;

async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repoPath, ...args], { maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" });
  return stdout;
}

function exitCode(child: ChildProcess): Promise<number | null> {
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", done);
  });
}

async function archiveInto(repoPath: string, sha: string, dir: string): Promise<void> {
  const archive = spawn("git", ["-C", repoPath, "archive", "--format=tar", sha], { stdio: ["ignore", "pipe", "ignore"] });
  const tar = spawn("tar", ["-x", "-C", dir], { stdio: ["pipe", "ignore", "ignore"] });
  archive.stdout?.pipe(tar.stdin as NodeJS.WritableStream);
  // Either process can close first, so both exit codes are awaited before judging the export.
  const [archived, extracted] = await Promise.all([exitCode(archive), exitCode(tar)]);
  if (archived !== 0 || extracted !== 0) throw new Error(`could not export commit ${sha}`);
  // The tools refuse symlinks, but PR-Agent follows any that stay inside the root, such as one to .env.
  await run("find", [dir, "-type", "l", "-delete"]);
}

export interface Workspace {
  dir: string;
  cleanup(): Promise<void>;
}

export async function exportCommit(repoPath: string, sha: string): Promise<Workspace> {
  const dir = await mkdtemp(join(tmpdir(), "deep-reviewer-"));
  const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true });
  try {
    await archiveInto(repoPath, sha, dir);
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { dir, cleanup };
}

export function diffBetween(repoPath: string, base: string, sha: string): Promise<string> {
  return git(repoPath, ["-c", "core.quotePath=false", "diff", "--no-color", `${base}...${sha}`]);
}

export async function hasCommit(repoPath: string, sha: string): Promise<boolean> {
  try {
    await git(repoPath, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** `YYYY-MM-DD`, the committer date. */
export async function commitDate(repoPath: string, sha: string): Promise<string> {
  return (await git(repoPath, ["show", "-s", "--format=%cI", sha])).trim().slice(0, 10);
}

export async function fileAt(repoPath: string, sha: string, path: string): Promise<string | null> {
  try {
    return await git(repoPath, ["show", `${sha}:${path}`]);
  } catch {
    return null;
  }
}
