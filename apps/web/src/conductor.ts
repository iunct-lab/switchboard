import { IN_FLIGHT, myTurnAsks, type AgentEvent, type Ask, type EventEnvelope, type Task } from "@switchboard/protocol";
import { issueOpenLink } from "./asks.ts";
import type { IssueRef } from "./issueLink.ts";
import { foldTranscript, type Item } from "./transcript.ts";

/** How many of the questions are answered in the conversation; the rest are on the 判断待ち screen. */
export const CONDUCTOR_ASKS = 10;

/** The questions waiting on the person as the conversation shows them: how many, the first ones, how many more. */
export function conversationAsks(asks: Ask[]): { total: number; top: Ask[]; rest: number } {
  const mine = myTurnAsks(asks);
  const top = mine.slice(0, CONDUCTOR_ASKS);
  return { total: mine.length, top, rest: mine.length - top.length };
}

const OPENER = "```switchboard-conduct";

/**
 * A reply without the fences the app carries out (read as the daemon reads them: `FenceReader`), one still being written
 * included. A fence quoted inside another code block stays.
 */
export function hideConductFences(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let hidden = false;
  let other: string | null = null;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (hidden) {
      if (/^```[ \t]*$/.test(line)) hidden = false;
      return;
    }
    if (other) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === other[0] && close[1]!.length >= other.length) other = null;
    } else if (line.startsWith(OPENER) && !line.slice(OPENER.length).trim()) {
      hidden = true;
      return;
    } else if (i === lines.length - 1 && line.length > 3 && OPENER.startsWith(line)) {
      return; // the opening line itself, half written
    } else other = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    kept.push(raw);
  });
  return kept.join("\n").trimEnd();
}

type Said = Extract<Item, { kind: "user" | "assistant" | "note" | "end" }>;
export type ResultRow = { kind: "result"; key: string; at: number; ok: boolean; text: string; workspaceId?: string; taskId?: string; askId?: string };
export type Report = Extract<AgentEvent, { t: "conduct.report" }>;
/** Reports with nothing said between them, the first to end first (one look records those of several workspaces one workspace after another); `looks` = how many of them hold something for the person to look at. */
export type ReportsRow = { kind: "reports"; key: string; at: number; reports: Report[]; looks: number };
export type ConductorRow = Said | ResultRow | ReportsRow;

/**
 * The conversation as the person reads it, oldest first: what they said, the replies (no fences), what the app carried out
 * for them (`conduct.result`), the PBIs that ended (`conduct.report`, those in a row as one), and why something did not go (an error, a turn that did not end well, a reply held in the
 * queue). The runner's tool calls are left out.
 */
export function conductorRows(events: EventEnvelope[]): ConductorRow[] {
  const rows: ConductorRow[] = [];
  let part: EventEnvelope[] = [];
  let results: Array<ResultRow | ReportsRow> = [];
  const replying = (ev?: EventEnvelope["ev"]) => ev?.t === "message.delta" && ev.role === "assistant";
  const fold = () => {
    for (const it of foldTranscript(part).items) {
      if (it.kind === "assistant") {
        const text = hideConductFences(it.text);
        if (text.trim() || it.attachments) rows.push({ ...it, text });
      } else if (it.kind === "user" || it.kind === "note" || (it.kind === "end" && it.status !== "ok")) rows.push(it);
    }
    for (const r of results) {
      const last = rows.at(-1);
      // under the row of the first, whose key stays while more come
      if (r.kind === "reports" && last?.kind === "reports") rows[rows.length - 1] = { ...last, at: r.at, reports: [...last.reports, ...r.reports].sort((x, y) => x.endedAt - y.endedAt), looks: last.looks + r.looks };
      else rows.push(r);
    }
    part = [];
    results = [];
  };
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    const ev = e.ev;
    const ours = ev.t === "conduct.result" || ev.t === "conduct.report";
    // what is recorded while a reply is being written goes below that reply: the reply is folded whole, or half a fence would show
    if (results.length && !replying(ev) && !ours) fold();
    if (!ours) {
      part.push(e);
      continue;
    }
    if (ev.t === "conduct.report") results.push({ kind: "reports", key: String(e.seq), at: e.ts, reports: [ev], looks: ev.look.length ? 1 : 0 });
    else results.push({ kind: "result", key: String(e.seq), at: e.ts, ok: ev.ok, text: ev.text, ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}), ...(ev.taskId ? { taskId: ev.taskId } : {}), ...(ev.askId ? { askId: ev.askId } : {}) });
    if (!replying(part.at(-1)?.ev)) fold();
  }
  fold();
  return rows;
}

/** Where a result leads: the Task (not of a refused operation: it may not exist), the question's Issue, else the 判断待ち screen for a question with neither. */
export function resultLinks(row: ResultRow, asks: Ask[] | null): { taskId: string | null; issue: IssueRef | null; asksScreen: boolean } {
  const ask = row.askId ? asks?.find((a) => a.id === row.askId) : undefined;
  const issue = ask ? issueOpenLink(ask) : null;
  const taskId = row.ok ? (row.taskId ?? null) : null;
  return { taskId, issue, asksScreen: !!row.askId && !issue && !taskId };
}

/**
 * What the conductor is doing, or null when it waits for the person: a turn under way, work left running behind it, or a
 * message waiting for a run slot, memory or a promotion. `why` is the daemon's line about the wait, without the message.
 */
export function turnState(task: Pick<Task, "status" | "queuedAt" | "resumeAt">, lastStatus: string | undefined): { kind: "working" | "background" | "queued"; why?: string } | null {
  if (task.queuedAt !== null || task.resumeAt !== null) {
    const why = lastStatus?.includes("待") ? lastStatus.split(": 「")[0] : undefined;
    return { kind: "queued", ...(why ? { why } : {}) };
  }
  if (IN_FLIGHT.has(task.status)) return { kind: "working" };
  if (task.status === "background") return { kind: "background" };
  return null;
}
