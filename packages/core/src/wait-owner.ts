import { homedir } from "node:os";
import { isPeer, waitNamesCondition } from "@switchboard/protocol";
import type { Ask, BacklogIssueData, BacklogPullRequestData, StopRecord, StopSummary, Task, TaskStopMark, WaitHeld, WaitPeers } from "@switchboard/protocol";
import { readHeavyState } from "../../../ops-kit/src/heavy.ts";
import type { Db } from "./db.ts";
import { type AskBase, oddWaitAsk, slowWaitAsk, stopFacts, WORD } from "./wait-usual.ts";
import { JOB_KEY, spanText } from "./stops.ts";
import { WAIT_LIMIT_MS } from "./waits.ts";

/**
 * Who moves what a waiting Task waits on, and whether they are doing it. A stop's condition names a PR or an Issue (`pr#N`,
 * `issue#N`) or a job of the daemon (`job#N`); the mark carries, for the screen and for `waitHeld`, the PBI that owns the PR /
 * Issue and its last stage Task (`owner`), the jobs that failed or sit in the queue (`jobs`), and the background runs lost
 * with a daemon restart (`lostSince`). Whether the owner's Task is at work is not on the mark: the reader looks it up in the
 * Tasks it holds, since it changes without the mark being read again.
 */

type Mark = Omit<TaskStopMark, "replies">;
type Condition = Mark["conditions"][number];
type Owner = NonNullable<Condition["owner"]>;

/** What the reads of a mark depend on besides the database: the wait limit, and whether a job waits in the host's queue. */
export type MarkEnv = { waitLimitMs?: number; queued?: (job: { taskId: string; cwd: string }) => boolean };

/** The environment of the daemon's own reads: the wait limit from the settings, and the host's queue read once and only when a job is asked about. */
export function waitMarkEnv(waitLimitMs: number, home: string = homedir()): MarkEnv {
  let waiting: Array<{ taskId: string | null; cwd: string }> | undefined;
  return { waitLimitMs, queued: (j) => (waiting ??= readHeavyState(home).waiting).some((w) => w.taskId === j.taskId && w.cwd === j.cwd) };
}

/** Core's `WaitPeers`: any Task of the database by id, not archived, as the screens hold them (`peersOf`). */
export const dbPeers = (db: Db): WaitPeers => (id) => {
  const p = db.getTask(id);
  return p && isPeer(p) ? p : undefined;
};

/** A PR or an Issue of the workspace's repository, as a condition key. */
const PR_OR_ISSUE = /^(pr|issue)#(\d+)$/;

/**
 * The PBI that owns the PR or Issue `key` of the workspace, and that PBI's last stage Task; undefined when it cannot be told.
 * An Issue that is a PBI is its own owner, a Task's is its parent PBI; a PR is its `closes` Issue's. The stored records are
 * read once per lookup (the stored copy, not GitHub), and no further than the direct owner is followed.
 */
export function ownerOf(db: Db, workspaceId: string, key: string): Owner | undefined {
  const m = PR_OR_ISSUE.exec(key);
  const source = m ? db.getWorkspaceBacklogSource(workspaceId) : null;
  if (!m || !source) return undefined;
  let issues: Map<number, BacklogIssueData> | undefined;
  const issue = (n: number): BacklogIssueData | null => {
    issues ??= new Map(db.listBacklogRecords(source, "issue").flatMap((x) => { const d = (x.local ?? x.remote) as BacklogIssueData | null; return d ? [[d.number, d] as const] : []; }));
    return issues.get(n) ?? null;
  };
  const pbiOf = (n: number): BacklogIssueData | null => {
    const i = issue(n);
    if (!i) return null;
    if (i.labels.includes("type:pbi")) return i;
    const parent = i.parent === null ? null : issue(i.parent);
    return parent?.labels.includes("type:pbi") ? parent : null;
  };
  const pull = m[1] === "pr" ? (db.listBacklogRecords(source, "pull-request").find((r) => (r.remote as BacklogPullRequestData | null)?.number === Number(m[2]))?.remote as BacklogPullRequestData | null | undefined) : null;
  // a PR whose body names no Issue (a bundle's) still has its branch: `sb/<Task>-…` or `sb/bundle-<PBI>-…`
  const byBranch = /^sb\/(?:bundle-)?(\d+)-/.exec(pull?.headRefName ?? "")?.[1];
  const closes = pull ? (pull.closes.length ? pull.closes : byBranch ? [Number(byBranch)] : []) : [Number(m[2])];
  for (const n of closes) {
    const pbi = pbiOf(n);
    if (pbi) return { pbi: { number: pbi.number, title: pbi.title }, taskId: db.lastStageTask(workspaceId, pbi.number)?.id ?? null };
  }
  return undefined;
}

/**
 * When the Task's last turn ended (its newest `session.end`); with none, when its newest stop was first reported. Not the
 * newest stop record: the daemon writes those too (a job condition met, an answer), with no turn of the Task.
 */
const turnEndOf = (db: Db, taskId: string, records: StopRecord[]): number | null => {
  const end = db.sqlite.query("SELECT ts FROM events WHERE task_id = ? AND json LIKE '{\"t\":\"session.end\"%' ORDER BY seq DESC LIMIT 1").get(taskId) as { ts: number } | null;
  if (end) return end.ts;
  const last = records.reduce<StopRecord | null>((a, r) => (!a || r.at >= a.at ? r : a), null);
  return last ? Math.min(...records.filter((r) => r.id === last.id).map((r) => r.at)) : null;
};

