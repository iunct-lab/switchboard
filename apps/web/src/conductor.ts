import { countsAsUnread, IN_FLIGHT, isRecommendedChoice, myTurnAsks, type AgentEvent, type Ask, type AskAnswer, type ConductOp, type ConductorRead, type EventEnvelope, type Task, type Workspace } from "@switchboard/protocol";
import { answerButtons, carriesGrant, choiceParts, issueOpenLink, needsItems, type NeedsItem } from "./asks.ts";
import { lang, t } from "./i18n.ts";
import { home } from "./i18n/home.ts";
import type { IssueRef } from "./issueLink.ts";
import { jstClock, jstStamp } from "./time.ts";
import { foldTranscript, itemText, transcriptMarkdown, type Item } from "./transcript.ts";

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
/**
 * A refused press's next proposal, as the screen holds it: `done` = a press of it succeeded. `todo`: what the person can do
 * when there is no next proposal. Its key is the event number of the result.
 */
export type ResultRow = { kind: "result"; key: string; at: number; ok: boolean; text: string; workspaceId?: string; taskId?: string; askId?: string; shows?: ShownAsk[]; next?: { op: ConductOp; done: boolean }; todo?: string };
/** A question drawn under a result, with the choice the conductor read from the person's words. */
export type ShownAsk = NonNullable<Extract<AgentEvent, { t: "conduct.result" }>["shows"]>[number];
/** The end of a Task the conductor started or told (`conduct.return`). `text` is another Task's words: shown, never read. */
export type ReturnRow = { kind: "return"; key: string; at: number } & Pick<Extract<AgentEvent, { t: "conduct.return" }>, "taskId" | "title" | "workspaceId" | "status" | "asks" | "text" | "cut">;
export type Report = Extract<AgentEvent, { t: "conduct.report" }>;
/** Reports with nothing said between them, the first to end first (one look records those of several workspaces one workspace after another); `looks` = how many of them hold something for the person to look at. */
export type ReportsRow = { kind: "reports"; key: string; at: number; reports: Report[]; looks: number };
/** Where the conversation is parted (`conduct.cut`): a new session took over, or the person started a new topic. */
export type CutRow = { kind: "cut"; key: string; at: number } & Pick<Extract<AgentEvent, { t: "conduct.cut" }>, "by" | "exchanges">;
/** The line 「ここから未読」; `n` = how many of what arrived lies below it unread. A mark of the screen, not of the conversation. */
export type UnreadRow = { kind: "unread"; key: string; n: number };
/** An operation a patrol could not offer, what holds it, what the person does, and the person's questions that answer it. */
export type PatrolBlocked = { op: ConductOp; why: string; todo: string; askIds: string[] };
/**
 * What the conductor wrote at a patrol (`conduct.patrol`), each row its own. A proposal is named by `seq` and its place;
 * `done`: a press of it succeeded, by the record.
 */
export type PatrolRow = { kind: "patrol"; key: string; seq: number; at: number; morning: boolean; text: string; proposals: Array<{ op: ConductOp; done: boolean }>; blocked?: PatrolBlocked[] };
export type ConductorRow = Said | ResultRow | ReportsRow | ReturnRow | CutRow | PatrolRow | UnreadRow;
/** Where the unread line goes (`unreadFrom`), and the read position it was decided by. */
export type UnreadLine = { from: number; readSeq: number };

/**
 * The number of the event the unread line stands before, by the read position `readSeq`; null when nothing arrived after
 * it. It is the first that arrived; for the end of a reply, and for what came while one was written, the head of that
 * reply, so the line parts no reply.
 */
export function unreadFrom(events: EventEnvelope[], readSeq: number): number | null {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const at = sorted.findIndex((e) => e.seq > readSeq && countsAsUnread(e.ev));
  if (at < 0) return null;
  // the reply of the turn around it: looked for after the turn end before it
  let start = at;
  while (start > 0 && sorted[start - 1]!.ev.t !== "session.end") start--;
  const turn = sorted.slice(start, at);
  return (turn.find((e) => e.ev.t === "message.delta" && e.ev.role === "assistant") ?? sorted[at]!).seq;
}

/** How far the person has seen, with what arrived since it was told: `upTo` = the last event counted into `unread`. */
export type UnreadCount = ConductorRead & { upTo: number };

export const readCount = (read: ConductorRead): UnreadCount => ({ ...read, upTo: read.readSeq });

