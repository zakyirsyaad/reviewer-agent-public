// Records what each model call cost. The pilot cap, the benchmark budget and the monthly
// limit all read this file, so a resumed run keeps counting from where it stopped.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

interface LedgerEntry {
  at: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export class BudgetExceeded extends Error {}

const TOKENS_PER_PRICE_UNIT = 1_000_000;

export class Ledger {
  private readonly entries: LedgerEntry[];

  constructor(
    private readonly path: string,
    private readonly priceInput: number,
    private readonly priceOutput: number,
    private readonly budgetUsd: number,
  ) {
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    this.entries = text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as LedgerEntry);
  }

  add(usage: Usage, label: string): void {
    const usd = (usage.inputTokens * this.priceInput + usage.outputTokens * this.priceOutput) / TOKENS_PER_PRICE_UNIT;
    const entry: LedgerEntry = { at: new Date().toISOString(), label, ...usage, usd };
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
    this.entries.push(entry);
  }

  totalUsd(): number {
    return this.entries.reduce((sum, entry) => sum + entry.usd, 0);
  }

  /** `month` is `YYYY-MM`. */
  monthUsd(month: string): number {
    return this.entries.filter((entry) => entry.at.startsWith(month)).reduce((sum, entry) => sum + entry.usd, 0);
  }

  usdFor(label: string): number {
    return this.entries.filter((entry) => entry.label === label).reduce((sum, entry) => sum + entry.usd, 0);
  }

  ensureBudget(): void {
    if (this.totalUsd() >= this.budgetUsd) throw new BudgetExceeded(`budget of $${this.budgetUsd} is spent`);
  }
}
