import { MAX_RUNNERS, type BacklogAction, type BacklogItem, type BacklogQueue, type BacklogQueueEnded, type BacklogQueueEntry, type HolderOwner } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { backlog as m } from "./i18n/backlog.ts";
import { home } from "./i18n/home.ts";
import type { IssueRef } from "./issueLink.ts";
import { applyView, DEFAULT_VIEW, itemMarks, STAGES } from "./backlogView.ts";

/** One entry of the queue with its row; `item` null = its workspace's backlog does not have it on this screen. */
export interface QueueRow {
  entry: BacklogQueueEntry;
  item: BacklogItem | null;
}

/** A row's identity, as the server keys it: its number, or its local id while GitHub has not numbered it. */
export const keyOf = (e: BacklogQueueEntry) => (e.number !== null ? `${e.workspaceId}#${e.number}` : `${e.workspaceId}#local:${e.localId}`);
const same = (a: BacklogQueueEntry, b: BacklogQueueEntry) => keyOf(a) === keyOf(b);

/**
 * The items the queue can take and are not in it: the PBIs that are Ready or not yet split into Tasks, and the requests
 * at their stage (a request is made into PBIs or fixed directly by the queue's first stage).
 */
export function outsideOf(items: BacklogItem[], queue: BacklogQueue): BacklogItem[] {
  return items.filter((i) => ((i.type === "pbi" && (i.stage === "ready" || i.stage === "needs-tasks")) || (i.type === "request" && i.stage === "request")) && !queue.items.some((e) => same(e, i)));
}

/**
 * The queue view's parts: `running` = the queued PBIs with a stage Task running or waiting, `waiting` = the rest
 * in the queue's order, `outside` = `outsideOf` by Priority, `ended` = the queue's newest left ones.
 */
export function queueSections(queue: BacklogQueue, items: BacklogItem[]): { running: QueueRow[]; waiting: QueueRow[]; outside: BacklogItem[]; ended: BacklogQueueEnded[] } {
  const rows = queue.items.map((entry): QueueRow => ({ entry, item: items.find((i) => same(i, entry)) ?? null }));
  const outside = outsideOf(items, queue);
  return {
    running: rows.filter((r) => r.item?.activeTaskId),
    waiting: rows.filter((r) => !r.item?.activeTaskId),
    outside: applyView(outside, { ...DEFAULT_VIEW, sort: "priority" }),
    ended: queue.ended,
  };
}

/** The queue's entries without `entries` (compared by workspace and number). */
export const withoutEntries = (queue: BacklogQueue, entries: BacklogQueueEntry[]): BacklogQueueEntry[] => queue.items.filter((e) => !entries.some((x) => same(x, e)));

/**
 * How the queue view saves: each change is shown at once (`show`, on what is shown now) and sent after the one
 * before it has been answered, so two quick changes do not send two lists made from the same old queue. Only the
 * newest answer is shown. A save that fails says so (`failed`, with what it sent); the stored queue is read back (`reread`) only when no
 * later change is waiting to be sent — that one was made on what was shown and its answer takes the place. When the
 * read back fails too, no queue is shown.
 */
export function queueSaver<Q, I>(deps: { send: (input: I) => Promise<Q>; show: (apply: (q: Q | null) => Q | null) => void; apply: (q: Q, input: I) => Q; reread: () => Promise<Q>; failed: (e: unknown, input: I) => void }): (input: I) => Promise<void> {
  let chain: Promise<unknown> = Promise.resolve();
  let seq = 0;
  return (input) => {
    deps.show((q) => q && deps.apply(q, input));
    const n = ++seq;
    const done = chain.then(() =>
      deps.send(input).then(
        (q) => void (n === seq && deps.show(() => q)),
        (e) => {
          deps.failed(e, input);
          // a change made while it is read back is newer than what it reads: its own answer takes the place
          // when it cannot be read back either, what is shown is not what is stored: show none (the next read brings it), so nothing is decided on rows that were never saved
          if (n === seq) return deps.reread().then((q) => void (n === seq && deps.show(() => q)), () => void (n === seq && deps.show(() => null)));
        },
      ),
    );
    chain = done;
    return done.then(() => undefined);
  };
}