/**
 * The count after an event of any Task came: one more for what arrived in the conductor's conversation, once per number.
 * `conductorId` names the conductor's Task while the daemon had none to name; its own records (`conduct.*`) name it too.
 */
export function countArrived(held: UnreadCount, env: EventEnvelope, conductorId: string | null): UnreadCount {
  if (!countsAsUnread(env.ev)) return held;
  const taskId = held.taskId ?? (env.ev.t.startsWith("conduct.") ? env.taskId : conductorId);
  if (env.taskId !== taskId || env.seq <= held.upTo) return held;
  return { ...held, taskId, unread: held.unread + 1, upTo: env.seq };
}

/**
 * The conversation as the person reads it, oldest first: what they said, the replies (no fences), what the app carried out
 * for them (`conduct.result`), what it wrote at a patrol (`conduct.patrol`), where it is parted (`conduct.cut`), the PBIs that ended (`conduct.report`, those in a row as one), the ends of the Tasks it asked for (`conduct.return`, each its own row), and why something did not go (an error, a turn that did not end well, a reply held in the
 * queue). The runner's tool calls are left out. With `line`, the unread line is put before the rows from `line.from` on,
 * and no reports are put together across it. It is there also over nothing: a turn that showed nothing counts too.
 */
export function conductorRows(events: EventEnvelope[], line?: UnreadLine): ConductorRow[] {
  // over the whole log: a result may stand on the other side of the unread line from its proposal
  const carried = new Set(events.flatMap(({ ev }) => (ev.t === "conduct.result" && ev.ok && ev.proposal ? [`${ev.proposal.seq}:${ev.proposal.index}`] : [])));
  if (!line) return gatherShows(rowsOf(events, carried));
  const below = events.filter((e) => e.seq >= line.from);
  const n = below.filter((e) => e.seq > line.readSeq && countsAsUnread(e.ev)).length;
  return gatherShows([...rowsOf(events.filter((e) => e.seq < line.from), carried), { kind: "unread", key: "unread", n }, ...rowsOf(below, carried)]);
}

/**
 * The questions of results that stand in a row are drawn together under the last of them, so one press confirms them
 * all; a question named again further down is drawn there alone.
 */
function gatherShows(rows: ConductorRow[]): ConductorRow[] {
  const out = [...rows];
  const below = new Set<string>();
  for (let end = out.length - 1; end >= 0; end--) {
    if (out[end]!.kind !== "result") continue;
    let start = end;
    while (start > 0 && out[start - 1]!.kind === "result") start--;
    const held = new Map<string, ShownAsk>();
    for (let i = start; i <= end; i++) {
      const { shows, ...row } = out[i] as ResultRow;
      for (const s of shows ?? []) if (!below.has(s.askId)) held.set(s.askId, { ...held.get(s.askId), ...s });
      out[i] = row;
    }
    if (held.size) out[end] = { ...(out[end] as ResultRow), shows: [...held.values()] };
    for (const id of held.keys()) below.add(id);
    end = start;
  }
  return out;
}

export type PickOption = { choice: string; head: string; sub: string | null; recommended: boolean; answer: AskAnswer };

/**
 * Words that speak of a merge or of a PR. The daemon reads a permission from a choice's own words, not only from its
 * ` — 許可: `, so any of them keeps the question on its own card, where the PR and its head are shown: wider than what
 * is a permission, never narrower.
 */
const OF_A_MERGE = /マージ|merge|PR\s*#?\s*\d|変更\s*L\s*\d/i;

/**
 * The choices of a question that one press may confirm along with others; null = it is answered on its own card. Such a
 * one permits nothing, is no tool approval, change of settings or merge gate's (the ids as the daemon writes them), and
 * takes a choice or the confirmation of its recommendation.
 */
export function pickOptions(a: Ask): PickOption[] | null {
  if (a.kind !== "decision" && a.kind !== "check" && a.kind !== "stop") return null;
  if (a.id.startsWith("gate:") || a.id.startsWith("config:") || carriesGrant(a) || a.answers.includes("questions")) return null;
  // its own card says what an answer does not take away
  if (a.blockers.length || a.grantHeads.length || [...a.choices, a.recommendation?.choice ?? ""].some((c) => OF_A_MERGE.test(c))) return null;
  const kept = a.choices.find((c) => isRecommendedChoice(c, a.recommendation)) ?? a.recommendation?.choice;
  const options = answerButtons(a).flatMap(({ answer }): PickOption[] => {
    // of the confirmations only the one of a recommendation is a choice of its own; 確認した of anything else is not
    const choice = answer.kind === "choice" ? answer.choice : answer.kind === "confirm" && answer.ok && a.proceeding ? kept : undefined;
    if (choice === undefined) return [];
    const { head, impact } = choiceParts(choice);
    return [{ choice, head, sub: impact, recommended: isRecommendedChoice(choice, a.recommendation), answer }];
  });
  return options.length ? options : null;
}

