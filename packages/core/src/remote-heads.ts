import { prFacts, GH_READ_TIMEOUT_MS, type PrFacts } from "./asks.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { readStoredPull } from "./backlog-stored.ts";
import type { Db } from "./db.ts";
import type { GateRecord } from "./gate-records.ts";

/** The head a GitHub PR has now, 40 hex in lower case; null = not read (no such PR, no network, no answer in time). */
export type RemoteHead = (repo: string, pr: number, cwd: string) => Promise<string | null>;

/**
 * `git ls-remote` of the PR's head ref: the git protocol, not the GitHub API, so it takes none of the API's limit.
 * `cwd` is the checkout whose credential settings a private repository is read with; a prompt is never waited for.
 */
export const remoteHeadOf: RemoteHead = async (repo, pr, cwd) => {
  try {
    const p = Bun.spawn(["git", "ls-remote", `https://github.com/${repo}.git`, `refs/pull/${pr}/head`], { cwd, stdout: "pipe", stderr: "ignore", timeout: GH_READ_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) return null;
    const sha = out.trim().split(/\s/)[0]?.toLowerCase() ?? "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
};

/** `prFacts` of a PR read from GitHub (`gh pr view`): the way when the app has no read of it that is as new as the question. */
export async function prFactsFromGh(gh: GhRunner, cwd: string, repo: string, pr: number, askedAt: number, gates: readonly GateRecord[], timeoutMs = GH_READ_TIMEOUT_MS): Promise<PrFacts> {
  // an answer waits for this read: one that does not end is given up, and the answer is refused with nothing written
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`gh pr view ${pr}: ${timeoutMs / 1000} 秒で応答がありません`)), timeoutMs)));
  const r = await Promise.race([gh(["pr", "view", String(pr), "-R", repo, "--json", "state,headRefOid,commits"], cwd), late]).finally(() => clearTimeout(timer));
  if (r.code !== 0) throw new Error(`gh pr view ${pr}: ${(r.stderr.trim() || `exit ${r.code}`).slice(0, 200)}`);
  const v = JSON.parse(r.stdout) as { state: string; headRefOid: string; commits: Array<{ committedDate: string }> };
  // a reply without a head says nothing of what the PR is now: not known, as a failed read
  if (typeof v.headRefOid !== "string" || !/^[0-9a-f]{40}$/i.test(v.headRefOid)) throw new Error(`gh pr view ${pr}: head がありません`);
  return prFacts({ head: v.headRefOid, state: v.state, headCommittedAt: Math.max(0, ...v.commits.map((c) => Date.parse(c.committedDate)).filter((t) => !Number.isNaN(t))) }, pr, askedAt, gates);
}

/**
 * What a question's PR is now, for an answer or a grant: the state and the time of the last commit from what the app
 * stored (read after the question was asked), the head now from `git ls-remote`. A head that is not the stored one has a
 * commit the store does not know, read as made now. Without a stored read after the question, a stored commit time or
 * a head from the remote, the answer is `gh pr view` as before: never "nothing changed" from what was not read.
 */
export async function readPrFacts(sc: { db: Db; opts: { gh?: GhRunner; remoteHead?: RemoteHead } }, ws: { id: string; path: string }, repo: string, pr: number, askedAt: number, gates: readonly GateRecord[], run: GhRunner): Promise<PrFacts> {
  const stored = readStoredPull(sc.db, ws, pr);
  const committed = Date.parse(stored?.pull.headCommittedAt ?? "");
  if (stored && stored.fetchedAt !== null && stored.fetchedAt >= askedAt && !Number.isNaN(committed)) {
    const head = await (sc.opts.remoteHead ?? remoteHeadOf)(repo, pr, ws.path).catch(() => null);
    if (head) return prFacts({ head, state: stored.pull.state, headCommittedAt: stored.pull.head?.toLowerCase() === head ? committed : Date.now() }, pr, askedAt, gates);
  }
  return prFactsFromGh(run, ws.path, repo, pr, askedAt, gates);
}
