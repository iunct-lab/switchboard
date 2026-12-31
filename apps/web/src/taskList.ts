import { peersOf, type Ask, taskLane, taskSummary, type StopMarkCondition, type Task, type TaskStopMark, type TaskSummary, type WaitPeers, type Workspace } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { home } from "./i18n/home.ts";
import { REASON_LABEL } from "./interventions.ts";
import { jstStamp } from "./time.ts";
import { waitingRows, type HiddenAsks } from "./attention.ts";
import { waitRowTarget, type AskRow } from "./asks.ts";
import { applyRailFilter, RAIL_FACETS, railFilterActive, type RailFilter } from "./railFilter.ts";

/** Rows the rail draws at once, and how many more each 「さらに表示」 adds. */
export const PAGE = 50;

/** Tasks the rail lists while the search is empty and no condition is picked (the newest; 全部 lists every one). */
export const RAIL_RECENT_SHOWN = 10;

/**
 * The rows the rail draws: by default (no search, no condition, not 全部) the newest RAIL_RECENT_SHOWN by `updatedAt` and no
 * 「さらに表示」; a search, a condition or 全部 gives every match in PAGE-sized steps.
 */
export function railRows(rows: TaskSummary[], f: { q: string; filter: RailFilter; all: boolean }): { rows: TaskSummary[]; paged: boolean } {
  if (f.q.trim() === "" && !railFilterActive(f.filter) && !f.all) return { rows: [...rows].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RAIL_RECENT_SHOWN), paged: false };
  return { rows, paged: true };
}

/**
 * The rail's Task list: the Tasks the rail's facets pass (`applyRailFilter`) and whose title or cwd holds `q`. Searched in
 * what the page already holds: the list follows task.updated, so nothing is asked again.
 */
export function filterTasks(tasks: TaskSummary[], f: { q: string; filter: RailFilter; marks: Record<string, TaskStopMark> | null; now: number }): TaskSummary[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return applyRailFilter(tasks, f.filter, f.q, { marks: f.marks, now: f.now, peers: peersOf(tasks), byId: (id) => byId.get(id) });
}

/**
 * The question rows the rail's 待機中 filter lists besides its Tasks: the very rows Home's and the 判断待ち screen's 待機中 hold
 * (`waitingRows`), narrowed by the rail's own search the way its Tasks are. Never with the archived ones, and none
 * for another state. Unnarrowed, Tasks and these rows are `waitingCount` of them.
 */
export function waitingAskRowsOf(tasks: TaskSummary[], asks: Ask[], f: { q: string; filter: RailFilter; marks: Record<string, TaskStopMark> | null; now: number; hide: HiddenAsks }): AskRow[] {
  if (!f.filter.state?.includes("waits") || (f.filter.archive ?? []).length > 0) return [];
  const q = f.q.trim().toLowerCase();
  // the Tasks not archived, as Home and the 判断待ち screen pass them: an archived Task the rail holds once its アーカイブ box
  // was ticked is listed nowhere, so it must not hide its question row
  const live = tasks.filter((t) => t.archivedAt === null);
  const rows = waitingRows(live, f.marks, asks, f.now, f.hide).asks.filter((r) => (!q || r.title.text.toLowerCase().includes(q)));
  // the other picked facets (始め方 …) narrow a row by its Task as they narrow the Task rows (only those: an archived Task's
  // row stays, as above); a row whose Task the page does not hold cannot be told by them, so it is left out while one is picked
  const { state: _state, archive: _archive, ...others } = f.filter;
  if (!railFilterActive(others)) return rows;
  const picked = RAIL_FACETS.filter((x) => (others[x.key]?.length ?? 0) > 0);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const ctx = { marks: f.marks, now: f.now, peers: peersOf(tasks), byId: (id: string) => byId.get(id) };
  return rows.filter((r) => {
    const target = waitRowTarget(r);
    const task = target && "taskId" in target ? byId.get(target.taskId) : undefined;
    return task !== undefined && applyRailFilter([task], others, "", ctx, picked).length === 1;
  });
}

/** The rail dot of a Task: a Task that only waits on something else (lane `waits`) is `hold`, not the idle grey of a finished one. */
export function taskDot(t: TaskSummary, mark: TaskStopMark | undefined, now: number, peers?: WaitPeers): string {
  return taskLane(t, mark, now, peers) === "waits" ? "hold" : dotClass(t.status);
}

/** The rail dot of a state alone (the rows of the rail's Running group, Home's 実行中 rows). */
export const dotClass = (s: TaskSummary["status"]) => (s === "running" || s === "background" ? "run" : s === "waiting" ? "wait" : s === "error" ? "err" : "idle");

/** One thing a waiting Task waits on, in the screen's words: `what`, since when (`since`, null = not recorded), ms left to its limit (`left`, 0 = at it) and what such a wait usually takes (`usual`, null = too few records to say). */
export type WaitPart = { key: string; what: string; since: number | null; left: number | null; usual: number | null; condition: StopMarkCondition | null };