/** A shown question as the screen draws it now. `done`: answered or closed; `later`: open, and not the person's to answer now. */
export type ShownState =
  | { state: "pick"; ask: Ask; item: NeedsItem; options: PickOption[]; said: string | null }
  | { state: "card"; ask: Ask; item: NeedsItem }
  | { state: "later"; ask: Ask }
  | { state: "done"; ask: Ask | null };

export function shownState(s: ShownAsk, asks: Ask[]): ShownState {
  const ask = asks.find((a) => a.id === s.askId);
  if (!ask || (ask.state !== "open" && ask.state !== "held")) return { state: "done", ask: ask ?? null };
  const item = needsItems([ask])[0];
  if (!item) return { state: "later", ask };
  const options = pickOptions(ask);
  return options ? { state: "pick", ask, item, options, said: options.some((o) => o.choice === s.choice) ? s.choice! : null } : { state: "card", ask, item };
}

function rowsOf(events: EventEnvelope[], carried: ReadonlySet<string>): ConductorRow[] {
  const rows: ConductorRow[] = [];
  let part: EventEnvelope[] = [];
  let results: Array<ResultRow | ReportsRow | ReturnRow | CutRow | PatrolRow> = [];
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
    const ours = ev.t === "conduct.result" || ev.t === "conduct.report" || ev.t === "conduct.return" || ev.t === "conduct.cut" || ev.t === "conduct.patrol";
    // what is recorded while a reply is being written goes below that reply: the reply is folded whole, or half a fence would show
    if (results.length && !replying(ev) && !ours) fold();
    if (!ours) {
      part.push(e);
      continue;
    }
    if (ev.t === "conduct.report") results.push({ kind: "reports", key: String(e.seq), at: e.ts, reports: [ev], looks: ev.look.length ? 1 : 0 });
    else if (ev.t === "conduct.cut") results.push({ kind: "cut", key: String(e.seq), at: e.ts, by: ev.by, exchanges: ev.exchanges });
    else if (ev.t === "conduct.patrol") results.push({ kind: "patrol", key: String(e.seq), seq: e.seq, at: e.ts, morning: ev.morning, text: ev.text, proposals: ev.proposals.map((op, i) => ({ op, done: carried.has(`${e.seq}:${i}`) })), ...(ev.blocked ? { blocked: ev.blocked } : {}) });
    else if (ev.t === "conduct.return") results.push({ kind: "return", key: String(e.seq), at: e.ts, taskId: ev.taskId, title: ev.title, ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}), status: ev.status, asks: ev.asks, text: ev.text, cut: ev.cut });
    else results.push({ kind: "result", key: String(e.seq), at: e.ts, ok: ev.ok, text: ev.text, ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}), ...(ev.taskId ? { taskId: ev.taskId } : {}), ...(ev.askId ? { askId: ev.askId } : {}), ...(ev.shows ? { shows: ev.shows } : {}), ...(ev.next ? { next: { op: ev.next, done: carried.has(`${e.seq}:0`) } } : {}), ...(ev.todo ? { todo: ev.todo } : {}) });
    if (!replying(part.at(-1)?.ev)) fold();
  }
  fold();
  return rows;
}

/** What a report calls each thing to look at, on its card and in its copy. */
export const REPORT_LOOK: Record<Report["look"][number]["kind"], typeof home.reportLookLeft> = {
  confirm: home.reportLookConfirm,
  "after-merge": home.reportLookAfterMerge,
  unchecked: home.reportLookUnchecked,
  left: home.reportLookLeft,
};

