import type { BacklogItem } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { drive as m } from "./i18n/drive.ts";

/** Whether the selected rows can start the daemon-driven implementation, or why not. The server's 409 is the authority; this only keeps the button from asking what it will refuse. */
export type DriveGate = { ok: true; item: BacklogItem } | { ok: false; reason: string };

/** Exactly one PBI with exactly one Task. A PBI whose Tasks are not yet made (`tasks` null) has none: refused with a count of 0. */
export function driveGate(chosen: BacklogItem[]): DriveGate {
  const item = chosen[0];
  if (!item || chosen.length !== 1) return { ok: false, reason: t(m.gateOne) };
  if (item.type !== "pbi") return { ok: false, reason: t(m.gateNotPbi, { n: item.number }) };
  const count = item.tasks?.total ?? 0;
  if (count !== 1) return { ok: false, reason: t(m.gateTasks, { n: item.number, count }) };
  return { ok: true, item };
}
