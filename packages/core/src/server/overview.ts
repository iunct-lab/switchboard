import type { AgentEvent, RunnerId } from "@switchboard/protocol";
import { ledgerRowFor } from "../pricing.ts";
import { storedBacklogOf } from "../task-overview.ts";
import { endsAtTurnEnd, summarizeTask, summaryLines } from "../task-summary.ts";
import type { ServerContext, ServerContextInit, SummaryRun } from "./context.ts";

/**
 * Make the Task's summary now and keep it (docs/design/task-overview.md). One at a time in the daemon: a call while another
 * runs says so (`busy`) and leaves the Task waiting; it is made when the running one ends, so the end of a turn that came
 * meanwhile is not lost. The record from the kept summary's `seq` on is read, so
 * what is stored says which record it covers; a failed try keeps the summary before it and the reason. Nothing here
 * touches the Task, its turn or its cost limits. When the record ends where a turn ended, the answer also says what the person is asked
 * (`ask`). `force`: made again from the newest record even when none is new (the daemon's start, for a summary made before `ask` was read).
 */
export async function summarizeNow(sc: Pick<ServerContext, "db" | "settings" | "adapterMap" | "choiceOf" | "suggestDir" | "judgeStop" | "pricingTable" | "readModel" | "loginKindOf" | "opts" | "summarizing" | "summaryCalls" | "summaryWaiting" | "summarizeNow">, taskId: string, opts: { force?: boolean } = {}): Promise<SummaryRun> {
  const t = sc.db.getTask(taskId);
  if (!t || t.executionMode === "cloud" || t.shadowOf) return { ok: true };
  if (sc.summarizing !== null) {
    sc.summaryWaiting.add(taskId);
    return { ok: false, busy: true };
  }
  sc.summarizing = taskId;
  sc.summaryCalls.set(taskId, 0);
  try {
    const cfg = sc.settings().overview;
    const events = sc.db.listEvents(taskId);
    const lastSeq = events[events.length - 1]?.seq ?? 0;
    const stored = sc.db.taskSummary(taskId);
    const previous = stored?.summary ?? null;
    let lines = summaryLines(events, previous ? stored!.seq : 0, cfg.inputChars);
    if (lastSeq === 0) return { ok: true };
    const reread = !!opts.force && lines === "";
    if (reread) lines = summaryLines(events, 0, cfg.inputChars);
    if (lines === "") {
      // nothing to read since it (statuses, stop records): the kept summary covers the record up to here
      if (previous && stored!.by && lastSeq > stored!.seq && summaryLines(events, stored!.seq, Number.MAX_SAFE_INTEGER) === "") sc.db.saveTaskSummary(taskId, { summary: previous, seq: lastSeq, at: Date.now(), by: stored!.by });
      return { ok: true, unchanged: true };
    }
    const backlog = storedBacklogOf(sc.db, t, events);
    const onUsage = (runner: RunnerId, ev: Extract<AgentEvent, { t: "usage" }>, session: string | null) => {
      if (!sc.judgeStop.signal.aborted) sc.db.insertLedger(ledgerRowFor(sc.pricingTable(), sc.readModel, { id: taskId, runner, model: ev.model ?? null }, ev, Date.now(), { session, login: sc.loginKindOf(runner) }));
    };
    const made = await (sc.opts.summarize ?? summarizeTask)(
      { title: t.title, firstRequest: sc.db.firstUserText(taskId) ?? "", backlog, previous, lines, turnEnded: endsAtTurnEnd(events), ...(reread ? { reread } : {}) },
      { adapters: sc.adapterMap, settings: { ...cfg, ...sc.choiceOf("overview") }, cwd: sc.suggestDir, onUsage, log: (m) => console.warn(m), signal: sc.judgeStop.signal },
    );
    const { runner, model, ...summary } = made;
    // refused by the store when a summary that read later records is kept already
    sc.db.saveTaskSummary(taskId, { summary, seq: lastSeq, at: Date.now(), by: { runner, model } });
    return { ok: true };
  } catch (e) {
    if (sc.judgeStop.signal.aborted) return { ok: false, error: "stopped" };
    const error = String((e as Error).message ?? e).slice(0, 300);
    console.warn(`overview: summary of task ${taskId} failed (${error})`);
    sc.db.saveTaskSummaryError(taskId, error, Date.now());
    return { ok: false, error };
  } finally {
    sc.summarizing = null;
    const next = sc.summaryWaiting.values().next();
    if (!next.done && !sc.judgeStop.signal.aborted) {
      sc.summaryWaiting.delete(next.value);
      void sc.summarizeNow(next.value).catch((e) => console.warn(`overview: ${String((e as Error).message ?? e)}`));
    }
  }
}

/**
 * The entrances: the end of every turn, and every `overview.everyToolCalls` tool calls while a turn runs (0 = only at the end of a turn).
 * A Cloud Task has no record here and a shadow's is its primary's, so neither is summarized. The call is not waited for.
 */
export function setupOverview(sc: Pick<ServerContextInit, "tasks" | "db" | "settings" | "summarizeNow" | "summarizing" | "summaryCalls" | "summaryWaiting">): void {
  sc.summarizing = null;
  sc.summaryCalls = new Map();
  sc.summaryWaiting = new Set();
  const run = (taskId: string) => {
    if (sc.db.getTask(taskId)?.origin === "conductor") return; // a conversation, not a piece of work to summarize
    void sc.summarizeNow(taskId).catch((e) => console.warn(`overview: ${String((e as Error).message ?? e)}`));
  };
  sc.tasks.onTurnEnd((taskId) => run(taskId));
  sc.tasks.onToolCall((taskId) => {
    const every = sc.settings().overview.everyToolCalls;
    if (every === 0) return;
    const n = (sc.summaryCalls.get(taskId) ?? 0) + 1;
    sc.summaryCalls.set(taskId, n);
    if (n >= every) run(taskId);
  });
}
