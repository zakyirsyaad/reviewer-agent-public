// Run from deep-reviewer/: npx tsx bin/provider-check.ts
// Calls the live provider. Spends a few cents at most, and sends no repository content.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProviderCheck } from "../src/provider/check.js";
import { createClient } from "../src/provider/client.js";
import { loadModelConfig } from "../src/provider/config.js";
import { Ledger } from "../src/provider/ledger.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_BUDGET_USD = 0.1;

const config = loadModelConfig(resolve(PACKAGE_ROOT, "..", "secrets", "model.env"));
const ledger = new Ledger(join(PACKAGE_ROOT, "benchmark", "data", "provider-check.jsonl"), config.priceInput, config.priceOutput, CHECK_BUDGET_USD);
const report = await runProviderCheck(createClient(config, ledger));

for (const check of report) {
  process.stdout.write(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.note}\n`);
}
process.exitCode = report.every((check) => check.ok) ? 0 : 1;
