import type { ClosedBacklogRow } from "@switchboard/protocol";
import { matches, sortRows, type BacklogView } from "./backlogView.ts";

/** Rows drawn at first, and added by each さらに. */
export const CLOSED_PAGE = 50;

/**
 * The closed rows that pass the view's kind, Priority and title / number conditions, in its order. `rows` come newest
 * closed first (the API's order), which "default" keeps; "updated" is the same order here.
 */
export function closedView(rows: ClosedBacklogRow[], view: BacklogView): ClosedBacklogRow[] {
  const shown = rows.filter(
    (r) =>
      (view.types.length === 0 || view.types.includes(r.type)) &&
      (view.priorities.length === 0 || (r.priority !== null && view.priorities.includes(r.priority))) &&
      matches(r, view.query),
  );
  return sortRows(shown, view.sort === "updated" ? "default" : view.sort);
}
