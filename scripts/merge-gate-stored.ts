import { runBacklog, type Detail } from "../ops-kit/src/backlog-client.ts";
import type { GhClient } from "../ops-kit/src/gh.ts";
import { tmpdir } from "node:os";
import { sh } from "./local-ci";

/**
 * What the merge judgment reads of a PR and of the Issues it closes from the app's stored records (the kit's
 * `backlog view <PR> --pull --json` and `backlog view <Issue> --json`) instead of GitHub's GraphQL. A stored value is used
 * only when it can still be the PR's: otherwise the caller reads GitHub as before (`storedPr` returns null).
 */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Where a PR's facts were read from and when the app last read them (`fetchedAt`, ms; GitHub = now). */
export interface ReadOf { source: "stored" | "github"; fetchedAt: number }

/** The `read` the verdict and the job's record show for a read (none when it was not noted). */
export const readNote = (r?: ReadOf): { read?: string } => (!r ? {} : { read: r.source === "stored" ? `保存値（最終取得 ${new Date(r.fetchedAt).toISOString()}）` : "GitHub" });

/** The stored PR as the app answers `view --pull` (the fields the judgment reads). */
export interface StoredPull {
  pull: {
    number: number; state: string; head: string | null; headRefName: string | null; baseRefName: string | null; baseRefOid: string | null;
    mergeStateStatus: string | null; closes: number[]; backlogTask?: boolean | null; fileChanges: Array<{ path: string; additions: number; deletions: number; changeType?: string }> | null;
  };
  stack: { below: number | null; above: number[] };
  fetchedAt: number;
}

export interface StoredReads {
  /** The stored PR with its stack, or null when the app does not have it (or answers another shape). The app not reached throws. */
  pull(n: number): Promise<StoredPull | null>;
  /** The stored Issue, or null when the app does not have it. */
  issue(n: number): Promise<Detail | null>;
  /** The head each PR has on the remote now (`git ls-remote`, one call); a PR the remote does not list is absent. */
  heads(numbers: number[]): Promise<Map<number, string>>;
}

/**
 * The app's job runs the judgement with only the daemon's own address and key (`MERGE_RECORDS_URL`, `MERGE_RECORDS_TOKEN_FILE`),
 * not the Task's `BACKLOG_URL`; the kit reads GitHub when it has no `BACKLOG_URL`. The backlog API is the same daemon's, so it is
 * made from them. A `BACKLOG_URL` given stays as it is.
 */
export function backlogEnvOf(env: Record<string, string | undefined>): Record<string, string | undefined> {
  if (env.BACKLOG_URL || !env.MERGE_RECORDS_URL || !env.MERGE_RECORDS_TOKEN_FILE) return env;
  try {
    return { ...env, BACKLOG_URL: `${new URL(env.MERGE_RECORDS_URL).origin}/api/backlog`, BACKLOG_TOKEN_FILE: env.MERGE_RECORDS_TOKEN_FILE };
  } catch {
    return env;
  }
}

/**
 * The kit's client for `repo`. `GH_REPO` picks the repository's workspace. A GitHub client that only notes it was asked
 * stands in for the kit's own fall-back to GitHub (the app has no such PR, or there is no app): that is "not stored".
 * The app not reached (exit 2) throws: no judgement. Any other refusal of the app is "not stored".
 */
