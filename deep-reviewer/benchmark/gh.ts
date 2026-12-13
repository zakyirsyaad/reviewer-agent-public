// Every GitHub call in the benchmark goes through here. The benchmark's private repository may only
// be read, so anything that could write is refused before it runs.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_OUTPUT_BYTES = 200_000_000;
const FIELD_FLAGS = new Set(["-f", "--raw-field", "-F", "--field"]);

export class WriteRefused extends Error {}

function methodIsGet(args: string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-X" || arg === "--method") {
      if ((args[i + 1] ?? "").toUpperCase() !== "GET") return false;
    } else if (arg.startsWith("--method=") || (arg.startsWith("-X") && arg.length > 2)) {
      if (arg.replace(/^(--method=|-X)/, "").toUpperCase() !== "GET") return false;
    }
  }
  return true;
}

function graphqlIsQuery(args: string[]): boolean {
  const queries = args.filter((arg) => arg.startsWith("query="));
  return queries.length === 1 && queries.every((arg) => {
    const body = arg.slice("query=".length).replace(/#.*$/gm, "").trim();
    return /^(query\b|\{)/.test(body);
  });
}

export function isReadOnly(args: string[]): boolean {
  if (args[0] !== "api" || args.includes("--input") || !methodIsGet(args)) return false;
  if (args[1] === "graphql") return graphqlIsQuery(args);
  return !args.some((arg) => FIELD_FLAGS.has(arg) || arg.startsWith("--field=") || arg.startsWith("--raw-field="));
}

export async function ghRead(args: string[]): Promise<string> {
  if (!isReadOnly(args)) throw new WriteRefused(`refused gh ${args[0] ?? ""}: the benchmark only reads`);
  const { stdout } = await run("gh", args, { maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" });
  return stdout;
}
