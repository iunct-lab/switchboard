import { BUNDLE_HOLDS_KEY, BundleHold, type Workspace } from "@switchboard/protocol";
import type { ServerContext } from "./context.ts";

/** The workspace id a hold that cannot be read stands under: it matches no workspace and is refused against every one. */
const UNREADABLE = "不明";
const unreadable = (): BundleHold => ({ taskId: "不明", workspaceId: UNREADABLE, since: 0, schedules: [], base: null, promotion: true });

/**
 * The holds bundles of work have put on the daemon, one per workspace; empty when there is none. A stored value that does
 * not read as a list is one hold that cannot be read, and so is an element that does not read as a hold: it still holds
 * promotion (none is let through on a row it cannot read), with no schedules to turn back on.
 */
export const bundleHolds = (sc: Pick<ServerContext, "db">): BundleHold[] => {
  const raw = sc.db.getSetting<unknown>(BUNDLE_HOLDS_KEY, []);
  if (!Array.isArray(raw)) return [unreadable()];
  return raw.map((e) => {
    const parsed = BundleHold.safeParse(e);
    return parsed.success ? parsed.data : unreadable();
  });
};

/** The hold that stops promotion (the first one when several do): null when there is none, or when every hold stands for another workspace and leaves promotion alone. */
export const bundlePromotionHold = (sc: Pick<ServerContext, "db">): BundleHold | null => bundleHolds(sc).find((h) => h.promotion) ?? null;

/**
 * Begin a hold. Switchboard's own (meta) workspace: every enabled schedule is turned off and its id kept, and from here
 * no promotion is asked for (`promotionStep`, `requestPromote`). Another workspace: only its own enabled schedules are
 * turned off, and promotion is left alone (it is Switchboard's). A workspace that already has a hold (or a hold that
 * cannot be read) is an error: one bundle at a time in a workspace; bundles of other workspaces stand side by side.
 * A schedule another hold has already turned off is kept in this one's list as well, so that releasing the first does
 * not turn on what this one still holds off.
 */
export const holdForBundle = (sc: Pick<ServerContext, "db" | "scheduler">, taskId: string, base: string | null, ws: Pick<Workspace, "id" | "kind">): BundleHold => {
  const had = bundleHolds(sc);
  const same = had.find((h) => h.workspaceId === ws.id || h.workspaceId === UNREADABLE);
  if (same) throw new Error(`束の作業中（Task ${same.taskId}）。止めを解いてから始める`);
  const promotion = ws.kind === "meta";
  const heldElsewhere = new Set(had.flatMap((h) => h.schedules));
  const schedules = sc.scheduler.list().filter((s) => (promotion || s.workspaceId === ws.id) && (s.enabled || heldElsewhere.has(s.id))).map((s) => s.id);
  const hold: BundleHold = { taskId, workspaceId: ws.id, since: Date.now(), schedules, base, promotion };
  // the record first: a stop that fails half-way still knows what to turn back on
  sc.db.setSetting(BUNDLE_HOLDS_KEY, [...had, hold]);
  for (const s of sc.scheduler.list()) if (s.enabled && schedules.includes(s.id)) sc.scheduler.update(s.id, { enabled: false });
  return hold;
};

/**
 * End the hold the Task named: only the schedules it stopped that still exist, are still off and are not in the list of
 * a hold that stands (one the person turned on or deleted meanwhile, and one another bundle still holds off, are left
 * as they are). A Task without a hold does nothing.
 */
export const releaseBundle = (sc: Pick<ServerContext, "db" | "scheduler">, taskId: string): { released: boolean; restored: string[] } => {
  const all = bundleHolds(sc);
  const hold = all.find((h) => h.taskId === taskId);
  if (!hold) return { released: false, restored: [] };
  const rest = all.filter((h) => h !== hold);
  const stillHeld = new Set(rest.flatMap((h) => h.schedules));
  const now = new Map(sc.scheduler.list().map((s) => [s.id, s]));
  const restored = hold.schedules.filter((id) => now.get(id)?.enabled === false && !stillHeld.has(id));
  for (const id of restored) sc.scheduler.update(id, { enabled: true });
  sc.db.setSetting(BUNDLE_HOLDS_KEY, rest);
  return { released: true, restored };
};