/**
 * `save` that holds from a place until every save sent is settled: `held(true)` when a place is sent, `held(false)` once
 * nothing sent is waiting. Only the last save's answer is shown (queueSaver), so a place's own answer may never be; once
 * the chain is settled the queue shown holds it. An `items` save is built on the queue shown, which would undo a place it
 * does not hold yet; the screen holds those saves while `held` is on.
 */
export function heldWhilePlacing<I extends { place?: unknown }>(save: (input: I) => Promise<void>, held: (on: boolean) => void): (input: I) => Promise<void> {
  let pending = 0;
  let holding = false;
  return (input) => {
    pending++;
    if (input.place && !holding) held((holding = true));
    return save(input).finally(() => {
      if (--pending === 0 && holding) held((holding = false));
    });
  };
}

/** `items` with the one at `from` moved to `to` (`to` = its index afterwards); the same array when it does not move or an index is out of range. */
export function moveEntry<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= items.length || to < 0 || to >= items.length) return items;
  const next = items.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/**
 * Where a dragged row lands: its index among the other rows, from their middles (`mids`, top to bottom) and
 * the dragged row's middle `y` — the number of rows whose middle it is below.
 */
export const dropIndex = (mids: number[], y: number): number => mids.filter((m) => m < y).length;

/** The queue's entries with its waiting ones in `waiting`'s order; the running ones keep their places. */
export function withWaiting(queue: BacklogQueue, running: BacklogQueueEntry[], waiting: BacklogQueueEntry[]): BacklogQueueEntry[] {
  const rest = waiting.slice();
  return queue.items.map((e) => (running.some((r) => same(r, e)) ? e : rest.shift()!));
}

/**
 * The queue's entries after moving the waiting row at `from` to `to` among the waiting rows of `workspaceId` only (both
 * indexes count that workspace's rows). The other workspaces' rows keep their places in the whole queue.
 */
export function filteredMove(queue: BacklogQueue, running: BacklogQueueEntry[], waiting: BacklogQueueEntry[], workspaceId: string, from: number, to: number): BacklogQueueEntry[] {
  const moved = moveEntry(waiting.filter((e) => e.workspaceId === workspaceId), from, to);
  let k = 0;
  return withWaiting(queue, running, waiting.map((e) => (e.workspaceId === workspaceId ? moved[k++]! : e)));
}

/** One workspace's chip over the queue: its implement Tasks running (what its limit counts), its waiting rows, and its limit (null = none). */
export interface QueueChip {
  workspaceId: string;
  name: string;
  running: number;
  waiting: number;
  limit: number | null;
}

/** The actions of the implement slot (the server's `SLOT_OF_ACTION` → `implement`): what a workspace's limit counts. */
const IMPLEMENT_ACTIONS: readonly BacklogAction[] = ["complete", "close"];

/** An item whose next stage is planning (a request, a PBI to split): a limit above 0 does not hold it, as the server still starts its 計画. */
const plansNext = (i: BacklogItem) => i.type === "request" || i.stage === "needs-tasks";

/**
 * A running row whose stage Task is an implement one: by the Task's action when the item names it (a `check` is a 計画
 * Task), else by its stage.
 */
const implementing = (r: QueueRow) => {
  const i = r.item;
  if (!i?.activeTaskId) return false;
  const action = i.lastTask?.id === i.activeTaskId ? i.lastTask.action : null;
  return action ? IMPLEMENT_ACTIONS.includes(action) : !plansNext(i);
};

