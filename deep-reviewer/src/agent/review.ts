// One review: list candidate bugs from the diff in one request, then try to refute each in a fresh
// context that has the repository tools. A rejection is kept in the result, so the benchmark can
// see any real bug the verifier lost. On the pilot, a finder with tools spent its whole budget
// investigating and then listed nothing, so the tools are only where a claim is checked.

import { readFile, stat } from "node:fs/promises";
import { buildContext } from "../index/context.js";
import type { RepoIndex } from "../index/types.js";
import { hunkAt, parseUnifiedDiff, renderNumberedDiff, withoutFiles, type DiffFile } from "../diff.js";
import type { ChatMessage, ModelClient } from "../provider/client.js";
import { BudgetExceeded } from "../provider/ledger.js";
import { isDenied, resolveInside } from "../tools/guard.js";
import { createTools, type Tool } from "../tools/tools.js";
import { EFFORT, type Effort } from "./effort.js";
import { parseFindings, rankFindings, validateFindings, type Dropped, type Finding, type Verdict } from "./findings.js";
import { EmptyReply, runToolLoop } from "./loop.js";
import { FIND_SYSTEM_PROMPT, findUserPrompt, JSON_RETRY_PROMPT, MERGE_SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT, verifyUserPrompt } from "./prompts.js";
import { sanitizeFinding, sanitizeText, secretRule } from "./sanitize.js";

export const MAX_VERIFY = 20;
export const VERIFY_CONCURRENCY = 5;
export const VERIFY_MS = 600_000;
export const DEFAULT_MAX_DIFF_CHARS = 1_000_000;
const MAX_VERIFY_HUNK_CHARS = 20_000;
const FIND_PROMPT_BUDGET = 100_000;
const MAX_RELATED_CHARS = 60_000;
const RELATED_HEADER_CHARS = 80;
const MAX_CHANGED_FILE_BYTES = 2_000_000;
const DEFAULT_MAX_TOKENS = 4_000_000;
const CONTEXT_NUMBER_WIDTH = 6;
const FIND_CONCURRENCY = 4;

export interface ReviewInput {
  title: string;
  description: string;
  diffText: string;
  rules: { path: string; text: string }[];
  reviewDate: string;
  workspaceDir: string;
  /** The commit the workspace was exported from. The index is used only when it matches. */
  commit: string;
  index?: RepoIndex;
}

