import type { BacklogItem, BundleHold } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { bundle as m } from "./i18n/bundle.ts";
import { jstClock } from "./time.ts";

/** Whether a bundle can start, with the PBI numbers in the order chosen, or why not (empty = nothing to say yet). */
export type BundleGate = { ok: true; workspaceId: string; pbis: number[] } | { ok: false; reason: string };

/** A read that failed: the value to hand `bundleGate` instead of a list or hold it could not read. */
export const UNREAD = "unread" as const;

/**
 * Whether the selected rows can start a bundle, and why not when they cannot. The API reads the numbers in the one
 * workspace it is given, so the rows are judged by `workspaceId` (a number alone would start the bundle on a
 * different PBI of the same number): a hold standing, rows of more than one workspace, or fewer than two rows says no.
 * Any workspace may bundle; `metaId` only tells the warning which one is Switchboard itself. `metaId` null = the workspace list is not read yet, `hold` undefined = the hold is not read yet (unknown is not
 * "none"): no, with no reason to show. `UNREAD` = the read failed: no, with the reason to read again.
 */
export function bundleGate(selected: BacklogItem[], metaId: string | null | typeof UNREAD, hold: BundleHold | null | undefined | typeof UNREAD): BundleGate {
  if (metaId === UNREAD) return { ok: false, reason: t(m.gateWorkspacesUnread) };
  if (hold === UNREAD) return { ok: false, reason: t(m.gateHoldUnread) };
  if (metaId === null || hold === undefined) return { ok: false, reason: "" };
  if (hold) return { ok: false, reason: t(m.gateHeld) };
  const first = selected[0];
  const other = first && selected.find((i) => i.workspaceId !== first.workspaceId);
  if (first && other) return { ok: false, reason: t(m.gateMixed, { a: first.workspaceName, b: other.workspaceName }) };
  if (!first || selected.length < 2) return { ok: false, reason: t(m.gateOne) };
  return { ok: true, workspaceId: first.workspaceId, pbis: selected.map((i) => i.number) };
}

/** The warning in the confirmation: what starting stops. Switchboard itself stops every schedule and promotion; another repository stops only its own enabled schedules. */
export function bundleWarning(workspaceId: string, workspaceName: string, metaId: string | null): string {
  return workspaceId === metaId ? t(m.confirmWarn) : t(m.confirmWarnOther, { workspace: workspaceName });
}

/**
 * A read whose answer stands only while no later read has started: an older answer or failure that arrives after a
 * newer read began is dropped, so a slow failed read does not replace a newer answer with `UNREAD`.
 */
export function latestRead<T>(read: () => Promise<T>, set: (v: T | typeof UNREAD) => void): () => Promise<void> {
  let seq = 0;
  return () => {
    const n = ++seq;
    return read().then(
      (v) => void (n === seq && set(v)),
      () => void (n === seq && set(UNREAD)),
    );
  };
}

/** A hold whose record the daemon could not read: it still holds, but has no Task, time or version to show (`since` 0). */
export const unreadableHold = (hold: BundleHold): boolean => hold.since === 0;

/** The one line shown while the hold stands: how many schedules it stopped, since when, and (when promotion is held too) the version to go back to. */
export function holdLine(hold: BundleHold, now: number): string {
  if (unreadableHold(hold)) return t(m.holdUnreadable);
  return t(hold.promotion ? m.holdLine : m.holdLineSchedules, { n: hold.schedules.length, since: jstClock(hold.since, now), base: hold.base ?? t(m.baseNone) });
}

/**
 * Why a confirmation closed under the person: a hold now stands (a bundle is under way), or else the chosen rows
 * changed. null when the hold could not be read: the gate's own reason says that, and the rows may not have changed.
 */
export function bundleClosedReason(hold: BundleHold | null | undefined | typeof UNREAD): string | null {
  if (hold === UNREAD) return null;
  return hold ? t(m.closedHeld) : t(m.closedChanged);
}

/**
 * The one line under the button: the gate's reason, with the reason the confirmation closed in front when it just did
 * (`closed`). When it closed for the hold that the gate names, the hold is not said twice; when the gate is ok the
 * line says to open it again.
 */
export function bundleReasonLine(closed: string | null, gate: BundleGate): string {
  if (!closed) return gate.ok ? "" : gate.reason;
  if (gate.ok) return t(m.closedThen, { closed, next: t(m.reopen) });
  if (closed === t(m.closedHeld) && gate.reason === t(m.gateHeld)) return closed;
  return t(m.closedThen, { closed, next: gate.reason });
}

/** The question before releasing the hold: promotion is named only when the hold stopped it. */
export const releaseConfirmText = (hold: BundleHold): string => t(hold.promotion ? m.releaseConfirm : m.releaseConfirmSchedules, { n: hold.schedules.length });
