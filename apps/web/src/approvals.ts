import type { EventEnvelope, PendingApproval } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { task as m } from "./i18n/task.ts";

/**
 * The approvals list kept current from the event stream: an ask adds a row, its answer (permission.resolved)
 * removes it. Nothing else does — the daemon keeps an ask open past session.end — so the list is fetched again when the
 * connection comes back and when a turn ends. Newest first, like GET /api/approvals. The title is looked up at render.
 */
export function applyApprovalEvent(list: PendingApproval[], env: EventEnvelope): PendingApproval[] {
  const ev = env.ev;
  if (ev.t === "permission.ask") {
    if (list.some((a) => a.taskId === env.taskId && a.id === ev.id)) return list;
    const row: PendingApproval = { taskId: env.taskId, taskTitle: env.taskId, workspace: null, id: ev.id, kind: ev.kind, tool: ev.tool, input: ev.input, detail: ev.detail, mcpHint: ev.mcpHint, askedAt: env.ts };
    return [row, ...list];
  }
  if (ev.t === "permission.resolved") return list.filter((a) => !(a.taskId === env.taskId && a.id === ev.id));
  return list;
}

/**
 * GET /api/approvals is the daemon's view when the request was made: it replaces the list, except for asks that
 * arrived over the WebSocket after the request went out (`since`), which the answer may not include yet.
 */
export function mergeFetched(fetched: PendingApproval[], current: PendingApproval[], since: number): PendingApproval[] {
  const key = (a: PendingApproval) => `${a.taskId}\u0000${a.id}`;
  const known = new Set(fetched.map(key));
  const newer = current.filter((a) => a.askedAt >= since && !known.has(key(a)));
  return [...newer, ...fetched].sort((a, b) => b.askedAt - a.askedAt);
}

/** The first lines of what the runner wants to do, for a phone-sized row. */
export function summarize(a: Pick<PendingApproval, "detail" | "input">, lines = 2): string {
  const text = a.detail.trim() || JSON.stringify(a.input ?? "");
  return text.split("\n").slice(0, lines).join("\n");
}

/** The mark after an MCP tool name: the server's own claim about the call, in words; none when the ask carried no claim. */
export function mcpHintLabel(hint: PendingApproval["mcpHint"]): string | null {
  switch (hint) {
    case "read-only": return t(m.mcpReadOnly);
    case "destructive": return t(m.mcpDestructive);
    case "write": return t(m.mcpWrite);
    case "unknown": return t(m.mcpUnknown);
    default: return null;
  }
}

/** How long a launch waits for the socket before it reads the approvals itself. */
export const APPROVALS_SOCKET_WAIT_MS = 3000;

/**
 * The approvals at launch: the first connection reads them (after the socket is subscribed), so a launch makes one read.
 * Already connected: read now. Not yet: read once after `waitMs` if the socket is still not open (HTTP works, the
 * upgrade does not). Returns the cancel.
 */
export function readApprovalsAtLaunch(
  connected: () => boolean,
  read: () => void,
  waitMs: number,
  setTimer: (f: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
  clearTimer: (t: ReturnType<typeof setTimeout>) => void = clearTimeout,
): () => void {
  if (connected()) {
    read();
    return () => undefined;
  }
  const timer = setTimer(() => {
    if (!connected()) read();
  }, waitMs);
  return () => clearTimer(timer);
}

/**
 * A turn's end reads the approvals again only when the list holds one of that Task's asks: the daemon may close them, and the
 * stream never says so. With none held there is nothing to take away, and an ask that comes later arrives over the stream.
 */
export function readAtTurnEnd(held: PendingApproval[], taskId: string): boolean {
  return held.some((a) => a.taskId === taskId);
}
