// Turns a unified diff into the text the model reads, and records which lines can carry an
// inline comment. Every rendered line carries its own number, so the model cites the number
// it sees instead of counting hunks itself. Removed lines keep their old-side number, because
// GitHub anchors a comment on them with side LEFT.

export type Side = "LEFT" | "RIGHT";

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  patch: string;
}

interface NumberedLine {
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const FILE_HEADER = /^diff --git /;
const HUNK_CONTEXT_LINES = 100;

const ESCAPES: Record<string, string> = { t: "\t", n: "\n" };

/** git ends a name with a tab when it holds a space, and quotes one with control characters. */
function plainName(path: string): string {
  const bare = path.replace(/\t$/, "");
  if (!bare.startsWith('"') || !bare.endsWith('"')) return bare;
  return bare.slice(1, -1).replace(/\\(.)/g, (_, char: string) => ESCAPES[char] ?? char);
}

function stripPrefix(path: string): string {
  return plainName(path).replace(/^[ab]\//, "");
}

/** `diff --git a/x b/x`, for a file with no ---/+++ lines (a pure rename or mode change). */
function headerPath(line: string): string {
  const rest = line.replace(FILE_HEADER, "");
  const half = (rest.length - 1) / 2;
  return stripPrefix(Number.isInteger(half) ? rest.slice(half + 1) : rest.split(" ").at(-1) ?? rest);
}

function parseSection(lines: string[]): DiffFile {
  const header = lines[0] ?? "";
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let renamed = false;
  let start = lines.length;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@ ")) {
      start = i;
      break;
    }
    if (line.startsWith("rename from ")) {
      oldPath = plainName(line.slice("rename from ".length));
      renamed = true;
    } else if (line.startsWith("rename to ")) {
      newPath = plainName(line.slice("rename to ".length));
    } else if (line.startsWith("--- ") && !renamed) {
      oldPath = stripPrefix(line.slice(4));
    } else if (line.startsWith("+++ ") && !renamed) {
      newPath = stripPrefix(line.slice(4));
    }
  }
  const added = oldPath === "/dev/null";
  const deleted = newPath === "/dev/null";
  const path = deleted ? (oldPath as string) : (newPath ?? headerPath(header));
  const status = renamed ? "renamed" : added ? "added" : deleted ? "deleted" : "modified";
  return { path, oldPath: renamed ? oldPath : null, status, patch: lines.slice(start).join("\n") };
}

function splitSections(text: string): string[][] {
  const sections: string[][] = [];
  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (FILE_HEADER.test(line)) sections.push([line]);
    else sections.at(-1)?.push(line);
  }
  return sections;
}

export function parseUnifiedDiff(text: string): DiffFile[] {
  return splitSections(text).map(parseSection);
}

/** The diff without files `omit` matches, by either name of a rename. */
export function withoutFiles(text: string, omit: (path: string) => boolean): { text: string; omitted: string[] } {
  const kept: string[] = [];
  const omitted: string[] = [];
  for (const section of splitSections(text)) {
    const file = parseSection(section);
    if (omit(file.path) || (file.oldPath !== null && omit(file.oldPath))) omitted.push(file.path);
    else kept.push(section.join("\n"));
  }
  return { text: kept.length > 0 ? `${kept.join("\n")}\n` : "", omitted };
}

function numberPatch(patch: string): NumberedLine[] {
  const out: NumberedLine[] = [];
  let oldNext = 0;
  let newNext = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldNext = Number(header[1]);
      newNext = Number(header[2]);
      inHunk = true;
      out.push({ text: line, oldLine: null, newLine: null });
    } else if (!inHunk) {
      continue; // nothing before the first hunk header is a diff line
    } else if (line.startsWith("+")) {
      out.push({ text: `+${String(newNext).padStart(5)}| ${line.slice(1)}`, oldLine: null, newLine: newNext });
      newNext += 1;
    } else if (line.startsWith("-")) {
      out.push({ text: `-${String(oldNext).padStart(5)}| ${line.slice(1)}`, oldLine: oldNext, newLine: null });
      oldNext += 1;
    } else if (line.startsWith("\\")) {
      continue; // "\ No newline at end of file"
    } else {
      const body = line.startsWith(" ") ? line.slice(1) : line;
      out.push({ text: ` ${String(newNext).padStart(5)}| ${body}`, oldLine: null, newLine: newNext });
      oldNext += 1;
      newNext += 1;
    }
  }
  return out;
}

/** The numbered lines of the hunk holding a line, near it only. Null when no hunk holds it. */
export function hunkAt(file: DiffFile, side: Side, line: number): string | null {
  const lines = numberPatch(file.patch);
  const isHeader = (entry: NumberedLine): boolean => entry.oldLine === null && entry.newLine === null;
  const at = lines.findIndex((entry) => (side === "LEFT" ? entry.oldLine : entry.newLine) === line);
  if (at < 0) return null;
  const next = lines.findIndex((entry, i) => i > at && isHeader(entry));
  const start = Math.max(lines.findLastIndex((entry, i) => i < at && isHeader(entry)), at - HUNK_CONTEXT_LINES);
  const end = Math.min(next < 0 ? lines.length : next, at + HUNK_CONTEXT_LINES + 1);
  return lines.slice(start, end).map((entry) => entry.text).join("\n");
}

function fileHeading(file: DiffFile): string {
  if (file.status === "renamed") return `### ${file.path} (renamed from ${file.oldPath})`;
  if (file.status === "modified") return `### ${file.path}`;
  return `### ${file.path} (${file.status})`;
}

/** Render within `maxChars`, cutting at a line boundary. `truncated` means the model saw less than the diff. */
export function renderNumberedDiff(files: DiffFile[], maxChars: number): { text: string; truncated: boolean } {
  const lines: string[] = [];
  let used = 0;
  for (const file of files) {
    for (const line of [fileHeading(file), ...numberPatch(file.patch).map((l) => l.text), ""]) {
      if (used + line.length + 1 > maxChars) return { text: lines.join("\n"), truncated: true };
      lines.push(line);
      used += line.length + 1;
    }
  }
  return { text: lines.join("\n"), truncated: false };
}

export function anchorMap(files: DiffFile[]): Map<string, Record<Side, Set<number>>> {
  const out = new Map<string, Record<Side, Set<number>>>();
  for (const file of files) {
    const anchors: Record<Side, Set<number>> = { LEFT: new Set(), RIGHT: new Set() };
    for (const line of numberPatch(file.patch)) {
      if (line.newLine !== null) anchors.RIGHT.add(line.newLine);
      if (line.oldLine !== null) anchors.LEFT.add(line.oldLine);
    }
    out.set(file.path, anchors);
  }
  return out;
}