export function storedReads(env: Record<string, string | undefined>, repo: string, git: { root: string; url: string }, fetch?: Fetch): StoredReads {
  env = backlogEnvOf(env);
  const view = async (argv: string[]): Promise<unknown | null> => {
    let asked = false;
    // whatever way the kit would ask GitHub (run, graphql, api): it is "not stored", and the gate asks GitHub itself
    const gh = new Proxy({}, { get: () => async () => { asked = true; throw new Error("not stored"); } }) as unknown as GhClient;
    const out: string[] = [];
    const err: string[] = [];
    // run from outside the clone: the kit applies the clone's `ops-kit.noWrite` marks to every backlog command, and these are
    // reads of the app's copy (GH_REPO names the repository); the merge itself still goes through the front of gh in the clone
    const code = await runBacklog(argv, { ...env, GH_REPO: repo }, { out: (s) => out.push(s), err: (s) => err.push(s) }, { ...(fetch ? { fetch } : {}), cwd: tmpdir(), gh });
    if (asked) return null;
    if (code === 2) throw new Error(`アプリから ${argv[1]} の保存値を読めない: ${err.join(" ").trim() || "exit 2"}`);
    if (code !== 0) return null;
    try {
      return JSON.parse(out.join("\n"));
    } catch {
      return null;
    }
  };
  return {
    pull: async (n) => storedPullOf(n, await view(["view", String(n), "--pull", "--json"])),
    issue: async (n) => {
      const d = (await view(["view", String(n), "--json"])) as Detail | null;
      return d && d.issue?.number === n && Array.isArray(d.issue.labels) && typeof d.issue.body === "string" && (d.issue.parent === null || typeof d.issue.parent === "number") && Array.isArray(d.issue.subIssues) ? d : null;
    },
    heads: async (numbers) => {
      const found = new Map<number, string>();
      if (numbers.length === 0) return found;
      const lines = await sh(["git", "-C", git.root, "ls-remote", git.url, ...numbers.map((n) => `refs/pull/${n}/head`)]).catch(() => "");
      for (const l of lines.split("\n")) {
        const m = /^([0-9a-f]{40})\trefs\/pull\/(\d+)\/head$/.exec(l);
        if (m) found.set(Number(m[2]), m[1]!);
      }
      return found;
    },
  };
}

/**
 * The answer as a stored PR: `source` is the kit's own mark, so the shape is what is checked. A daemon that does not know
 * `?pull=1` answers the Issue's shape (no `pull`); that is not a stored PR.
 */
export function storedPullOf(n: number, x: unknown): StoredPull | null {
  const r = x as { source?: unknown; pull?: Partial<StoredPull["pull"]>; stack?: { above?: unknown; below?: unknown }; fetchedAt?: unknown } | null;
  const p = r?.pull;
  if (!r || r.source !== "stored" || !p || p.number !== n || typeof p.state !== "string" || !Array.isArray(p.closes) || !r.stack || !Array.isArray(r.stack.above) || typeof r.fetchedAt !== "number") return null;
  return r as unknown as StoredPull;
}

/** `pr view`'s shape, from a stored PR that can be used. */
export interface StoredPr {
  pr: { body: null; backlogTask: boolean; closes: number[]; files: Array<{ path: string; additions: number; deletions: number; changeType?: string }>; baseRefName: string; baseRefOid: string; headRefName: string; headRefOid: string; mergeStateStatus: string };
  above: number[];
  fetchedAt: number;
}

/**
 * The stored PR `n` as `pr view` gives it, when it is not stale: open; its head, base and branch kept; the files fully read (a
 * PR of 101 files or more is null); whether the body has a `Backlog-Task:` line kept; GitHub's merge state worked out; and the
 * head the remote has now is the stored one.
 * Anything else: null, and the caller reads GitHub (a judgement is never made at an old head).
 */
export async function storedPr(n: number, stored: StoredReads): Promise<StoredPr | null> {
  const read = await stored.pull(n);
  if (!read) return null;
  const p = read.pull;
  if (p.state !== "OPEN" || typeof p.backlogTask !== "boolean" || !p.head || !p.headRefName || !p.baseRefName || !p.baseRefOid || !p.fileChanges || !p.mergeStateStatus || p.mergeStateStatus === "UNKNOWN") return null;
  if ((await stored.heads([n])).get(n) !== p.head) return null;
  return {
    pr: { body: null, backlogTask: p.backlogTask, closes: p.closes, files: p.fileChanges, baseRefName: p.baseRefName, baseRefOid: p.baseRefOid, headRefName: p.headRefName, headRefOid: p.head, mergeStateStatus: p.mergeStateStatus },
    above: read.stack.above,
    fetchedAt: read.fetchedAt,
  };
}