export interface ReviewOptions {
  maxTokens?: number;
  maxDiffChars?: number;
  /** Find requests run side by side, their candidates pooled. One answer varies a lot between runs. */
  findSamples?: number;
  /** Characters of the changed files, read at the head, that the finder sees beside the diff. 0 shows none. */
  maxContextChars?: number;
  /**
   * Client for the find requests, when they need other settings. Live, a big find prompt at a high
   * reasoning effort reasoned into the output cap and was cut, while the small verify prompts were fine.
   */
  finder?: ModelClient;
  /**
   * Split the find stage into prompts of about this many characters of diff and context, files kept
   * whole and in diff order. Live, a big find prompt at a high effort reasoned into the output cap.
   */
  findChunkChars?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export interface Rejection {
  finding: Finding;
  reason: string;
}

export interface ReviewResult {
  status: "complete" | "incomplete";
  findings: Finding[];
  unplaced: Finding[];
  rejected: Rejection[];
  dropped: Dropped[];
  toolCalls: number;
  /** Verifier calls the provider failed. A later run may do better, unlike a spent budget. */
  verifyErrors: number;
}

interface VerifyOutcome {
  verdict: Verdict | "REJECTED";
  reason: string;
  toolCalls: number;
  settled: boolean;
  errored: boolean;
}

const UNVERIFIED: VerifyOutcome = { verdict: "PLAUSIBLE", reason: "not verified", toolCalls: 0, settled: false, errored: false };

type ParsedVerdict = Pick<VerifyOutcome, "verdict" | "reason">;

function parseVerdict(text: string): ParsedVerdict | null {
  try {
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { verdict?: unknown; reason?: unknown };
    const { verdict, reason } = parsed;
    if (verdict !== "CONFIRMED" && verdict !== "PLAUSIBLE" && verdict !== "REJECTED") return null;
    return { verdict, reason: typeof reason === "string" ? reason : "" };
  } catch {
    return null;
  }
}

/** Evidence files, read through the guard: a denied path reads as missing, so it cannot back a quote. */
async function readEvidence(root: string, raw: unknown[]): Promise<Map<string, string>> {
  const paths = new Set<string>();
  for (const item of raw) {
    const evidence = (item as { evidence?: unknown } | null)?.evidence;
    if (!Array.isArray(evidence)) continue;
    for (const entry of evidence as { path?: unknown }[]) {
      if (typeof entry?.path === "string") paths.add(entry.path);
    }
  }
  const files = new Map<string, string>();
  for (const path of paths) {
    try {
      files.set(path, await readFile(await resolveInside(root, path), "utf8"));
    } catch {
      continue;
    }
  }
  return files;
}

/** `cut` means a reply hit the output limit, so a list that parsed may still be missing candidates. */
async function findCandidates(messages: ChatMessage[], client: ModelClient, signal?: AbortSignal): Promise<{ raw: unknown[]; cut: boolean }> {
  const first = await client.chat(messages, [], signal);
  const found = first.message.content ?? "";
  const parsed = parseFindings(found);
  if (parsed) return { raw: parsed.findings, cut: first.truncated === true };
  // Seen live: an empty reply, or the model's own reasoning cut off mid-sentence. Neither is an answer
  // worth correcting, and echoing it back only grows the prompt, so the same request goes again.
  const retry = await client.chat(messages, [], signal);
  const second = parseFindings(retry.message.content ?? "");
  if (!second) throw new Error("the model did not return findings in the required format");
  return { raw: second.findings, cut: first.truncated === true || retry.truncated === true };
}

/** A sample that fails costs only itself, unless the budget is spent or the review was stopped. */
async function findAll(messages: ChatMessage[], client: ModelClient, samples: number, signal?: AbortSignal): Promise<{ raw: unknown[]; cut: boolean }> {
  const settled = await Promise.allSettled(Array.from({ length: samples }, () => findCandidates(messages, client, signal)));
  const fatal = settled.find((result) => result.status === "rejected" && (signal?.aborted || result.reason instanceof BudgetExceeded));
  if (fatal?.status === "rejected") throw fatal.reason;
  const found = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const failed = settled.find((result) => result.status === "rejected");
  if (found.length === 0 && failed?.status === "rejected") throw failed.reason;
  const seen = new Set<string>();
  const raw = found.flatMap((sample) => sample.raw).filter((item) => {
    const key = JSON.stringify(item ?? null);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { raw, cut: found.some((sample) => sample.cut) || failed !== undefined };
}

const findMessages = (prompt: string): ChatMessage[] => [
  { role: "system", content: FIND_SYSTEM_PROMPT },
  { role: "user", content: prompt },
];

/**
 * One find prompt per chunk, a few at a time. A chunk that fails costs only itself and marks the review
 * incomplete; when every chunk fails, the review fails, as one prompt alone would.
 */
async function findInChunks(prompts: string[], client: ModelClient, samples: number, signal?: AbortSignal): Promise<{ raw: unknown[]; cut: boolean }> {
  const results: ({ raw: unknown[]; cut: boolean } | { error: unknown })[] = prompts.map(() => ({ raw: [], cut: true }));
  const queue = prompts.map((prompt, index) => ({ prompt, index }));
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try {
        results[next.index] = await findAll(findMessages(next.prompt), client, samples, signal);
      } catch (error) {
        if (signal?.aborted || error instanceof BudgetExceeded) throw error;
        results[next.index] = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FIND_CONCURRENCY, prompts.length) }, worker));
  const found = results.flatMap((result) => ("error" in result ? [] : [result]));
  const failed = results.find((result) => "error" in result);
  if (found.length === 0 && failed && "error" in failed) throw failed.error;
  return { raw: found.flatMap((result) => result.raw), cut: failed !== undefined || found.some((result) => result.cut) };
}

