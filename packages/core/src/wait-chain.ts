/**
 * The way from what a Task waits for to what holds it, made from the app's own records only: the Tasks, their waits, the
 * jobs asked for, the heavy-process slots, and the stored PR / Issue. No other model's text is read and nothing is guessed: a way that
 * cannot be followed ends in an `end` step. Words are not made here; each step is a kind and values.
 */
import { taskLane, type ChainStep, type Job, type Task, type WaitChain, type WaitRecord } from "@switchboard/protocol";
import type { BacklogCommentData, BacklogIssueData, BacklogProjectItemData, BacklogPullRequestData, BacklogSource, RunVerdict } from "@switchboard/protocol";
import type { HeavyRun, HeavyWait } from "../../../ops-kit/src/heavy.ts";
import { homedir } from "node:os";
import { readHeavyState } from "../../../ops-kit/src/heavy.ts";
import { confirmationsOf, criteria, pullIssues } from "./backlog-item.ts";
import { judgedComments, storedAnswers } from "./backlog-answers.ts";
import type { Comment } from "./backlog-comments.ts";
import { waitsOf } from "./backlog-waits.ts";
import { shown, storedEnds } from "./backlog-stored.ts";
import type { Db } from "./db.ts";
import { runKind, runVerdict } from "./ops-resources.ts";
import { WAIT_KEY } from "./stops.ts";

/** How many Tasks a way goes through at most: a wait moving on to the Task that holds it is one. */
export const CHAIN_MAX_HOPS = 4;

/** The kinds of wait a way is followed from; the others (the person, a resume, the queue, a command, output, a hook) are not followed. */
const FOLLOWED: ReadonlySet<WaitRecord["kind"]> = new Set(["depends", "job", "date", "stop"]);

/** What owns a PR or an Issue: the newest Task of its workspace (other than the one that waits) that works on it or its parent, its URL, the Issue that asks the person for a decision (null = none does; its `url` is null where the backlog has no web page), and the PBI it belongs to (its parent, or itself; null = none stored). */
export interface ChainOwner { taskId: string | null; url: string | null; decision: { url: string | null } | null; pbi: number | null }

/** A stored PBI as a way reads it: its Project Status (null = none stored), its unchecked acceptance criteria, whether it asks for a decision, and how many of the unchecked ones wait on the person's own check. */
export interface ChainPbi { number: number; title: string; url: string | null; status: string | null; unchecked: number; decision: boolean; confirm: number }

/** The reads a way needs, so that a test gives them without a database. */
export interface ChainFacts {
  taskOf(id: string): Task | null;
  ownerOf(workspaceId: string | null, kind: "pr" | "issue", n: number, waiting: string): ChainOwner | null;
  /** The stored PBI of an Issue or a Task number (a Task: its parent); null = none is stored. */
  pbiOf(workspaceId: string | null, n: number): ChainPbi | null;
  jobOf(id: number): Job | null;
  /** A job's verdict (the Resources screen's, on its run): `none` when the job is not running, has no run, or its history is too short. */
  verdictOf(job: Job): RunVerdict;
  /** null = the slots' state cannot be read; the way then shows no place in line rather than failing. `beside` = the runs without a slot (`--memory-only`). */
  heavy(): { running: HeavyRun[]; beside: HeavyRun[]; waiting: HeavyWait[] } | null;
}

/** The job kinds' names in the heavy slots' runs: a recheck is a review. */
const slotName = (kind: Job["kind"]): string => (kind === "recheck" ? "review" : kind);

/**
 * Whether a heavy-slot entry (a running or waiting run, or a run beside the slots) is this job's: the same Task and the job kind's name.
 * A review or a recheck with a runner matches its runner's run (`review <runner>`), so two reviews of one Task by different runners are
 * told apart. A local-ci run is named for its PR (`local-ci <repo>#<PR>`), so one named with a number is this job's only for that PR.
 */
const isJobRun = (job: Job, name: string, taskId: string | null): boolean => {
  if (taskId !== job.taskId) return false;
  const review = job.kind === "review" || job.kind === "recheck";
  if (review && job.runner) return runKind(name) === `review ${job.runner}`;
  if (!runKind(name).startsWith(slotName(job.kind))) return false;
  const pr = /#(\d+)$/.exec(name);
  return job.kind !== "local-ci" || !pr || Number(pr[1]) === job.pr;
};

const waitStep = (w: WaitRecord, url: string | null): ChainStep => ({ kind: "wait", wait: { kind: w.kind, key: w.key, label: w.label, since: w.since }, url });
const followed = (t: Task): WaitRecord[] => (t.waits ?? []).filter((w) => FOLLOWED.has(w.kind));

