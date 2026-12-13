import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { ToolRefused } from "../tools/guard.js";
import { exportCommit, hasCommit } from "../workspace/export.js";
import { readCrateRoots } from "./cargo.js";
import { buildEdges } from "./edges.js";
import { loadRustParser, rustLoadFailure, type RustContext, type RustParser } from "./rust.js";
import { listSourceFiles } from "./sources.js";
import { sortIndex } from "./store.js";
import { createCompiler, parseSourceFile, resolveImport, sourceHash, type ParsedFile } from "./symbols.js";
import { INDEX_SCHEMA_VERSION, type IndexedEdge, type IndexedSymbol, type RepoIndex } from "./types.js";

const run = promisify(execFile);
const MAX_OUTPUT_BYTES = 50_000_000;

export interface BuildOptions {
  repo?: string;
  now?: () => Date;
  /** Native parser for tests and callers; undefined loads it, null simulates a missing module. */
  rust?: RustParser | null;
}

async function changedNames(repoPath: string, base: string, head: string): Promise<Map<string, string>> {
  const { stdout } = await run("git", ["-C", repoPath, "-c", "core.quotePath=false", "diff", "--name-status", base, head], {
    maxBuffer: MAX_OUTPUT_BYTES,
    encoding: "utf8",
  });
  const changes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const parts = line.split("\t");
    const status = parts[0]?.[0] ?? "";
    if (status === "R" || status === "C") {
      const from = parts[1];
      const to = parts[2];
      if (from) changes.set(from, "D");
      if (to) changes.set(to, status);
    } else if (parts[1]) {
      changes.set(parts[1], status);
    }
  }
  return changes;
}

function rustContextFor(
  tree: string,
  paths: string[],
  requested: RustParser | null | undefined,
): { context?: RustContext; warnings: string[] } {
  if (!paths.some((path) => path.endsWith(".rs"))) return { warnings: [] };
  const parser = requested === undefined ? loadRustParser() : requested;
  if (!parser) return { warnings: [`rust parser unavailable: ${rustLoadFailure() || "native module not loaded"}; .rs files were skipped`] };
  return { context: { roots: readCrateRoots(tree), parser }, warnings: [] };
}

function parseAll(tree: string, paths: string[], compiler: ReturnType<typeof createCompiler>, rust?: RustContext): ParsedFile[] {
  const parsed: ParsedFile[] = [];
  for (const path of paths) {
    if (path.endsWith(".rs") && !rust) continue;
    parsed.push(parseSourceFile(tree, path, compiler, rust));
  }
  return parsed;
}

function assemble(
  repoPath: string,
  commit: string,
  options: BuildOptions,
  parsed: ParsedFile[],
  compiler: ReturnType<typeof createCompiler>,
  warnings: string[],
  crates?: Map<string, string>,
): RepoIndex {
  const present = new Set(parsed.map((file) => file.file.path));
  const edges: IndexedEdge[] = buildEdges(compiler, parsed, crates).filter((edge) => {
    const fromPath = edge.from.split("#")[0] ?? "";
    const toPath = edge.to.split("#")[0] ?? "";
    return present.has(fromPath) && present.has(toPath);
  });
  return sortIndex({
    schemaVersion: INDEX_SCHEMA_VERSION,
    repo: options.repo ?? basename(repoPath),
    commit,
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    warnings,
    files: parsed.map((file) => file.file),
    symbols: parsed.flatMap((file) => file.symbols),
    edges,
  });
}

export async function buildIndex(repoPath: string, commit: string, options: BuildOptions = {}): Promise<RepoIndex> {
  if (!(await hasCommit(repoPath, commit))) throw new Error(`commit ${commit} is not in the clone`);
  const workspace = await exportCommit(repoPath, commit);
  try {
    const paths = await listSourceFiles(workspace.dir);
    const compiler = createCompiler(workspace.dir, paths.filter((path) => !path.endsWith(".rs")));
    const rust = rustContextFor(workspace.dir, paths, options.rust);
    const parsed = parseAll(workspace.dir, paths, compiler, rust.context);
    return assemble(repoPath, commit, options, parsed, compiler, rust.warnings, rust.context?.roots);
  } finally {
    await workspace.cleanup();
  }
}

function hashMatches(tree: string, path: string, hash: string): boolean {
  try {
    return sourceHash(tree, path) === hash;
  } catch {
    // A file that became denied, symlinked or unreadable still gets reparsed, not reused.
    return false;
  }
}

export async function updateIndex(
  repoPath: string,
  base: string,
  head: string,
  previous: RepoIndex,
  options: BuildOptions = {},
): Promise<RepoIndex> {
  if (!(await hasCommit(repoPath, head))) throw new Error(`commit ${head} is not in the clone`);
  // Reusing an index from another base would carry symbols across commits it never saw.
  if (previous.commit !== base || !(await hasCommit(repoPath, base))) return buildIndex(repoPath, head, options);
  const changes = await changedNames(repoPath, base, head);
  const workspace = await exportCommit(repoPath, head);
  try {
    const paths = await listSourceFiles(workspace.dir);
    const compiler = createCompiler(workspace.dir, paths.filter((path) => !path.endsWith(".rs")));
    const rust = rustContextFor(workspace.dir, paths, options.rust);
    const realTree = realpathSync(workspace.dir);
    const previousFiles = new Map(previous.files.map((file) => [file.path, file]));
    const previousSymbols = new Map<string, IndexedSymbol[]>();
    for (const symbol of previous.symbols) {
      const list = previousSymbols.get(symbol.path) ?? [];
      list.push(symbol);
      previousSymbols.set(symbol.path, list);
    }
    const parsed: ParsedFile[] = [];
    for (const path of paths) {
      if (path.endsWith(".rs") && !rust.context) continue;
      const changed = changes.has(path);
      const oldFile = previousFiles.get(path);
      // git diff is not proof the bytes match: a dirty export or a filter can differ without a status change.
      // Rust imports are resolved by the Rust resolver, so a reused entry would drop them; reparse instead.
      if (!changed && oldFile && !path.endsWith(".rs") && hashMatches(workspace.dir, path, oldFile.hash)) {
        const file = {
          ...oldFile,
          imports: oldFile.imports.map((imported) => ({
            ...imported,
            resolved: resolveImport(realTree, join(realTree, oldFile.path), imported.specifier),
          })),
        };
        parsed.push({ file, symbols: previousSymbols.get(path) ?? [] });
        continue;
      }
      try {
        parsed.push(parseSourceFile(workspace.dir, path, compiler, rust.context));
      } catch (error) {
        if (!(error instanceof ToolRefused)) throw error;
        // A file the guard now refuses is dropped from the index instead of failing the update.
      }
    }
    return assemble(repoPath, head, options, parsed, compiler, rust.warnings, rust.context?.roots);
  } finally {
    await workspace.cleanup();
  }
}
