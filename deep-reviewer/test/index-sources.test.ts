import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSourceFiles, readSourceFile } from "../src/index/sources.js";
import { ToolRefused } from "../src/tools/guard.js";
import { suite } from "./harness.js";

const t = suite("index-sources", 3);
const tree = mkdtempSync(join(tmpdir(), "index-sources-"));
const put = (path: string, body: string | Buffer): void => {
  mkdirSync(join(tree, path, ".."), { recursive: true });
  writeFileSync(join(tree, path), body);
};

put("src/a.ts", "export function rewindSession() {}\n");
put("src/b.tsx", "export const B = 1;\n");
put("src/main.rs", "pub fn main() {}\n");
put("src/c.js", "export const C = 1;\n");
put(".env", "SECRET=1\n");
put("secrets/x.ts", "export const x = 1;\n");
put("node_modules/pkg/index.ts", "export const p = 1;\n");
put("big.ts", "x".repeat(2_000_001));
put("blob.ts", Buffer.from([0, 1, 2, 3]));
symlinkSync("/etc/hosts", join(tree, "link.ts"));

const refused = async (result: Promise<string>): Promise<boolean> =>
  result.then(() => false, (error: unknown) => error instanceof ToolRefused);

t.section("listing");
{
  const files = await listSourceFiles(tree);
  t.expect("TS, TSX and Rust are listed", files, ["src/a.ts", "src/b.tsx", "src/main.rs"]);
  t.expect("a denied file is skipped", files.includes(".env"), false);
  t.expect("node_modules is skipped", files.some((file) => file.startsWith("node_modules/")), false);
}

t.section("reading refusals");
{
  t.expect("a denied file is refused", await refused(readSourceFile(tree, ".env")), true);
  t.expect("a symlink is refused", await refused(readSourceFile(tree, "link.ts")), true);
  t.expect("a binary file is refused", await refused(readSourceFile(tree, "blob.ts")), true);
  t.expect("a file over 2 MB is refused", await refused(readSourceFile(tree, "big.ts")), true);
}

t.section("reading a source file");
{
  t.expect("a normal source file is read", (await readSourceFile(tree, "src/a.ts")).includes("rewindSession"), true);
}

rmSync(tree, { recursive: true, force: true });
t.finish();
