import { isWorkingStatus, type BacklogIssueData, type EventEnvelope, type OverviewBacklog, type OverviewChild, type OverviewKind, type OverviewNotable, type OverviewTurn, type Task, type TaskOverview } from "@switchboard/protocol";
import { aimOf, criteria } from "./backlog-item.ts";
import { withoutMarker } from "./backlog-merge.ts";
import { childNumbersOf, childPulls, issueRecord, shown, shownRecords, storedIssueHeads, waitingChildrenOf } from "./backlog-stored.ts";
import type { Db } from "./db.ts";
import { isAutomaticUserText } from "./evals.ts";
import { issueOfTask } from "./interventions.ts";

/**
 * The most lines the lists hold (the newest are kept), the longest a line and an acceptance criterion are, and the most
 * bytes the answer takes (the oldest list lines go first to stay under it). Not settings: they keep the answer small.
 */
export interface OverviewCaps { notable: number; turns: number; lineChars: number; criterionChars: number; bytes: number }
const CAPS: OverviewCaps = { notable: 100, turns: 100, lineChars: 200, criterionChars: 500, bytes: 100_000 };

/** The first non-empty line, cut at `max` characters. */
function head(text: string, max: number): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The Issue numbers a text names: `#N` (not inside a word or a longer number) and `/issues/N`, `/pull/N` of a URL. */
const NAMED = /(?<![\w&])#(\d+)|\/(?:issues|pull)\/(\d+)/g;

/**
 * The texts the record names Issues in: each `tool.call` summary, and each message whole — the streamed deltas of one
 * reply (the same role and id, one after another) joined, so a number split across two deltas is read once. A person's
 * message is one delta in every adapter, so it is never joined to the next. `ts[i]`
 * is when the delta starting at `starts[i]` came, so a name is timed by the deltas it lies in.
 */
interface NamingText { text: string; starts: number[]; ts: number[] }
function namingTexts(events: EventEnvelope[]): NamingText[] {
  const out: NamingText[] = [];
  let msg = null as (NamingText & { role: string; id: string | undefined }) | null;
  for (const e of events) {
    const ev = e.ev;
    if (ev.t === "message.delta" && ev.role !== "user" && msg && msg.role === ev.role && msg.id === ev.messageId) { msg.starts.push(msg.text.length); msg.ts.push(e.ts); msg.text += ev.text; continue; }
    if (msg) out.push(msg);
    msg = ev.t === "message.delta" ? { role: ev.role, id: ev.messageId, text: ev.text, starts: [0], ts: [e.ts] } : null;
    if (ev.t === "tool.call") out.push({ text: ev.summary, starts: [0], ts: [e.ts] });
  }
  if (msg) out.push(msg);
  return out;
}

/** When the delta holding character `at` of a joined text came. */
function tsAt(t: NamingText, at: number): number {
  let i = 0;
  while (i + 1 < t.starts.length && t.starts[i + 1]! <= at) i++;
  return t.ts[i]!;
}

/**
 * The stored Backlog content of an Issue, set against the Task's own record: each child with the stored pull requests
 * that name it, and when the record first and last named it (`tool.call` summaries and message text only). `current` is the
 * open child named last. No GitHub is asked: `issue` and `children` are what is stored.
 */
export function backlogOf(issue: { issue: Pick<BacklogIssueData, "number" | "body" | "labels">; fetchedAt: number | null }, children: Array<Pick<OverviewChild, "number" | "title" | "closed" | "pulls">>, events: EventEnvelope[], criterionChars = CAPS.criterionChars): OverviewBacklog {
  const seen = new Map<number, { first: number; last: number }>();
  const want = new Set(children.map((c) => c.number));
  if (want.size > 0) {
    for (const t of namingTexts(events)) {
      for (const m of t.text.matchAll(NAMED)) {
        const n = Number(m[1] ?? m[2]);
        if (!want.has(n)) continue;
        const first = tsAt(t, m.index), last = tsAt(t, m.index + m[0].length - 1);
        const at = seen.get(n);
        if (at) { at.first = Math.min(at.first, first); at.last = Math.max(at.last, last); }
        else seen.set(n, { first, last });
      }
    }
  }
  const open = children.filter((c) => !c.closed && seen.has(c.number)).sort((a, b) => seen.get(b.number)!.last - seen.get(a.number)!.last);
  const labels = issue.issue.labels;
  const kind = labels.includes("type:pbi") ? "pbi" : labels.includes("type:request") ? "request" : "task";
  return {
    number: issue.issue.number,
    kind,
    aim: aimOf(withoutMarker(issue.issue.body), kind),
    criteria: criteria(issue.issue.body).map(({ n, checked, text }) => ({ n, checked, text: text.length > criterionChars ? `${text.slice(0, criterionChars)}…` : text })),
    children: children.map((c) => ({ ...c, firstAt: seen.get(c.number)?.first ?? null, lastAt: seen.get(c.number)?.last ?? null, current: open[0]?.number === c.number })),
    fetchedAt: issue.fetchedAt,
  };
}

