// A small conformance test for a provider, run before any repository code is sent. It uses a
// synthetic tool and no repository content. Every call carries MODEL_EXTRA_BODY, so a thinking
// setting the provider rejects fails here too.

import type { Tool } from "../tools/tools.js";
import type { ChatMessage, ChatResult, ModelClient } from "./client.js";

export interface CheckLine {
  name: string;
  ok: boolean;
  note: string;
}

const NUMBER_TOOL: Tool = {
  name: "get_number",
  description: "Returns the secret number.",
  parameters: { type: "object", properties: {} },
  run: async () => "7",
};

const PLAIN_PROMPT: ChatMessage[] = [{ role: "user", content: "Reply with the single word ok." }];
const TOOL_PROMPT: ChatMessage[] = [
  { role: "user", content: "Call get_number, then reply with the number it returned." },
];

function line(name: string, ok: boolean, note: string): CheckLine {
  return { name, ok, note };
}

function failed(name: string, error: unknown): CheckLine {
  return line(name, false, error instanceof Error ? error.message : String(error));
}

function toolCheck(first: ChatResult): CheckLine {
  const call = first.message.tool_calls?.[0];
  return call?.function.name === "get_number"
    ? line("tool_round_trip", true, "the model called the tool")
    : line("tool_round_trip", false, "the model did not call the tool");
}

async function passthroughCheck(client: ModelClient, first: ChatResult): Promise<CheckLine> {
  const call = first.message.tool_calls?.[0];
  if (!call) return line("assistant_passthrough", false, "skipped: no tool call to answer");
  const answer: ChatMessage = { role: "tool", tool_call_id: call.id, content: await NUMBER_TOOL.run({}) };
  const second = await client.chat([...TOOL_PROMPT, first.message, answer], [NUMBER_TOOL]);
  return (second.message.content ?? "").includes("7")
    ? line("assistant_passthrough", true, "the provider accepted the assistant message unchanged")
    : line("assistant_passthrough", false, "the reply did not use the tool result");
}

export async function runProviderCheck(client: ModelClient): Promise<CheckLine[]> {
  const report: CheckLine[] = [];
  try {
    const plain = await client.chat(PLAIN_PROMPT, []);
    report.push(line("streaming", Boolean(plain.message.content), "stream assembled"));
    report.push(line("usage", plain.usage.inputTokens > 0 && plain.usage.outputTokens > 0, "usage reported"));
  } catch (error) {
    report.push(failed("streaming", error), failed("usage", error));
  }
  try {
    const first = await client.chat(TOOL_PROMPT, [NUMBER_TOOL]);
    report.push(toolCheck(first));
    report.push(await passthroughCheck(client, first));
  } catch (error) {
    const missing = ["tool_round_trip", "assistant_passthrough"].filter((name) => !report.some((c) => c.name === name));
    report.push(...missing.map((name) => failed(name, error)));
  }
  return report;
}
