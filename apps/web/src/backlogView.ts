import type { Backlog, BacklogItem, BacklogStage, Workspace } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { common } from "./i18n/common.ts";
import { overlapLine, prereqLine, waitText } from "./inProgress.ts";
import { shownStops, stopDisplay } from "./stops.ts";
import type { Scope } from "./scope.ts";
import { jstStamp } from "./time.ts";

/**
 * How the Backlog screen sorts and narrows its rows, kept in the browser. Empty arrays = every value; `query`
 * matches a title or a number; `sort` "default" keeps the daemon's order. `layout` is how the rows are laid out (the stage
 * cards, the stages as the columns of a board, or the backlog queue), not a condition. `state` "closed" shows the closed
 * requests and PBIs as one list instead (`closedList.ts`): the stage chips and the layout do not apply to it.
 */
export interface BacklogView {
  sort: "default" | "priority" | "updated" | "created" | "points";
  stages: BacklogStage[];
  types: Array<"request" | "pbi">;
  priorities: string[];
  query: string;
  layout: "list" | "board" | "queue";
  state: "open" | "closed";
}

export const DEFAULT_VIEW: BacklogView = { sort: "default", stages: [], types: [], priorities: [], query: "", layout: "list", state: "open" };

export const VIEW_KEY = "switchboard.backlog.view";

/** The stage cards in screen order with their headings. */
export const STAGES: Array<[BacklogStage, string]> = [
  ["needs-decision", t(common.stageNeedsDecision)],
  ["request", t(common.stageRequest)],
  ["needs-tasks", t(common.stageNeedsTasks)],
  ["ready", "Ready"],
  ["in-progress", t(common.stageInProgress)],
  ["derived", t(common.stageDerived)],
];

export const SORTS: Array<[BacklogView["sort"], string]> = [
  ["default", t(common.sortDefault)],
  ["priority", t(common.sortPriority)],
  ["updated", t(common.sortUpdated)],
  ["created", t(common.sortCreated)],
  ["points", t(common.sortPoints)],
];

export const STATES: Array<[BacklogView["state"], string]> = [
  ["open", t(common.stateOpen)],
  ["closed", t(common.stateClosed)],
];

export const TYPES: Array<["request" | "pbi", string]> = [
  ["request", t(common.typeRequest)],
  ["pbi", "PBI"],
];

export const PRIORITIES = ["P0", "P1", "P2", "P3"];

/** What of a row the sorts read; a closed row has no `updatedAt` (its list does not sort by it). */
type Sortable = Pick<BacklogItem, "priority" | "createdAt" | "storyPoints"> & { updatedAt?: string };

/** P0 → 0 … P3 → 3; null for an unset or unknown value, which sorts last. */
function priorityRank(p: string | null): number | null {
  const m = p ? /^P([0-3])$/.exec(p) : null;
  return m ? Number(m[1]) : null;
}

