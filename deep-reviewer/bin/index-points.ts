import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ghRead } from "../benchmark/gh.js";
import { appendPoints, pointsFor, type CorpusPoint } from "../benchmark/index-points.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.BENCHMARK_DATA_DIR ?? join(PACKAGE_ROOT, "benchmark", "data");

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name: string): string => {
  const index = args.indexOf(`--${name}`);
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined || value === "") die(`--${name} is required`);
  return value;
};

const repo = flag("repo");
const corpusPath = flag("corpus");
const repos = JSON.parse(readFileSync(join(DATA, "repos.json"), "utf8")) as Record<string, string>;
const clone = repos[repo];
if (!clone) die(`no local clone for ${repo} in repos.json`);
let clonePath: string;
try {
  clonePath = realpathSync(clone);
} catch {
  die(`no clone at ${clone}`);
}
if (!clonePath.startsWith(`${realpathSync(DATA)}/`)) die(`clone for ${repo} is outside the benchmark data directory`);
const numbers = flag("prs")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);
if (numbers.length === 0) die("--prs needs at least one number");

const existing = JSON.parse(readFileSync(corpusPath, "utf8")) as CorpusPoint[];
const points = await pointsFor(
  {
    read: ghRead,
    git: (gitArgs) => execFileSync("git", ["-C", clone, ...gitArgs], { encoding: "utf8" }),
  },
  repo,
  numbers,
);
const merged = appendPoints(existing, points);
writeFileSync(corpusPath, `${JSON.stringify(merged, null, 2)}\n`);
console.log(`added ${points.length} points, corpus now ${merged.length}`);
