import { readFile } from "node:fs/promises";
import { buildIndex, updateIndex } from "../src/index/build.js";
import { buildContext } from "../src/index/context.js";
import { loadIndex, saveIndex } from "../src/index/store.js";
import type { RepoIndex } from "../src/index/types.js";

const BARE_FLAGS = new Set(["allow-missing-rust"]);

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function reportWarnings(index: RepoIndex, allowMissingRust: boolean): void {
  for (const warning of index.warnings) console.error(`warning: ${warning}`);
  if (!allowMissingRust && index.warnings.some((warning) => warning.includes("rust parser unavailable"))) {
    process.exitCode = 1;
  }
}

function parseArgs(args: string[]): { command: string; flags: Map<string, string> } {
  const [command, ...rest] = args;
  if (!command) die("usage: index.ts build|update|context|stats [options]");
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (!arg.startsWith("--")) die(`unexpected argument ${arg}`);
    const name = arg.slice(2);
    if (BARE_FLAGS.has(name)) {
      flags.set(name, "true");
      continue;
    }
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      flags.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined) die(`${arg} needs a value`);
    flags.set(arg.slice(2), value as string);
    index += 1;
  }
  return { command, flags };
}

function required(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value === "") die(`--${name} is required`);
  return value;
}

function numberFlag(flags: Map<string, string>, name: string): number | undefined {
  const raw = flags.get(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) die(`--${name} must be a non-negative integer`);
  return value;
}

const { command, flags } = parseArgs(process.argv.slice(2));

if (command === "build") {
  const repo = required(flags, "repo");
  const commit = required(flags, "commit");
  const out = required(flags, "out");
  const index = await buildIndex(repo, commit, { repo: flags.get("name") });
  await saveIndex(index, out);
  reportWarnings(index, flags.has("allow-missing-rust"));
  console.log(`indexed ${index.files.length} files at ${index.commit} -> ${out}`);
} else if (command === "update") {
  const repo = required(flags, "repo");
  const base = required(flags, "base");
  const head = required(flags, "head");
  const input = required(flags, "in");
  const out = required(flags, "out");
  const previous = await loadIndex(input);
  const index = await updateIndex(repo, base, head, previous, { repo: flags.get("name") });
  await saveIndex(index, out);
  reportWarnings(index, flags.has("allow-missing-rust"));
  console.log(`updated ${index.files.length} files to ${index.commit} -> ${out}`);
} else if (command === "context") {
  const indexPath = required(flags, "index");
  const tree = required(flags, "tree");
  const commit = required(flags, "commit");
  const diffPath = required(flags, "diff");
  const index = await loadIndex(indexPath);
  if (index.commit !== commit) die(`index commit ${index.commit} does not match --commit ${commit}`);
  const diff = await readFile(diffPath, "utf8");
  const bundle = await buildContext(index, diff, tree, {
    maxFiles: numberFlag(flags, "max-files"),
    maxChars: numberFlag(flags, "max-chars"),
  });
  console.log(JSON.stringify(bundle, null, 2));
} else if (command === "stats") {
  const index = await loadIndex(required(flags, "index"));
  console.log(`files ${index.files.length}`);
  console.log(`symbols ${index.symbols.length}`);
  console.log(`edges ${index.edges.length}`);
  console.log(`commit ${index.commit}`);
  for (const warning of index.warnings) console.log(`warning: ${warning}`);
} else {
  die(`unknown command ${command}`);
}
