// Diff parsing: paths for renames and deletions, numbers on both sides, and which lines
// can carry an inline comment.

import { anchorMap, hunkAt, parseUnifiedDiff, renderNumberedDiff, withoutFiles } from "../src/diff.js";
import { suite } from "./harness.js";

const t = suite("diff", 5);

const SAMPLE = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " keep",
  "-old line",
  "+new line",
  " tail",
  "diff --git a/src/old.ts b/src/new.ts",
  "similarity index 90%",
  "rename from src/old.ts",
  "rename to src/new.ts",
  "--- a/src/old.ts",
  "+++ b/src/new.ts",
  "@@ -1 +1 @@",
  "-x",
  "+y",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "deleted file mode 100644",
  "index 333..000",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-one",
  "-two",
  "diff --git a/src/fresh.ts b/src/fresh.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/fresh.ts",
  "@@ -0,0 +1 @@",
  "+hello",
  "diff --git a/src/moved.ts b/src/moved2.ts",
  "similarity index 100%",
  "rename from src/moved.ts",
  "rename to src/moved2.ts",
].join("\n");

const files = parseUnifiedDiff(SAMPLE);
const render = renderNumberedDiff(files, 100_000);

t.section("paths and status");
{
  t.expect("all files are found", files.map((f) => f.path), ["src/a.ts", "src/new.ts", "src/gone.ts", "src/fresh.ts", "src/moved2.ts"]);
  t.expect("modified status", files[0]?.status, "modified");
  t.expect("rename keeps both paths", files[1]?.oldPath, "src/old.ts");
  t.expect("new path is the anchor key", files[1]?.path, "src/new.ts");
  t.expect("deleted file status", files[2]?.status, "deleted");
  t.expect("added file status", files[3]?.status, "added");
  t.expect("a pure rename has no patch", files[4]?.patch, "");
  t.expect("an empty diff has no files", parseUnifiedDiff(""), []);

  // git ends these header lines with a tab when the name holds a space.
  const spaced = ["diff --git a/my file.ts b/my file.ts", "--- a/my file.ts\t", "+++ b/my file.ts\t", "@@ -1 +1 @@", "-a", "+b"].join("\n");
  t.expect("a path with a space loses git's trailing tab", parseUnifiedDiff(spaced)[0]?.path, "my file.ts");
  t.expect("its lines can still be anchored", anchorMap(parseUnifiedDiff(spaced)).get("my file.ts")?.RIGHT.has(1), true);
  const gone = ["diff --git a/gone file.ts b/gone file.ts", "deleted file mode 100644", "--- a/gone file.ts\t", "+++ /dev/null", "@@ -1 +0,0 @@", "-a"].join("\n");
  t.expect("a deleted path with a space too", parseUnifiedDiff(gone)[0]?.path, "gone file.ts");
  const quoted = ['diff --git "a/tab\\there.ts" "b/tab\\there.ts"', '--- "a/tab\\there.ts"', '+++ "b/tab\\there.ts"', "@@ -1 +1 @@", "-a", "+b"].join("\n");
  t.expect("a quoted path is unescaped", parseUnifiedDiff(quoted)[0]?.path, "tab\there.ts");
}

t.section("anchors");
{
  const anchors = anchorMap(files);
  t.expect("added line anchors RIGHT", anchors.get("src/a.ts")?.RIGHT.has(2), true);
  t.expect("removed line anchors LEFT at its old number", anchors.get("src/a.ts")?.LEFT.has(2), true);
  t.expect("context anchors RIGHT", anchors.get("src/a.ts")?.RIGHT.has(1), true);
  t.expect("context does not anchor LEFT", anchors.get("src/a.ts")?.LEFT.has(1), false);
  t.expect("a deleted file has no RIGHT anchors", anchors.get("src/gone.ts")?.RIGHT.size, 0);
  t.expect("a deleted file anchors each LEFT line", anchors.get("src/gone.ts")?.LEFT.size, 2);
}

t.section("rendering");
{
  t.expect("removed lines are numbered", render.text.includes("-    2| old line"), true);
  t.expect("added lines are numbered", render.text.includes("+    2| new line"), true);
  t.expect("file headers are present", render.text.includes("### src/new.ts (renamed from src/old.ts)"), true);
  t.expect("nothing is cut within budget", render.truncated, false);
  t.expect("over budget is flagged", renderNumberedDiff(files, 10).truncated, true);
}

t.section("the hunk around a line");
{
  const a = files[0];
  if (!a) throw new Error("no file");
  t.expect("it holds the numbered line on the right", hunkAt(a, "RIGHT", 2)?.includes("+    2| new line"), true);
  t.expect("a removed line is found on the left", hunkAt(a, "LEFT", 2)?.includes("-    2| old line"), true);
  t.expect("a line outside every hunk has none", hunkAt(a, "RIGHT", 90), null);
  const twoHunks = parseUnifiedDiff(["diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1 +1 @@", "-a", "+b", "@@ -9 +9 @@", "-c", "+d"].join("\n"));
  t.expect("only the hunk with the line is returned", hunkAt(twoHunks[0] as (typeof twoHunks)[0], "RIGHT", 9)?.includes("+    1| b"), false);
  const long = ["diff --git a/c.ts b/c.ts", "new file mode 100644", "--- /dev/null", "+++ b/c.ts", "@@ -0,0 +1,1000 @@", ...Array.from({ length: 1000 }, (_, i) => `+line ${i + 1}`)].join("\n");
  const hunk = hunkAt(parseUnifiedDiff(long)[0] as (typeof twoHunks)[0], "RIGHT", 900) ?? "";
  t.expect("a long hunk keeps the line", hunk.includes("+  900| line 900"), true);
  t.expect("and only what is near it", hunk.split("\n").length < 300, true);
}

t.section("leaving files out of a diff");
{
  const isEnv = (path: string): boolean => path.endsWith(".env");
  const envChange = ["diff --git a/.env b/.env", "--- a/.env", "+++ b/.env", "@@ -1 +1 @@", "-KEY=old", "+KEY=new"].join("\n");
  const renamedAway = ["diff --git a/.env b/config.txt", "similarity index 90%", "rename from .env", "rename to config.txt", "--- a/.env", "+++ b/config.txt", "@@ -1 +1 @@", "-KEY=a", "+KEY=b"].join("\n");
  const mixed = withoutFiles(`${envChange}\n${SAMPLE}\n`, isEnv);
  t.expect("the file's content is gone", mixed.text.includes("KEY="), false);
  t.expect("the others stay whole", parseUnifiedDiff(mixed.text).map((f) => f.path), files.map((f) => f.path));
  t.expect("what was left out is named", mixed.omitted, [".env"]);
  t.expect("a rename away from a matching name is left out too", withoutFiles(renamedAway, isEnv).text, "");
  t.expect("nothing to omit changes nothing", withoutFiles(`${SAMPLE}\n`, isEnv), { text: `${SAMPLE}\n`, omitted: [] });
}

t.finish();
