/**
 * A Task resumed when what it waited for closed. A runner that stops on another session's work (parallel-guard's
 * overlap) reports a `depends` stop whose conditions name the PRs / Issues it waits for (`pr#N` / `issue#N`). The backlog
 * import reads those again as the waits the Backlog screen shows, and once every one is closed the stop is over.
 *
 * This file decides which stops are over, from what the import stored (it asks GitHub nothing), and after each import
 * continues each such Task (`resumeDepends`). A stop may also wait on a job the daemon runs for the Task (`job#<id>`,
 * jobs.ts): that one is over when the job ends, and the end of a job runs `resumeDepends` too.
 */
import type { BacklogIssueData, BacklogPullRequestData, BacklogRecord, BacklogSource, Job, StopRecord, Task } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import { storedAnswers } from "./backlog-answers.ts";
import { AUTO_RESUME_HEAD } from "./evals.ts";
import { afterTime } from "../../../scripts/parallel-guard.ts";
import { AFTER_KEY, isAfterWait, issueAnsweredAction, issueOf, JOB_KEY, openStops, PROMOTED_KEY, resumableDepends, WAIT_KEY, type StopReport } from "./stops.ts";
import { CUT_STOP_ID, WAIT_OP, WAIT_WOKEN_ACTION } from "./waits.ts";
import { ResumeSupersededError } from "./tasks/state.ts";
import type { TaskManager } from "./tasks/manager.ts";
import { isWorking } from "./task-status.ts";

/** How long a Task's stops are looked at after it last changed: the stops' summary covers the same week. */
export const STOP_WAITS_MS = 7 * 24 * 3600_000;

/**
 * The open `depends` stops that wait only on PRs / Issues / jobs / promotions (every condition a WAIT_KEY or PROMOTED_KEY, at least one not met yet),
 * with what they still wait for: `numbers` the PRs / Issues (GitHub's), `jobs` the daemon's jobs, `promoted` the commits (shas) the running version must contain, `after` the
 * latest date (ms) among the stop's `after` conditions (a value that is no time with a zone is not a wait). A stop
 * with any other condition is not one of these.
 */
export function dependsWaits(records: StopRecord[]): { stop: StopRecord; numbers: number[]; jobs: number[]; promoted: string[]; after?: number }[] {
  return openStops(records).flatMap((stop) => {
    if (!resumableDepends(stop)) return [];
    const times = stop.conditions.filter((c) => !c.met && isAfterWait(c)).map((c) => afterTime(c.value));
    const after = times.length ? Math.max(...times) : undefined;
    const open = stop.conditions.filter((c) => !c.met && WAIT_KEY.test(c.key)).map((c) => WAIT_KEY.exec(c.key)!);
    const numbers = [...new Set(open.filter((m) => m[1] !== "job").map((m) => Number(m[2])))];
    const jobs = [...new Set(open.filter((m) => m[1] === "job").map((m) => Number(m[2])))];
    const promoted = [...new Set(stop.conditions.filter((c) => !c.met).map((c) => PROMOTED_KEY.exec(c.key)).filter((m) => m !== null).map((m) => m![1]!))];
    return numbers.length || jobs.length || promoted.length || after !== undefined ? [{ stop, numbers, jobs, promoted, ...(after !== undefined ? { after } : {}) }] : [];
  });
}

/** The numbers the open `depends` stops of a workspace's Tasks changed in the last week wait for: the import reads them again. */
export function stopWaitNumbers(db: Db, workspaceId: string, now: number): number[] {
  const ids = db.listTasksUpdatedSince(now - STOP_WAITS_MS).filter((t) => t.workspaceId === workspaceId).map((t) => t.id);
  return [...new Set(dependsWaits(db.listStopRecords(ids)).flatMap((w) => w.numbers))].sort((a, b) => a - b);
}

export type WaitState = "closed" | "open" | "unknown";

/** Every wait closed: a date is closed at its time and after. One open, or one not read, keeps the stop. */
export const waitsClosed = (w: { numbers: number[]; jobs?: number[]; promoted?: string[]; after?: number }, stateOf: (n: number) => WaitState, jobStateOf: (id: number) => WaitState = () => "unknown", now: number = Date.now(), promotedStateOf: (sha: string) => WaitState = () => "unknown"): boolean =>
  w.numbers.every((n) => stateOf(n) === "closed") && (w.jobs ?? []).every((id) => jobStateOf(id) === "closed") && (w.promoted ?? []).every((sha) => promotedStateOf(sha) === "closed") && (w.after === undefined || now >= w.after);

