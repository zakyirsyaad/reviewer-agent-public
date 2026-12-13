// What the agent may touch. PR content is untrusted and steers the model, so every path a
// tool receives is checked here, against the real filesystem and a deny-list of secret files.

import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";

export class ToolRefused extends Error {}

/** Matched against each path segment, so `app/secrets/a.txt` is denied too. */
export const DENY_RULES = [
  ".git",
  ".env*",
  "*.pem",
  "*.key",
  "*.p12",
  "id_rsa*",
  ".npmrc",
  ".netrc",
  "secrets",
  "credentials*",
];

// These document configuration and hold no values.
const ALLOWED_NAMES = new Set([".env.example", ".env.sample"]);

const isDeniedName = picomatch(DENY_RULES, { dot: true, nocase: true });

export function isDenied(relPath: string): boolean {
  return relPath
    .split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== ".")
    .some((segment) => !ALLOWED_NAMES.has(segment.toLowerCase()) && isDeniedName(segment));
}

/** The absolute path of `relPath`, or `ToolRefused` when it leaves the root, is denied or crosses a symlink. */
export async function resolveInside(root: string, relPath: string): Promise<string> {
  if (isAbsolute(relPath)) throw new ToolRefused("absolute paths are not allowed");
  const wanted = resolve(root, relPath);
  const fromRoot = relative(resolve(root), wanted);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) throw new ToolRefused("path is outside the repository");
  if (isDenied(fromRoot)) throw new ToolRefused("this file is not available");
  const realRoot = await realpath(root);
  const real = await realpath(wanted).catch(() => {
    throw new ToolRefused("no such file");
  });
  // Any symlink on the way makes the real path differ from the plain join, even one that stays inside.
  if (real !== join(realRoot, fromRoot)) throw new ToolRefused("symlinks are not followed");
  return real;
}
