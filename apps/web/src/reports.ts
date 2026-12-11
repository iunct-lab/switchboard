import type { Artifact, ReportRow } from "@switchboard/protocol";
import { viewOf } from "./artifacts.ts";
import { jstStamp } from "./time.ts";
import { t } from "./i18n.ts";
import { insights as m } from "./i18n/insights.ts";

/** `M/D HH:MM` in JST, as the Task list and a schedule's last result show times. */
const stamp = jstStamp;

/**
 * The line beside a report's title: when it was registered or last taken again, and who made it — the schedule's
 * title when a schedule started the Task, else the Task's title.
 */
export function reportMeta(r: Pick<ReportRow, "updatedAt" | "taskTitle" | "scheduleTitle">): string {
  return `${stamp(r.updatedAt)} · ${r.scheduleTitle ?? r.taskTitle}`;
}

/** The kind a row of every artifact names, in the words of how the 成果物 tab opens it. */
export function kindLabel(a: Pick<Artifact, "kind" | "mime">): string {
  if (a.kind === "url") return "URL";
  if (a.kind === "dir") return t(m.artFolder);
  const how = viewOf(a);
  if (how === "frame") return a.mime.toLowerCase() === "image/svg+xml" ? t(m.artImage) : "HTML";
  if (how === "image") return t(m.artImage);
  if (how === "text") return t(m.artText);
  return (a.mime.split("/")[1] ?? a.mime).toUpperCase();
}

/** The line beside a row of every artifact: its kind, then what `reportMeta` says. */
export function artifactMeta(r: Pick<ReportRow, "kind" | "mime" | "updatedAt" | "taskTitle" | "scheduleTitle">): string {
  return `${kindLabel(r)} · ${reportMeta(r)}`;
}

/** A read of a list across Tasks: the page size, the words to filter by, the previous page's last id, and the header's Workspace (none = every one). */
export type AcrossQuery = { limit?: number; q?: string; before?: string; workspaceId?: string };

/** The query string of a read across Tasks; the words are trimmed and left out when blank. */
export function acrossParams(o: AcrossQuery): string {
  const p = new URLSearchParams();
  if (o.limit !== undefined) p.set("limit", String(o.limit));
  const q = o.q?.trim();
  if (q) p.set("q", q);
  if (o.before) p.set("before", o.before);
  if (o.workspaceId) p.set("workspaceId", o.workspaceId);
  const s = p.toString();
  return s ? `?${s}` : "";
}