/** One chip per workspace that has a row in the queue, in the order its first entry shows; a workspace with no entry has none. */
export function queueChips(queue: BacklogQueue, sections: ReturnType<typeof queueSections>): QueueChip[] {
  return [...new Set(queue.items.map((e) => e.workspaceId))].map((workspaceId) => ({
    workspaceId,
    name: [...sections.running, ...sections.waiting].find((r) => r.entry.workspaceId === workspaceId && r.item)?.item?.workspaceName ?? workspaceId,
    running: sections.running.filter((r) => r.entry.workspaceId === workspaceId && implementing(r)).length,
    waiting: sections.waiting.filter((r) => r.entry.workspaceId === workspaceId).length,
    limit: queue.limits[workspaceId] ?? null,
  }));
}

/** Whether the chip's limit holds its waiting rows: it has a limit and its implement Tasks reach it (0 holds all). */
export const limitHeld = (chip: Pick<QueueChip, "running" | "limit">): boolean => chip.limit !== null && chip.running >= chip.limit;

/** Whether the limit holds this waiting row: a limit of 0 holds every row, a limit reached holds only the rows whose next stage is implementing. */
export const rowHeld = (chip: Pick<QueueChip, "running" | "limit">, item: BacklogItem | null): boolean => limitHeld(chip) && (chip.limit === 0 || !item || !plansNext(item));

/** The run slots' limit when the queue's concurrency is above it (the rest wait for a slot), else null; null too when the limit is not read. */
export const queueSlotsOver = (concurrency: number, maxRunners: number | null): number | null => (maxRunners !== null && concurrency > maxRunners ? maxRunners : null);

/** The concurrency field's text as a value to save: a whole number in the run slots' range, else null (empty, out of range, a fraction). */
export const queueSlotsInput = (text: string): number | null => {
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) && n >= MAX_RUNNERS.min && n <= MAX_RUNNERS.max ? n : null;
};

/** What to put first when the queue takes several PBIs at once. */
export type PickAxis = "priority" | "progress" | "small" | "old";

/** The marks that leave a PBI out when the waiting ones are not included: 待ち, 前提, 進められない and 重なり. */
const WAITING_MARKS = new Set(["waits", "prereq", "stuck", "overlap"]);

/**
 * The first `n` PBIs not in the queue that are Ready or not yet split into Tasks, by `axis`: `priority` = the
 * Priority sort of the 表示 (none last), `progress` = the larger share of done Tasks first (none last), `small` = the
 * fewer story points first (none last), `old` = the oldest created first; equal ones keep the backlog's order. Without
 * `includeWaiting`, a PBI with a mark of 待ち / 前提 / 重なり (`itemMarks`, `auto` per workspace) is left out.
 */
export function pickTop(items: BacklogItem[], queue: BacklogQueue, axis: PickAxis, n: number, includeWaiting: boolean, auto: (workspaceId: string) => boolean = () => false): BacklogItem[] {
  const open = outsideOf(items, queue);
  const kept = includeWaiting ? open : open.filter((i) => !itemMarks(i, auto(i.workspaceId)).some((m) => WAITING_MARKS.has(m.key)));
  if (axis === "priority") return applyView(kept, { ...DEFAULT_VIEW, sort: "priority" }).slice(0, n);
  const key = (i: BacklogItem): number | null =>
    axis === "progress" ? (i.tasks && i.tasks.total > 0 ? -(i.tasks.done / i.tasks.total) : null) : axis === "small" ? i.storyPoints : Date.parse(i.createdAt);
  const keyed = kept.map((i) => ({ i, k: key(i) }));
  keyed.sort((a, b) => (a.k === null ? (b.k === null ? 0 : 1) : b.k === null ? -1 : a.k - b.k));
  return keyed.slice(0, n).map((x) => x.i);
}

/**
 * The next stage a queue row starts, by the stage it is in (the stage is saved, so the screen does not decide it again):
 * a request (in any stage, a decision included) → 「PBI にする・直行」 (the daemon's candidate picks the way), needs-tasks → Task に分解, in-progress and
 * closable → 閉じる, the rest → 実装.
 */
