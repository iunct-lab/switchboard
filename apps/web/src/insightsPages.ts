import type { ReportRow } from "@switchboard/protocol";

// The pinned reports of Insights (the band above the screen, and each one's own page). The last page the person
// looked at is one value in this browser's localStorage, like the Markdown view (mdView.ts): a reading choice of this
// device, not a server setting.

export const LAST_PAGE_KEY = "sb.insights.page";

/** The stored page id, or null when nothing is stored (or the storage refuses to read). */
export function readLastPage(get: (k: string) => string | null): string | null {
  try {
    return get(LAST_PAGE_KEY) || null;
  } catch {
    return null;
  }
}

/** Keeps the page id, or forgets it (null: the list). A storage that is full or blocked is no error: only a reload forgets it. */
export function writeLastPage(id: string | null): void {
  try {
    if (id === null) localStorage.removeItem(LAST_PAGE_KEY);
    else localStorage.setItem(LAST_PAGE_KEY, id);
  } catch {
    // full or blocked: the next visit starts from the list
  }
}

/**
 * The page Insights opens from the header: the last one looked at, when it is still pinned in the scope; else the list
 * (null). A page that was unpinned or removed is no page any more.
 */
export function insightsOpen(last: string | null, pinnedIds: string[]): string | null {
  return last !== null && pinnedIds.includes(last) ? last : null;
}

/** One item of the band: the list first (id null), then the pinned reports in the order they were pinned. */
export type BandItem = { id: string | null; title: string; current: boolean };

/** The band's items; no pinned report means no band at all. `page` is the page shown now (null: the list). */
export function bandOf(pinned: ReportRow[], page: string | null, listLabel: string): BandItem[] {
  if (pinned.length === 0) return [];
  return [
    { id: null, title: listLabel, current: page === null },
    ...pinned.map((r) => ({ id: r.id, title: r.title, current: r.id === page })),
  ];
}
