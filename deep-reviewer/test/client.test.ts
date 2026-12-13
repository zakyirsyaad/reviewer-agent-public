// The streaming model client and the cost ledger, against a fake server. Assembly of partial
// chunks, what counts as a failed call, and that the key never appears in an error.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type ChatMessage, type ModelClient } from "../src/provider/client.js";
import { loadModelConfig, type ModelConfig } from "../src/provider/config.js";
import { BudgetExceeded, Ledger } from "../src/provider/ledger.js";
import { suite } from "./harness.js";

const t = suite("client", 6);

const dir = mkdtempSync(join(tmpdir(), "client-test-"));
const config: ModelConfig = {
  apiKey: "KEY123",
  apiBase: "https://model.test/v1",
  modelId: "test-model",
  priceInput: 1,
  priceOutput: 5,
  extraBody: { enable_thinking: true },
};
const say = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const delta = (d: unknown, finish: string | null = null): string => say({ choices: [{ delta: d, finish_reason: finish }] });
const usageChunk = say({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });

/** Splits mid-line on purpose, since a real stream can break anywhere. */
const stream = (text: string, status = 200): Response => {
  const middle = Math.floor(text.length / 2);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text.slice(0, middle)));
      controller.enqueue(new TextEncoder().encode(text.slice(middle)));
      controller.close();
    },
  });
  return new Response(body, { status });
};

const normal = [
  delta({ role: "assistant", reasoning_content: "think" }),
  delta({ reasoning_content: "ing", content: "hel" }),
  delta({ content: "lo" }),
  delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"pa' } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, "tool_calls"),
  usageChunk,
  "data: [DONE]\n\n",
].join("");

const newLedger = (name: string, budget = 100): Ledger => new Ledger(join(dir, name), 1, 5, budget);
const user: ChatMessage[] = [{ role: "user", content: "hi" }];
const clientWith = (responses: (() => Response)[], ledger = newLedger("a.jsonl"), options: { sessionId?: string } = {}): { client: ModelClient; bodies: Record<string, unknown>[]; headers: Record<string, string>[] } => {
  const bodies: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  let call = 0;
  const fake = (async (_url: string, init: RequestInit): Promise<Response> => {
    bodies.push(JSON.parse(String(init.body)));
    headers.push(init.headers as Record<string, string>);
    const next = responses[Math.min(call, responses.length - 1)];
    call += 1;
    if (!next) throw new Error("no response");
    return next();
  }) as unknown as typeof fetch;
  return { client: createClient(config, ledger, fake, { retryBaseMs: 0, ...options }), bodies, headers };
};
const failure = async (client: ModelClient): Promise<unknown> => client.chat(user, []).then(() => null, (error: unknown) => error);

t.section("assembling a stream");
{
  const { client, bodies } = clientWith([() => stream(normal)]);
  const result = await client.chat(user, []);
  t.expect("content joins across chunks", result.message.content, "hello");
  t.expect("tool call arguments join by index", result.message.tool_calls?.[0]?.function.arguments, '{"path":"a"}');
  t.expect("tool call keeps its id", result.message.tool_calls?.[0]?.id, "call_1");
  t.expect("reasoning_content is kept for the next turn", result.message.reasoning_content, "thinking");
  t.expect("usage is read from the last chunk", result.usage, { inputTokens: 10, outputTokens: 5 });
  t.expect("extra body is sent", bodies[0]?.enable_thinking, true);
  t.expect("usage is requested", bodies[0]?.stream_options, { include_usage: true });
  t.expect("no tools means no tools field", "tools" in (bodies[0] ?? {}), false);
  t.expect("a reply that ended normally is not truncated", result.truncated ?? false, false);
  const cut = [delta({ role: "assistant", content: '{"findings": [{"ti' }, "length"), usageChunk, "data: [DONE]\n\n"].join("");
  const stopped = await clientWith([() => stream(cut)]).client.chat(user, []);
  t.expect("a reply stopped at the output limit says so", stopped.truncated, true);
}

t.section("tools in the request");
{
  const { client, bodies } = clientWith([() => stream(normal)]);
  await client.chat(user, [{ name: "search", description: "d", parameters: { type: "object" }, run: async () => "" }]);
  t.expect("tools use the function form", bodies[0]?.tools, [
    { type: "function", function: { name: "search", description: "d", parameters: { type: "object" } } },
  ]);
}

t.section("provider headers");
{
  const configured = clientWith([() => stream(normal)], undefined, { sessionId: "session-1" });
  await configured.client.chat(user, []);
  await configured.client.chat(user, []);
  t.expect("the client names itself", configured.headers[0]?.["User-Agent"], "deep-reviewer/0.1");
  t.expect("the session header is the configured one", configured.headers[0]?.["x-opencode-session"], "session-1");
  t.expect("the session stays the same across turns", configured.headers[1]?.["x-opencode-session"], "session-1");

  const generated = clientWith([() => stream(normal)]);
  await generated.client.chat(user, []);
  t.expect("a session id is generated when none is given", /^[0-9a-f-]{36}$/.test(String(generated.headers[0]?.["x-opencode-session"])), true);
}