/**
 * A job's place in the line for a heavy-process slot (1 = next), made from the slots' state. A job that is not running, a
 * waiter that takes no slot (`memoryOnly`, as review jobs run) and a job the slots do not list get no place (null), and a
 * memory-only waiter does not count ahead of the others. null too when the slots' state cannot be read.
 */
export function jobPlace(job: Job, facts: Pick<ChainFacts, "heavy">): number | null {
  if (job.status !== "running") return null;
  const heavy = facts.heavy();
  if (!heavy) return null;
  const mine = (q: HeavyWait) => isJobRun(job, q.name, q.taskId);
  if (heavy.waiting.some((q) => q.memoryOnly && mine(q))) return null;
  const queue = heavy.waiting.filter((q) => !q.memoryOnly).sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
  const at = queue.findIndex(mine);
  return at < 0 ? null : at + 1;
}

/**
 * A running job's run: the entries of the slots (`running`, `beside`) and the waiters that match the job by `isJobRun` (its Task and
 * its kind's name; a review's runner; a local-ci run's PR). The run is returned only when exactly one
 * entry matches and it holds a slot or runs beside them. A waiter among the matches, or more than one match, gives null: the row
 * shows no verdict then, since no one run can be said to be this job's. null also when the job is not running or the slots' state cannot be read.
 */
export function jobRun(job: Job, facts: Pick<ChainFacts, "heavy">): HeavyRun | null {
  if (job.status !== "running") return null;
  const heavy = facts.heavy();
  if (!heavy) return null;
  const entries: Array<{ name: string; taskId: string | null; run: HeavyRun | null }> = [
    ...heavy.running.map((r) => ({ name: r.name, taskId: r.taskId, run: r })),
    ...heavy.beside.map((r) => ({ name: r.name, taskId: r.taskId, run: r })),
    ...heavy.waiting.map((w) => ({ name: w.name, taskId: w.taskId, run: null })),
  ];
  const hits = entries.filter((e) => isJobRun(job, e.name, e.taskId));
  return hits.length === 1 ? hits[0]!.run : null;
}

/**
 * A job waiting for a slot, then the runs using the slots; a job not waiting for one ends the way (see `jobPlace`).
 */
function jobSteps(w: WaitRecord, facts: ChainFacts): ChainStep[] {
  const job = /^job#(\d+)$/.exec(w.key) ? facts.jobOf(Number(w.key.slice(4))) : null;
  if (!job) return [waitStep(w, null), { kind: "end", why: "unknown" }];
  const base = { kind: "job" as const, id: job.id, jobKind: job.kind, pr: job.pr, status: job.status, since: job.startedAt, endedAt: job.endedAt, verdict: facts.verdictOf(job) };
  const position = jobPlace(job, facts);
  if (position === null) return [{ ...base, position: null }];
  const { running } = facts.heavy()!;
  const holders = running.map((r): ChainStep => ({ kind: "holder", name: r.name, taskId: r.taskId, title: r.taskId ? facts.taskOf(r.taskId)?.title ?? null : null, since: Date.parse(r.startedAt) }));
  return [{ ...base, position }, ...holders];
}

/** Where a way ends at a PBI: its step, then the question when it asks the person (a decision or an own check); none stored ends in `unknown`. */
function pbiSteps(pbi: ChainPbi | null): ChainStep[] {
  if (!pbi) return [{ kind: "end", why: "unknown" }];
  const step: ChainStep = { kind: "pbi", number: pbi.number, title: pbi.title, url: pbi.url, status: pbi.status, unchecked: pbi.unchecked };
  return pbi.decision || pbi.confirm > 0 ? [step, { kind: "ask", taskId: null, url: pbi.url }] : [step];
}

/** The stored Issue or PR of that number (as shown, with a local edit on top); null = none is stored. */
function storedValue<T extends { number: number }>(db: Db, source: BacklogSource, objectKind: "issue" | "pull-request", number: number): T | null {
  for (const r of db.listBacklogRecords(source, objectKind)) {
    const v = shown(r) as T | null;
    if (v?.number === number) return v;
  }
  return null;
}

