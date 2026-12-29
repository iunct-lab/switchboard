import { existsSync } from "node:fs";
import { RUNNERLESS_ACTIONS, type Queue, type RunnerId, type ScanCursors, type Schedule, type ScheduleInput, type Task } from "@switchboard/protocol";
import { nextRun, parseCron } from "./cron.ts";
import { type Db, newId } from "./db.ts";
import type { ScanSummary } from "./secretscan.ts";
import type { TaskManager } from "./tasks/manager.ts";
import { collectProvenance } from "./provenance.ts";
import { isWorking, workPhase } from "./task-status.ts";
import { stuckSchedule } from "./stops.ts";

/** The log row a wait for a login begins with, after the runner's name: `heldForLogin` finds the wait by it. */
const LOGIN_HELD = "のログインが切れている: 戻ったら 1 回だけ始める";

/**
 * Scheduler: nightly jobs started from Switchboard. A schedule is a cron expression plus everything a
 * task needs; each firing creates an ordinary task (same approvals, same ledger, same budget). A schedule never
 * overlaps itself: while its last task is still running or waiting, a due firing is skipped and noted. A due firing
 * whose runner's login is lapsed starts nothing and stays due until the login is back.
 * The queue (`/api/queue`) is the morning view: tasks waiting for an approval, staged writes to apply, and what the
 * schedules did overnight.
 */
/** What a backlog-next firing did: the stage Tasks it started, and why each workspace / slot started nothing. */
/** `promotion`: the firing asked for the newest tag, or stopped on it (a Task running, a tag that failed): it started nothing else. */
export type BacklogNextResult = { started: Array<{ task: Task; label: string }>; skipped: string[]; promotion?: string };

/** What the insights schedule's Task sends: the built-in command alone — Claude Code expands it only as the whole message. */
export const INSIGHTS_PROMPT = "/insights";

/** The kind that runs on claude only and fires as a Task of its own on a fixed instruction. */
const claudeOnly = (action: string): action is "insights" => action === "insights";
/** The kinds that start no runner: they hold no model, thinking effort or budget, and a sent one is refused rather than dropped. */
const runnerless = (action: string): boolean => (RUNNERLESS_ACTIONS as readonly string[]).includes(action);
const runnerlessWhy = (action: string) => `${action} はモデル・思考の深さ・予算を持ちません。自動で始まる Task のランナー・モデル・思考の深さ・予算は 設定 の「自動で始まる Task の既定」で決めます`;

/** Where `missedRuns` stops counting: a schedule years behind is not walked run by run. */
export const MISSED_RUNS_CAP = 1000;

/** How many times `cron` fires after `from` and before `to` (the runs a stopped daemon let pass); stops counting at `cap`. */
export function missedRuns(cron: string, from: number, to: number, cap = MISSED_RUNS_CAP): number {
  let n = 0;
  let at = from;
  while (n < cap) {
    const next = nextRun(cron, new Date(at))?.getTime();
    if (next === undefined || next >= to) break;
    n++;
    at = next;
  }
  return n;
}

