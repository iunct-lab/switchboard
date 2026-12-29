/**
 * `mergeRecords`: what the app records of a PR for a merge verdict (GET /api/merge-records): the jobs it ran, the
 * person's grant of the head, whether it started the Task as a direct one. The address comes from `MERGE_RECORDS_URL`,
 * else the origin of `BACKLOG_URL`; the key from the file `MERGE_RECORDS_TOKEN_FILE` names, else `BACKLOG_TOKEN_FILE`.
 * A caller outside the app's Task fills them first; with none, the call throws like any other the app cannot answer.
 */
import { GRANT_WAIT_MS, client } from "./backlog-client.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

/** The app's origin and the file of its key, from one source: `MERGE_RECORDS_URL` with `MERGE_RECORDS_TOKEN_FILE`, else `BACKLOG_URL` (its origin) with `BACKLOG_TOKEN_FILE`. It throws when no source has both. */
export function appLocation(env: Env): { url: string; tokenFile: string } {
  if (env.MERGE_RECORDS_URL && env.MERGE_RECORDS_TOKEN_FILE) return { url: env.MERGE_RECORDS_URL, tokenFile: env.MERGE_RECORDS_TOKEN_FILE };
  if (env.BACKLOG_URL && env.BACKLOG_TOKEN_FILE) return { url: new URL(env.BACKLOG_URL).origin, tokenFile: env.BACKLOG_TOKEN_FILE };
  throw new Error("merge-records: the app's address and key file are not given together (MERGE_RECORDS_URL with MERGE_RECORDS_TOKEN_FILE, or BACKLOG_URL with BACKLOG_TOKEN_FILE)");
}

export interface MergeRecordJob {
  id: number;
  kind: string;
  taskId: string;
  pr: number;
  runner: string | null;
  status: string;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  repo: string;
  head: string | null;
  base: string | null;
  as: string | null;
  kinds: string[];
  result: unknown;
}
export interface MergeRecords {
  jobs: MergeRecordJob[];
  granted: boolean | null;
  direct: boolean;
}

/** The records of `prs` of `repo`; it throws when the app cannot answer (not reached, 4xx, 5xx, no answer in `GRANT_WAIT_MS`), so the caller cannot judge. */
export async function mergeRecords(env: Env, q: { repo: string; prs: number[]; taskId?: string; head?: string }, f: Fetch = fetch): Promise<MergeRecords> {
  const { url, tokenFile } = appLocation(env);
  const params = new URLSearchParams({ repo: q.repo });
  for (const n of q.prs) params.append("pr", String(n));
  if (q.taskId) params.set("taskId", q.taskId);
  if (q.head) params.set("head", q.head);
  const call = client({ ...env, BACKLOG_URL: url, BACKLOG_TOKEN_FILE: tokenFile }, (u, init) => f(u, { ...init, signal: AbortSignal.timeout(GRANT_WAIT_MS) }));
  const a = (await call("GET", `/api/merge-records?${params}`)) as Partial<MergeRecords> | null;
  if (!a || !Array.isArray(a.jobs) || typeof a.direct !== "boolean") throw new Error("merge-records: the app's answer has no records");
  return { jobs: a.jobs, granted: typeof a.granted === "boolean" ? a.granted : null, direct: a.direct };
}

/** What failed in a tag CI run: the failed step's name and the lines it kept. */
export interface TagCiFailed { step: string; fails: string[] }

/** The rows of GET /api/merge-records/tag-ci for `shas`; it throws when the app cannot answer, like `mergeRecords`: no answer is not "no result". */
async function tagCiRows(env: Env, q: { repo: string; shas: string[] }, f: Fetch): Promise<Array<{ sha: string; ok: boolean; before?: unknown; failed?: TagCiFailed; beforeFailed?: TagCiFailed }>> {
  const { url, tokenFile } = appLocation(env);
  const params = new URLSearchParams({ repo: q.repo });
  for (const s of q.shas) params.append("sha", s);
  const call = client({ ...env, BACKLOG_URL: url, BACKLOG_TOKEN_FILE: tokenFile }, (u, init) => f(u, { ...init, signal: AbortSignal.timeout(GRANT_WAIT_MS) }));
  const a = (await call("GET", `/api/merge-records/tag-ci?${params}`)) as { results?: unknown } | null;
  if (!a || !Array.isArray(a.results) || a.results.some((r) => typeof r?.sha !== "string" || typeof r?.ok !== "boolean")) throw new Error("merge-records: the app's answer has no tag CI results");
  return a.results;
}

