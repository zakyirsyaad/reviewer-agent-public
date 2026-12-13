import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { order } from "./order.js";
import { INDEX_SCHEMA_VERSION, type RepoIndex } from "./types.js";

/** A stable order makes two builds of the same commit comparable. */
export function sortIndex(index: RepoIndex): RepoIndex {
  return {
    ...index,
    warnings: [...index.warnings].sort(order),
    files: [...index.files].sort((a, b) => order(a.path, b.path)),
    symbols: [...index.symbols].sort(
      (a, b) => order(a.path, b.path) || a.startLine - b.startLine || order(a.name, b.name),
    ),
    edges: [...index.edges].sort(
      (a, b) => order(a.from, b.from) || order(a.to, b.to) || order(a.kind, b.kind),
    ),
  };
}

export async function saveIndex(index: RepoIndex, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(sortIndex(index), null, 2)}\n`);
}

export async function loadIndex(path: string): Promise<RepoIndex> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`index file not found: ${path}`);
  }
  const parsed = JSON.parse(text) as { schemaVersion?: unknown; warnings?: unknown };
  if (parsed.schemaVersion !== INDEX_SCHEMA_VERSION) {
    throw new Error(`index schema ${String(parsed.schemaVersion)} is not supported`);
  }
  if (!Array.isArray(parsed.warnings)) {
    throw new Error("index schema 2 needs a warnings array");
  }
  return sortIndex(parsed as RepoIndex);
}
