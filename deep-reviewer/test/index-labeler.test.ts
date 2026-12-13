import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intersectLabels, labelKeyFiles, parseLabels } from "../src/index/labeler.js";
import type { ChatResult, ModelClient } from "../src/provider/client.js";
import { suite } from "./harness.js";

const t = suite("index-labeler", 4);
const tree = mkdtempSync(join(tmpdir(), "index-labeler-"));
let prompt = "";
const model = (files: object[]): ModelClient => ({
  async chat(messages): Promise<ChatResult> {
    prompt = messages.map((message) => String(message.content ?? "")).join("\n");
    return {
      message: { role: "assistant", content: JSON.stringify({ files }) },
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  },
});
const input = { tree, title: "Review a change", description: "It changes a caller", diffText: "diff --git a/x b/x" };

t.section("one run");
{
  const a = await labelKeyFiles(
    input,
    model([
      { path: "src/lib/a.ts", reason: "caller", confidence: "high" },
      { path: "src/lib/b.ts", reason: "peer", confidence: "high" },
    ]),
  );
  t.expect("a model returns its files", a.map((file) => file.path), ["src/lib/a.ts", "src/lib/b.ts"]);
  t.expect("the prompt says not to use the index", prompt.includes("Do not use any repository index"), true);
  t.expect("the prompt asks for files outside the diff", prompt.includes("outside the diff"), true);
}

t.section("intersection and denied paths");
{
  const a = await labelKeyFiles(
    input,
    model([
      { path: "src/lib/a.ts", reason: "caller", confidence: "high" },
      { path: "src/lib/b.ts", reason: "peer", confidence: "high" },
    ]),
  );
  const b = await labelKeyFiles(
    input,
    model([
      { path: "src/lib/a.ts", reason: "caller", confidence: "medium" },
      { path: "src/lib/b.ts", reason: "peer", confidence: "low" },
    ]),
  );
  t.expect("only high and medium survive the intersection", intersectLabels(a, b).map((file) => file.path), ["src/lib/a.ts"]);
  t.expect("a denied path is dropped", parseLabels(JSON.stringify({ files: [{ path: ".env", reason: "x", confidence: "high" }] })), []);
}

t.section("a denied diff");
{
  const envDiff = [
    "diff --git a/.env b/.env",
    "--- a/.env",
    "+++ b/.env",
    "@@ -1 +1 @@",
    "-API=old",
    "+API=secret-value",
  ].join("\n");
  const leaky = await labelKeyFiles(
    { ...input, diffText: envDiff },
    model([{ path: "src/lib/a.ts", reason: "caller", confidence: "high" }]),
  );
  t.expect("a denied diff never reaches the labeler", prompt.includes("secret-value"), false);
  t.expect("the allowed result still returns", leaky.length, 1);
}

t.section("malformed json");
{
  const paths = (text: string): unknown => {
    try {
      return parseLabels(text)?.map((label) => label.path);
    } catch (error) {
      return `threw ${(error as Error).name}`;
    }
  };
  t.expect("a null entry is skipped, not a crash", paths('{"files":[null]}'), []);
  t.expect(
    "a valid entry beside a null survives",
    paths('{"files":[{"path":"src/lib/a.ts","reason":"caller","confidence":"high"},null]}'),
    ["src/lib/a.ts"],
  );
}

rmSync(tree, { recursive: true, force: true });
t.finish();