/** Files in diff order, packed while their diff and context fit in `maxChars`. A bigger file is a chunk alone. */
async function chunkFiles(
  files: DiffFile[],
  maxChars: number,
  contextFor: (chunk: DiffFile[]) => Promise<{ text: string; left: number } | undefined>,
): Promise<DiffFile[][]> {
  const chunks: DiffFile[][] = [];
  let current: DiffFile[] = [];
  let used = 0;
  for (const file of files) {
    const size = renderNumberedDiff([file], Number.MAX_SAFE_INTEGER).text.length + ((await contextFor([file]))?.text.length ?? 0);
    if (current.length > 0 && used + size > maxChars) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(file);
    used += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function parseGroups(text: string, count: number): number[][] | null {
  try {
    const { groups } = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { groups?: unknown };
    if (!Array.isArray(groups) || !groups.every((group) => Array.isArray(group) && group.every(Number.isInteger))) return null;
    const indexes = (groups as number[][]).flat();
    const complete = indexes.length === count && new Set(indexes).size === count && indexes.every((index) => index >= 0 && index < count);
    return complete ? (groups as number[][]) : null;
  } catch {
    return null;
  }
}

/**
 * Pooled samples list one bug several times, worded and anchored differently. The model groups them,
 * and each group keeps its first-ranked candidate. A group only merges within one file, so a wrong or
 * steered answer cannot hide a bug elsewhere, and an answer that does not place every candidate merges nothing.
 */
async function mergeDuplicates(candidates: Finding[], placed: Set<Finding>, client: ModelClient, signal?: AbortSignal): Promise<{ kept: Finding[]; merged: Finding[] }> {
  if (candidates.length < 2) return { kept: candidates, merged: [] };
  const listed = candidates.map((finding, index) => ({
    index,
    path: finding.anchor.path,
    line: finding.anchor.line,
    title: finding.title,
    explanation: finding.explanation,
    failure_scenario: finding.failure_scenario,
  }));
  let reply: string;
  try {
    const messages: ChatMessage[] = [
      { role: "system", content: MERGE_SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(listed, null, 2) },
    ];
    reply = (await client.chat(messages, [], signal)).message.content ?? "";
  } catch (error) {
    if (signal?.aborted || error instanceof BudgetExceeded) throw error;
    return { kept: candidates, merged: [] }; // grouping only saves work, so a failure must not cost a candidate
  }
  const groups = parseGroups(reply, candidates.length);
  if (!groups) return { kept: candidates, merged: [] };
  const keep = new Set<number>();
  for (const group of groups) {
    const firstInFile = new Map<string, number>();
    for (const index of [...group].sort((a, b) => a - b)) {
      const path = candidates[index]?.anchor.path ?? "";
      const current = firstInFile.get(path);
      const candidate = candidates[index];
      const currentCandidate = current === undefined ? undefined : candidates[current];
      if (current === undefined || (currentCandidate && candidate && !placed.has(currentCandidate) && placed.has(candidate))) {
        firstInFile.set(path, index);
      }
    }
    for (const index of firstInFile.values()) keep.add(index);
  }
  return {
    kept: candidates.filter((_, index) => keep.has(index)),
    merged: candidates.filter((_, index) => !keep.has(index)),
  };
}

/**
 * The same anchor and title is one finding. Pooled samples get a semantic grouping call later;
 * a single reply has none, so identical claims are collapsed here, after validation.
 */
function collapseDuplicates(findings: Finding[], placed: Set<Finding>): { kept: Finding[]; merged: Finding[] } {
  const byKey = new Map<string, Finding>();
  for (const finding of findings) {
    const key = `${finding.anchor.path}\u0000${finding.anchor.line}\u0000${finding.title}`;
    const old = byKey.get(key);
    if (!old) {
      byKey.set(key, finding);
      continue;
    }
    if (!placed.has(old) && placed.has(finding)) byKey.set(key, finding);
  }
  const kept = [...byKey.values()];
  const keep = new Set(kept);
  return { kept, merged: findings.filter((finding) => !keep.has(finding)) };
}

/** The changed files at the head, numbered, while they fit. Read through the guard like any tool. */
async function changedFiles(root: string, files: DiffFile[], maxChars: number): Promise<{ text: string; left: number }> {
  const blocks: string[] = [];
  let used = 0;
  let left = 0;
  for (const file of files) {
    if (file.status === "deleted" || isDenied(file.path)) continue;
    let full: string;
    try {
      full = await resolveInside(root, file.path);
    } catch {
      continue;
    }
    let size: number;
    try {
      size = (await stat(full)).size;
    } catch {
      continue;
    }
    if (size > MAX_CHANGED_FILE_BYTES) {
      left += 1;
      continue;
    }
    let content: string;
    try {
      content = await readFile(full, "utf8");
    } catch {
      continue;
    }
    if (content.includes("\0")) continue;
    const numbered = content.replace(/\n$/, "").split("\n").map((line, i) => `${String(i + 1).padStart(CONTEXT_NUMBER_WIDTH)}| ${line}`);
    const block = `--- ${file.path} ---\n${numbered.join("\n")}`;
    if (used + block.length > maxChars) {
      left += 1;
      continue;
    }
    blocks.push(block);
    used += block.length;
  }
  return { text: blocks.join("\n"), left };
}

async function verifyOne(
  prompt: string,
  client: ModelClient,
  tools: Tool[],
  maxToolCalls: number,
  deadline: number,
  now: () => number,
  options: ReviewOptions,
): Promise<VerifyOutcome> {
  const remaining = deadline - now();
  if (remaining <= 0) return UNVERIFIED;
  const messages: ChatMessage[] = [
    { role: "system", content: VERIFY_SYSTEM_PROMPT },
    { role: "user", content: prompt },
  ];
  try {
    const result = await runToolLoop({
      client,
      tools,
      messages,
      maxToolCalls,
      maxMs: remaining,
      maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
      now,
      signal: options.signal,
    });
    const verdict = parseVerdict(result.text) ?? (await retryVerdict(messages, result.text, client, options.signal));
    return verdict ? { ...verdict, toolCalls: result.toolCalls, settled: true, errored: false } : { ...UNVERIFIED, toolCalls: result.toolCalls };
  } catch (error) {
    if (options.signal?.aborted || error instanceof BudgetExceeded) throw error;
    if (error instanceof EmptyReply) return UNVERIFIED; // like an unreadable verdict: a rerun would not help
    return { ...UNVERIFIED, errored: true }; // a verifier failure must not cost the finding
  }
}

async function retryVerdict(messages: ChatMessage[], reply: string, client: ModelClient, signal?: AbortSignal): Promise<ParsedVerdict | null> {
  const retry = await client.chat([...messages, { role: "assistant", content: reply }, { role: "user", content: JSON_RETRY_PROMPT }], [], signal);
  return parseVerdict(retry.message.content ?? "");
}

/** Verify the most severe candidates, a few at a time. The rest stay PLAUSIBLE. */
async function verifyAll(
  candidates: Finding[],
  prompt: (finding: Finding) => string,
  client: ModelClient,
  tools: Tool[],
  maxToolCalls: number,
  now: () => number,
  options: ReviewOptions,
): Promise<VerifyOutcome[]> {
  const outcomes = candidates.map(() => UNVERIFIED);
  const queue = candidates.slice(0, MAX_VERIFY).map((finding, index) => ({ finding, index }));
  const deadline = now() + VERIFY_MS;
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      outcomes[next.index] = await verifyOne(prompt(next.finding), client, tools, maxToolCalls, deadline, now, options);
    }
  };
  await Promise.all(Array.from({ length: VERIFY_CONCURRENCY }, worker));
  return outcomes;
}

