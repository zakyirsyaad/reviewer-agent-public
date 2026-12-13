// The provider conformance check, against scripted fake clients.

import type { ChatMessage, ChatResult, ModelClient } from "../src/provider/client.js";
import { runProviderCheck } from "../src/provider/check.js";
import { suite } from "./harness.js";

const t = suite("check", 2);

const usage = { inputTokens: 10, outputTokens: 5 };
const toolReply: ChatResult = {
  message: {
    role: "assistant",
    content: null,
    reasoning_content: "kept",
    tool_calls: [{ id: "c1", type: "function", function: { name: "get_number", arguments: "{}" } }],
  },
  usage,
};
const text = (content: string): ChatResult => ({ message: { role: "assistant", content }, usage });

function scripted(reply: (messages: ChatMessage[], toolCount: number) => ChatResult): { client: ModelClient; calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  return {
    calls,
    client: {
      async chat(messages, tools) {
        calls.push(messages);
        return reply(messages, tools.length);
      },
    },
  };
}

const conforming = (messages: ChatMessage[], toolCount: number): ChatResult => {
  if (messages.at(-1)?.role === "tool") return text("The number is 7");
  return toolCount > 0 ? toolReply : text("ok");
};

t.section("a conforming provider");
{
  const { client, calls } = scripted(conforming);
  const report = await runProviderCheck(client);
  t.expect("names every check", report.map((c) => c.name), ["streaming", "usage", "tool_round_trip", "assistant_passthrough"]);
  t.expect("all pass", report.every((c) => c.ok), true);
  const secondCall = calls.find((m) => m.at(-1)?.role === "tool");
  t.expect("passthrough resends the assistant message unchanged", secondCall?.[1]?.reasoning_content, "kept");
  t.expect("the tool answer is sent back", secondCall?.at(-1)?.content, "7");
}

t.section("failures");
{
  const failing = await runProviderCheck(scripted(() => text("no tool here")).client);
  t.expect("a client that never calls the tool fails the round trip", failing.find((c) => c.name === "tool_round_trip")?.ok, false);
  const noUsage = await runProviderCheck(scripted((m, n) => ({ ...conforming(m, n), usage: { inputTokens: 0, outputTokens: 0 } })).client);
  t.expect("zero usage fails", noUsage.find((c) => c.name === "usage")?.ok, false);
  const broken: ModelClient = {
    async chat() {
      throw new Error("the provider answered 401");
    },
  };
  const down = await runProviderCheck(broken);
  t.expect("a dead provider is reported, not thrown", down.every((c) => !c.ok), true);
  t.expect("the note says why", down[0]?.note.includes("401"), true);
}

t.finish();
