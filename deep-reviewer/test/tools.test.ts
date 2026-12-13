// The agent's read-only tools: what they refuse, what they cap, and that nothing a model
// passes in can leave the workspace or run a program.

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDenied } from "../src/tools/guard.js";
import { createTools, type Tool } from "../src/tools/tools.js";
import { suite } from "./harness.js";

const t = suite("tools", 5);

const root = mkdtempSync(join(tmpdir(), "tools-test-"));
const outsideMarker = join(tmpdir(), `tools-test-marker-${process.pid}`);
const put = (path: string, body: string | Buffer): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), body);
};
put("src/a.ts", "export const a = 1;\n");
put(".env", "SECRET_VALUE=hunter2\n");
put(".env.example", "SECRET_VALUE=\n");
put(".git/config", "[core]\n");
put(".github/workflows/ci.yml", "jobs:\n  a:\n    runs-on: ubuntu-latest\n");
put("app/secrets/a.txt", "SECRET_VALUE=nested\n");
put("big.txt", Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n"));
put("blob.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
put("latin.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9]));
put("minified.js", `${"x".repeat(3_000_000)}\n`);
put(".ignore", "hidden-by-ignore/\n");
put("hidden-by-ignore/a.ts", "IGNORED_BUT_TRACKED\n");
put("a:b/.env", "COLON_SECRET=hunter3\n");
put("many.txt", Array.from({ length: 120_000 }, (_, i) => `needle ${i}`).join("\n"));
symlinkSync("/etc/hosts", join(root, "link"));

const tools = createTools(root);
const tool = (name: string): Tool => {
  const found = tools.find((x) => x.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};
const read = (path: string, start?: number, end?: number): Promise<string> => tool("read_file").run({ path, start, end });
const list = (path: string): Promise<string> => tool("list_dir").run({ path });
const search = (pattern: string, path_glob?: string): Promise<string> => tool("search").run({ pattern, path_glob });
const refused = async (result: Promise<string>): Promise<boolean> => (await result).startsWith("refused:");

t.section("paths the guard refuses");
{
  t.expect("parent escape refused", await refused(read("../x")), true);
  t.expect("absolute path refused", await refused(read("/etc/hosts")), true);
  t.expect("symlink refused", await refused(read("link")), true);
  t.expect(".env refused", await refused(read(".env")), true);
  t.expect(".git refused", await refused(read(".git/config")), true);
  t.expect("a missing file is refused, not thrown", await refused(read("nope.ts")), true);
  t.expect("a non-string path is refused", await refused(tool("read_file").run({ path: 7 })), true);
}

t.section("the deny-list");
{
  t.expect(".env.example allowed", isDenied(".env.example"), false);
  t.expect(".env.sample allowed", isDenied(".env.sample"), false);
  t.expect(".env.local denied", isDenied("web/.env.local"), true);
  t.expect("nested secrets refused", isDenied("app/secrets/a.txt"), true);
  t.expect("keys denied", isDenied("deploy/server.pem"), true);
  t.expect("case does not help", isDenied(".ENV"), true);
  t.expect("ordinary source allowed", isDenied("src/env.ts"), false);
}

t.section("read_file");
{
  t.expect("reads a file with numbered lines", (await read("src/a.ts")).includes("1| export const a = 1;"), true);
  t.expect("read is capped at 400 lines", (await read("big.txt")).split("\n").length <= 401, true);
  t.expect("start is honoured", (await read("big.txt", 900)).includes("900| line 900"), true);
  t.expect("a range past the end is empty, not an error", await refused(read("big.txt", 5000)), false);
  t.expect("binary gets a refusal, not a crash", await refused(read("blob.bin")), true);
  t.expect("non-UTF-8 gets a refusal, not a crash", await refused(read("latin.txt")), true);
  t.expect("directory gets a refusal, not a crash", await refused(read("src")), true);
  const minified = await read("minified.js");
  t.expect("one huge line cannot flood the model", minified.length < 3000, true);
  t.expect("a cut line says so", minified.includes("[line cut]"), true);
}

t.section("list_dir");
{
  const listing = await list(".");
  t.expect("lists a directory", listing.includes("src/"), true);
  t.expect("list hides denied entries", listing.includes(".env\n"), false);
  t.expect("list shows allowed dotfiles", listing.includes(".env.example"), true);
  t.expect("list hides .git", listing.includes(".git/"), false);
  t.expect("listing a file is refused", await refused(list("src/a.ts")), true);
  t.expect("listing outside is refused", await refused(list("..")), true);
}

t.section("search");
{
  t.expect("finds code", (await search("export const")).includes("src/a.ts:1"), true);
  t.expect("search sees dotfolders", (await search("runs-on")).includes(".github/workflows/ci.yml"), true);
  t.expect("search never shows .env", (await search("SECRET_VALUE")).includes(".env:"), false);
  t.expect("search never shows nested secrets", (await search("SECRET_VALUE")).includes("nested"), false);
  t.expect("search shows .env.example", (await search("SECRET_VALUE")).includes(".env.example"), true);
  t.expect("search does not follow symlinks", (await search("localhost")).includes("no matches"), true);
  t.expect("an option as pattern is only a pattern", (await search(`--pre=touch ${outsideMarker}`)).includes("no matches"), true);
  t.expect("the option did not run", existsSync(outsideMarker), false);
  t.expect("a hostile glob cannot reach outside", (await search("hosts", "../**")).includes("no matches"), true);
  t.expect("a glob narrows the search", (await search("line 5", "src/**")).includes("no matches"), true);
  t.expect("matches are capped at 100", (await search("line")).split("\n").length <= 102, true);
  t.expect("a bad regex is refused, not thrown", await refused(search("(")), true);
  t.expect("a repository .ignore file does not hide code", (await search("IGNORED_BUT_TRACKED")).includes("hidden-by-ignore/a.ts:1:"), true);
  t.expect("a colon in a folder name does not expose a denied file", (await search("COLON_SECRET")).includes("hunter3"), false);
  t.expect("matches read as path:line:text", (await search("export const")).includes("src/a.ts:1:export const a = 1;"), true);
  const flood = await search("needle");
  t.expect("a search with huge output stops early and says so", flood.includes("stopped early"), true);
  t.expect("it still returns matches", flood.includes("many.txt:1:needle 0"), true);
}

rmSync(root, { recursive: true, force: true });
t.finish();