/**
 * The stored Backlog of the Issue a Task runs or is about (`issueOfTask`), read without GitHub. null = the Task names no
 * Issue, or none is stored for it (not imported, or a workspace with no Backlog): `overviewOf` says the value is missing
 * only for a stage Task.
 */
export function storedBacklogOf(db: Db, task: Task, events: EventEnvelope[]): OverviewBacklog | null {
  const number = issueOfTask({ title: task.title, stageIssue: task.stage?.issue ?? null });
  if (number === null) return null;
  const ws = task.workspaceId ? db.getWorkspace(task.workspaceId) : null;
  const source = ws ? db.getWorkspaceBacklogSource(ws.id) : null;
  // not `readStoredIssue`: it builds the comments, sync state and Project fields of the whole repository, which this does not show
  const rec = source ? issueRecord(db, source, number) : null;
  const value = rec && ((shown(rec) ?? rec.local ?? rec.remote) as BacklogIssueData | null);
  if (!ws || !source || !rec || !value) return null;
  const issue = { issue: value, fetchedAt: rec.fetchedAt };
  const heads = storedIssueHeads(db, ws);
  const pullsOf = childPulls(db, source);
  // the same children as the PBI's page: the records as shown, as `readStoredIssue` reads them; a child not stored is left out
  const waiting = waitingChildrenOf(shownRecords(db, source, "issue")).get(value.number) ?? [];
  const children = childNumbersOf(value.subIssues, waiting).flatMap((n) => {
    const head = heads.get(n);
    return head ? [{ number: n, title: head.title, closed: head.state === "CLOSED", pulls: pullsOf(n) }] : [];
  });
  return backlogOf(issue, children, events);
}

/**
 * A Task's situation from its whole record: pure, nothing is stored. A turn ends at `session.end`; `notable` holds the
 * stops, refused approvals, errors, the person's words after the first turn and runs of 3 or more failed tools, in the
 * order they came. The lists keep the newest lines when they are over `caps`; the counts are of the whole record.
 * `backlog` is what `storedBacklogOf` gave for this Task; `reason` is why its process was chosen (its provenance).
 */