/**
 * The top of the stack of `n` by the stored stacks: up by the one open PR on this one's head branch, as `stackTop` does by
 * GitHub's. More or fewer than one above, or a loop, ends here. A PR above that is not stored: null (GitHub is asked).
 */
export async function storedStackTop(n: number, above: number[], stored: StoredReads): Promise<number | null> {
  const seen = new Set([n]);
  for (let top = n, up = above; ;) {
    const next = up.length === 1 && !seen.has(up[0]!) ? up[0]! : null;
    if (next === null) return top;
    const read = await stored.pull(next);
    if (!read) return null;
    top = next;
    up = read.stack.above;
    seen.add(top);
  }
}

const ISSUE_QUERY = "query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ issue(number:$n){ number body labels(first:20){nodes{name}} parent{ subIssues(first:100){ nodes{ number body labels(first:20){nodes{name}} } } } } } }";

/** An Issue as GitHub's GraphQL gives it to `readTask`, and its parent's sub-issues. */
export interface TaskIssueNode { number: number; body: string; labels: { nodes: { name: string }[] }; parent: { subIssues: { nodes: Array<{ number: number; body: string; labels: { nodes: { name: string }[] } }> } } | null }

/**
 * The Issues `linked` with their parents' sub-issues, from the stored records, in GraphQL's shape. One that is not stored
 * (or a sibling that is not): null, and the caller asks GitHub for all of them.
 */
export async function storedIssues(linked: number[], stored: StoredReads): Promise<TaskIssueNode[] | null> {
  const memo = new Map<number, Promise<Detail | null>>();
  const get = (n: number) => memo.get(n) ?? memo.set(n, stored.issue(n)).get(n)!;
  const node = (d: Detail) => ({ number: d.issue.number, body: d.issue.body, labels: { nodes: d.issue.labels.map((name) => ({ name })) } });
  const out: TaskIssueNode[] = [];
  for (const n of new Set(linked)) {
    const d = await get(n);
    if (!d) return null;
    let parent: TaskIssueNode["parent"] = null;
    if (d.issue.parent !== null) {
      const p = await get(d.issue.parent);
      if (!p) return null;
      const kids = await Promise.all(p.issue.subIssues.map(get));
      if (kids.some((k) => k === null)) return null;
      parent = { subIssues: { nodes: kids.map((k) => node(k!)) } };
    }
    out.push({ ...node(d), parent });
  }
  return out;
}

/** The Issues `linked` as `readTask` reads them: the stored ones when the app has them all, else GitHub's (one query each). */
export async function taskIssues(linked: number[], run: (args: string[]) => Promise<string>, repo: string, stored?: StoredReads): Promise<TaskIssueNode[]> {
  const fromApp = stored ? await storedIssues(linked, stored) : null;
  if (fromApp) return fromApp;
  const [owner, name] = repo.split("/");
  const issues: TaskIssueNode[] = [];
  for (const n of new Set(linked)) {
    const out = await run(["api", "graphql", "-f", `query=${ISSUE_QUERY}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${n}`]);
    issues.push(JSON.parse(out).data.repository.issue);
  }
  return issues;
}

/** GitHub refused a read for its limit; `resetAt` (epoch ms) is when it takes reads again, null when GitHub did not say. */
export class GithubLimited extends Error {
  constructor(public resetAt: number | null, message: string) {
    super(message);
  }
}