/** The steps from one wait of `task`: `seen` = the Tasks already on the way, `hops` = the Tasks moved through. */
function follow(task: Task, w: WaitRecord, facts: ChainFacts, now: number, seen: Set<string>, hops: number): ChainStep[] {
  if (w.kind === "date" || w.kind === "stop") return [waitStep(w, null)];
  if (w.kind === "job") return jobSteps(w, facts);
  const m = WAIT_KEY.exec(w.key);
  if (!m || (m[1] !== "pr" && m[1] !== "issue")) return [waitStep(w, null), { kind: "end", why: "unknown" }];
  // a wait for the PBI the Task itself runs is held by that PBI, not by another Task of it
  if (m[1] === "issue" && task.stage?.issue === Number(m[2])) {
    const pbi = facts.pbiOf(task.workspaceId, Number(m[2]));
    // the wait links to the Issue it names: a Task Issue resolves to its parent PBI, whose page is not that Issue
    return [waitStep(w, pbi?.number === Number(m[2]) ? pbi.url : null), ...pbiSteps(pbi)];
  }
  const owner = facts.ownerOf(task.workspaceId, m[1], Number(m[2]), task.id);
  const first = waitStep(w, owner?.url ?? null);
  if (!owner) return [first, { kind: "end", why: "unknown" }];
  // the Task that waits is not its own holder (a PBI stage Task waiting on the PR of one of its Tasks): the way goes on as for no owner
  if (owner.taskId === null || owner.taskId === task.id) return owner.decision !== null ? [first, { kind: "ask", taskId: null, url: owner.decision.url }] : [first, { kind: "end", why: "unknown" }];
  const peer = facts.taskOf(owner.taskId);
  if (!peer) return [first, { kind: "end", why: "unknown" }];
  if (hops >= CHAIN_MAX_HOPS) return [first, { kind: "end", why: "depth" }];
  // with `now`, an owner whose wait is past its limit is 要対応, as the lists show it
  const state = taskLane(peer, undefined, now);
  const step: ChainStep = { kind: "task", taskId: peer.id, title: peer.title, state, since: peer.statusAt };
  if (seen.has(peer.id)) return [first, step, { kind: "end", why: "loop" }];
  if (state === "needs") return [first, step, { kind: "ask", taskId: peer.id, url: null }];
  // an ended owner holds nothing: the way goes on to its PBI (its question, or the Status and what is unchecked); a Task Issue
  // that asks for a decision when the PBI asks nothing is still the question it ends in
  if (state === "ended") {
    const atPbi = pbiSteps(owner.pbi === null ? null : facts.pbiOf(task.workspaceId, owner.pbi));
    if (owner.decision === null || atPbi.at(-1)?.kind === "ask") return [first, step, ...atPbi];
    return [first, step, ...atPbi.filter((s) => s.kind === "pbi"), { kind: "ask", taskId: null, url: owner.decision.url }];
  }
  if (state !== "waits") return state === "active" ? [first, step] : [first, step, { kind: "end", why: "unknown" }];
  const next = followed(peer).sort((a, b) => a.since - b.since)[0];
  if (!next) return [first, step, { kind: "end", why: "unknown" }];
  return [first, step, ...follow(peer, next, facts, now, new Set([...seen, peer.id]), hops + 1)];
}

/** The way from each of the Task's waits for a PR, an Issue, a job, a date or a stop to what holds it. */
export function waitChains(task: Task, facts: ChainFacts, now = Date.now()): WaitChain[] {
  return followed(task).map((w) => ({ from: "task" as const, key: w.key, steps: follow(task, w, facts, now, new Set([task.id]), 0) }));
}

/** The way from each of the PBI's waits (`pbiHoldOf`) to what holds it, by the same rule as a Task's own wait, taken as one that began when the PBI began to wait. */
export function pbiChains(task: Task, hold: { at: number; keys: string[] }, facts: ChainFacts, now = Date.now()): WaitChain[] {
  return hold.keys.map((key) => ({ from: "pbi" as const, key, steps: follow(task, { kind: "depends", key, label: key, since: hold.at, until: Number.MAX_SAFE_INTEGER }, facts, now, new Set([task.id]), 0) }));
}

/**
 * What holds the PBI a Task ran, when that Task is its newest stage Task and has ended: the PBI's waits (a release mark's
 * `waits=`, read as the backlog's rows read them, from the PBI's stored comments) whose other side is still open, as `pr#N` /
 * `issue#N`; `at` = when the PBI began to wait. null = the Task is not that, the PBI is closed or not stored, or nothing it
 * waits for is open. Only the stored records are read, for this one PBI.
 */
export function pbiHoldOf(db: Db, task: Task, now = Date.now()): { pbi: number; at: number; keys: string[] } | null {
  if (!task.stage || !task.workspaceId || taskLane(task, undefined, now) !== "ended") return null;
  const pbi = task.stage.issue;
  if (db.lastStageTask(task.workspaceId, pbi)?.id !== task.id) return null;
  const source = db.getWorkspaceBacklogSource(task.workspaceId);
  if (!source) return null;
  const issue = storedValue<BacklogIssueData>(db, source, "issue", pbi);
  if (!issue || issue.state !== "OPEN") return null;
  const records = db.listBacklogRecords(source);
  const comments = records.flatMap((r) => {
    const v = r.objectKind === "comment" ? (shown(r) as BacklogCommentData | null) : null;
    return v?.issue === pbi ? [v as Comment] : [];
  });
  const answers = storedAnswers(db, source, records).get(pbi) ?? [];
  const wait = waitsOf(judgedComments(comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), answers));
  if (!wait) return null;
  const ended = storedEnds(db, { id: task.workspaceId });
  const isPr = (n: number) => records.some((r) => r.objectKind === "pull-request" && (shown(r) as BacklogPullRequestData | null)?.number === n);
  const keys = wait.numbers.filter((n) => !ended(n)).map((n) => `${isPr(n) ? "pr" : "issue"}#${n}`);
  return keys.length ? { pbi, at: Date.parse(wait.at), keys } : null;
}