const cleanReason = (reason: string): string => (secretRule(reason) ? "removed by the secret scan" : sanitizeText(reason));

function anchorHunk(files: DiffFile[], finding: Finding): string | null {
  const file = files.find((candidate) => candidate.path === finding.anchor.path);
  return file ? (hunkAt(file, finding.anchor.side, finding.anchor.line)?.slice(0, MAX_VERIFY_HUNK_CHARS) ?? null) : null;
}

export async function runReview(input: ReviewInput, client: ModelClient, effort: Effort, options: ReviewOptions = {}): Promise<ReviewResult> {
  const level = EFFORT[effort];
  const now = options.now ?? Date.now;
  // A diff can carry what the tools refuse, so denied files stop here too.
  const { text: diffText, omitted } = withoutFiles(input.diffText, isDenied);
  const files = parseUnifiedDiff(diffText);
  const render = renderNumberedDiff(files, options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS);
  const index = input.index?.commit === input.commit ? input.index : undefined;
  const tools = createTools(input.workspaceDir, { index, commit: input.commit });
  const relatedContext = index
    ? await buildContext(index, diffText, input.workspaceDir, { maxFiles: 24, maxChars: MAX_RELATED_CHARS })
    : undefined;
  const relatedFor = async (chunk: DiffFile[], baseChars: number): Promise<{ text: string; files: number } | undefined> => {
    if (!index) return undefined;
    // The related section shares the find prompt budget with the diff, so it cannot push the prompt past it.
    const budget = FIND_PROMPT_BUDGET - baseChars - RELATED_HEADER_CHARS;
    if (budget <= 0) return undefined;
    const chunkDiff = chunk
      .map((file) => `diff --git a/${file.path} b/${file.path}\n${file.patch}`)
      .join("\n");
    const bundle = await buildContext(index, chunkDiff, input.workspaceDir, { maxFiles: 24, maxChars: Math.min(MAX_RELATED_CHARS, budget) });
    return bundle.items.length > 0 ? { text: bundle.text, files: bundle.items.length } : undefined;
  };

  const samples = Math.max(1, options.findSamples ?? 1);
  const maxContextChars = options.maxContextChars ?? 0;
  const contextFor = async (chunk: DiffFile[]): Promise<{ text: string; left: number } | undefined> =>
    maxContextChars > 0 ? await changedFiles(input.workspaceDir, chunk, maxContextChars) : undefined;
  const chunks = options.findChunkChars === undefined ? [files] : await chunkFiles(files, options.findChunkChars, contextFor);
  const chunked = options.findChunkChars !== undefined;
  const parts = await Promise.all(
    chunks.map(async (chunk) => {
      const part = chunk === files ? render : renderNumberedDiff(chunk, options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS);
      return { chunk, part };
    }),
  );
  const prompts = await Promise.all(
    parts.map(async ({ chunk, part }) => {
      const context = await contextFor(chunk);
      const base = findUserPrompt(input, part.text, part.truncated, context);
      const related = await relatedFor(chunk, base.length);
      return findUserPrompt(input, part.text, part.truncated, context, related);
    }),
  );
  const chunkTruncated = parts.some(({ part }) => part.truncated);
  const { raw, cut } = await findInChunks(prompts, options.finder ?? client, samples, options.signal);

  const evidence = await readEvidence(input.workspaceDir, raw);
  const validated = validateFindings(raw, {
    files,
    diffText,
    readFile: (path) => evidence.get(path) ?? null,
  });
  const ranked = rankFindings([...validated.kept, ...validated.unplaced]);
  const placed = new Set(validated.kept);
  const collapsed = collapseDuplicates(ranked, placed);
  const merged = samples > 1 ? await mergeDuplicates(collapsed.kept, placed, client, options.signal) : { kept: collapsed.kept, merged: [] };
  const candidates = merged.kept;
  const duplicates = [...collapsed.merged, ...merged.merged];
  const relatedForFinding = (finding: Finding): string | undefined => {
    if (!relatedContext || !index) return undefined;
    const anchorPaths = new Set([finding.anchor.path, ...finding.affected.map((item) => item.path)]);
    const anchorIds = new Set<string>();
    for (const path of anchorPaths) anchorIds.add(`${path}#file`);
    for (const symbol of index.symbols) {
      if (anchorPaths.has(symbol.path)) anchorIds.add(symbol.id);
    }
    const neighbours = new Set<string>();
    for (const edge of index.edges) {
      if (anchorIds.has(edge.from)) {
        const path = edge.to.split("#")[0];
        if (path) neighbours.add(path);
      }
      if (anchorIds.has(edge.to)) {
        const path = edge.from.split("#")[0];
        if (path) neighbours.add(path);
      }
    }
    const items = relatedContext.items
      .filter((item) => anchorPaths.has(item.path) || neighbours.has(item.path))
      .slice(0, 3);
    return items.length > 0 ? items.map((item) => item.text).join("\n\n") : undefined;
  };
  const verifyPrompt = (finding: Finding): string =>
    verifyUserPrompt(finding, input.reviewDate, anchorHunk(files, finding), relatedForFinding(finding));
  const outcomes = await verifyAll(candidates, verifyPrompt, client, tools, level.verifyToolCalls, now, options);

  const dropped = [...validated.dropped, ...duplicates.map((finding) => ({ reason: "duplicate", title: secretRule(finding.title) ? "" : sanitizeText(finding.title) }))];
  const rejected: Rejection[] = [];
  const survivors: { finding: Finding; placed: boolean }[] = [];
  candidates.forEach((candidate, i) => {
    const outcome = outcomes[i] ?? UNVERIFIED;
    if (outcome.verdict !== "REJECTED") {
      survivors.push({ finding: { ...candidate, verdict: outcome.verdict }, placed: placed.has(candidate) });
      return;
    }
    const finding = sanitizeFinding(candidate);
    if (finding) rejected.push({ finding, reason: cleanReason(outcome.reason) });
    else dropped.push({ reason: "secret", title: "" });
  });

  const clean =(list: { finding: Finding; placed: boolean }[]): Finding[] =>
    rankFindings(
      list
        .filter((item) => level.reportPlausible || item.finding.verdict === "CONFIRMED")
        .flatMap((item) => {
          const sanitized = sanitizeFinding(item.finding);
          if (!sanitized) dropped.push({ reason: "secret", title: "" });
          return sanitized ? [sanitized] : [];
        }),
    );

  const verifyCalls = outcomes.reduce((sum, outcome) => sum + outcome.toolCalls, 0);
  // At low and medium an unverified candidate is hidden, so it must not read as a clean review.
  const sawLess = cut || (chunked ? chunkTruncated : render.truncated) || omitted.length > 0 || outcomes.some((outcome) => !outcome.settled);
  return {
    status: sawLess ? "incomplete" : "complete",
    findings: clean(survivors.filter((item) => item.placed)),
    unplaced: clean(survivors.filter((item) => !item.placed)),
    rejected,
    dropped,
    toolCalls: verifyCalls,
    verifyErrors: outcomes.filter((outcome) => outcome.errored).length,
  };
}
