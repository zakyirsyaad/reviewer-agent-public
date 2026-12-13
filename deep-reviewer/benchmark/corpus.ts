// Turns recorded Greptile reviews into replay points: one per commit Greptile commented on,
// plus one for each PR it reviewed without an inline comment.

import type { Side } from "../src/diff.js";
import { ghRead } from "./gh.js";

export interface GreptileThread {
  path: string;
  line: number | null;
  side?: Side;
  body: string;
  commit: string;
}

export interface ReplayPoint {
  repo: string;
  pr: number;
  commit: string;
  base: string;
  title: string;
  description: string;
  reviewedAt: string;
  mergedAt: string | null;
  threads: GreptileThread[];
}

export interface RawThread extends GreptileThread {
  createdAt: string;
}

export interface BodyEdit {
  editedAt: string;
  diff: string;
}

export interface RawPr {
  repo: string;
  pr: number;
  title: string;
  body: string;
  baseRefOid: string;
  headRefOid: string;
  mergedAt: string | null;
  edits: BodyEdit[];
  commits: { oid: string; committedAt: string }[];
  threads: RawThread[];
  /** When Greptile left its summary comment, used to place PRs with no inline threads. */
  summaryCommentAt: string | null;
}

const GREPTILE_LOGIN = /^greptile/i;

/** The body as it stood at `at`. Each edit's `diff` holds the whole text after that edit. */
export function descriptionAt(current: string, edits: BodyEdit[], at: string): string {
  const ordered = [...edits].sort((a, b) => a.editedAt.localeCompare(b.editedAt));
  const oldest = ordered[0];
  if (!oldest) return current;
  return ordered.filter((edit) => edit.editedAt <= at).at(-1)?.diff ?? oldest.diff;
}

function pointFrom(raw: RawPr, commit: string, threads: RawThread[], reviewedAt: string): ReplayPoint {
  return {
    repo: raw.repo,
    pr: raw.pr,
    commit,
    base: raw.baseRefOid,
    title: raw.title,
    description: descriptionAt(raw.body, raw.edits, reviewedAt),
    reviewedAt,
    mergedAt: raw.mergedAt,
    threads: threads.map(({ createdAt: _createdAt, ...thread }) => thread),
  };
}

function cleanPoint(raw: RawPr): ReplayPoint[] {
  const at = raw.summaryCommentAt;
  if (!at) return [];
  const before = raw.commits.filter((c) => c.committedAt <= at).sort((a, b) => a.committedAt.localeCompare(b.committedAt));
  return [pointFrom(raw, before.at(-1)?.oid ?? raw.headRefOid, [], at)];
}

export function buildReplayPoints(raw: RawPr[]): ReplayPoint[] {
  return raw.flatMap((pr) => {
    if (pr.threads.length === 0) return cleanPoint(pr);
    const byCommit = Map.groupBy(pr.threads, (thread) => thread.commit);
    return [...byCommit.entries()]
      .map(([commit, threads]) => {
        const reviewedAt = threads.map((thread) => thread.createdAt).sort()[0] ?? "";
        return pointFrom(pr, commit, threads, reviewedAt);
      })
      .sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt));
  });
}

/** A force-push or squash can leave a recorded commit outside a clone. Those points cannot be replayed. */
export async function partitionByClone(
  points: ReplayPoint[],
  hasCommit: (repo: string, sha: string) => Promise<boolean>,
): Promise<{ present: ReplayPoint[]; absent: ReplayPoint[] }> {
  const present: ReplayPoint[] = [];
  const absent: ReplayPoint[] = [];
  for (const point of points) {
    const replayable = (await hasCommit(point.repo, point.commit)) && (await hasCommit(point.repo, point.base));
    (replayable ? present : absent).push(point);
  }
  return { present, absent };
}

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title body baseRefOid headRefOid mergedAt
      userContentEdits(first: 50) { nodes { editedAt diff } }
      commits(first: 100) { nodes { commit { oid committedDate } } }
      comments(first: 100) { nodes { author { login } createdAt } }
    }
  }
}`;

interface PrResponse {
  data: {
    repository: {
      pullRequest: {
        title: string;
        body: string;
        baseRefOid: string;
        headRefOid: string;
        mergedAt: string | null;
        userContentEdits: { nodes: BodyEdit[] };
        commits: { nodes: { commit: { oid: string; committedDate: string } }[] };
        comments: { nodes: { author: { login: string } | null; createdAt: string }[] };
      };
    };
  };
}

interface RestComment {
  user: { login: string } | null;
  path: string;
  line: number | null;
  original_line: number | null;
  side?: Side;
  body: string;
  original_commit_id: string;
  created_at: string;
  in_reply_to_id?: number;
}

async function collectPr(repo: string, pr: number): Promise<RawPr> {
  const [owner = "", name = ""] = repo.split("/");
  const query = await ghRead(["api", "graphql", "-f", `query=${PR_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${pr}`]);
  const data = (JSON.parse(query) as PrResponse).data.repository.pullRequest;
  const comments = await ghRead(["api", `repos/${repo}/pulls/${pr}/comments?per_page=100`, "--paginate", "--slurp"]);
  const threads = (JSON.parse(comments) as RestComment[][])
    .flat()
    .filter((c) => !c.in_reply_to_id && GREPTILE_LOGIN.test(c.user?.login ?? ""))
    .map((c) => ({
      path: c.path,
      line: c.original_line ?? c.line,
      side: c.side,
      body: c.body,
      commit: c.original_commit_id,
      createdAt: c.created_at,
    }));
  const summary = data.comments.nodes.find((c) => GREPTILE_LOGIN.test(c.author?.login ?? ""));
  return {
    repo,
    pr,
    title: data.title,
    body: data.body,
    baseRefOid: data.baseRefOid,
    headRefOid: data.headRefOid,
    mergedAt: data.mergedAt,
    edits: data.userContentEdits.nodes,
    commits: data.commits.nodes.map((n) => ({ oid: n.commit.oid, committedAt: n.commit.committedDate })),
    threads,
    summaryCommentAt: summary?.createdAt ?? null,
  };
}

async function greptilePrs(repo: string): Promise<number[]> {
  const out = await ghRead(["api", "-X", "GET", `search/issues?q=is:pr+commenter:app/greptile-apps+repo:${repo}&per_page=100`]);
  return (JSON.parse(out) as { items: { number: number }[] }).items.map((item) => item.number);
}

export async function collectCorpus(repos: string[]): Promise<ReplayPoint[]> {
  const raw: RawPr[] = [];
  for (const repo of repos) {
    for (const pr of await greptilePrs(repo)) raw.push(await collectPr(repo, pr));
  }
  return buildReplayPoints(raw);
}
