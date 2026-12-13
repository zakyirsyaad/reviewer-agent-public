export interface PointDeps {
  read(args: string[]): Promise<string>;
  git(args: string[]): string;
}

export interface CorpusPoint {
  repo: string;
  pr: number;
  commit: string;
  base: string;
  title: string;
  description: string;
  reviewedAt: string;
  mergedAt: string | null;
  threads: never[];
}

interface Pull {
  number: number;
  title: string;
  body: string | null;
  head: { sha: string };
  base: { sha: string };
  merged_at: string | null;
}

/** Replay points for PR numbers, from a read-only `gh api` call plus local git fetches. */
export async function pointsFor(deps: PointDeps, repo: string, numbers: number[]): Promise<CorpusPoint[]> {
  deps.git(["fetch", "origin", "main"]);
  const points: CorpusPoint[] = [];
  for (const number of numbers) {
    deps.git(["fetch", "origin", `refs/pull/${number}/head`]);
    const pull = JSON.parse(await deps.read(["api", `repos/${repo}/pulls/${number}`])) as Pull;
    const head = pull.head.sha;
    // A merged PR's head is already an ancestor of origin/main, so merge-base against main
    // returns the head itself. Use the base sha GitHub recorded when the PR was opened.
    const base = deps.git(["merge-base", pull.base.sha, head]).trim();
    if (base === head) {
      throw new Error(`${repo}#${number}: no merge base with the recorded base sha; refusing an empty diff`);
    }
    points.push({
      repo,
      pr: pull.number,
      commit: head,
      base,
      title: pull.title,
      description: pull.body ?? "",
      reviewedAt: new Date().toISOString(),
      mergedAt: pull.merged_at,
      threads: [],
    });
  }
  return points;
}

/** Replace a point for the same PR and append the rest, keeping corpus order. */
export function appendPoints(existing: CorpusPoint[], incoming: CorpusPoint[]): CorpusPoint[] {
  const key = (point: CorpusPoint): string => `${point.repo}#${point.pr}`;
  const merged = new Map(existing.map((point) => [key(point), point]));
  for (const point of incoming) merged.set(key(point), point);
  return [...merged.values()];
}
