import { taskLane, type TaskStopMark, type TaskSummary, type WaitPeers } from "@switchboard/protocol";
import { applyFacets, facetActive, facetChips, loadFacets, saveFacets, toggleFacet, type Facet, type FacetChip, type FacetSelection } from "./facetFilter.ts";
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

/** One facet of the rail's filter (`Facet`). `fetchesArchived`: the first pick loads the archived Tasks from the daemon. */
export interface RailFacet extends Facet<TaskSummary, RailCtx> {
  fetchesArchived?: boolean;
}

/** The picked values of each facet, by its key. A facet with none picked is absent. */
export type RailFilter = FacetSelection;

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
  return facetActive(filter);
}

/**
 * The Tasks the rail lists: each facet must hold (`applyFacets`), and the title or cwd holds `q` (case-insensitive,
 * trimmed).
 */
export function applyRailFilter(tasks: TaskSummary[], filter: RailFilter, q: string, ctx: RailCtx, facets: RailFacet[] = RAIL_FACETS): TaskSummary[] {
  const needle = q.trim().toLowerCase();
  return applyFacets(tasks, filter, ctx, facets).filter((x) => !needle || x.title.toLowerCase().includes(needle) || x.cwd.toLowerCase().includes(needle));
}

/** A condition shown as a chip under the 絞り込み button. */
export type RailChip = FacetChip;

/** The chips of the picked values, in the table's order. */
export function railFilterChips(filter: RailFilter, facets: RailFacet[] = RAIL_FACETS): RailChip[] {
  return facetChips(filter, facets);
}

/** The filter with the value picked or, if it is picked, unpicked (a chip of the panel). */
export function toggleRailValue(filter: RailFilter, facet: string, value: string): RailFilter {
  return toggleFacet(filter, facet, value);
}

/** The filter without one chip (×). */
export function removeRailChip(filter: RailFilter, chip: RailChip): RailFilter {
  return filter[chip.facet]?.includes(chip.value) ? toggleFacet(filter, chip.facet, chip.value) : filter;
}

/** No condition (解除). */
export function clearRailFilter(): RailFilter {
  return {};
}

/** The kept filter (`loadFacets`). */
export function loadRailFilter(store: Pick<Storage, "getItem"> | undefined, facets: RailFacet[] = RAIL_FACETS): RailFilter {
  return loadFacets(store, RAIL_FILTER_KEY, facets);
}

/** Keeps `filter` (`saveFacets`). */
export function saveRailFilter(store: Pick<Storage, "setItem" | "removeItem">, filter: RailFilter): void {
  saveFacets(store, RAIL_FILTER_KEY, filter);
}
