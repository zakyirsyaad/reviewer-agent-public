// The agent's only way to see the repository: read, list and search, all read-only. A refusal
// is returned as text so the model can carry on; it is not an error of the review.

import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import type { RepoIndex } from "../index/types.js";
import { DENY_RULES, isDenied, resolveInside, ToolRefused } from "./guard.js";

export interface Tool {
  name: string;
  description: string;
  parameters: object;
  run(args: unknown, signal?: AbortSignal): Promise<string>;
}

const MAX_READ_LINES = 400;
const MAX_ENTRIES = 500;
const MAX_MATCHES = 100;
const MAX_FILE_BYTES = 5_000_000;
const MAX_LINE_CHARS = 300;
const MAX_READ_LINE_CHARS = 2000;
const SEARCH_TIMEOUT_MS = 10_000;
const MAX_SEARCH_OUTPUT_BYTES = 2_000_000;
const NO_MATCHES = "no matches";

function stringArg(args: unknown, name: string): string {
  const value = (args as Record<string, unknown> | null)?.[name];
  if (typeof value !== "string" || value === "") throw new ToolRefused(`${name} must be a non-empty string`);
  return value;
}

function lineArg(args: unknown, name: string, fallback: number): number {
  const value = (args as Record<string, unknown> | null)?.[name];
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

async function readFileTool(root: string, args: unknown): Promise<string> {
  const path = stringArg(args, "path");
  const full = await resolveInside(root, path);
  const info = await stat(full);
  if (info.isDirectory()) throw new ToolRefused("this is a directory; use list_dir");
  if (info.size > MAX_FILE_BYTES) throw new ToolRefused("file is too large to read");
  const bytes = await readFile(full);
  if (bytes.includes(0)) throw new ToolRefused("binary file");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ToolRefused("file is not UTF-8 text");
  }
  const lines = text.split("\n");
  const start = lineArg(args, "start", 1);
  const end = Math.min(lineArg(args, "end", start + MAX_READ_LINES - 1), start + MAX_READ_LINES - 1, lines.length);
  const body = lines.slice(start - 1, end).map((line, i) => `${start + i}| ${clipLine(line)}`);
  return [`${path}: lines ${start}-${end} of ${lines.length}`, ...body].join("\n");
}

/** A minified line would otherwise be resent on every turn until the token cap. */
function clipLine(line: string): string {
  return line.length > MAX_READ_LINE_CHARS ? `${line.slice(0, MAX_READ_LINE_CHARS)} [line cut]` : line;
}

async function listDirTool(root: string, args: unknown): Promise<string> {
  const path = stringArg(args, "path");
  const full = await resolveInside(root, path);
  if (!(await stat(full)).isDirectory()) throw new ToolRefused("this is a file; use read_file");
  const entries = await readdir(full, { withFileTypes: true });
  const names = entries
    .filter((entry) => !isDenied(entry.name) && !entry.isSymbolicLink())
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
  const shown = names.slice(0, MAX_ENTRIES);
  const more = names.length > shown.length ? `\n(${names.length - shown.length} more not shown)` : "";
  return `${shown.join("\n")}\n${more}`;
}

// `.env*` is left to the output filter: a negated glob here would also hide `.env.example`,
// and ripgrep cannot re-allow one file without treating the glob as a whitelist.
const DENY_GLOBS = DENY_RULES.filter((rule) => rule !== ".env*").map((rule) => `!${rule}`);

function ripgrepArgs(pattern: string, pathGlob: string | undefined): string[] {
  // --no-ignore: a repository's .ignore must not hide code from review.
  // --null: a NUL ends the path, so a colon in a folder name cannot split it wrongly.
  const args = ["--no-config", "--hidden", "--no-ignore", "--no-follow", "--no-messages", "--no-heading", "--with-filename", "--null"];
  args.push("--line-number", "--color", "never", "--max-filesize", "2M", "--max-columns", String(MAX_LINE_CHARS));
  if (pathGlob) args.push("--glob", pathGlob);
  for (const glob of DENY_GLOBS) args.push("--glob", glob);
  args.push("-e", pattern, "--", ".");
  return args;
}

function runRipgrep(root: string, args: string[], signal?: AbortSignal): Promise<{ code: number | null; output: string; stopped: boolean }> {
  return new Promise((done, fail) => {
    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    const child = spawn("rg", args, {
      cwd: root,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped = false;
    const finish = (code: number | null): void => done({ code, output: Buffer.concat(chunks).toString("utf8"), stopped });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size < MAX_SEARCH_OUTPUT_BYTES) return;
      stopped = true;
      child.kill();
    });
    child.on("error", (error) => {
      if (timeout.aborted) finish(null);
      else fail(error);
    });
    child.on("close", finish);
  });
}