/** How a waited-for job stands: running is open, ended (pass / fail / aborted) is closed, no such job is unknown. */
export const jobWaitState = (db: Pick<Db, "getJob">) => (id: number): WaitState => {
  const job = db.getJob(id);
  return !job ? "unknown" : job.status === "running" ? "open" : "closed";
};

/**
 * How a waited-for number stands, from the stored records: a PR merged or closed is closed; an Issue closed, or a Task
 * (`type:task`) whose Status on the workspace's Project is not In progress any more (it went back to Backlog, to In
 * review, …), is closed. Not stored, not read as it is, or a Task without a Status there, is unknown. An edit made here and
 * not sent yet (`local`) counts over what GitHub last answered, as the backlog shows it.
 */
export function stateFromRecords(records: BacklogRecord[], project: BacklogSource["project"]): (n: number) => WaitState {
  const issues = new Map<number, BacklogIssueData>();
  const pulls = new Map<number, BacklogPullRequestData>();
  const status = new Map<number, string | number | null>();
  for (const r of records) {
    if (r.fetchState !== "fetched" || !r.remote) continue;
    if (r.objectKind === "issue" && !r.externalId.startsWith("sb:")) issues.set(r.remote.number, r.local ?? r.remote);
    else if (r.objectKind === "pull-request") pulls.set(r.remote.number, r.remote);
    else if (r.objectKind === "project-item") {
      const v = r.local ?? r.remote;
      if (v.owner.toLowerCase() === project.owner.toLowerCase() && v.project === project.number) status.set(v.issue, v.fields.Status ?? null);
    }
  }
  return (n) => {
    const pr = pulls.get(n);
    if (pr) return pr.state === "OPEN" ? "open" : "closed";
    const issue = issues.get(n);
    if (!issue) return "unknown";
    if (issue.state === "CLOSED") return "closed";
    if (!issue.labels.includes("type:task")) return "open";
    const s = status.get(n);
    if (s === undefined || s === null) return "unknown";
    return s === "In progress" ? "open" : "closed";
  };
}

/**
 * Whether an Issue was answered since a time: the Issue is closed in the stored records, or the app wrote an answer
 * (`## 回答`) to it at `since` (ms) or after — `answers` = the app's own record of the answers it wrote
 * (`recordedAnswers`), never the stored comments: a `## 回答` written on the service resumes nothing. Not stored, or not
 * read, is not answered.
 */
export function answeredFromRecords(records: BacklogRecord[], answers: ReadonlyMap<number, ReadonlyArray<{ createdAt: string }>>): (n: number, since: number) => boolean {
  const closed = new Set<number>();
  for (const r of records) {
    if (r.fetchState !== "fetched" || !r.remote) continue;
    if (r.objectKind === "issue" && !r.externalId.startsWith("sb:") && (r.local ?? r.remote).state === "CLOSED") closed.add(r.remote.number);
  }
  const last = (n: number) => Math.max(-Infinity, ...(answers.get(n) ?? []).map((a) => Date.parse(a.createdAt)).filter((t) => !Number.isNaN(t)));
  return (n, since) => closed.has(n) || last(n) >= since;
}

/**
 * The open `decision` stops with a condition on an Issue (`issue#N`, not met): the person's answer is written on that
 * Issue. `since` is when the stop was first reported (the oldest record of its id after the last time it was resolved:
 * a Task reporting it again does not move it, one asking again under the same id after it resolved does): an answer older
 * than that is for an earlier question.
 */