/**
 * When the daemon last started again after a turn of the Task ended waiting for background runs, and those runs were lost with
 * it: the status line the start wrote for the Task (`db.ts`'s recovery), after the Task's last turn ended (a turn that ran
 * after the restart saw no restart) and after the person's last 待ち続ける. Read only when the daemon started after that
 * turn at all (one row of `daemon_runs`).
 */
function lostSinceOf(db: Db, taskId: string, since: number, keptAt: number): number | null {
  const started = (db.sqlite.query("SELECT started_at FROM daemon_runs ORDER BY id DESC LIMIT 1").get() as { started_at: number } | null)?.started_at ?? 0;
  if (started <= since) return null;
  const row = db.sqlite.query("SELECT ts FROM events WHERE task_id = ? AND json LIKE '{\"t\":\"status\"%' AND json LIKE '%前回のデーモンの終了で失われました%' ORDER BY seq DESC LIMIT 1").get(taskId) as { ts: number } | null;
  return row && row.ts >= since && row.ts > keptAt ? row.ts : null;
}

/**
 * What a waiting Task's stop mark carries besides its conditions and `usual`: each `pr#N` / `issue#N` condition with its
 * `owner`, the failed or queued `jobs`, and `lostSince`. Only a Task that waits on something (outcome `waits`, the stop
 * waiting) gets any, and a condition of another kind is left as it is.
 */
export function markWaitFacts(db: Db, t: Task, mark: Mark, records: StopRecord[], now: number, env: MarkEnv = {}): Pick<Mark, "conditions" | "jobs" | "lostSince"> {
  const none = { conditions: mark.conditions };
  if (t.outcome !== "waits" || mark.state !== "waiting" || !t.workspaceId) return none;
  const workspaceId = t.workspaceId;
  const unmet = mark.conditions.filter((c) => !c.met);
  const jobs: NonNullable<Mark["jobs"]> = [];
  const limit = env.waitLimitMs ?? WAIT_LIMIT_MS;
  const conditions = mark.conditions.map((c): Condition => {
    if (c.met) return c;
    const kept = stopFacts(records, c.key).keptAt;
    const owner = ownerOf(db, workspaceId, c.key);
    const job = JOB_KEY.exec(c.key);
    const j = job ? db.getJob(Number(job[1])) : null;
    if (j && j.status !== "pass") {
      const queued = j.status === "running" && env.queued?.({ taskId: j.taskId, cwd: j.cwd }) === true;
      const state = j.status === "running" ? (queued ? "queued" : "running") : "failed";
      const since = j.status === "running" ? j.startedAt : (j.endedAt ?? j.startedAt);
      jobs.push({ key: c.key, state, since, oddAt: state === "queued" ? since + limit / 2 : since, word: WORD[j.kind] ?? j.kind, ...(kept ? { keptAt: kept } : {}) });
    }
    return owner || kept ? { ...c, ...(owner ? { owner } : {}), ...(kept ? { keptAt: kept } : {}) } : c;
  });
  const since = turnEndOf(db, t.id, records);
  const keptAt = Math.max(0, ...unmet.map((c) => stopFacts(records, c.key).keptAt));
  const lostSince = unmet.length && since !== null ? lostSinceOf(db, t.id, since, keptAt) : null;
  return { conditions, ...(jobs.length ? { jobs } : {}), ...(lostSince !== null ? { lostSince } : {}) };
}

/**
 * The question for a wait that is held for being unexpected (`waitHeld` said `slow`, `idle-other` or `lost`) of Task `t` and
 * its stop `mark`: of the form of a wait past its limit, answered the same way (`waitodd:<task>:<wait key>@<at>`). null for
 * any other kind of hold, and when the Task has no record of that wait or the person is asked on the stop already.
 */
export function unexpectedWaitAsk(base: AskBase, t: Task, mark: Pick<TaskStopMark, "conditions" | "usual" | "jobs" | "lostSince">, held: WaitHeld, peers: WaitPeers | undefined, stops: StopSummary[], asksPersonOnStop: (s: StopSummary) => boolean, now: number): Ask | null {
  if (held.kind === "slow") return slowWaitAsk(base, t, mark.usual?.find((u) => u.key === held.key), stops, asksPersonOnStop, now);
  if (held.kind !== "idle-other" && held.kind !== "lost") return null;
  const w = t.waits?.find((x) => waitNamesCondition(x.key, held.key));
  if (!w) return null;
  const cond = mark.conditions.find((c) => c.key === held.key);
  const job = mark.jobs?.find((j) => j.key === held.key && j.state !== "running");
  if (held.kind === "lost") return oddWaitAsk(base, t, w, { at: mark.lostSince ?? 0, reason: "想定外の待ち: 裏の実行を待って終わったターンの後にデーモンが起動し直し、終わりの通知が来ていない", cause: "lost", word: "裏の実行" }, stops, asksPersonOnStop);
  if (job)
    return oddWaitAsk(base, t, w, { at: job.oddAt, reason: job.state === "queued" ? `想定外の待ち: 頼んだ${job.word}が ${spanText(now - job.since)} 順番待ちのまま` : `想定外の待ち: 頼んだ${job.word}が失敗で終わっている`, cause: "idle-other", word: job.word }, stops, asksPersonOnStop);
  const peer = cond?.owner?.taskId ? peers?.(cond.owner.taskId) : undefined;
  return cond?.owner && peer ? oddWaitAsk(base, t, w, { at: peer.statusAt, reason: `想定外の待ち: ${w.label} の持ち主の #${cond.owner.pbi.number} の Task が止まっている`, cause: "idle-other", word: `#${cond.owner.pbi.number}` }, stops, asksPersonOnStop) : null;
}
