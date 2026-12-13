// A streaming client for any OpenAI-compatible endpoint. Long thinking only survives on a
// stream, and assistant messages keep every field the provider sent, because some providers
// reject the next turn unless fields such as `reasoning_content` come back unchanged.

import { randomUUID } from "node:crypto";
import type { Tool } from "../tools/tools.js";
import type { ModelConfig } from "./config.js";
import type { Ledger, Usage } from "./ledger.js";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  [extra: string]: unknown;
}

export interface ChatResult {
  message: ChatMessage;
  usage: Usage;
  /** The provider stopped the reply at its output limit, so the content may be cut short. */
  truncated?: boolean;
}

export interface ModelClient {
  chat(messages: ChatMessage[], tools: Tool[], signal?: AbortSignal): Promise<ChatResult>;
}

interface StreamDelta {
  content?: string | null;
  tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
  [extra: string]: unknown;
}

interface StreamEvent {
  choices?: { delta?: StreamDelta; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  /** A relay can answer 200 and send its upstream's failure as an event. */
  error?: { message?: string } | null;
}

const MAX_ATTEMPTS = 3;
const CALL_TIMEOUT_MS = 900_000;
const MAX_ERROR_BODY_CHARS = 300;
const STANDARD_DELTA_FIELDS = new Set(["role", "content", "tool_calls"]);

class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

class StreamAssembler {
  private content = "";
  private readonly toolCalls: ToolCall[] = [];
  private readonly extras: Record<string, string> = {};
  private usage: Usage | null = null;
  private finished = false;
  private truncated = false;
  private error: string | null = null;

  accept(event: StreamEvent): void {
    if (event.error) this.error = event.error.message ?? "no message";
    if (event.usage) {
      this.usage = { inputTokens: event.usage.prompt_tokens ?? 0, outputTokens: event.usage.completion_tokens ?? 0 };
    }
    for (const choice of event.choices ?? []) {
      if (choice.finish_reason) this.finished = true;
      if (choice.finish_reason === "length") this.truncated = true;
      const delta = choice.delta ?? {};
      this.content += delta.content ?? "";
      for (const part of delta.tool_calls ?? []) this.acceptToolCall(part);
      for (const [key, value] of Object.entries(delta)) {
        if (!STANDARD_DELTA_FIELDS.has(key) && typeof value === "string") {
          this.extras[key] = (this.extras[key] ?? "") + value;
        }
      }
    }
  }

  markDone(): void {
    this.finished = true;
  }

  private acceptToolCall(part: NonNullable<StreamDelta["tool_calls"]>[number]): void {
    const call = (this.toolCalls[part.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
    call.id ||= part.id ?? "";
    call.function.name += part.function?.name ?? "";
    call.function.arguments += part.function?.arguments ?? "";
  }

  result(): ChatResult {
    if (this.error !== null) throw new ProviderError(`the provider sent an error: ${this.error.slice(0, MAX_ERROR_BODY_CHARS)}`, false);
    if (!this.finished) throw new ProviderError("the model stream ended early", true);
    if (!this.usage) throw new ProviderError("the provider did not report token usage", false);
    const message: ChatMessage = { role: "assistant", content: this.content === "" ? null : this.content, ...this.extras };
    if (this.toolCalls.length > 0) message.tool_calls = this.toolCalls.filter(Boolean);
    return this.truncated ? { message, usage: this.usage, truncated: true } : { message, usage: this.usage };
  }
}

async function readStream(response: Response): Promise<ChatResult> {
  if (!response.body) throw new ProviderError("the provider sent no body", true);
  const assembler = new StreamAssembler();
  const decoder = new TextDecoder();
  let buffer = "";
  const acceptLine = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const data = line.slice("data:".length).trim();
    if (data === "[DONE]") assembler.markDone();
    else if (data !== "") assembler.accept(JSON.parse(data) as StreamEvent);
  };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    lines.forEach(acceptLine);
  }
  acceptLine(buffer);
  return assembler.result();
}

function toolSchema(tool: Tool): object {
  return { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export function createClient(
  config: ModelConfig,
  ledger: Ledger,
  fetchImpl: typeof fetch = fetch,
  options: { retryBaseMs?: number; sessionId?: string } = {},
): ModelClient {
  const retryBaseMs = options.retryBaseMs ?? 2000;
  const sessionId = options.sessionId ?? randomUUID();
  const redact = (text: string): string => text.split(config.apiKey).join("[redacted]");

  async function attempt(messages: ChatMessage[], tools: Tool[], signal?: AbortSignal): Promise<ChatResult> {
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const body: Record<string, unknown> = {
      ...config.extraBody,
      model: config.modelId,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (tools.length > 0) body.tools = tools.map(toolSchema);
    const response = await fetchImpl(`${config.apiBase}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "deep-reviewer/0.1",
        "x-opencode-session": sessionId,
      },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const detail = redact((await response.text()).slice(0, MAX_ERROR_BODY_CHARS));
      throw new ProviderError(`the provider answered ${response.status}: ${detail}`, response.status === 429 || response.status >= 500);
    }
    return readStream(response);
  }

  return {
    async chat(messages, tools, signal) {
      ledger.ensureBudget();
      for (let tries = 1; ; tries += 1) {
        try {
          const result = await attempt(messages, tools, signal);
          ledger.add(result.usage, config.modelId);
          return result;
        } catch (error) {
          if (signal?.aborted) throw error;
          const retryable = !(error instanceof ProviderError) || error.retryable;
          if (!retryable || tries >= MAX_ATTEMPTS) {
            throw new Error(redact(error instanceof Error ? error.message : String(error)));
          }
          await delay(retryBaseMs * 2 ** (tries - 1));
        }
      }
    },
  };
}