/** One report as words: what its card says, and the PBI's address. */
export function reportText(r: Report): string {
  const changed = r.changed.map((c) => `- ${c.title} ${[...c.pulls.map((n) => `PR #${n}`), ...c.changes.map((n) => t(home.reportChange, { n }))].join(" · ") || t(home.reportNoPull)}`);
  return [
    `${r.workspaceName} #${r.pbi.number} ${t(r.state === "closed" ? home.reportClosed : home.reportChecking, { at: jstClock(r.endedAt) })}`,
    `${t(home.reportChanged)}: ${r.pbi.title}`,
    ...(changed.length ? changed : [t(home.reportNoTasks)]),
    `${t(home.reportChecked)}: ${r.checked.total ? t(home.reportCriteria, { total: r.checked.total, done: r.checked.done }) : t(home.reportNoRecord)}`,
    ...(r.hasResult ? [] : [t(home.reportNoResult)]),
    ...r.checked.items.map((c) => `${c.ok ? "✓" : "–"} ${c.text}`),
    `${t(home.reportLook)}: ${r.look.length ? "" : t(home.reportNone)}`.trimEnd(),
    ...r.look.map((l) => `- ${t(REPORT_LOOK[l.kind])}: ${l.text}`),
    `PBI #${r.pbi.number}: ${r.pbi.url}`,
    ...r.artifacts.flatMap((a) => (a.url === null ? [] : [`${t(home.reportArtifact, { title: a.title })} ${a.url}`])),
  ].join("\n");
}

/** The head of a result's card: how the Task ended. */
export function returnHead(row: Pick<ReturnRow, "status" | "asks">) {
  return row.status === "error" ? home.conductorReturnError : row.status === "aborted" ? home.conductorReturnAborted : row.asks ? home.conductorReturnAsks : home.conductorReturnOk;
}

/** The line drawn where the conversation is parted. */
export function cutLine(row: CutRow): string {
  return t(row.by === "app" ? home.conductorCutApp : home.conductorCutPerson, { at: jstClock(row.at), n: row.exchanges });
}

/** The places a proposal may name, as the screen holds them. */
export type Places = { workspaces: Array<Pick<Workspace, "id" | "name">>; tasks: Array<Pick<Task, "id" | "title">> };

/** Where a proposal goes, as its card says it. A place the screen does not know is said to be unknown, with its id. */
export function proposalTarget(op: ConductOp, places: Places): string {
  if (op.op === "answer") return op.ask;
  if (op.op === "notify" || op.op === "show") return "";
  if (op.op === "send") return places.tasks.find((x) => x.id === op.taskId)?.title ?? t(home.patrolUnknownTask, { id: op.taskId });
  const name = places.workspaces.find((w) => w.id === op.workspaceId)?.name ?? t(home.patrolUnknownWorkspace, { id: op.workspaceId });
  return "issue" in op && op.issue !== undefined ? `${name} #${op.issue}` : name;
}

/** The place as a copy names it: the list the screen holds has no archived Task, so one not in it is named by its id alone. */
const copiedTarget = (op: ConductOp, places: Places): string => (op.op === "send" && !places.tasks.some((x) => x.id === op.taskId) ? op.taskId : proposalTarget(op, places));

const STAGE_DO = { advance: home.patrolDoAdvance, check: home.patrolDoCheck, close: home.patrolDoClose };
const STAGE_BUTTON = { advance: home.patrolRunAdvance, check: home.patrolRunCheck, close: home.patrolRunClose };

/**
 * What a proposal's card says of its operation: the kind, what the text is, and the button's name, which is the operation
 * itself. No button for what a patrol does not propose.
 */
export function proposalSays(op: ConductOp): { kind: string; label: string; button: string | null } {
  switch (op.op) {
    case "stage":
      return { kind: t(home.patrolKindStage, { do: t(STAGE_DO[op.do]) }), label: t(home.patrolTextStage), button: t(STAGE_BUTTON[op.do]) };
    case "request":
      return { kind: t(home.patrolKindRequest), label: t(home.patrolTextRequest), button: t(home.patrolRunRequest) };
    case "start":
      return { kind: t(home.patrolKindStart), label: t(home.patrolTextStart), button: t(home.patrolRunStart) };
    case "send":
      return { kind: t(home.patrolKindSend), label: t(home.patrolTextSend), button: t(home.patrolRunSend) };
    // a patrol proposes neither
    case "show":
    case "answer":
      return { kind: t(home.patrolKindAnswer), label: t(home.patrolTextAnswer), button: null };
    case "notify":
      return { kind: t(home.patrolKindNotify), label: t(home.patrolTextNotify), button: null };
  }
}

/** The words a proposal carries, whole. */
export const proposalText = (op: ConductOp): string => ("choice" in op ? op.choice : "text" in op ? (op.text ?? "") : "");

/** A proposal's text over this is shown cut: decided by the text alone, so no width shows less than it says. */
const SHOWN_CHARS = 300;
const SHOWN_LINES = 8;

/** The head of a proposal's text that is too long to show before it is opened; null when it is shown whole. */
export function proposalHead(text: string): string | null {
  const chars = [...text];
  const lines = text.split("\n");
  if (chars.length <= SHOWN_CHARS && lines.length <= SHOWN_LINES) return null;
  return `${[...lines.slice(0, SHOWN_LINES - 2).join("\n")].slice(0, SHOWN_CHARS - 100).join("")}…`;
}

/** The head of a patrol's row. */
export const patrolHead = (row: Pick<PatrolRow, "morning">) => (row.morning ? home.patrolMorning : home.patrolName);

/** One row as the words its copy holds: what the screen says of it. A message, a note and an end read as in a Task's copy. */
export function rowText(row: ConductorRow, places: Places = { workspaces: [], tasks: [] }): string {
  switch (row.kind) {
    case "user":
    case "assistant":
      return itemText(row);
    case "note":
    case "end":
      return transcriptMarkdown([row], t(home.conductorName));
    case "result":
      return [`${row.ok ? "✓" : "✕"} ${row.text}`, ...(row.next || row.todo ? [`${t(home.conductorNextLabel)}: ${row.todo ?? t(row.next?.done ? home.conductorNextRan : home.conductorNextBelow)}`] : [])].join("\n");
    case "reports":
      return row.reports.map(reportText).join("\n\n");
    case "return":
      return [t(returnHead(row)), row.title, row.text || t(home.conductorReturnEmpty), ...(row.cut ? [t(home.conductorReturnCut)] : [])].join("\n");
    case "cut":
      return cutLine(row);
    case "patrol":
      return [
        t(patrolHead(row)),
        row.text,
        ...row.proposals.map((x) => [`${t(home.patrolProposal, { kind: proposalSays(x.op).kind })}`, copiedTarget(x.op, places), proposalText(x.op), ...(x.done ? [t(home.patrolRan)] : [])].filter(Boolean).join("\n")),
        ...(row.blocked ?? []).map((b) => [t(home.patrolBlockedHead, { to: copiedTarget(b.op, places) }), `${t(home.patrolBlockedWhy)}: ${b.why}`, `${t(home.patrolBlockedTodo)}: ${b.todo}`].join("\n")),
      ].join("\n\n");
    case "unread":
      return t(home.conductorUnread, { n: row.n });
  }
}

/** The whole conversation: what was said under a heading per message, as in a Task's copy; every other row as its own words. */
export function conversationMarkdown(rows: ConductorRow[], places?: Places): string {
  return rows.filter((r) => r.kind !== "unread").map((r) => (r.kind === "user" || r.kind === "assistant" ? transcriptMarkdown([r], t(home.conductorName)) : rowText(r, places))).join("\n\n");
}

/** Whether the person has started a new topic and written nothing since: there is nothing more to part. */
export function partedByPerson(events: EventEnvelope[]): boolean {
  const last = events.filter(({ ev }) => ev.t === "conduct.cut" || (ev.t === "message.delta" && ev.role === "user")).sort((a, b) => a.seq - b.seq).at(-1)?.ev;
  return last?.t === "conduct.cut" && last.by === "person";
}

const WEEKDAY = new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "en-US", { timeZone: "Asia/Tokyo", weekday: "short" });

/** Since when the conversation goes on, as its head says it: the date with its weekday, and the time. */
export function spanStart(at: number): string {
  const [day, time] = jstStamp(at).split(" ");
  return t(home.conductorSpanSince, { day: day!, weekday: WEEKDAY.format(at), time: time! });
}

/**
 * The words in the box after 「これについて続きを頼む」: the Task's id and title ahead of what is being written, so the person
 * goes on and sends. Unchanged when the id is already there. Nothing is sent here.
 */
export function followUpText(row: Pick<ReturnRow, "taskId" | "title">, draft: string): string {
  if (draft.includes(row.taskId)) return draft;
  return t(home.conductorFollowUpText, { id: row.taskId, title: row.title }) + draft;
}

/** Where a result leads: the Task (a refused operation names one only when it exists), the question's Issue, else the 判断待ち screen for a question with neither. */
export function resultLinks(row: ResultRow, asks: Ask[] | null): { taskId: string | null; issue: IssueRef | null; asksScreen: boolean } {
  const ask = row.askId ? asks?.find((a) => a.id === row.askId) : undefined;
  const issue = ask ? issueOpenLink(ask) : null;
  const taskId = row.taskId ?? null;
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
