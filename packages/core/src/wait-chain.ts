/**
 * The way from what a Task waits for to what holds it, made from the app's own records only: the Tasks, their waits, the
 * jobs asked for, the heavy-process slots, and the stored PR / Issue. No other model's text is read and nothing is guessed: a way that
 * cannot be followed ends in an `end` step. Words are not made here; each step is a kind and values.
 */
import { taskLane, type ChainStep, type Job, type Task, type WaitChain, type WaitRecord } from "@switchboard/protocol";
import type { BacklogIssueData, BacklogPullRequestData } from "@switchboard/protocol";
import type { HeavyRun, HeavyWait } from "../../../ops-kit/src/heavy.ts";
import { homedir } from "node:os";
import { readHeavyState } from "../../../ops-kit/src/heavy.ts";
import { shown } from "./backlog-stored.ts";
import type { Db } from "./db.ts";
import { runKind } from "./ops-resources.ts";
import { WAIT_KEY } from "./stops.ts";

/** How many Tasks a way goes through at most: a wait moving on to the Task that holds it is one. */
export const CHAIN_MAX_HOPS = 4;

/** The kinds of wait a way is followed from; the others (the person, a resume, the queue, a command, output, a hook) are not followed. */
const FOLLOWED: ReadonlySet<WaitRecord["kind"]> = new Set(["depends", "job", "date", "stop"]);

/** What owns a PR or an Issue: the newest Task of its workspace (other than the one that waits) that works on it or its parent, its URL, and the Issue that asks the person for a decision (null = none does; its `url` is null where the backlog has no web page). */
export interface ChainOwner { taskId: string | null; url: string | null; decision: { url: string | null } | null }

/** The reads a way needs, so that a test gives them without a database. */
export interface ChainFacts {
  taskOf(id: string): Task | null;
  ownerOf(workspaceId: string | null, kind: "pr" | "issue", n: number, waiting: string): ChainOwner | null;
  jobOf(id: number): Job | null;
  /** null = the slots' state cannot be read; the way then shows no place in line rather than failing. */
  heavy(): { running: HeavyRun[]; waiting: HeavyWait[] } | null;
}

/** The job kinds' names in the heavy slots' runs: a recheck is a review. */
const slotName = (kind: Job["kind"]): string => (kind === "recheck" ? "review" : kind);

const waitStep = (w: WaitRecord, url: string | null): ChainStep => ({ kind: "wait", wait: { kind: w.kind, key: w.key, label: w.label, since: w.since }, url });
const followed = (t: Task): WaitRecord[] => (t.waits ?? []).filter((w) => FOLLOWED.has(w.kind));

/**
 * A job waiting for a slot, then the runs using the slots; a job not waiting for one ends the way. A waiter that takes no
 * slot (`memoryOnly`, as review jobs run) is not in the line for one: it gets no place and no holders, and it does not
 * count ahead of the others.
 */
function jobSteps(w: WaitRecord, facts: ChainFacts): ChainStep[] {
  const job = /^job#(\d+)$/.exec(w.key) ? facts.jobOf(Number(w.key.slice(4))) : null;
  if (!job) return [waitStep(w, null), { kind: "end", why: "unknown" }];
  const base = { kind: "job" as const, id: job.id, jobKind: job.kind, pr: job.pr, status: job.status, since: job.startedAt };
  if (job.status !== "running") return [{ ...base, position: null }];
  const heavy = facts.heavy();
  if (!heavy) return [{ ...base, position: null }];
  const { running, waiting } = heavy;
  const mine = (q: HeavyWait) => q.taskId === job.taskId && runKind(q.name).startsWith(slotName(job.kind));
  if (waiting.some((q) => q.memoryOnly && mine(q))) return [{ ...base, position: null }];
  const queue = waiting.filter((q) => !q.memoryOnly).sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
  const at = queue.findIndex(mine);
  if (at < 0) return [{ ...base, position: null }];
  const holders = running.map((r): ChainStep => ({ kind: "holder", name: r.name, taskId: r.taskId, title: r.taskId ? facts.taskOf(r.taskId)?.title ?? null : null, since: Date.parse(r.startedAt) }));
  return [{ ...base, position: at + 1 }, ...holders];
}