async function searchTool(root: string, args: unknown, signal?: AbortSignal): Promise<string> {
  const pattern = stringArg(args, "pattern");
  const pathGlob = (args as Record<string, unknown>).path_glob;
  if (pathGlob !== undefined && pathGlob !== null && typeof pathGlob !== "string") {
    throw new ToolRefused("path_glob must be a string");
  }
  // A leading `!` would negate the glob, and `..` or `/` aim it outside the repository.
  if (pathGlob && /^[!/]|(^|\/)\.\.(\/|$)/.test(pathGlob)) return NO_MATCHES;
  const { code, output, stopped } = await runRipgrep(root, ripgrepArgs(pattern, pathGlob ?? undefined), signal);
  if (code === 2) throw new ToolRefused("invalid search pattern");
  const matches = output.split("\n").flatMap((line) => {
    const end = line.indexOf("\0");
    const path = line.slice(0, end).replace(/^\.\//, "");
    return end < 0 || isDenied(path) ? [] : [`${path}:${line.slice(end + 1)}`];
  });
  if (matches.length === 0) return code === null ? "search timed out with no matches" : NO_MATCHES;
  const shown = matches.slice(0, MAX_MATCHES);
  const more = stopped ? "\n(search stopped early: narrow the pattern to see more)" : matches.length > shown.length ? `\n(${matches.length - shown.length} more not shown)` : "";
  return `${shown.join("\n")}${more}`;
}

function guarded(run: (args: unknown, signal?: AbortSignal) => Promise<string>): Tool["run"] {
  return async (args, signal) => {
    try {
      return await run(args, signal);
    } catch (error) {
      if (error instanceof ToolRefused) return `refused: ${error.message}`;
      throw error;
    }
  };
}

export interface ToolOptions {
  index?: RepoIndex;
  commit?: string;
}

async function findReferences(options: ToolOptions, args: unknown): Promise<string> {
  const index = options.index;
  if (!index || index.commit !== options.commit) return "the repository index is not available for this review";
  const record = args as Record<string, unknown> | null;
  const symbol = typeof record?.symbol === "string" && record.symbol !== "" ? record.symbol : undefined;
  const path = typeof record?.path === "string" && record.path !== "" ? record.path : undefined;
  const line = typeof record?.line === "number" && Number.isInteger(record.line) ? record.line : undefined;
  if (!symbol && !path) return "no references";
  const targets = index.symbols.filter((entry) =>
    symbol
      ? entry.name === symbol
      : entry.path === path && (line === undefined || (line >= entry.startLine && line <= entry.endLine)),
  );
  if (targets.length === 0) return "no references";
  const ids = new Set(targets.map((target) => target.id));
  const found = new Set<string>();
  for (const edge of index.edges) {
    if (!ids.has(edge.from) && !ids.has(edge.to)) continue;
    const other = ids.has(edge.from) ? edge.to : edge.from;
    const otherPath = other.split("#")[0] ?? "";
    if (otherPath === "" || isDenied(otherPath)) continue;
    found.add(`${edge.kind} ${other}`);
    if (found.size >= 20) break;
  }
  return found.size === 0 ? "no references" : [...found].join("\n");
}

export function createTools(root: string, options: ToolOptions = {}): Tool[] {
  return [
    {
      name: "read_file",
      description: `Read up to ${MAX_READ_LINES} lines of a file in the repository. Lines are prefixed with their number.`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the repository root" },
          start: { type: "integer", description: "First line, from 1" },
          end: { type: "integer", description: "Last line" },
        },
        required: ["path"],
      },
      run: guarded((args) => readFileTool(root, args)),
    },
    {
      name: "list_dir",
      description: `List up to ${MAX_ENTRIES} entries of a directory in the repository. Use "." for the root.`,
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Path relative to the repository root" } },
        required: ["path"],
      },
      run: guarded((args) => listDirTool(root, args)),
    },
    {
      name: "search",
      description: `Search the repository with a regular expression. Returns up to ${MAX_MATCHES} matches as path:line:text.`,
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression" },
          path_glob: { type: "string", description: 'Optional glob to narrow the search, such as "src/**/*.ts"' },
        },
        required: ["pattern"],
      },
      run: guarded((args, signal) => searchTool(root, args, signal)),
    },
    {
      name: "find_references",
      description: "Find callers and references for a symbol, or for the symbol at a path and line, in the repository index.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the repository root" },
          line: { type: "integer", description: "Line inside the symbol" },
          symbol: { type: "string", description: "Symbol name" },
        },
      },
      run: guarded((args) => findReferences(options, args)),
    },
  ];
}
