import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDenied, resolveInside, ToolRefused } from "../tools/guard.js";

export const MAX_SOURCE_BYTES = 2_000_000;
const SOURCE_EXTENSION = /\.(ts|tsx|rs)$/;

/** Source files the index may read, relative and sorted. A file the guard refuses is not a source file. */
export async function listSourceFiles(tree: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || isDenied(rel)) continue;
        await walk(join(dir, entry.name), rel);
        continue;
      }
      if (!entry.isFile() || !SOURCE_EXTENSION.test(entry.name) || isDenied(rel)) continue;
      try {
        await readSourceFile(tree, rel);
        found.push(rel);
      } catch {
        // A binary, oversized, symlinked or unreadable file is not indexable.
      }
    }
  };
  await walk(tree, "");
  return found.sort();
}

export async function readSourceFile(tree: string, path: string): Promise<string> {
  const full = await resolveInside(tree, path);
  const info = await stat(full);
  if (!info.isFile()) throw new ToolRefused("not a file");
  if (info.size > MAX_SOURCE_BYTES) throw new ToolRefused("file is too large to index");
  const bytes = await readFile(full);
  if (bytes.includes(0)) throw new ToolRefused("binary file");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ToolRefused("file is not UTF-8 text");
  }
}