/** The steps from one wait of `task`: `seen` = the Tasks already on the way, `hops` = the Tasks moved through. */
function follow(task: Task, w: WaitRecord, facts: ChainFacts, now: number, seen: Set<string>, hops: number): ChainStep[] {
  if (w.kind === "date" || w.kind === "stop") return [waitStep(w, null)];
  if (w.kind === "job") return jobSteps(w, facts);
  const m = WAIT_KEY.exec(w.key);
  if (!m || (m[1] !== "pr" && m[1] !== "issue")) return [waitStep(w, null), { kind: "end", why: "unknown" }];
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
  const step: ChainStep = { kind: "task", taskId: peer.id, title: peer.title, state };
  if (seen.has(peer.id)) return [first, step, { kind: "end", why: "loop" }];
  if (state === "needs") return [first, step, { kind: "ask", taskId: peer.id, url: null }];
  // an ended owner holds nothing: an Issue that asks the person is still the way on
  if (state === "ended" && owner.decision !== null) return [first, step, { kind: "ask", taskId: null, url: owner.decision.url }];
  if (state !== "waits") return state === "active" ? [first, step] : [first, step, { kind: "end", why: "unknown" }];
  const next = followed(peer).sort((a, b) => a.since - b.since)[0];
  if (!next) return [first, step, { kind: "end", why: "unknown" }];
  return [first, step, ...follow(peer, next, facts, now, new Set([...seen, peer.id]), hops + 1)];
}

/** The way from each of the Task's waits for a PR, an Issue, a job, a date or a stop to what holds it. */
export function waitChains(task: Task, facts: ChainFacts, now = Date.now()): WaitChain[] {
  return followed(task).map((w) => ({ key: w.key, steps: follow(task, w, facts, now, new Set([task.id]), 0) }));
}

/**
 * The reads a way needs, from the stored records: one Task, one job, the heavy slots (read once, at the first ask), and the
 * stored PR or Issue and its parent (the records are held parsed in memory by the database). The owner of a PR is the
 * newest Task of the workspace, not archived and not the one that waits, whose Issue is one the PR closes or that Issue's parent (the rule of
 * `ownerPbiOf`); of an Issue, the Issue or its parent.
 */
export function chainFactsOf(db: Db, home = homedir()): ChainFacts {
  let heavy: { running: HeavyRun[]; waiting: HeavyWait[] } | null | undefined;
  return {
    taskOf: (id) => db.getTask(id) ?? null,
    jobOf: (id) => db.getJob(id),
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
    ownerOf(workspaceId, kind, n, waiting) {
      const source = workspaceId ? db.getWorkspaceBacklogSource(workspaceId) : null;
      if (!workspaceId || !source) return null;
      const valueOf = <T extends { number: number }>(objectKind: "issue" | "pull-request", number: number): T | null => {
        for (const r of db.listBacklogRecords(source, objectKind)) {
          const v = shown(r) as T | null;
          if (v?.number === number) return v;
        }
        return null;
      };
      // a web URL is made only for GitHub (as the open questions do); other sources give the Issue's own URL or none
      const urlOf = (path: "issues" | "pull", number: number) => (source.service === "github" ? `https://${source.host}/${source.repository}/${path}/${number}` : null);
      const issueAt = (number: number) => valueOf<BacklogIssueData>("issue", number);
      const pull = kind === "pr" ? valueOf<BacklogPullRequestData>("pull-request", n) : null;
      const issue = kind === "issue" ? issueAt(n) : null;
      if (!pull && !issue) return null;
      const own = pull ? pull.closes : [n];
      const parent = own.map((c) => issueAt(c)?.parent ?? null).find((p) => p !== null) ?? null;
      const numbers = parent === null ? own : [...own, parent];
      const row = numbers.length
        ? (db.sqlite.query(`SELECT id FROM tasks WHERE workspace_id = ? AND archived_at IS NULL AND id != ? AND stage_issue IN (${numbers.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT 1`).get(workspaceId, waiting, ...numbers) as { id: string } | null)
        : null;
      const asking = numbers.map((c) => issueAt(c)).find((i) => i?.labels.includes("needs-decision"));
      return { taskId: row?.id ?? null, url: kind === "pr" ? urlOf("pull", n) : issue?.url || urlOf("issues", n), decision: asking ? { url: asking.url || urlOf("issues", asking.number) } : null };
    },
  };
}