export function overviewOf(task: Task, events: EventEnvelope[], backlog: OverviewBacklog | null, limits: Partial<OverviewCaps> = {}, unread: { at: number; why: string } | null = null, reason: string | null = null): TaskOverview {
  const caps = { ...CAPS, ...limits };
  const notable: OverviewNotable[] = [];
  // `stops`: the turn's stops still open, by id, with their line (the newest last)
  const turns: Array<OverviewTurn & { stops: Map<string, string>; reply: string }> = [];
  const asks = new Map<string, string>();
  // the newest record of each stop id and whether it is open: the daemon reuses an id per Task, so a stop counts again once it was closed
  const stopLast = new Map<string, { open: boolean; answerRef: string | null }>();
  let stops = 0;
  let open = null as (typeof turns)[number] | null;
  let firstRequest = "";
  let tools = 0, failures = 0, denials = 0, waited = 0, run = 0, runFrom = null as EventEnvelope | null;
  let lastTool = null as { name: string; summary: string; ts: number } | null;
  let said = null as { text: string; ts: number; id: string | undefined } | null;
  let endedAt = 0;
  const note = (e: EventEnvelope, kind: OverviewNotable["kind"], text: string) => notable.push({ ts: e.ts, seq: e.seq, kind, text: head(text, caps.lineChars) });
  const closeRun = (ongoing: boolean) => {
    if (run >= 3 && runFrom) notable.push({ ts: runFrom.ts, seq: runFrom.seq, kind: "tool-failures", text: `ツールの失敗が ${run} 回続いた${ongoing ? "（今も続いている）" : ""}` });
    run = 0; runFrom = null;
  };
  const begin = (e: EventEnvelope) => {
    if (open) return open;
    if (turns.length > 0) waited += e.ts - endedAt;
    open = { n: turns.length + 1, startedAt: e.ts, endedAt: null, tools: 0, request: "", result: "", endedBy: null, stops: new Map(), reply: "" };
    turns.push(open);
    return open;
  };
  for (const e of events) {
    const ev = e.ev;
    switch (ev.t) {
      case "session.start": case "permission.ask": begin(e); if (ev.t === "permission.ask") asks.set(ev.id, `${ev.tool}: ${ev.detail}`); break;
      case "message.delta":
        if (ev.role === "user") {
          const turn = begin(e);
          if (firstRequest === "") firstRequest = head(ev.text, 300);
          if (turn.request === "") turn.request = head(ev.text, caps.lineChars);
          // every adapter records the person's message as one delta; none for the daemon's own resume message
          if (turn.n >= 2 && !isAutomaticUserText(ev.text)) note(e, "user", `利用者の発言: ${ev.text}`);
        } else {
          const turn = begin(e);
          said = said && ev.messageId !== undefined && said.id === ev.messageId ? { ...said, text: said.text + ev.text, ts: e.ts } : { text: ev.text, ts: e.ts, id: ev.messageId };
          turn.reply = said.text;
        }
        break;
      case "tool.call": begin(e).tools++; tools++; lastTool = { name: ev.name, summary: head(ev.summary, caps.lineChars), ts: e.ts }; break;
      case "tool.result":
        if (ev.ok) closeRun(false);
        else { failures++; if (run++ === 0) runFrom = e; }
        break;
      case "stop.record": {
        // Read as `outcomeFromStops` does: a stop is closed by `resolved` or by an answer, one this record brought (its ref
        // differs from the record before) or not older than the record (an answer carried over to a stop reported again is
        // older and brought by none). An open record after a closed one is a new stop.
        const { id, state, answer } = ev.stop;
        const prev = stopLast.get(id);
        const brought = prev !== undefined && answer !== null && answer.ref !== prev.answerRef;
        const closed = state === "resolved" || (answer !== null && (brought || answer.at >= ev.stop.at));
        stopLast.set(id, { open: !closed, answerRef: answer?.ref ?? null });
        if (closed) {
          // closed while the turn still runs (a retry that went through): that turn does not end by it
          open?.stops.delete(id);
          break;
        }
        if (prev?.open) break;
        stops++;
        const why = `止まり: ${ev.stop.reason}${ev.stop.evidence ? ` — ${ev.stop.evidence}` : ""}`;
        note(e, "stop", why);
        // a stop recorded after the turn ended (a full disk, a usage limit) belongs to that turn
        const turn = open ?? turns.at(-1);
        if (turn) { turn.stops.delete(id); turn.stops.set(id, head(why, caps.lineChars)); }
        break;
      }
      case "permission.resolved": if (ev.decision === "deny") { denials++; note(e, "denied", `承認を拒否（${ev.by}）: ${asks.get(ev.id) ?? ev.id}`); } break;
      case "classifier.decision": if (ev.verdict === "block") { denials++; note(e, "denied", `自動承認が拒否: ${ev.tool}${ev.category ? `（${ev.category}）` : ""}`); } break;
      case "error": note(e, "error", `エラー: ${ev.message}`); break;
      case "session.end": {
        const turn = open ?? begin(e);
        closeRun(false);
        turn.endedAt = e.ts;
        turn.result = head(ev.summary || turn.reply, caps.lineChars);
        turn.endedBy = ev.status;
        open = null; endedAt = e.ts;
        break;
      }
      default: break;
    }
  }
  closeRun(isWorkingStatus(task.status));
  for (const t of turns) {
    const why = [...t.stops.values()].at(-1);
    if (why !== undefined) { t.endedBy = "stop"; t.result = why; }
  }
  notable.sort((a, b) => a.seq - b.seq);
  const first = events[0]?.ts ?? 0;
  const last = events.at(-1);
  return fit({
    what: { firstRequest, kind: kindOf(task, backlog, reason), runner: task.runner, model: task.model, backlog, backlogMissing: task.stage !== null && backlog === null },
    now: isWorkingStatus(task.status) ? { turn: turns.at(-1)?.n ?? 0, lastTool, lastSaid: said ? { text: head(said.text, caps.lineChars), ts: said.ts } : null } : null,
    counts: { turns: turns.length, tools, toolFailures: failures, elapsedMs: last ? last.ts - first : 0, waitedMs: waited, stops, denials },
    notable: notable.slice(-caps.notable),
    turns: turns.slice(-caps.turns).map(({ stops: _s, reply: _r, ...t }) => t),
    lastSeq: last?.seq ?? 0,
    summary: null,
    sinceSummary: tools,
    chains: [],
    holding: null,
    jobs: [],
    // the last turn only: the next message of the person starts a turn that begins after it
    stopUnread: unread && turns.length > 0 && unread.at >= turns.at(-1)!.startedAt ? unread : null,
  }, caps.bytes);
}

/** A Task of no stage has a Backlog only by the number at the head of its title. */
function kindOf(task: Task, backlog: OverviewBacklog | null, reason: string | null): OverviewKind | null {
  if (task.stage) return { kind: "stage", issue: task.stage.issue, action: task.stage.action };
  if (backlog) return { kind: "about", issue: backlog.number };
  return reason === "conductor start" ? { kind: "plain" } : null;
}

/** Drops the oldest lines of the longer list until the answer is within `bytes` (the lines are capped in characters, not bytes). */
function fit(o: TaskOverview, bytes: number): TaskOverview {
  let size = Buffer.byteLength(JSON.stringify(o));
  while (size > bytes && (o.turns.length > 0 || o.notable.length > 0)) {
    const list: unknown[] = o.turns.length >= o.notable.length ? o.turns : o.notable;
    size -= Buffer.byteLength(JSON.stringify(list.shift())) + 1;
  }
  return o;
}
