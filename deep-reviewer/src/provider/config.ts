// Loads secrets/model.env. Errors name a setting, never a value.

import { readFileSync } from "node:fs";

export interface ModelConfig {
  apiKey: string;
  apiBase: string;
  modelId: string;
  /** USD per million tokens. */
  priceInput: number;
  priceOutput: number;
  extraBody: Record<string, unknown>;
}

function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const equals = trimmed.indexOf("=");
    if (trimmed.startsWith("#") || equals < 1) continue;
    values.set(trimmed.slice(0, equals).trim(), trimmed.slice(equals + 1).trim());
  }
  return values;
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) throw new Error(`${name} is missing from the model settings`);
  return value;
}

function price(values: Map<string, string>, name: string): number {
  const value = Number(required(values, name));
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number`);
  return value;
}

function extraBody(values: Map<string, string>): Record<string, unknown> {
  const text = values.get("MODEL_EXTRA_BODY");
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("MODEL_EXTRA_BODY must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("MODEL_EXTRA_BODY must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function loadModelConfig(path: string): ModelConfig {
  const values = parseEnv(readFileSync(path, "utf8"));
  return {
    apiKey: required(values, "MODEL_API_KEY"),
    apiBase: required(values, "MODEL_API_BASE").replace(/\/+$/, ""),
    modelId: required(values, "MODEL_ID"),
    priceInput: price(values, "MODEL_PRICE_INPUT"),
    priceOutput: price(values, "MODEL_PRICE_OUTPUT"),
    extraBody: extraBody(values),
  };
}