const resultOf = (ok: boolean): "pass" | "fail" => (ok ? "pass" : "fail");

/** The tag CI's last result of each of `shas` (at most 100) of `repo`, from the app's job records; a commit no job judged has no entry. */
export async function tagCiRecords(env: Env, q: { repo: string; shas: string[] }, f: Fetch = fetch): Promise<Map<string, "pass" | "fail">> {
  if (q.shas.length === 0) return new Map();
  return new Map((await tagCiRows(env, q, f)).map((r) => [r.sha, resultOf(r.ok)]));
}

/** The tag CI's last result of the commit `sha` and the one before it, from the app's job records; null = no job recorded it. `lastFailed` / `beforeFailed`: what failed in each, absent for a pass and where the record does not hold it. An answer without the one before is no answer (it throws). */
export async function tagCiHistory(env: Env, q: { repo: string; sha: string }, f: Fetch = fetch): Promise<{ last: "pass" | "fail" | null; before: "pass" | "fail" | null; lastFailed?: TagCiFailed; beforeFailed?: TagCiFailed }> {
  const row = (await tagCiRows(env, { repo: q.repo, shas: [q.sha] }, f)).find((r) => r.sha === q.sha);
  if (!row) return { last: null, before: null };
  if (row.before !== null && typeof row.before !== "boolean") throw new Error("merge-records: the app's answer has no earlier tag CI result");
  return { last: resultOf(row.ok), before: row.before === null ? null : resultOf(row.before), lastFailed: row.failed, beforeFailed: row.beforeFailed };
}

export interface MergeHistoryJob extends MergeRecordJob {
  /** The runner of the Task that asked for the job (what implemented the PR); null when the Task is unknown to the app. */
  taskRunner: string | null;
}
export interface MergeHistory {
  jobs: MergeHistoryJob[];
  grants: Array<{ taskId: string; target: number; head: string; at: number }>;
  /** `stored: false`: a PR the jobs name that the app's import never stored (opened and closed between two imports): it has no state and no comments here. */
  pulls: Array<{ number: number; stored: boolean; state: "OPEN" | "CLOSED" | "MERGED" | null; mergedAt: string | null; closedAt: string | null; head: string | null; mergeCommit: string | null }>;
  comments: Array<{ issue: number; body: string; createdAt: string; authorAssociation?: string }>;
  /** The titles of the stored Issues (open or closed) that start with the asked `titlePrefix`; none when no prefix was asked. */
  titles?: string[];
  /** When the first job that recorded a head started (ms); null when none did. */
  since: number | null;
}

/** The records a period's tables read (GET /api/merge-records/history): the jobs, grants, stored PRs and their comments of the PRs touched since `sinceMs`. It throws when the app cannot answer, like `mergeRecords`. */
export async function mergeHistory(env: Env, q: { repo: string; sinceMs: number; titlePrefix?: string }, f: Fetch = fetch): Promise<MergeHistory> {
  const { url, tokenFile } = appLocation(env);
  // a period of a few thousand jobs and comments is a few MB: more than a verdict's one PR, so a longer wait than `GRANT_WAIT_MS`
  const call = client({ ...env, BACKLOG_URL: url, BACKLOG_TOKEN_FILE: tokenFile }, (u, init) => f(u, { ...init, signal: AbortSignal.timeout(HISTORY_WAIT_MS) }));
  const a = (await call("GET", `/api/merge-records/history?${new URLSearchParams({ repo: q.repo, since: String(Math.max(0, Math.floor(q.sinceMs))), ...(q.titlePrefix ? { titlePrefix: q.titlePrefix } : {}) })}`)) as Partial<MergeHistory> | null;
  if (!a || !Array.isArray(a.jobs) || !Array.isArray(a.grants) || !Array.isArray(a.pulls) || !Array.isArray(a.comments)) throw new Error("merge-records: the app's answer has no history");
  return { jobs: a.jobs, grants: a.grants, pulls: a.pulls, comments: a.comments, titles: Array.isArray(a.titles) ? a.titles.filter((t): t is string => typeof t === "string") : [], since: typeof a.since === "number" ? a.since : null };
}

const HISTORY_WAIT_MS = 60_000;