/** What a wait is on, in the screen's words (`PR #n のマージ` …); `fallback` for a key with no word of its own. `jobWord` is the kind of a job (`見直し`): the job reads `見直し job#8618`, else `頼んだ仕事 job#8618`. */
export function waitWhat(c: Pick<StopMarkCondition, "key" | "value">, fallback: string, jobWord?: string): string {
  const pr = c.key.match(/^pr#(\d+)$/);
  if (pr) return t(home.waitPr, { n: pr[1]! });
  const issue = c.key.match(/^issue#(\d+)$/);
  if (issue) return t(home.waitIssue, { n: issue[1]! });
  if (/^job#/.test(c.key)) return jobWord ? t(home.waitJobKind, { kind: jobWord, key: c.key }) : t(home.waitJob, { key: c.key });
  if (c.key === "after") return t(home.waitUntil, { at: Number.isNaN(Date.parse(c.value)) ? c.value : jstStamp(Date.parse(c.value)) });
  if (c.key.startsWith("promoted#")) return t(home.waitPromote);
  return fallback;
}

/**
 * What a waiting Task waits on, as Home's 待機中 row says it: one part for each unmet condition of its stop, whatever the
 * stop's reason (a PR, an Issue, a job, a date, a promotion; any other key says the reason), else the stop's reason. Each part has since when
 * (the Task's own `waits` entry of that key) and the time left to its limit. No key is shown as it is stored. Empty when
 * there is no stop record (the caller then says the outcome, as Home does).
 */
export function waitParts(task: Pick<Task, "waits">, mark: TaskStopMark | undefined, now: number): WaitPart[] {
  if (!mark?.reason) return [];
  const label = REASON_LABEL[mark.reason];
  // a condition already met is not waited on any more (core's waits are the unmet ones)
  const unmet = mark.conditions.filter((c) => !c.met);
  if (unmet.length === 0) return [{ key: mark.key, what: label, since: null, left: null, usual: null, condition: null }];
  return unmet.map((c) => {
    const w = task.waits?.find((x) => waitKeyOf(x.key, c));
    return { key: c.key, what: waitWhat(c, label, mark.jobs?.find((j) => j.key === c.key)?.word), since: w?.since ?? null, left: w ? Math.max(0, w.until - now) : null, usual: mark.usual?.find((u) => u.key === c.key)?.medianMs ?? null, condition: c };
  });
}

/**
 * Whether the Task's wait `key` is the one the condition makes: core keys a PR, an Issue, a job or a runner's limit by the
 * condition's key, a date by `after:<value>`, and anything else (a promotion) by `<stop id>:<condition key>`.
 */
const waitKeyOf = (key: string, c: StopMarkCondition): boolean => key === c.key || (c.key === "after" && key === `after:${c.value}`) || key.endsWith(`:${c.key}`);

/** A length of time in the largest whole unit: N 分 / N 時間 / N 日. */
export function waitSpan(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 60) return t(home.spanMin, { n: min });
  if (min < 24 * 60) return t(home.spanHour, { n: Math.floor(min / 60) });
  return t(home.spanDay, { n: Math.floor(min / (24 * 60)) });
}

/** One part as a line: what it waits on, how long so far and how long to its limit. */
export function waitLine(p: WaitPart, now: number): string {
  return [p.what, p.since !== null ? t(home.waitSince, { span: waitSpan(now - p.since) }) : null, p.left !== null ? t(home.waitLeft, { span: waitSpan(p.left) }) : null].filter(Boolean).join(" · ");
}

/** One wait as the rail's title and Home's 待機中 row say it: `what · since · left · owner · usually` (the owner's line, null = none). The only place that joins a wait's line. */
export function waitPartLine(p: WaitPart, now: number, owner: string | null): string {
  return [waitLine(p, now), owner, p.usual !== null ? t(home.waitUsual, { span: waitSpan(p.usual) }) : null].filter(Boolean).join(" · ");
}

/** A Task as the daemon sent it (socket, a request's response) into the list: replaces the row with the same id, else goes first. Only the list's fields are kept. */
export function upsertSummary(prev: TaskSummary[], task: Task): TaskSummary[] {
  if (task.origin === "conductor") return prev; // the conductor's Task is in no list
  const s = taskSummary(task);
  const i = prev.findIndex((t) => t.id === task.id);
  if (i < 0) return [s, ...prev];
  const next = [...prev];
  next[i] = s;
  return next;
}

/**
 * The open Task, whole: its detail's, else the one last shown for the same id. A failed catch-up forgets the
 * detail until it is read again whole; meanwhile TaskView stays up (an unsent draft is kept). Another Task's is not kept.
 */
export function openTask(last: Task | undefined, id: string, detail: Task | undefined): Task | undefined {
  return detail ?? (last?.id === id ? last : undefined);
}

/** The Workspace a Home row shows once more than one is registered (a lone Workspace has nothing to tell apart); null = no tag. */
export function workspaceTag(workspaces: Workspace[], workspaceId: string | null): { id: string; name: string } | null {
  if (workspaces.length < 2) return null;
  const w = workspaces.find((x) => x.id === workspaceId);
  return w ? { id: w.id, name: w.name } : null;
}

/** Live (not archived) Tasks per Workspace, over the Tasks the page holds: the count on a row of the header's scope list. */
export function liveCountByWorkspace(tasks: TaskSummary[]): Map<string | null, number> {
  const counts = new Map<string | null, number>();
  for (const x of tasks) if (x.archivedAt === null) counts.set(x.workspaceId, (counts.get(x.workspaceId) ?? 0) + 1);
  return counts;
}