export function queueNext(item: BacklogItem): string {
  const text = item.type === "request" || item.stage === "request" ? m.queueNextRequest : item.stage === "needs-tasks" ? m.queueNextTasks : item.stage === "in-progress" && item.closable ? m.queueNextClose : m.queueNextImplement;
  return t(m.queueNext, { text: t(text) });
}

/** What a queue row says under its title: `workspace · Task n/m · SP n · P · 段 · 次: …`, the values it has only. */
export function queueFacts(item: BacklogItem): string {
  const stage = STAGES.find(([s]) => s === item.stage)?.[1] ?? item.stage;
  return [item.workspaceName, item.tasks ? `Task ${item.tasks.done}/${item.tasks.total}` : null, item.storyPoints !== null ? `SP ${item.storyPoints}` : null, item.priority, stage, queueNext(item)].filter(Boolean).join(" · ");
}

/** The marks of a queue row about how it got in: 自動 when the queue's own creation put it in (`auto`), none for a row a person added. */
export function queueMarks(entry: BacklogQueueEntry): Array<{ key: string; label: string }> {
  return entry.auto ? [{ key: "auto", label: t(m.queueAutoMark) }] : [];
}

/**
 * Whether an item was made on GitHub and not in this app: its Workspace syncs with GitHub and no creation in this app
 * made it (`createdInApp`). Such an item never joins the queue by itself; a person adds it.
 */
export function madeOnGithub(item: BacklogItem, syncs: Array<{ workspaceId: string; backlog: "github" | "switchboard" }>): boolean {
  return !item.createdInApp && syncs.some((s) => s.workspaceId === item.workspaceId && s.backlog === "github");
}

/**
 * The queue's last decision in one line: what it started, and how many lines say why the rest were left (the
 * lines themselves are shown folded). One line alone is shown as it is (キューが空, 同時に動かす数に達している…).
 */
export function noteSummary(lastNote: string): { line: string; rest: number } {
  const lines = lastNote.split("\n").filter(Boolean);
  if (lines.length <= 1) return { line: lines[0] ?? "", rest: 0 };
  const started = lines.filter((l) => / を \S+ で開始 /.test(l + " "));
  const rest = lines.length - started.length;
  return { line: started.length ? started.join(" ・ ") : lines.find((l) => l === "進められる項目が無い") ?? lines[0]!, rest: started.length ? rest : rest - 1 };
}

/**
 * One line of the queue's last decision as parts: the numbers in it (`Task #N`, `PR #N`, `#N`) become links to the
 * Issue / PR of the workspace the line starts with (`<name>: `), found by `urlOf` from one of its Issue URLs. A line
 * whose workspace is not known stays a sentence.
 */