/**
 * The reads a way needs, from the stored records: one Task, one job, the heavy slots (read once, at the first ask), and the
 * stored PR or Issue and its parent (the records are held parsed in memory by the database). The owner of a PR is the
 * newest Task of the workspace, not archived and not the one that waits, whose Issue is one the PR belongs to (`pullIssues`) or that Issue's parent (the rule of
 * `ownerPbiOf`); of an Issue, the Issue or its parent.
 */
export function chainFactsOf(db: Db, home = homedir()): ChainFacts {
  let heavy: { running: HeavyRun[]; beside: HeavyRun[]; waiting: HeavyWait[] } | null | undefined;
  const facts: ChainFacts = {
    taskOf: (id) => db.getTask(id) ?? null,
    jobOf: (id) => db.getJob(id),
    verdictOf: (job) => {
      const run = jobRun(job, facts);
      return run ? runVerdict(home, run, Date.now()) : "none";
    },
    heavy: () => {
      if (heavy !== undefined) return heavy;
      try {
        heavy = readHeavyState(home);
      } catch (e) {
        console.warn(`wait-chain: could not read the heavy slots: ${String((e as Error).message ?? e)}`);
        heavy = null;
      }
      return heavy;
    },
    pbiOf(workspaceId, n) {
      const source = workspaceId ? db.getWorkspaceBacklogSource(workspaceId) : null;
      if (!workspaceId || !source) return null;
      const issueAt = (number: number) => storedValue<BacklogIssueData>(db, source, "issue", number);
      const first = issueAt(n);
      const issue = first?.parent != null ? issueAt(first.parent) : first;
      if (!issue) return null;
      const item = db.listBacklogRecords(source, "project-item").map((r) => shown(r) as BacklogProjectItemData | null).find((x) => x?.issue === issue.number);
      const status = item?.fields?.Status;
      const unchecked = criteria(issue.body).filter((c) => !c.checked).length;
      return { number: issue.number, title: issue.title, url: issue.url || (source.service === "github" ? `https://${source.host}/${source.repository}/issues/${issue.number}` : null), status: typeof status === "string" ? status : null, unchecked, decision: issue.labels.includes("needs-decision"), confirm: confirmationsOf(issue.body).length };
    },
    ownerOf(workspaceId, kind, n, waiting) {
      const source = workspaceId ? db.getWorkspaceBacklogSource(workspaceId) : null;
      if (!workspaceId || !source) return null;
      const valueOf = <T extends { number: number }>(objectKind: "issue" | "pull-request", number: number): T | null => storedValue<T>(db, source, objectKind, number);
      // a web URL is made only for GitHub (as the open questions do); other sources give the Issue's own URL or none
      const urlOf = (path: "issues" | "pull", number: number) => (source.service === "github" ? `https://${source.host}/${source.repository}/${path}/${number}` : null);
      const issueAt = (number: number) => valueOf<BacklogIssueData>("issue", number);
      const pull = kind === "pr" ? valueOf<BacklogPullRequestData>("pull-request", n) : null;
      const issue = kind === "issue" ? issueAt(n) : null;
      if (!pull && !issue) return null;
      const own = pull ? pullIssues(pull) : [n];
      const parent = own.map((c) => issueAt(c)?.parent ?? null).find((p) => p !== null) ?? null;
      const numbers = parent === null ? own : [...own, parent];
      const row = numbers.length
        ? (db.sqlite.query(`SELECT id FROM tasks WHERE workspace_id = ? AND archived_at IS NULL AND id != ? AND stage_issue IN (${numbers.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT 1`).get(workspaceId, waiting, ...numbers) as { id: string } | null)
        : null;
      const asking = numbers.map((c) => issueAt(c)).find((i) => i?.labels.includes("needs-decision"));
      return { taskId: row?.id ?? null, pbi: parent ?? own[0] ?? null, url: kind === "pr" ? urlOf("pull", n) : issue?.url || urlOf("issues", n), decision: asking ? { url: asking.url || urlOf("issues", asking.number) } : null };
    },
  };
  return facts;
}