function time(iso: string): number | null {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** The sort key of a row, smaller first; null = no value, always last. */
function key(sort: BacklogView["sort"], i: Sortable): number | null {
  if (sort === "priority") return priorityRank(i.priority);
  if (sort === "updated") return negate(time(i.updatedAt ?? ""));
  if (sort === "created") return negate(time(i.createdAt));
  if (sort === "points") return negate(i.storyPoints);
  return 0;
}

const negate = (n: number | null) => (n === null ? null : -n);

/** Whether a row's title holds `query`, or `query` is its number. */
export function matches(i: Pick<BacklogItem, "number" | "title">, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const n = /^#?(\d+)$/.exec(q);
  return (n !== null && i.number === Number(n[1])) || i.title.toLowerCase().includes(q);
}

/** The rows that pass every condition of `view`, in its order (a stable sort; rows without the value last). */
export function applyView(items: BacklogItem[], view: BacklogView): BacklogItem[] {
  const shown = items.filter(
    (i) =>
      (view.stages.length === 0 || view.stages.includes(i.stage)) &&
      (view.types.length === 0 || view.types.includes(i.type)) &&
      (view.priorities.length === 0 || (i.priority !== null && view.priorities.includes(i.priority))) &&
      matches(i, view.query),
  );
  return sortRows(shown, view.sort);
}

/** The rows in the order of `sort` ("default" keeps the order given). */
export function sortRows<T extends Sortable>(rows: T[], sort: BacklogView["sort"]): T[] {
  if (sort === "default") return rows;
  const keyed = rows.map((i) => ({ i, k: key(sort, i) }));
  // Array.prototype.sort is stable, so rows with equal keys keep the daemon's order
  keyed.sort((a, b) => (a.k === null ? (b.k === null ? 0 : 1) : b.k === null ? -1 : a.k - b.k));
  return keyed.map((x) => x.i);
}

/** The conditions in effect as one line（「P1, P2 · PBI · Priority 順」）; null when the view is the default. */
export function viewSummary(view: BacklogView): string | null {
  const name = <T extends string>(list: Array<[T, string]>, v: T) => list.find(([k]) => k === v)?.[1] ?? v;
  const closed = view.state === "closed";
  const parts: string[] = closed ? [name(STATES, view.state)] : [];
  if (!closed && view.stages.length) parts.push(view.stages.map((s) => name(STAGES, s)).join(", "));
  if (view.priorities.length) parts.push(view.priorities.join(", "));
  if (view.types.length) parts.push(view.types.map((k) => name(TYPES, k)).join(", "));
  if (view.query.trim()) parts.push(t(common.quoted, { text: view.query.trim() }));
  // the closed list's default order is by the day closed, which is what 更新順 gives there too
  if (view.sort !== "default" && !(closed && view.sort === "updated")) parts.push(name(SORTS, view.sort));
  return parts.length ? parts.join(" · ") : null;
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** No conditions, the layout kept (元に戻す). */
export function resetView(view: BacklogView): BacklogView {
  return { ...DEFAULT_VIEW, layout: view.layout };
}

/** The kept view; the default when nothing is kept or what is kept is not a view. A missing or unknown layout is the list, a missing or unknown state the open rows. */
export function loadView(store: Pick<Storage, "getItem">): BacklogView {
  try {
    const v = JSON.parse(store.getItem(VIEW_KEY) ?? "null") as Partial<BacklogView> | null;
    const ok =
      v !== null &&
      typeof v === "object" &&
      SORTS.some(([s]) => s === v.sort) &&
      strings(v.stages) &&
      v.stages.every((s) => STAGES.some(([k]) => k === s)) &&
      strings(v.types) &&
      v.types.every((t) => TYPES.some(([k]) => k === t)) &&
      strings(v.priorities) &&
      typeof v.query === "string";
    return ok ? { ...(v as BacklogView), layout: v.layout === "board" || v.layout === "queue" ? v.layout : "list", state: v.state === "closed" ? "closed" : "open" } : DEFAULT_VIEW;
  } catch {
    return DEFAULT_VIEW;
  }
}

/** Keeps `view`; the default is kept as nothing, so the next load starts from the default too. */
export function saveView(store: Pick<Storage, "setItem" | "removeItem">, view: BacklogView): void {
  if (viewSummary(view) === null && view.layout === "list") store.removeItem(VIEW_KEY);
  else store.setItem(VIEW_KEY, JSON.stringify(view));
}

/** Whether every PBI the request has in this repository is closed; a request with none here is not. */
const pbisDone = (i: BacklogItem) => !!i.pbis && i.pbis.total > 0 && i.pbis.done === i.pbis.total;

/** The requests with PBIs as the ones to look at (an answer left, then every PBI closed) and the rest; each group keeps the order given. */
export function derivedRows(items: BacklogItem[]): { look: BacklogItem[]; rest: BacklogItem[] } {
  const left = items.filter((i) => i.pbis?.answerLeft);
  const done = items.filter((i) => !i.pbis?.answerLeft && pbisDone(i));
  return { look: [...left, ...done], rest: items.filter((i) => !i.pbis?.answerLeft && !pbisDone(i)) };
}

/** A short mark on a board tile: which of the row's sections the item has, without opening the tile. */
export interface ItemMark {
  key: "waits" | "until" | "confirm" | "prereq" | "stuck" | "overlap" | "stops" | "reply" | "answer-left" | "pbis-done";
  label: string;
  warn: boolean;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Days a user confirmation has waited to be answered from which its mark warns. */
export const CONFIRM_WARN_DAYS = 7;

/** The row's 期日 while it has not come (`at` epoch ms, `left` "N 日" / "N 時間"); null = none, or already past. */
export function untilMark(item: BacklogItem, now: number): { at: number; left: string } | null {
  const u = item.waitsUntil;
  if (!u) return null;
  const at = Date.parse(u.at);
  if (Number.isNaN(at) || at <= now) return null;
  const left = at - now >= DAY ? t(common.leftDays, { n: Math.floor((at - now) / DAY) }) : t(common.leftHours, { n: Math.max(1, Math.ceil((at - now) / HOUR)) });
  return { at, left };
}

/**
 * Whole days a user confirmation of the row has waited to be answered: from the later of its 期日 (`after`) and the
 * close of the row's last Task (`tasks.doneAt`, read only once every Task is closed), counted for the confirmations whose
 * 期日 has passed or is not set; the longest. null = none to answer yet (every 期日 to come; while a Task is open the
 * daemon gives the row no confirmation at all), or no start to count from (no 期日 and no closed Tasks).
 */
export function confirmDays(item: BacklogItem, now: number): number | null {
  const done = item.tasks?.doneAt ? Date.parse(item.tasks.doneAt) : NaN;
  let days: number | null = null;
  for (const c of item.confirmations) {
    const after = c.after ? Date.parse(c.after) : NaN;
    if (after > now) continue;
    const from = Math.max(Number.isNaN(after) ? -Infinity : after, Number.isNaN(done) ? -Infinity : done);
    if (from === -Infinity) continue;
    days = Math.max(days ?? 0, Math.max(0, Math.floor((now - from) / DAY)));
  }
  return days;
}

/** What the Flow section says about waiting now (from the marks above): PBIs with a 期日 to come, and with a confirmation to answer. */
export interface WaitSummary {
  until: { count: number; next: number | null };
  confirm: { count: number; longest: { workspaceId: string; number: number; url: string; days: number } | null };
}

/** Counts the open PBIs that carry a 期日 mark or a 確認待ち mark (same functions, same needs-decision exception); the longest wait ties to the smaller number. */
export function waitSummary(items: BacklogItem[], now: number): WaitSummary {
  const out: WaitSummary = { until: { count: 0, next: null }, confirm: { count: 0, longest: null } };
  for (const item of items) {
    if (item.type !== "pbi" || item.stage === "needs-decision") continue;
    const until = untilMark(item, now);
    if (until) {
      out.until.count++;
      out.until.next = out.until.next === null ? until.at : Math.min(out.until.next, until.at);
    }
    const days = confirmDays(item, now);
    if (days !== null) {
      out.confirm.count++;
      const l = out.confirm.longest;
      if (!l || days > l.days || (days === l.days && item.number < l.number)) out.confirm.longest = { workspaceId: item.workspaceId, number: item.number, url: item.url, days };
    }
  }
  return out;
}

/**
 * The marks of one item, in the order of the list row's sections. Those of a section come from the function that decides
 * whether the row shows that section (no condition of their own): 待ち (`waitText`, not cleared), 前提待ち / 進められない (`prereqLine`),
 * 重なり (`overlapLine`), 停止 N (`shownStops`; warn when one needs a person) and 返事待ち (the row's last Task line says
 * so: a last Task that is not the running one). Two dated ones have no section and their own conditions (`untilMark`,
 * `confirmDays`): 期日 <日時> · あと <残り> while the row's 期日 has not come, and 確認待ち N 日 (warn from 7) once a user
 * confirmation can be answered. A request with PBIs also says 回答が未反映 and PBI は全部終わり (`pbis`), the two that keep
 * its row out of the fold. A needs-decision item has none: its list card shows none of these.
 */
export function itemMarks(item: BacklogItem, auto: boolean, now = Date.now()): ItemMark[] {
  if (item.stage === "needs-decision") return [];
  const marks: ItemMark[] = [];
  if (item.pbis?.answerLeft) marks.push({ key: "answer-left", label: t(common.markAnswerLeft), warn: true });
  if (pbisDone(item)) marks.push({ key: "pbis-done", label: t(common.markPbisDone), warn: false });
  const wait = waitText(item, auto);
  if (wait && !wait.done) marks.push({ key: "waits", label: t(common.markWaits), warn: false });
  const until = untilMark(item, now);
  if (until) marks.push({ key: "until", label: t(common.markUntil, { at: jstStamp(until.at), left: until.left }), warn: false });
  const days = confirmDays(item, now);
  if (days !== null) marks.push({ key: "confirm", label: t(common.markConfirm, { n: days }), warn: days >= CONFIRM_WARN_DAYS });
  const prereq = prereqLine(item);
  if (prereq.waiting.length) marks.push({ key: "prereq", label: t(common.markPrereq), warn: false });
  if (prereq.stuck.length) marks.push({ key: "stuck", label: t(common.markStuck), warn: true });
  // an uncounted side alone is named in the row, not marked: nothing stops for it
  const overlap = overlapLine(item, []);
  if (overlap && (overlap.hits.length || overlap.unknown !== null)) marks.push({ key: "overlap", label: t(common.markOverlap), warn: true });
  const stops = shownStops(item.stopSummary);
  if (stops.length) marks.push({ key: "stops", label: t(common.markStops, { n: stops.length }), warn: stops.some((s) => stopDisplay(s).needsPerson) });
  const last = item.lastTask;
  if (item.replyWaiting && last && last.id !== item.activeTaskId) marks.push({ key: "reply", label: t(common.markReply), warn: false });
  return marks;
}

/** Whether a Workspace's rows are in the scope. */
export const inBacklogScope = (scope: Scope, workspaceId: string): boolean => scope === null || workspaceId === scope;

/** The items, each Workspace's sync and error line, and the changes of the Workspaces in the scope. */
export function backlogInScope(data: Backlog, scope: Scope): Pick<Backlog, "items" | "syncs" | "errors" | "changes"> {
  const keep = <T extends { workspaceId: string }>(rows: T[]) => rows.filter((r) => inBacklogScope(scope, r.workspaceId));
  return { items: keep(data.items), syncs: keep(data.syncs), errors: keep(data.errors), changes: keep(data.changes) };
}
