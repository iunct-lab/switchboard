import { taskLane, type TaskStopMark, type TaskSummary, type WaitPeers } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { common } from "./i18n/common.ts";
import { home } from "./i18n/home.ts";

/** What a facet reads besides the Task: its stop records, the clock and the waits' peers (for `taskLane`). */
export interface RailCtx {
  marks: Record<string, TaskStopMark> | null;
  now: number;
  peers?: WaitPeers;
  /** The Task with this id among the ones the page holds (a shadow copy reads its primary's `auto`). */
  byId?: (id: string) => TaskSummary | undefined;
}

/**
 * Whether a Task started by itself. A shadow copy (`shadowOf`) takes its primary's answer, since the copy is started by the
 * primary; with the primary not held by the page, the copy's own `auto`.
 */
function startedAuto(x: TaskSummary, ctx: RailCtx): boolean {
  const primary = x.shadowOf ? ctx.byId?.(x.shadowOf) : undefined;
  return (primary ?? x).auto;
}

/**
 * One facet of the rail's filter. Its `options` are the chips its panel draws; `match` says whether a Task holds one of them.
 * Values of one facet are OR (a Task in either); facets are AND. `whenEmpty` decides a Task while the facet has no value
 * picked (the archive leaves archived Tasks out). `fetchesArchived`: the first pick loads the archived Tasks from the daemon.
 */
export interface RailFacet {
  key: string;
  label: string;
  options: Array<{ value: string; label: string }>;
  match: (t: TaskSummary, value: string, ctx: RailCtx) => boolean;
  whenEmpty?: (t: TaskSummary, ctx: RailCtx) => boolean;
  fetchesArchived?: boolean;
}

/** The picked values of each facet, by its key. A facet with none picked is absent. */
export type RailFilter = Record<string, string[]>;

/** The rail's facets, in the order their panel draws them. Adding a facet is adding a row here. */
export const RAIL_FACETS: RailFacet[] = [
  {
    key: "state",
    label: t(home.facetState),
    options: [
      { value: "needs", label: t(common.laneNeeds) },
      { value: "active", label: t(common.laneActive) },
      { value: "waits", label: t(common.laneWaits) },
      { value: "ended", label: t(common.laneEnded) },
    ],
    match: (x, v, c) => taskLane(x, c.marks?.[x.id], c.now, c.peers) === v,
  },
  {
    key: "archive",
    label: t(home.facetArchive),
    options: [{ value: "archived", label: t(home.archived) }],
    match: (x) => x.archivedAt !== null,
    whenEmpty: (x) => x.archivedAt === null,
    fetchesArchived: true,
  },
  {
    key: "started",
    label: t(home.facetStarted),
    options: [
      { value: "me", label: t(home.startedMe) },
      { value: "auto", label: t(home.startedAuto) },
    ],
    match: (x, v, c) => startedAuto(x, c) === (v === "auto"),
  },
];

export const RAIL_FILTER_KEY = "switchboard.rail.filter";

/** Whether any value is picked. */
export function railFilterActive(filter: RailFilter): boolean {
  return Object.values(filter).some((v) => v.length > 0);
}

/**
 * The Tasks the rail lists: each facet must hold (its picked values, one of them; or `whenEmpty` with none picked), and the
 * title or cwd holds `q` (case-insensitive, trimmed).
 */
export function applyRailFilter(tasks: TaskSummary[], filter: RailFilter, q: string, ctx: RailCtx, facets: RailFacet[] = RAIL_FACETS): TaskSummary[] {
  const needle = q.trim().toLowerCase();
  return tasks.filter(
    (x) =>
      facets.every((f) => {
        const picked = filter[f.key] ?? [];
        if (picked.length === 0) return f.whenEmpty ? f.whenEmpty(x, ctx) : true;
        return picked.some((v) => f.match(x, v, ctx));
      }) && (!needle || x.title.toLowerCase().includes(needle) || x.cwd.toLowerCase().includes(needle)),
  );
}

/** A condition shown as a chip under the 絞り込み button. */
export interface RailChip {
  facet: string;
  value: string;
  label: string;
}

/** The chips of the picked values, in the table's order. */
export function railFilterChips(filter: RailFilter, facets: RailFacet[] = RAIL_FACETS): RailChip[] {
  return facets.flatMap((f) =>
    (filter[f.key] ?? []).flatMap((v) => {
      const o = f.options.find((x) => x.value === v);
      return o ? [{ facet: f.key, value: v, label: o.label }] : [];
    }),
  );
}

function setValues(filter: RailFilter, facet: string, values: string[]): RailFilter {
  const next = { ...filter, [facet]: values };
  if (values.length === 0) delete next[facet];
  return next;
}

/** The filter with the value picked or, if it is picked, unpicked (a chip of the panel). */
export function toggleRailValue(filter: RailFilter, facet: string, value: string): RailFilter {
  const cur = filter[facet] ?? [];
  return setValues(filter, facet, cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value]);
}

/** The filter without one chip (×). */
export function removeRailChip(filter: RailFilter, chip: RailChip): RailFilter {
  return setValues(filter, chip.facet, (filter[chip.facet] ?? []).filter((v) => v !== chip.value));
}

/** No condition (解除). */
export function clearRailFilter(): RailFilter {
  return {};
}

/**
 * The kept filter. A value or facet that is not in the table any more is dropped, so an old or edited value never
 * filters on nothing; no store (no localStorage) or nothing kept is no condition.
 */
export function loadRailFilter(store: Pick<Storage, "getItem"> | undefined, facets: RailFacet[] = RAIL_FACETS): RailFilter {
  try {
    const v = JSON.parse(store?.getItem(RAIL_FILTER_KEY) ?? "null") as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
    const kept: RailFilter = {};
    for (const f of facets) {
      const picked = (v as Record<string, unknown>)[f.key];
      const values = Array.isArray(picked) ? picked.filter((x): x is string => typeof x === "string" && f.options.some((o) => o.value === x)) : [];
      if (values.length > 0) kept[f.key] = values;
    }
    return kept;
  } catch {
    return {};
  }
}

/** Keeps `filter`; no condition is kept as nothing, so the next load starts with none too. */
export function saveRailFilter(store: Pick<Storage, "setItem" | "removeItem">, filter: RailFilter): void {
  if (railFilterActive(filter)) store.setItem(RAIL_FILTER_KEY, JSON.stringify(filter));
  else store.removeItem(RAIL_FILTER_KEY);
}