/** `GET /api/schedules/log`: the lines without `since` or `limit`, the lines of a `since` without `limit`, and the most a `limit` may ask for. */
export const SCHEDULE_LOG_RECENT = 50;
export const SCHEDULE_LOG_SINCE_LIMIT = 2000;
export const SCHEDULE_LOG_MAX_LIMIT = 20000;
/** The word of the first line of a `since` read whose older lines were cut by the limit. */
export const SCHEDULE_LOG_CUT = "(省略)";

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** backlog-next / secret-scan / approval-window schedules whose firing is still in progress. */
  private starting = new Set<string>();
  /** `stop()` was called: a tick that was reading a login when the daemon stopped starts nothing. */
  private stopped = false;
  /** A runUnblocked asked while a firing was in progress: per schedule, the items per workspace, run after it. */
  private unblocked = new Map<string, Map<string, Set<number>>>();
  /** The backlog-next firings in progress that read one workspace's items only, with what they read. */
  private narrow = new Map<string, { workspaceId: string; numbers: number[] }>();
  /** The backlog-next firing in progress per schedule, and the full firings (due / manual) waiting for a narrow one to end. */
  private running = new Map<string, Promise<unknown>>();
  private fullWaiting = new Set<string>();
  /** A tick is in progress: a backlog-next firing can await GitHub longer than the 30 s interval. */
  private ticking = false;
  /** A tick has run since this Scheduler was made: a run that passed before it passed while the daemon was stopped. */
  private ticked = false;

  constructor(
    private db: Db,
    private tasks: TaskManager,
    private now: () => number = Date.now,
    private startNext: (scheduleId: string, only?: { workspaceId: string; numbers: number[] }) => Promise<BacklogNextResult> = async () => ({ started: [], skipped: ["backlog-next is not available"] }),
    private scanSecrets: (schedule: { id: string; title: string }, cursors: ScanCursors) => Promise<{ lines: string[]; summary: ScanSummary; cursors?: ScanCursors }> = async () => ({ lines: ["secret-scan is not available"], summary: { repos: 0, hits: 0, failed: 1 } }),
    /** Claude's 7-day utilization at or above this and an insights firing is skipped: the setting `autoStart.usageLimit`. */
    private usageLimit: () => number = () => 0.9,
    /** 上限のときの代わり: the runner a prompt schedule's Task starts on, and the status line when it is another. */
    private autoRunner: (r: RunnerId) => { runner: RunnerId; note?: string; deferUntil?: number; deferNote?: string } = (r) => ({ runner: r }),
    /** approval-window: reads the batches still waiting (判断待ち shows them as a notice) and says so, in a line. */
    private approvalWindow: (schedule: { id: string; title: string }) => Promise<string> = async () => "approval-window is not available",
    /** The budget of a schedule's Task of this model on this runner when the schedule has none: the settings' default for it (null = none). */
    private defaultBudgetUsd: (model: string | null | undefined, runner: RunnerId) => number | null = () => null,
    /** Whether the runner's login is lapsed, read again before it answers. */
    private loginLapsed: (runner: RunnerId) => Promise<boolean> = async () => false,
  ) {}

  /**
   * A due schedule that waits for its runner's login: its past `nextRunAt` is no time to wake the host for. Read from the
   * log row the wait began with, so a restart keeps it; a row from before `nextRunAt` belongs to an earlier run's wait.
   */
  heldForLogin(s: Schedule): boolean {
    return s.nextRunAt !== null && s.nextRunAt <= this.now() && this.db.hasScheduleLog(s.id, s.nextRunAt, LOGIN_HELD);
  }

  list(): Schedule[] {
    return this.db.listSchedules();
  }

  create(input: ScheduleInput): Schedule {
    parseCron(input.cron); // validate
    const action = input.action ?? "prompt";
    if (action === "prompt" && !(input.prompt ?? "").trim()) throw new Error("prompt is required");
    if (claudeOnly(action) && input.runner !== "claude") throw new Error(`${action} runs on claude`);
    if (runnerless(action) && (input.model || input.effort || input.budgetUsd != null)) throw new Error(runnerlessWhy(action));
    const ws = this.db.getWorkspace(input.workspaceId);
    if (!ws) throw new Error("workspace not found");
    if (!existsSync(ws.path)) throw new Error("workspace directory does not exist");
    // backlog-next and secret-scan are one schedule each, kept on the meta workspace; a firing works on every workspace.
    if (action !== "prompt" && ws.kind !== "meta") throw new Error(`${action} runs on the meta workspace only`);
    const effortWhy = input.effort ? this.tasks.checkEffort(input.runner, input.effort) : undefined;
    if (effortWhy) throw new Error(effortWhy);
    const s: Schedule = {
      id: newId("sch"),
      title: input.title,
      cron: input.cron,
      workspaceId: input.workspaceId,
      runner: input.runner,
      model: input.model ?? "",
      effort: input.effort ?? "",
      prompt: input.prompt ?? "",
      action,
      budgetUsd: input.budgetUsd ?? null,
      enabled: input.enabled ?? true,
      lastRunAt: null,
      lastTaskId: null,
      lastResult: null,
      stuck: null,
      nextRunAt: nextRun(input.cron, new Date(this.now()))?.getTime() ?? null,
      createdAt: this.now(),
    };
    return this.db.insertSchedule(s);
  }

  update(id: string, patch: Partial<ScheduleInput>): Schedule {
    const cur = this.db.getSchedule(id);
    if (!cur) throw new Error("schedule not found");
    if (patch.cron !== undefined) parseCron(patch.cron);
    if (patch.workspaceId !== undefined) {
      const ws = this.db.getWorkspace(patch.workspaceId);
      if (!ws) throw new Error("workspace not found");
      if (!existsSync(ws.path)) throw new Error("workspace directory does not exist");
    }
    if ((patch.action ?? cur.action) === "prompt" && !(patch.prompt ?? cur.prompt).trim()) throw new Error("prompt is required");
    const action = patch.action ?? cur.action;
    if (action !== "prompt" && this.db.getWorkspace(patch.workspaceId ?? cur.workspaceId)?.kind !== "meta") throw new Error(`${action} runs on the meta workspace only`);
    const cron = patch.cron ?? cur.cron;
    // an effort belongs to one runner's list: a runner change without one goes back to the CLI default. Only a
    // sent effort is checked, so a kept one the runner no longer lists does not block e.g. turning the schedule off.
    const runner = patch.runner ?? cur.runner;
    if (claudeOnly(action) && runner !== "claude") throw new Error(`${action} runs on claude`);
    // a kind that starts no runner holds none of these: a sent one is refused, and a row turned into such a kind drops its own
    const bare = runnerless(action);
    if (bare && (patch.model || patch.effort || patch.budgetUsd != null)) throw new Error(runnerlessWhy(action));
    const effort = bare ? "" : patch.effort ?? (runner !== cur.runner ? "" : cur.effort);
    const effortWhy = patch.effort ? this.tasks.checkEffort(runner, patch.effort) : undefined;
    if (effortWhy) throw new Error(effortWhy);
    const next = this.db.updateSchedule(id, { ...patch, ...(bare ? { model: "" } : {}), effort, budgetUsd: bare ? null : patch.budgetUsd === undefined ? cur.budgetUsd : patch.budgetUsd, nextRunAt: nextRun(cron, new Date(this.now()))?.getTime() ?? null });
    return next!;
  }

  remove(id: string) {
    this.db.deleteSchedule(id);
  }

  /** Start the schedule's task now (manual or due). Returns null when its previous task is still active or nothing was started; `{ promotion }` when backlog-next only asked for (or held on) the newest tag. */
  async runNow(id: string, reason: "manual" | "due" = "manual", onStart?: (task: Task) => void): Promise<Task | { promotion: string } | null> {
    const s = this.db.getSchedule(id);
    if (!s) throw new Error("schedule not found");
    const ws = this.db.getWorkspace(s.workspaceId);
    if (!ws) throw new Error("workspace of the schedule no longer exists");
    if (!existsSync(ws.path)) throw new Error("workspace directory no longer exists on disk");
    // The "one active task per schedule" guarantee below is enforced only by there being no `await` between this
    // check and `tasks.create()` — both run to completion on the same tick of the event loop, so nothing else can
    // observe `s.lastTaskId`'s task between the read and the create. This is incidental, not structural: if
    // `tasks.create()` ever becomes async, or a real async step (e.g. an I/O-bound validation) is inserted below,
    // this must move behind a per-schedule lock (or a DB-level compare-and-swap on lastTaskId) instead.
    // backlog-next decides per workspace and slot instead: its last Task running does not hold the others.
    const prev = (s.action === "prompt" || claudeOnly(s.action)) && s.lastTaskId ? this.db.getTask(s.lastTaskId) : null;
    // a run made without starting (the runner at its limit, held to the reset) is still to come: a second one would start beside it
    const held = !!prev && prev.status === "idle" && workPhase(prev) === "resume";
    if (prev && (isWorking(prev, "slot") || prev.queuedAt !== null || held)) {
      this.note(`${s.title}: skipped (${reason}); previous run ${prev.id} is still ${held ? "held to its runner's reset" : prev.queuedAt !== null ? "queued" : prev.status}`, s.id);
      return null;
    }
    // A series that keeps stopping on the same thing is not fired by the clock again until it is answered, a condition is met or a Task ends without stopping; a person's "run now" still goes. backlog-next is held per stage by stopHeld instead.
    if (reason === "due" && s.action !== "backlog-next") {
      const stuck = stuckSchedule(this.db, s);
      if (stuck) {
        this.db.updateSchedule(id, { nextRunAt: nextRun(s.cron, new Date(this.now()))?.getTime() ?? null });
        this.note(`${s.title}: 飛ばした (${reason}): 同じ理由で ${stuck.count} 回続けて止まっている（${stuck.reason}）。答えるか条件が成立するまで発火しない`, s.id);
        return null;
      }
    }
    if (s.action === "backlog-next") return this.runBacklogNext(s.id, s.title, s.cron, reason, undefined, onStart);
    if (s.action === "secret-scan") return this.runSecretScan(s.id, s.title, s.cron, reason);
    if (s.action === "approval-window") return this.runApprovalWindow(s.id, s.title, s.cron, reason);
    const stamp = new Date(this.now());
    const p = (n: number) => String(n).padStart(2, "0");
    const when = `${stamp.getFullYear()}-${p(stamp.getMonth() + 1)}-${p(stamp.getDate())} ${p(stamp.getHours())}:${p(stamp.getMinutes())}`;
    const fixed = claudeOnly(s.action);
    if (fixed) {
      // the report's session summaries (insights) spend the subscription: not while
      // Claude's 7-day window is at `autoStart.usageLimit`
      const limit = this.usageLimit();
      const hot = this.db.quotaFor("claude").find((q) => q.window === "seven_day" && q.utilization >= limit && q.resetsAt * 1000 > this.now());
      if (hot) {
        this.db.updateSchedule(id, { nextRunAt: nextRun(s.cron, new Date(this.now()))?.getTime() ?? null });
        this.note(`${s.title}: ${s.action} を飛ばした (${reason}): Claude の 7 日枠が ${Math.round(hot.utilization * 100)}% で上限 ${Math.round(limit * 100)}% 以上`, s.id);
        return null;
      }
    }
    // insights runs on claude only; a prompt schedule's runner at its limit gives way to the fallback order, on its CLI default model
    const { runner, note, deferUntil, deferNote } = fixed ? { runner: "claude" as const, note: undefined, deferUntil: undefined, deferNote: undefined } : this.autoRunner(s.runner);
    const task = this.tasks.create({
      workspaceId: ws.id,
      cwd: ws.path,
      title: `${s.action === "insights" ? "Claude Code Insights" : s.title} (${when})`,
      prompt: s.action === "insights" ? INSIGHTS_PROMPT : s.prompt,
      runner,
      ...(s.model && !note ? { model: s.model } : {}),
      ...(s.effort && !note ? { effort: s.effort } : {}),
      budgetUsd: s.budgetUsd ?? this.defaultBudgetUsd(s.model && !note ? s.model : undefined, runner) ?? undefined,
      scheduleId: s.id,
      kind: "maintenance",
      // Unattended runs get no shadow: the one-active-run guard and the queue's scheduled section only know the
      // primary, and a shadow of every nightly run would pile up asks nobody is there to answer.
      shadowRunner: null,
    }, undefined, (t) => {
      if (note) this.tasks.record(t.id, { t: "status", text: note });
      if (deferNote) this.tasks.record(t.id, { t: "status", text: deferNote });
      // Provenance (docs/design/process-kernel.md, K1), from the row just inserted; a failure to record never stops the task
      try {
        const meta = this.db.listWorkspaces().find((w) => w.kind === "meta");
        this.db.setTaskProvenance(t.id, collectProvenance({ cwd: t.cwd, metaPath: meta?.path ?? null, runner: t.runner, model: t.model, effort: t.effort, permissionMode: t.permissionMode, process: null, processReason: `schedule ${s.id}` }));
      } catch (e) {
        this.tasks.record(t.id, { t: "status", text: `由来を記録できませんでした: ${(e as Error).message ?? e}` });
      }
    }, deferUntil === undefined ? {} : { deferUntil });
    this.db.updateSchedule(id, { lastRunAt: this.now(), lastTaskId: task.id, nextRunAt: nextRun(s.cron, new Date(this.now()))?.getTime() ?? null });
    if (note) this.note(`${s.title}: ${note}`, s.id);
    if (deferNote) this.note(`${s.title}: ${deferNote}`, s.id);
    this.note(`${s.title}: started ${task.id} (${reason})`, s.id);
    onStart?.(task);
    return task;
  }

  /**
   * An import closed the waits of `numbers` in a workspace: a backlog-next firing of that workspace's implement
   * slot and those items only, not waiting for the next one. While a firing is in progress the items are kept and run
   * after it (a full one read each workspace once, maybe before the wait cleared), but the ones a narrow firing under
   * way reads (the import its own read sets off comes back with them). The schedule's times stay; only a start is logged — what is not started now is started by the next
   * firing as before, and its reasons are logged there.
   */
  async runUnblocked(id: string, workspaceId: string, numbers: number[]): Promise<Task | null> {
    const s = this.db.getSchedule(id);
    if (!s || s.action !== "backlog-next" || !s.enabled) return null;
    if (this.starting.has(id)) {
      const under = this.narrow.get(id);
      // what the firing under way reads is not kept (the import its own read sets off comes back with it)
      const rest = under?.workspaceId === workspaceId ? numbers.filter((n) => !under.numbers.includes(n)) : numbers;
      if (rest.length) {
        const of = this.unblocked.get(id) ?? new Map<string, Set<number>>();
        of.set(workspaceId, new Set([...(of.get(workspaceId) ?? []), ...rest]));
        this.unblocked.set(id, of);
      }
      return null;
    }
    const r = await this.runBacklogNext(id, s.title, s.cron, "unblocked", { workspaceId, numbers });
    return r && "promotion" in r ? null : r;
  }

  /** backlog-next: the daemon picks the items and starts their stage Tasks; one firing at a time per schedule. */
  private async runBacklogNext(id: string, title: string, cron: string, reason: "manual" | "due" | "unblocked", only?: { workspaceId: string; numbers: number[] }, onStart?: (task: Task) => void): Promise<Task | { promotion: string } | null> {
    // a full firing that comes during a narrow one waits for it (a narrow one reads one workspace's items only: the
    // firing it would take the place of is not made up until the next due time)
    if (!only && this.narrow.has(id) && !this.fullWaiting.has(id)) {
      this.fullWaiting.add(id);
      try {
        while (this.narrow.has(id)) await this.running.get(id)?.catch(() => undefined);
      } finally {
        this.fullWaiting.delete(id);
      }
    }
    if (this.starting.has(id)) {
      this.note(`${title}: 飛ばした (${reason}): 前の発火がまだ項目を選んでいる`, id);
      return null;
    }
    this.starting.add(id);
    if (only) this.narrow.set(id, only);
    try {
      const run = this.startNext(id, only);
      this.running.set(id, run);
      const r = await run;
      const last = r.started.at(-1)?.task ?? null;
      if (reason === "unblocked") {
        if (last) this.db.updateSchedule(id, { lastTaskId: last.id });
        for (const x of r.started) this.note(`${title}: ${x.label} で開始 ${x.task.id} (待ちが解けた)`, id);
        return last ?? (r.promotion ? { promotion: r.promotion } : null);
      }
      const next = nextRun(cron, new Date(this.now()))?.getTime() ?? null;
      this.db.updateSchedule(id, { lastRunAt: this.now(), nextRunAt: next, ...(last ? { lastTaskId: last.id } : {}) });
      for (const x of r.started) this.note(`${title}: ${x.label} で開始 ${x.task.id} (${reason})`, id);
      // what this firing itself started (not a narrow firing it waited for)
      for (const x of r.started) onStart?.(x.task);
      if (r.promotion) this.note(`${title}: ${r.promotion} (${reason})`, id);
      for (const why of r.skipped) this.note(`${title}: 飛ばした (${reason}): ${why}`, id);
      return last ?? (r.promotion ? { promotion: r.promotion } : null);
    } finally {
      this.starting.delete(id);
      this.narrow.delete(id);
      this.running.delete(id);
      const kept = this.unblocked.get(id);
      this.unblocked.delete(id);
      // after a narrow one, the next of what was kept (each in turn: one firing at a time); a full firing waiting reads them all
      if (kept) void (async () => {
        for (const [ws, n] of kept) {
          if (this.fullWaiting.has(id)) return;
          await this.runUnblocked(id, ws, [...n]).catch((e) => this.note(`${title}: 始められない (待ちが解けた): ${String((e as Error)?.message ?? e)}`, id));
        }
      })();
    }
  }

  /**
   * secret-scan: the daemon checks every registered repository itself, no runner and no Actions; a line per
   * repository goes to the log. One firing at a time per schedule, like backlog-next. Starts no Task (null).
   */
  private async runSecretScan(id: string, title: string, cron: string, reason: "manual" | "due"): Promise<null> {
    if (this.starting.has(id)) {
      this.note(`${title}: 飛ばした (${reason}): 前の検査がまだ終わっていない`, id);
      return null;
    }
    this.starting.add(id);
    try {
      // The result stays on the schedule too, next to the log lines (kept 90 days) — a clean day leaves
      // a result to tell "0 hits" from "did not run" at a glance. 判断待ち's notice is read from it too.
      // each repository is read from where the last firing left it (kept on the schedule, so a restart keeps it too)
      const before = this.db.getSchedule(id)?.lastResult?.cursors ?? {};
      let r: { lines: string[]; summary: ScanSummary; cursors?: ScanCursors };
      try {
        r = await this.scanSecrets({ id, title }, before);
      } catch (e) {
        // the error's name only: what a failure prints could quote anything, a token included (docs/design/secret-guard.md), and
        // the result is kept, shown and logged — `bash scripts/setup/scan_issues.sh <owner/name>` by hand shows the reason
        const why = `検査が失敗した（${e instanceof Error ? e.name : typeof e}。理由は scan_issues.sh を手で走らせて見る）`;
        r = { lines: [why], summary: { repos: 0, hits: 0, failed: 1 } };
      }
      const at = this.now();
      // read again after the scan (minutes): a schedule turned into another action meanwhile keeps no result (its result
      // belongs to secret-scan), and one deleted meanwhile is not written back
      for (const l of r.lines) this.note(`${title}: ${l} (${reason})`, id);
      const still = this.db.getSchedule(id);
      if (!still) return null; // deleted meanwhile: logged above, nothing written back
      // a scan that threw read nothing: the cursors stay where they were
      const cursors = r.cursors ?? before;
      const result = still.action === "secret-scan" ? { lastResult: { at, ...r.summary, lines: r.lines, ...(Object.keys(cursors).length ? { cursors } : {}) } } : {};
      this.db.updateSchedule(id, { lastRunAt: at, nextRunAt: nextRun(cron, new Date(at))?.getTime() ?? null, ...result });
      return null;
    } finally {
      this.starting.delete(id);
    }
  }

  /** approval-window: no runner, no Task — its line in the log and on the schedule. One firing at a time, like secret-scan. */
  private async runApprovalWindow(id: string, title: string, cron: string, reason: "manual" | "due"): Promise<null> {
    if (this.starting.has(id)) {
      this.note(`${title}: 飛ばした (${reason}): 前の発火がまだ終わっていない`, id);
      return null;
    }
    this.starting.add(id);
    try {
      let failed = 0;
      // the error's name only, as secret-scan's: a message could quote anything (docs/design/secret-guard.md)
      const line = await this.approvalWindow({ id, title }).catch((e) => ((failed = 1), `待ちを読めなかった（${e instanceof Error ? e.name : typeof e}）`));
      this.note(`${title}: ${line} (${reason})`, id);
      const at = this.now();
      // the line stays on the schedule, as secret-scan's does (a restart keeps it); the counts are not used for this kind
      if (this.db.getSchedule(id)?.action === "approval-window") this.db.updateSchedule(id, { lastRunAt: at, nextRunAt: nextRun(cron, new Date(at))?.getTime() ?? null, lastResult: { at, repos: 0, hits: 0, failed, lines: [line] } });
      return null;
    } finally {
      this.starting.delete(id);
    }
  }

  /** Fire every enabled schedule whose next run is due. Called by the ticker and by tests. */
  async tick(): Promise<Task[]> {
    // One tick at a time: a second one would fire the same due schedules from its own stale list.
    if (this.ticking) return [];
    this.ticking = true;
    try {
      return await this.fireDue();
    } finally {
      this.ticking = false;
    }
  }

  private async fireDue(): Promise<Task[]> {
    const started: Task[] = [];
    const t = this.now();
    // the first tick after a start finds the runs that passed while the daemon was stopped; a later one finds the runs a
    // long firing kept the ticker from (a secret-scan reads for minutes) — counted the same, written apart
    const afterStart = !this.ticked;
    this.ticked = true;
    for (let s of this.db.listSchedules()) {
      if (!s.enabled || s.nextRunAt === null || s.nextRunAt > t) continue;
      try {
        let waited = false;
        if (s.action === "prompt" || claudeOnly(s.action)) {
          const runnerOf = (x: Schedule) => (claudeOnly(x.action) ? "claude" : this.autoRunner(x.runner).runner);
          const runner = runnerOf(s);
          const lapsed = await this.loginLapsed(runner);
          if (this.stopped) return started;
          // read again: it can be run by hand, edited or deleted while the login is read
          const cur = this.db.getSchedule(s.id);
          if (!cur?.enabled || cur.nextRunAt === null || cur.nextRunAt > t) continue;
          if (runnerOf(cur) !== runner) continue; // the usage or the settings moved it to a runner not checked: the next tick checks that one
          waited = this.heldForLogin(cur);
          if (lapsed) {
            if (!waited) this.note(`${cur.title}: 飛ばした (due): ${runner} ${LOGIN_HELD}`, s.id);
            continue;
          }
          s = cur;
        }
        // runs that passed are not fired again: only this one fires, the count is kept
        const missed = missedRuns(s.cron, s.nextRunAt!, t);
        if (missed > 0) {
          const n = missed >= MISSED_RUNS_CAP ? `${MISSED_RUNS_CAP} 回以上` : `${missed} 回`;
          this.note(`${s.title}: ${waited ? "ログインを待つ間に過ぎた" : afterStart ? "停止中に過ぎた" : "前の発火が長引いて過ぎた"} ${n}を飛ばした (due)`, s.id);
        }
        const task = await this.runNow(s.id, "due");
        if (task && !("promotion" in task)) started.push(task);
        // a firing that started nothing still moves on — unless it already did, after a long firing (a secret-scan
        // reads for minutes: the next run from before it could be due again at once)
        else if ((this.db.getSchedule(s.id)?.nextRunAt ?? 0) <= t) this.db.updateSchedule(s.id, { nextRunAt: nextRun(s.cron, new Date(t))?.getTime() ?? null });
      } catch (e) {
        if (this.stopped) return started; // the database may be closed
        this.note(`${s.title}: failed to start (${String((e as Error).message ?? e)})`, s.id);
        this.db.updateSchedule(s.id, { nextRunAt: nextRun(s.cron, new Date(t))?.getTime() ?? null });
      }
    }
    return started;
  }

  start(intervalMs = 30_000) {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * The schedules log, kept in the db (a restart keeps it), oldest first. No `since`: the last `limit` lines (50 unless
   * given). `since` (epoch ms): the lines from that time on, at most the newest `limit` (SCHEDULE_LOG_SINCE_LIMIT unless
   * given); when older ones were cut, the first line says how many, so a reader who counts lines knows the count is short.
   */
  recentLog(opts: { since?: number; limit?: number } = {}): string[] {
    const line = (r: { ts: number; text: string }) => `${new Date(r.ts).toISOString()} ${r.text}`;
    if (opts.since === undefined) return this.db.recentScheduleLog(opts.limit ?? SCHEDULE_LOG_RECENT).map(line);
    const limit = opts.limit ?? SCHEDULE_LOG_SINCE_LIMIT;
    const { rows, total } = this.db.scheduleLogSince(opts.since, limit);
    const cut = total - rows.length;
    return [...(cut > 0 ? [`${new Date(rows[0]!.ts).toISOString()} ${SCHEDULE_LOG_CUT} since 以降の ${total} 行のうち古い ${cut} 行を返していない（limit ${limit}。limit は ${SCHEDULE_LOG_MAX_LIMIT} まで。超えるなら since を新しくして分けて読む）`] : []), ...rows.map(line)];
  }

  note(text: string, scheduleId: string | null = null) {
    this.notes([text], scheduleId);
  }

  /** Lines one run says together: all get one time, so a reader can tell them from the lines of a later run (a clock read per line could split them at a millisecond). */
  notes(texts: string[], scheduleId: string | null = null) {
    const ts = this.now();
    for (const text of texts) {
      // a log line never fails the firing that writes it (it is called from catch handlers and after a firing ends,
      // when the db can be closed on shutdown or busy); one that fails does not keep the lines after it from being tried
      try {
        this.db.addScheduleLog({ ts, scheduleId, text });
      } catch (e) {
        console.error(`[scheduler] log line not kept: ${String((e as Error)?.message ?? e)}`);
      }
    }
  }

  /**
   * The morning view. Built entirely from bounded, targeted queries — never a full scan of every task the workspace
   * has ever had (that grows forever, and this is polled every 30s): `listTasksByStatus("waiting")` is a small live
   * set, `pendingStagedByTask()` is a single grouped join, and `scheduledTasks()` is already time-windowed.
   */
  queue(): Queue {
    const waiting: Queue["waiting"] = this.db.listTasksByStatus("waiting").map((t) => {
      const ask = this.db
        .listEvents(t.id)
        .filter((e) => e.ev.t === "permission.ask")
        .at(-1);
      return { taskId: t.id, title: t.title, runner: t.runner, ask: ask && ask.ev.t === "permission.ask" ? ask.ev.detail : "", since: ask?.ts ?? t.updatedAt };
    });
    const staged: Queue["staged"] = this.db.pendingStagedByTask();
    const since = this.now() - 36 * 3600 * 1000;
    const schedules = new Map(this.db.listSchedules().map((s) => [s.id, s.title]));
    const scheduled: Queue["scheduled"] = this.db.scheduledTasks(since).map((t) => ({ taskId: t.id, title: t.title, runner: t.runner, status: t.status, scheduleId: t.scheduleId!, scheduleTitle: schedules.get(t.scheduleId!) ?? "(deleted)", costUsd: this.db.taskCost(t.id).costUsd, createdAt: t.createdAt }));
    const queued: Queue["queued"] = this.db.listQueuedTasks().filter((t) => t.origin !== "conductor").map((t, i) => ({ taskId: t.id, title: t.title, runner: t.runner, since: t.queuedAt!, position: i + 1 }));
    return { waiting, staged, scheduled, queued };
  }
}
