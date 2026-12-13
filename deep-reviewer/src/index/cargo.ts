import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDenied } from "../tools/guard.js";
import { MAX_SOURCE_BYTES } from "./sources.js";

const MAX_MANIFESTS = 20;
const SKIP = new Set(["node_modules", "target", ".git"]);

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function parseManifest(text: string): { packageName?: string; libName?: string; libPath?: string } {
  let section = "";
  let packageName: string | undefined;
  let libName: string | undefined;
  let libPath: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1] ?? "";
      continue;
    }
    if (section !== "package" && section !== "lib") continue;
    const name = /^name\s*=\s*"([^"]+)"/.exec(line);
    if (name && section === "package") packageName = name[1];
    if (name && section === "lib") libName = name[1];
    const path = /^path\s*=\s*"([^"]+)"/.exec(line);
    if (path && section === "lib") libPath = path[1];
  }
  return { packageName, libName, libPath };
}

function findManifests(realTree: string): { dir: string; packageName?: string; libName?: string; libPath?: string }[] {
  const manifests: { dir: string; packageName?: string; libName?: string; libPath?: string }[] = [];
  const walk = (dir: string): void => {
    if (manifests.length >= MAX_MANIFESTS) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (manifests.length >= MAX_MANIFESTS) return;
      const full = join(dir, entry.name);
      const rel = toPosix(relative(realTree, full));
      if (entry.name.startsWith(".") || SKIP.has(entry.name) || isDenied(rel)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || entry.name !== "Cargo.toml") continue;
      let text: string;
      try {
        const info = lstatSync(full);
        if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SOURCE_BYTES) continue;
        if (realpathSync(full) !== full) continue;
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      manifests.push({ dir: toPosix(relative(realTree, dir)), ...parseManifest(text) });
    }
  };
  walk(realTree);
  return manifests;
}

/** Crate or library name to its root source directory, relative to the export. */
export function readCrateRoots(tree: string): Map<string, string> {
  const realTree = realpathSync(tree);
  const roots = new Map<string, string>();
  for (const manifest of findManifests(realTree)) {
    const base = manifest.dir === "" ? "" : `${manifest.dir}/`;
    let root: string;
    if (manifest.libPath) {
      const lib = manifest.libPath.replace(/^\.\//, "");
      root = toPosix(dirname(`${base}${lib}`));
    } else {
      root = `${base}src`;
      try {
        if (!lstatSync(join(realTree, root, "lib.rs")).isFile() && !lstatSync(join(realTree, root, "main.rs")).isFile()) continue;
      } catch {
        continue;
      }
    }
    if (manifest.packageName) roots.set(manifest.packageName, root);
    if (manifest.libName) roots.set(manifest.libName, root);
  }
  return roots;
}

/** The crate a file belongs to, keyed by its manifest directory, for scoping call edges. */
export function crateScopeFor(fromPath: string, roots: Map<string, string>): string {
  let best = "";
  for (const root of roots.values()) {
    const manifest = root === "" ? "" : dirname(root);
    const prefix = manifest === "." || manifest === "" ? "" : manifest;
    const matches = prefix === "" ? fromPath !== "" : fromPath === prefix || fromPath.startsWith(`${prefix}/`);
    if (matches && prefix.length > best.length) best = prefix;
  }
  return best;
}

function moduleDir(fromPath: string): string {
  const base = dirname(fromPath);
  const name = base === "." ? fromPath : fromPath.slice(base.length + 1);
  if (name === "mod.rs" || name === "lib.rs" || name === "main.rs") return base === "." ? "" : base;
  return fromPath.replace(/\.rs$/, "");
}

function crateRootFor(fromPath: string, roots: Map<string, string>): string | null {
  let best: string | null = null;
  for (const root of roots.values()) {
    if (fromPath === `${root}/lib.rs` || fromPath === `${root}/main.rs` || fromPath.startsWith(`${root}/`)) {
      if (!best || root.length > best.length) best = root;
    }
  }
  return best;
}

function existsFile(realTree: string, rel: string): boolean {
  if (rel.startsWith("..") || isAbsolute(rel) || isDenied(rel)) return false;
  const full = resolve(realTree, rel);
  const inside = relative(realTree, full);
  if (inside.startsWith("..") || isAbsolute(inside)) return false;
  try {
    const info = lstatSync(full);
    if (info.isSymbolicLink() || !info.isFile()) return false;
    if (realpathSync(full) !== full) return false;
    return true;
  } catch {
    return false;
  }
}

/** Resolve a Rust `use` path to a file inside the export, or null when it is external or ambiguous. */
export function resolveRustUse(tree: string, fromPath: string, roots: Map<string, string>, specifier: string): string | null {
  const realTree = realpathSync(tree);
  const segments = specifier.trim().replace(/::\s*$/, "").split("::").filter(Boolean);
  if (segments.length === 0) return null;
  let base: string | null = null;
  let rest: string[];
  const first = segments[0];
  if (first === undefined) return null;
  if (first === "crate") {
    base = crateRootFor(fromPath, roots);
    rest = segments.slice(1);
  } else if (first === "self") {
    base = moduleDir(fromPath);
    rest = segments.slice(1);
  } else if (first === "super") {
    let dir = moduleDir(fromPath);
    let index = 0;
    while (segments[index] === "super") {
      dir = dirname(dir);
      index += 1;
    }
    base = dir === "." ? "" : dir;
    rest = segments.slice(index);
  } else if (roots.has(first)) {
    base = roots.get(first) ?? null;
    rest = segments.slice(1);
  } else {
    return null;
  }
  if (base === null || rest.length === 0) return null;
  for (let count = rest.length; count >= 1; count -= 1) {
    const stem = [base, ...rest.slice(0, count)].filter((part) => part !== "").join("/");
    for (const candidate of [`${stem}.rs`, `${stem}/mod.rs`]) {
      if (existsFile(realTree, candidate)) return candidate;
    }
  }
  return null;
}