export function noteParts(line: string, urlOf: (workspaceName: string) => string | null): Array<string | { text: string; number: number; url: string }> {
  const ws = /^([^:：]+)[:：] /.exec(line)?.[1];
  const base = ws ? urlOf(ws) : null;
  if (!base || !/\/(issues|pull)\/\d+$/.test(base)) return [line];
  const parts: Array<string | { text: string; number: number; url: string }> = [];
  let last = 0;
  for (const m of line.matchAll(/(Task |PR )?#(\d+)/g)) {
    if (m.index > last) parts.push(line.slice(last, m.index));
    parts.push({ text: m[0], number: Number(m[2]), url: base.replace(/\/(issues|pull)\/\d+$/, `/${m[1] === "PR " ? "pull" : "issues"}/${m[2]}`) });
    last = m.index + m[0].length;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

/** An owner with the page of its PBI. */
export type PbiHolder = HolderOwner & { pbi: IssueRef };

/** Who has what the PBI `n` of `row`'s workspace holds: that PBI's last stage Task; null = the list does not have the PBI, or it has none. */
function stageOwner(n: number, row: BacklogItem, items: BacklogItem[]): PbiHolder | null {
  const pbi = items.find((i) => i.workspaceId === row.workspaceId && i.number === n);
  const last = pbi?.lastTask;
  return pbi && last ? { taskId: last.id, title: `#${n} ${pbi.title}`, state: last.lane, since: last.statusAt, pbi: { workspaceId: pbi.workspaceId, number: n, url: pbi.url } } : null;
}

/**
 * What a waiting queue row is held by, a line each: the PRs and Issues it waits for (not closed), then the work whose
 * files it overlaps (one per ref, or per the PBI a place is kept for), each with the Task that has it. A ref it waits for
 * is not said again as an overlap. The row's own PBI is never the owner of what it waits for.
 */
export function queueRowHolders(item: BacklogItem, items: BacklogItem[]): Array<{ what: string; owner: PbiHolder | null }> {
  const owner = (n: number | null | undefined) => (n == null || n === item.number ? null : stageOwner(n, item, items));
  const waits = item.waits.filter((w) => w.open !== false).map((w) => ({ ref: `${w.kind === "pr" ? "PR" : "Issue"} #${w.number}`, pbi: w.pbi?.number }));
  const overlaps = new Map<string, { turn: number | undefined; pbi: number | null; paths: Set<string> }>();
  for (const h of item.overlap?.hits ?? []) {
    if (h.turn === undefined && waits.some((w) => w.ref === h.ref)) continue;
    const key = h.turn === undefined ? h.ref : `#${h.turn}`;
    const o = overlaps.get(key) ?? { turn: h.turn, pbi: h.turn ?? h.pbi, paths: new Set<string>() };
    overlaps.set(key, o);
    o.paths.add(h.path);
  }
  return [
    ...waits.map((w) => ({ what: w.ref.startsWith("PR ") ? `${w.ref}${t(home.holderMerge)}` : w.ref, owner: owner(w.pbi) })),
    ...[...overlaps].map(([ref, o]) => ({ what: o.turn === undefined ? t(m.queueHolderOverlap, { n: o.paths.size, ref }) : t(m.queueHolderTurn, { n: o.turn }), owner: owner(o.pbi) })),
  ];
}

/**
 * A queue line about a holder (`<workspace>: … PR #n・PR #m が k 件を止めている（#<PBI> の Task: <state>）`) with its owner: the
 * Task of the PBI the line names, else of the PBI an overlap hit with the same `ref` names on a row of that workspace
 * (`urlOf` finds it by name, as `noteParts` does). `text` = the line without the parentheses, which the owner's own words
 * replace. null = not such a line, the workspace is not known, or no owner is found.
 */
export function holderNote(line: string, items: BacklogItem[], urlOf: (workspaceName: string) => string | null): { text: string; owner: PbiHolder } | null {
  const ws = /^([^:：]+)[:：] /.exec(line)?.[1];
  const found = /^(.*?[:：] ([^:：（]+) が \d+ 件を止めている)(?:（(?:#(\d+) の )?Task: [^）]*）)?$/.exec(line);
  const base = ws && found ? urlOf(ws) : null;
  const row = base ? items.find((i) => i.url === base) : undefined;
  if (!row || !found) return null;
  const [, text, refs, named] = found;
  const hits = items.filter((i) => i.workspaceId === row.workspaceId).flatMap((i) => i.overlap?.hits ?? []);
  const pbi = named ? Number(named) : refs!.split("・").flatMap((ref) => hits.filter((h) => h.ref === ref && h.pbi != null))[0]?.pbi;
  const owner = pbi != null ? stageOwner(pbi, row, items) : null;
  return owner && { text: text!, owner };
}

/** An Issue URL of the workspace named `name` in `items`, or null when no item has it or two workspaces share the name. */
export function noteUrlOf(items: Array<{ workspaceId: string; workspaceName: string; url?: string | null }>, name: string): string | null {
  const named = items.filter((i) => i.workspaceName === name);
  if (new Set(named.map((i) => i.workspaceId)).size !== 1) return null;
  return named.find((i) => i.url && /\/(issues|pull)\/\d+$/.test(i.url))?.url ?? null;
}