t.section("failed calls");
{
  const noUsage = delta({ content: "x" }, "stop") + "data: [DONE]\n\n";
  t.expect("a missing usage block is an error", (await failure(clientWith([() => stream(noUsage)]).client)) instanceof Error, true);
  const cut = delta({ content: "partial" });
  t.expect("a stream that ends without [DONE] or a finish reason is an error", (await failure(clientWith([() => stream(cut)]).client)) instanceof Error, true);
  // Seen live: a relay answers 200 and sends its upstream's quota error as a stream event.
  const quota = say({ error: { message: "upstream (429): Individual quota reached. Resets in 2h18m." } }) + "data: [DONE]\n\n";
  const quotaFailure = await failure(clientWith([() => stream(quota)]).client);
  t.expect("an error sent in the stream is reported as itself", String((quotaFailure as Error | null)?.message).includes("Individual quota reached"), true);
  const keyed = say({ error: { message: "bad key KEY123" } }) + "data: [DONE]\n\n";
  const keyedFailure = await failure(clientWith([() => stream(keyed)]).client);
  t.expect("a streamed error never contains the key", String(keyedFailure).includes("KEY123"), false);

  const limited = clientWith([() => stream("", 429), () => stream("", 503), () => stream(normal)]);
  const ok = await limited.client.chat(user, []);
  t.expect("429 is retried", limited.bodies.length, 3);
  t.expect("the retry succeeds", ok.message.content, "hello");
  const hopeless = clientWith([() => stream("", 500)]);
  t.expect("retries stop at 3 attempts", [(await failure(hopeless.client)) instanceof Error, hopeless.bodies.length], [true, 3]);

  const denied = clientWith([() => new Response('{"error":"bad key KEY123"}', { status: 401 })]);
  const error = await failure(denied.client);
  t.expect("401 is not retried", denied.bodies.length, 1);
  t.expect("errors name the status", String(error).includes("401"), true);
  t.expect("errors never contain the key", String(error).includes("KEY123"), false);
}

t.section("the ledger");
{
  const ledger = newLedger("cost.jsonl");
  ledger.add({ inputTokens: 5000, outputTokens: 500 }, "find");
  t.expect("cost uses both prices", ledger.totalUsd().toFixed(4), "0.0075");
  t.expect("the record names the stage", readFileSync(join(dir, "cost.jsonl"), "utf8").includes('"label":"find"'), true);
  t.expect("a reopened ledger keeps its total", newLedger("cost.jsonl").totalUsd().toFixed(4), "0.0075");
  t.expect("this month is counted", ledger.monthUsd(new Date().toISOString().slice(0, 7)).toFixed(4), "0.0075");
  t.expect("another month is not", ledger.monthUsd("2001-01"), 0);
  t.expect("cost can be read per label", ledger.usdFor("find").toFixed(4), "0.0075");
  t.expect("an unused label costs nothing", ledger.usdFor("pr-agent"), 0);

  const spent = newLedger("spent.jsonl", 0.001);
  spent.add({ inputTokens: 5000, outputTokens: 0 }, "x");
  const { client, bodies } = clientWith([() => stream(normal)], spent);
  t.expect("a spent budget stops new calls", (await failure(client)) instanceof BudgetExceeded, true);
  t.expect("nothing was sent", bodies.length, 0);

  const counted = newLedger("counted.jsonl");
  await clientWith([() => stream(normal)], counted).client.chat(user, []);
  t.expect("a finished call is recorded", counted.totalUsd() > 0, true);
}

t.section("configuration");
{
  const write = (name: string, body: string): string => {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  };
  const full = "MODEL_API_KEY=abc\nMODEL_API_BASE=https://x.test/v1/\nMODEL_ID=m\nMODEL_PRICE_INPUT=0.3\nMODEL_PRICE_OUTPUT=1.2\n";
  const loaded = loadModelConfig(write("ok.env", `# comment\n${full}MODEL_EXTRA_BODY={"a":1}\n`));
  t.expect("reads the key", loaded.apiKey, "abc");
  t.expect("trims the base URL", loaded.apiBase, "https://x.test/v1");
  t.expect("reads prices as numbers", loaded.priceOutput, 1.2);
  t.expect("reads the extra body", loaded.extraBody, { a: 1 });
  t.expect("the extra body is optional", loadModelConfig(write("min.env", full)).extraBody, {});

  const missing = (() => {
    try {
      loadModelConfig(write("bad.env", "MODEL_API_KEY=sekret\n"));
      return "";
    } catch (error) {
      return String(error);
    }
  })();
  t.expect("a missing setting is named", missing.includes("MODEL_API_BASE"), true);
  t.expect("no value is repeated", missing.includes("sekret"), false);
  let badPrice = false;
  try {
    loadModelConfig(write("price.env", full.replace("0.3", "free")));
  } catch {
    badPrice = true;
  }
  t.expect("a price must be a number", badPrice, true);
}

rmSync(dir, { recursive: true, force: true });
t.finish();