/** The merge states of PRs that differ from those the verdict was made at (`now`: the PR's number → the state it has now). */
export class StateChanged extends Error {
  constructor(public now: Map<number, string>) {
    super(`判定の後に mergeStateStatus が変わった（${[...now].map(([n, s]) => `#${n} → ${s}`).join(", ")}）`);
  }
}

/** What GitHub has now of a PR just before the merge. */
export interface LivePr { head: string | null; base: string | null; mergeState: string | null }

// a 403 alone is also a refusal of the token or its scope: only its text says it is the limit
const LIMITED = /RATE_?LIMITED|rate limit|secondary rate|abuse detection|HTTP 429/i;

/**
 * The PRs' heads, bases and merge states and the default branch, in one GraphQL read (a PR is an alias). A refusal for the limit throws
 * `GithubLimited`, with the time GitHub's own limit status (a read that costs nothing) gives; any other failure throws as it is.
 */
export async function liveHeads(repo: string, numbers: number[], run: (args: string[]) => Promise<string>): Promise<{ defaultBranch: string; prs: Map<number, LivePr> }> {
  const [owner, name] = repo.split("/");
  const query = `query($o:String!,$r:String!){ repository(owner:$o,name:$r){ defaultBranchRef{ name } ${numbers.map((n) => `p${n}: pullRequest(number:${n}){ headRefOid baseRefName mergeStateStatus }`).join(" ")} } }`;
  let out: string;
  try {
    out = await run(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`]);
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    if (!LIMITED.test(text)) throw e;
    const reset = Number((await run(["api", "rate_limit", "-q", ".resources.graphql.reset"]).catch(() => "")).trim());
    throw new GithubLimited(reset > 0 ? reset * 1000 : null, text.split("\n")[0]!);
  }
  const body = JSON.parse(out) as { data?: { repository?: Record<string, { headRefOid?: string; baseRefName?: string; mergeStateStatus?: string } | { name?: string } | null> }; errors?: Array<{ type?: string; message?: string }> };
  if (body.errors?.some((x) => x.type === "RATE_LIMITED")) throw new GithubLimited(null, "GraphQL: RATE_LIMITED");
  const r = body.data?.repository;
  const defaultBranch = (r?.defaultBranchRef as { name?: string } | null | undefined)?.name;
  if (!r || !defaultBranch) throw new Error("GraphQL の応答に既定の枝が無い");
  const prs = new Map<number, LivePr>();
  for (const n of numbers) {
    const p = r[`p${n}`] as { headRefOid?: string; baseRefName?: string; mergeStateStatus?: string } | null | undefined;
    prs.set(n, { head: p?.headRefOid ?? null, base: p?.baseRefName ?? null, mergeState: p?.mergeStateStatus ?? null });
  }
  return { defaultBranch, prs };
}

/**
 * The PRs of `members` against what GitHub has now: a head or base that is not the judged one throws (judge again); a merge state
 * that is not the judged one throws `StateChanged` (the verdict is made again at the state). A member with no `mergeState` is not checked for it,
 * nor is a state GitHub is still working out (UNKNOWN, or none given): the judged state stands, as a merge did before it read the state, and
 * GitHub's own merge refuses a PR it cannot merge.
 */
export function verifyLive(members: Array<{ n: number; head: string; base?: string; mergeState?: string }>, prs: Map<number, LivePr>): void {
  for (const m of members) {
    const x = prs.get(m.n);
    if (x?.head !== m.head) throw new Error(`判定の後に #${m.n} の head が変わった（${m.head} → ${x?.head ?? "読めない"}）。判定し直す`);
    if (m.base !== undefined && x.base !== m.base) throw new Error(`判定の後に #${m.n} の base が変わった（${m.base} → ${x.base ?? "読めない"}）。判定し直す`);
  }
  const known = (s: string | null): s is string => s !== null && s !== "UNKNOWN";
  const changed = new Map(members.flatMap((m) => {
    const now = prs.get(m.n)!.mergeState;
    return m.mergeState !== undefined && known(now) && now !== m.mergeState ? [[m.n, now] as const] : [];
  }));
  if (changed.size > 0) throw new StateChanged(changed);
}