export function decisionIssueWaits(records: StopRecord[]): { stop: StopRecord; numbers: number[]; since: number }[] {
  return openStops(records).flatMap((stop) => {
    if (stop.reason !== "decision") return [];
    const numbers = [...new Set(stop.conditions.filter((c) => !c.met).map((c) => /^issue#(\d+)$/.exec(c.key)).filter((m) => m !== null).map((m) => Number(m![1])))];
    if (!numbers.length) return [];
    const own = records.filter((r) => r.id === stop.id).sort((a, b) => a.at - b.at);
    const asked = own.reduce((at, r, i) => (r.state === "resolved" && own[i + 1] ? own[i + 1]!.at : at), own[0]!.at);
    return [{ stop, numbers, since: asked }];
  });
}

/**
 * A stop a Task's own turn does not wait on: no PR / Issue / job, only a promotion or a date. The app sends its follow-up
 * turn itself when that closes (`resumeDepends`); a stage Task's turn is held for it so no second stage Task starts.
 */
export const ownWaitStop = (w: { numbers: number[]; promoted: string[]; after?: number }): boolean => w.numbers.length === 0 && (w.promoted.length > 0 || w.after !== undefined);

/**
 * The stage Task of an Issue that waits for a promotion or a date the app itself sends its turn for (`ownWaitStop`):
 * the Issue's latest stage Task, with a runner session and changed within a week (what `resumeDepends` looks at), and
 * the conditions it still waits on (`after <value>`, `promoted#<sha>`). Null when no such stop is open.
 */
export function selfResumedStageTask(db: Pick<Db, "lastStageTask" | "listStopRecords">, workspaceId: string, issue: number, now: number): { task: Task; awaits: string[] } | null {
  const task = db.lastStageTask(workspaceId, issue);
  if (!task || !task.runnerSessionId || task.updatedAt < now - STOP_WAITS_MS) return null;
  const wait = dependsWaits(db.listStopRecords([task.id])).find((w) => w.stop.work.taskId === task.id && ownWaitStop(w));
  if (!wait) return null;
  const awaits = wait.stop.conditions.filter((c) => !c.met && (isAfterWait(c) || PROMOTED_KEY.test(c.key))).map((c) => (c.key === AFTER_KEY ? `after ${c.value}` : c.key));
  return { task, awaits };
}

/**
 * The follow-up turn of a Task whose waits closed: it says what closed, and — when it waited for a PR or an Issue —
 * to look at the overlap again before going on. A Task that waited for a date or a promotion only held nothing another
 * work could have taken meanwhile, so it is not told about the guard.
 */
export const dependsResumePrompt = (keys: string[], afters: string[] = []) =>
  `${AUTO_RESUME_HEAD} ${[...(keys.length ? [`待っていた ${keys.join("、")} が片づきました`] : []), ...afters.map((a) => `期日 ${a} を過ぎました`)].join("。")}。${keys.some((k) => !PROMOTED_KEY.test(k)) ? "並列ガードの overlap をやり直してから、" : ""}中断した箇所から作業を続けてください。`;

/**
 * The follow-up turn of a Task whose waited-for jobs ended: each job's result and summary (status, exit code, the
 * log's last lines and its path), and the other keys that closed with them.
 */
export function jobResumePrompt(jobs: Job[], others: string[] = [], afters: string[] = [], note?: string): string {
  const lines = jobs.map((j) => [`job#${j.id} ${j.kind}${j.runner ? ` (${j.runner})` : ""} PR #${j.pr}: ${j.status}（終了コード ${j.exitCode ?? "なし"}）`, j.summary ?? ""].filter(Boolean).join("\n"));
  const also = [...(others.length ? [`待っていた ${others.join("、")} も片づきました。`] : []), ...afters.map((a) => `期日 ${a} を過ぎました。`)];
  return `${AUTO_RESUME_HEAD} 頼んだ仕事が終わりました。\n\n${lines.join("\n\n")}${also.length ? `\n\n${also.join("")}` : ""}${note ? `\n\n${note}` : ""}\n\n結果を読んでから続けてください。`;
}

/** The mark recorded on a Task `resumeUnwaitedJobs` sent a turn to (its status line names the jobs). */
export const JOB_END_RESUME_MARK = "頼んだ仕事の終わりで続けた（待ちの記録なし）";

/** The note a resumed turn carries when no stop named the jobs it reports. */
const UNWAITED_NOTE = "この仕事を待つ停止の報告は記録されていませんでした。";

/**
 * A job of a Task ended, and the Task stopped without a stop that names the job (a `depends` stop that never got its
 * `job#<id>` written, a reply in a ```json fence the reader does not take as a report): the Task gets one turn with the
 * results of the jobs it asked for that ended since its last turn ended (`jobResumePrompt`, `note` = UNWAITED_NOTE), and
 * the status line records it. Left as it is: a Task that waits on anything (an open stop, a resume planned, a running
 * turn, a running job of its own), a Task that reported the job (any of its stops names `job#<id>`, open or not: the
 * person's stop is not taken over), a Task whose stage Issue is closed or is not its latest stage Task, a Task without
 * a stage whose PR is closed, and a Task that was reviewed or archived. Runs for the job's end only (`onFinish`); with
 * the setting `jobEndResume` off it sends nothing. Returns the id of the Task it sent a turn to, or null.
 */
export async function resumeUnwaitedJobs(deps: { db: Db; tasks: Pick<TaskManager, "send" | "record">; job: Job; now: number; settings: { jobEndResume: boolean } }): Promise<string | null> {
  const { db, tasks, job, now } = deps;
  if (!deps.settings.jobEndResume) return null;
  const task = db.getTask(job.taskId);
  if (!task || task.archivedAt !== null || task.reviewedAt !== null || task.status !== "done" || !task.runnerSessionId || task.resumeAt !== null || task.queuedAt !== null) return null;
  if (task.outcome !== "finished" && task.outcome !== "unknown") return null;
  if (isWorking(task, "dedupe")) return null;
  const records = db.listStopRecords([task.id]);
  if (openStops(records).length) return null;
  // a job a stop names (open or not) is the person's, or the Task's own report: not sent
  const named = (id: number) => records.some((r) => r.conditions.some((c) => c.key === `job#${id}`));
  const turnEnd = db.lastTurnEndedAt(task.id) ?? 0;
  // the Task's jobs of the last day (a job that ends now is one): a running one holds the turn back, an ended one after its last turn is reported
  const jobs = db.listJobs(now - 24 * 3600_000).filter((j) => j.taskId === task.id);
  if (jobs.some((j) => j.status === "running")) return null;
  const unwaited = jobs.filter((j) => j.endedAt !== null && j.endedAt >= turnEnd && !named(j.id));
  if (!unwaited.some((j) => j.id === job.id)) return null;
  const source = task.workspaceId === null ? null : db.getWorkspaceBacklogSource(task.workspaceId);
  const stateOf: (n: number) => WaitState = source ? stateFromRecords(db.listBacklogRecords(source), source.project) : () => "unknown";
  const issue = issueOf(task);
  if (issue !== null && task.workspaceId !== null) {
    if (stateOf(issue) !== "open" || db.lastStageTask(task.workspaceId, issue)?.id !== task.id) return null;
  } else if (stateOf(job.pr) === "closed") return null;
  const prompt = jobResumePrompt(unwaited, [], [], UNWAITED_NOTE);
  try {
    await tasks.send(task.id, prompt, { daemon: true });
  } catch (e) {
    // someone else's turn came first (a reply, a planned resume): it goes on without this one
    if (e instanceof ResumeSupersededError) return null;
    throw e;
  }
  // recorded once the turn was sent: a send that failed leaves no line saying it went on
  tasks.record(task.id, { t: "status", text: `${JOB_END_RESUME_MARK}: ${unwaited.map((j) => `job#${j.id}`).join(", ")}` });
  return task.id;
}

/**
 * After an import of the workspace: every open depends stop (of its Tasks changed in the last week) whose waits all
 * closed is recorded `resolved` under the same id, its conditions met. A Task started by hand then gets one follow-up
 * turn (`dependsResumePrompt`, every key of those stops), in the same runner session — once no depends stop of it still
 * waits (a runner that stopped twice has two stops; one still open holds the turn back) — except a job's result, which
 * does not wait for PR / Issue stops and is held only while another job of the Task still runs. A stage Task (one for an Issue) gets none: what comes next
 * is backlog-next's, which starts the PBI's next stage Task — sending here too would run two on one PBI. A stage Task's
 * wait on a promotion (`promoted#<sha>`) or on a date only (`after`, since 2026-12-05: a cut wait whose other side is
 * still going), each with no PR / Issue in the same stop, is the exception: backlog-next does not start anything on
 * it. A turn sent for a date only also closes the Task's open cut-wait stop (`wait/<pid>-<at>`, `transient`), marked
 * `WAIT_WOKEN_ACTION`: the same wait cut again is then the second cut (`checkWaits`). The turn goes once every wait of the Task closed, and only to its Issue's latest stage Task. `promotedOf` answers whether the running version contains a sha; each sha is asked once in the
 * pass, before the Tasks are looked at (without it, a promotion is not read and its stop stays waiting).
 * Left as it is: a stop with a wait still open or not read, and a Task with no runner session, one running or waiting,
 * or one with a resume planned (that resume continues it). The record is written before the turn, so the next import
 * does not send a second; a turn that could not be sent puts it back to waiting with the reason, and the next import
 * tries again. One given up for a turn that came first (中断, a reply, a planned resume) stays resolved: that turn goes
 * on. Runs after every import of the workspace that stored (BacklogSync.onImported's `every`), and after a job of one
 * of its Tasks ended (`workspaceId` null = the Tasks without a workspace, whose waits can only be jobs). A stop
 * that waits on a job gets its turn on a stage Task too, with the jobs' results (`jobResumePrompt`): it waits on its own
 * PR's CI or review, which backlog-next does not start. Returns the ids of the Tasks it sent a turn to.
 */
export async function resumeDepends(deps: { db: Db; tasks: Pick<TaskManager, "send" | "recordStop">; workspaceId: string | null; now: number; promotedOf?: (sha: string) => Promise<WaitState> }): Promise<string[]> {
  const { db, tasks, workspaceId, now, promotedOf } = deps;
  const source = workspaceId === null ? null : db.getWorkspaceBacklogSource(workspaceId);
  const stored = source ? db.listBacklogRecords(source) : [];
  const stateOf: (n: number) => WaitState = source ? stateFromRecords(stored, source.project) : () => "unknown";
  const answered = answeredFromRecords(stored, source ? storedAnswers(db, source, stored) : new Map());
  const jobStateOf = jobWaitState(db);
  const sent: string[] = [];
  // every sha the Tasks' stops wait on is asked once in this pass, before any Task's stops are read for its turn: no
  // await lies between reading a Task's stops and recording them (another pass or the person may move them meanwhile)
  const promotedState = new Map<string, WaitState>();
  if (promotedOf) {
    const ids = db.listTasksUpdatedSince(now - STOP_WAITS_MS).filter((t) => t.workspaceId === workspaceId).map((t) => t.id);
    const shas = new Set(ids.length ? dependsWaits(db.listStopRecords(ids)).flatMap((w) => w.promoted) : []);
    // a judge that throws answers unknown for that sha: the other waits of the pass go on
    for (const sha of shas) promotedState.set(sha, await promotedOf(sha).catch((): WaitState => "unknown"));
  }
  const promotedStateOf = (sha: string): WaitState => promotedState.get(sha) ?? "unknown";
  for (const task of db.listTasksUpdatedSince(now - STOP_WAITS_MS)) {
    if (task.workspaceId !== workspaceId) continue;
    // an answered decision stop stays waiting (the person's answer is read by the next stage Task); only its Issue condition is met
    for (const d of decisionIssueWaits(db.listStopRecords([task.id])).filter((d) => d.stop.work.taskId === task.id)) {
      const seen = d.numbers.filter((m) => answered(m, d.since));
      if (!seen.length) continue;
      const { stop } = d;
      tasks.recordStop(task.id, {
        id: stop.id.slice(task.id.length + 1),
        op: stop.op,
        target: stop.target,
        reason: stop.reason,
        evidence: stop.evidence,
        safety: stop.safety,
        conditions: stop.conditions.map((c) => (seen.some((m) => c.key === `issue#${m}`) ? { ...c, met: true } : c)),
        actions: [...stop.actions, ...seen.map((m, i) => ({ attempt: stop.actions.length + 1 + i, at: now, what: issueAnsweredAction(`issue#${m}`), ok: true }))].slice(-20),
        state: stop.state,
        ...(stop.grant !== undefined ? { grant: stop.grant } : {}),
      });
    }
    const waits = dependsWaits(db.listStopRecords([task.id])).filter((w) => w.stop.work.taskId === task.id);
    const closed = waits.filter((w) => waitsClosed(w, stateOf, jobStateOf, now, promotedStateOf));
    if (!closed.length) continue;
    const jobKeys = closed.flatMap((w) => w.stop.conditions.filter((c) => JOB_KEY.test(c.key)).map((c) => c.key));
    // jobs are batched among themselves: a stop on a job stays open while the Task still waits on a running job, so the
    // last job's turn carries every result. A PR / Issue wait does not hold a job's result back
    if (jobKeys.length && waits.some((w) => w.jobs.some((id) => jobStateOf(id) === "open"))) continue;
    // a stage Task gets no turn here for a PR / Issue — that is backlog-next's — but does for its own jobs and for a
    // promotion or a date it asked for (backlog-next does not start anything on those): a stop on promotions or a date with no PR /
    // Issue, once every wait of the Task closed (that stop is left as it is while another is open, so the turn comes
    // whichever closes last), and only while it is still its Issue's latest stage Task (`superseded` in `waits.ts`)
    const issue = issueOf(task);
    const ownWait = issue !== null && closed.some(ownWaitStop);
    // only those stops are held: a closed PR / Issue stop of the stage Task is recorded at once as before
    const hold = ownWait && !jobKeys.length && closed.length < waits.length;
    const latest = issue !== null && workspaceId !== null && db.lastStageTask(workspaceId, issue)?.id === task.id;
    const turn = issue === null || jobKeys.length > 0 || (ownWait && !hold && latest);
    if (turn && (!task.runnerSessionId || isWorking(task, "dedupe"))) continue;
    const report = (w: (typeof waits)[number], state: StopRecord["state"], what: string, ok: boolean): StopReport => ({
      id: w.stop.id.slice(task.id.length + 1),
      op: w.stop.op,
      target: w.stop.target,
      reason: w.stop.reason,
      evidence: w.stop.evidence,
      safety: w.stop.safety,
      conditions: w.stop.conditions.map((c) => (state === "resolved" ? { ...c, met: true } : c)),
      actions: [...w.stop.actions, { attempt: w.stop.actions.length + 1, at: now, what, ok }].slice(-20),
      state,
      ...(w.stop.grant !== undefined ? { grant: w.stop.grant } : {}),
    });
    for (const w of closed) if (!(hold && ownWaitStop(w))) tasks.recordStop(task.id, report(w, "resolved", `待ちが片づいた: ${w.stop.conditions.map((c) => c.key).join(", ")}`, true));
    // one turn for the Task, once none of its waits is open any more (a runner that stopped twice has two stops); a job's
    // result is sent without waiting for the PR / Issue waits
    if (!turn || (!jobKeys.length && closed.length < waits.length)) continue;
    const keys = [...new Set(closed.flatMap((w) => w.stop.conditions.map((c) => c.key)))].filter((k) => k !== AFTER_KEY);
    const afters = [...new Set(closed.flatMap((w) => w.stop.conditions.filter((c) => c.key === AFTER_KEY).map((c) => c.value)))];
    const ended = [...new Set(jobKeys)].map((k) => db.getJob(Number(JOB_KEY.exec(k)![1]))).filter((j): j is Job => j !== null);
    const prompt = jobKeys.length ? jobResumePrompt(ended, keys.filter((k) => !JOB_KEY.test(k)), afters) : dependsResumePrompt(keys, afters);
    // a stop on a date only is how a Task waits on after a cut wait: the Task's open cut-wait stop closes with this turn,
    // and the same wait cut again is the second cut
    const dateOnly = closed.some((w) => w.after !== undefined && w.numbers.length === 0 && w.jobs.length === 0 && w.promoted.length === 0);
    const cut = dateOnly ? openStops(db.listStopRecords([task.id])).filter((r) => r.op === WAIT_OP && r.reason === "transient" && r.state === "waiting" && r.work.taskId === task.id && CUT_STOP_ID.test(r.id)) : [];
    const cutReport = (r: (typeof cut)[number], state: StopRecord["state"], what: string, ok: boolean): StopReport => ({
      id: r.id.slice(task.id.length + 1),
      op: r.op,
      target: r.target,
      reason: r.reason,
      evidence: r.evidence,
      safety: r.safety,
      conditions: r.conditions,
      actions: [...r.actions, { attempt: r.actions.length + 1, at: now, what, ok }].slice(-20),
      state,
      ...(r.grant !== undefined ? { grant: r.grant } : {}),
    });
    for (const r of cut) tasks.recordStop(task.id, cutReport(r, "resolved", WAIT_WOKEN_ACTION, true));
    try {
      await tasks.send(task.id, prompt, { daemon: true });
      sent.push(task.id);
    } catch (e) {
      // someone else's turn came first (a reply, a planned resume): it goes on without this one
      if (e instanceof ResumeSupersededError) continue;
      for (const w of closed) tasks.recordStop(task.id, report(w, "waiting", `続きを送れなかった: ${String((e as Error)?.message ?? e).slice(0, 150)}`, false));
      for (const r of cut) tasks.recordStop(task.id, cutReport(r, "waiting", `続きを送れなかった: ${String((e as Error)?.message ?? e).slice(0, 150)}`, false));
    }
  }
  return sent;
}

/**
 * A job of the Task ended: the `job#<id>` conditions of its open stops that are not `depends` are recorded again, and
 * `recordStop` marks the ended job's condition met. A `retrying` stop is left alone: recording it again would book a retry.
 * Those stops stay open (a person's answer moves them) and nothing is
 * sent: only a `depends` stop is resumed (`resumeDepends`).
 */
export function meetJobConditions(deps: { db: Db; tasks: Pick<TaskManager, "recordStop">; taskId: string; jobId: number }): void {
  const { db, tasks, taskId, jobId } = deps;
  const key = `job#${jobId}`;
  for (const stop of openStops(db.listStopRecords([taskId]))) {
    if (stop.reason === "depends" || stop.state === "retrying" || stop.work.taskId !== taskId || !stop.conditions.some((c) => c.key === key && !c.met)) continue;
    const { id, work: _work, at: _at, answer: _answer, ...rest } = stop;
    tasks.recordStop(taskId, { ...rest, id: id.slice(taskId.length + 1), actions: [...stop.actions, { attempt: stop.actions.length + 1, at: Date.now(), what: `仕事が終わった: ${key}`, ok: true }].slice(-20) });
  }
}

/**
 * A job can end before its Task wrote the stop on it and ended the turn: `resumeDepends` at the job's end then
 * skips the Task (it is running), and a Task without a workspace has no import to look again. So the end of a turn of
 * a Task with a stop on a job looks again. Returns the unsubscribe.
 */
export function resumeJobsOnTurnEnd(db: Db, tasks: Pick<TaskManager, "send" | "recordStop" | "onTurnEnd">): () => void {
  return tasks.onTurnEnd((id, task) => {
    if (!dependsWaits(db.listStopRecords([id])).some((w) => w.jobs.length)) return;
    void resumeDepends({ db, tasks, workspaceId: task.workspaceId, now: Date.now() }).catch((e) => console.error(`[jobs] depends resume after the turn of ${id}: ${String((e as Error)?.message ?? e)}`));
  });
}

/** How often the daemon looks for a date a stop waits on that has passed (`resumeDueAfters`). */
export const AFTER_CHECK_MS = 5 * 60_000;

/**
 * A date passes without any import or job saying so, and a workspace whose backlog is kept here only, or a Task without a
 * workspace, has no import at all. So every AFTER_CHECK_MS the daemon runs `resumeDepends` for each workspace
 * (null = no workspace) that has a Task with an open depends stop whose date has passed, or (given `promotedOf`) one that waits on a promotion. Returns the Tasks it sent a turn to.
 */
export async function resumeDueAfters(deps: { db: Db; tasks: Pick<TaskManager, "send" | "recordStop">; now: number; promotedOf?: (sha: string) => Promise<WaitState> }): Promise<string[]> {
  const { db, tasks, now, promotedOf } = deps;
  const recent = db.listTasksUpdatedSince(now - STOP_WAITS_MS);
  const wsOf = new Map(recent.map((t) => [t.id, t.workspaceId ?? null] as const));
  // a wait on a promotion has no date: it is looked at here too (every workspace with one open), and only when a judge is given
  const due = new Set(dependsWaits(db.listStopRecords(recent.map((t) => t.id))).filter((w) => (w.after !== undefined && now >= w.after) || (promotedOf && w.promoted.length > 0)).map((w) => wsOf.get(w.stop.work.taskId) ?? null));
  const sent: string[] = [];
  for (const workspaceId of due) sent.push(...(await resumeDepends({ db, tasks, workspaceId, now, ...(promotedOf ? { promotedOf } : {}) })));
  return sent;
}
