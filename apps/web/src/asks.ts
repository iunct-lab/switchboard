import type { Ask, AskAnswer, AskBatch, PendingApproval, PolicyInput, PolicyScope, StopSummary, Task, WaitKind } from "@switchboard/protocol";
import { choiceKey, isRecommendedChoice, isWorkingStatus } from "@switchboard/protocol";
import type { IssueRef } from "./issueLink.ts";
import { jstClock, jstDay } from "./time.ts";
import { t } from "./i18n.ts";
import { panels as pm } from "./i18n/panels.ts";
import { task as m } from "./i18n/task.ts";
import { common } from "./i18n/common.ts";
import { tierOfRow } from "./askTier.ts";
import { home } from "./i18n/home.ts";

/** 判断待ち: what each kind of question is called on screen. */
export const KIND_LABEL: Record<Ask["kind"], string> = {
  approval: t(m.kindApproval),
  decision: t(m.kindDecision),
  check: t(m.kindCheck),
  confirmation: t(m.kindConfirmation),
  stop: t(m.kindStop),
  wait: t(m.kindWait),
  notice: t(m.kindNotice),
};

// open is 未回答: 保留 is the person's hold
export const STATE_LABEL: Record<Ask["state"], string> = { open: t(m.stateOpen), held: t(m.stateHeld), answered: t(m.stateAnswered), resolved: t(m.stateResolved) };

/** The state a card's badge shows: a wait answered from its card (待ち続ける / 止める) reads answered until the list is read again. */
export function cardState(x: Ask, waitAnswer: "stop" | "keep" | undefined): Ask["state"] {
  return waitAnswer ? "answered" : x.state;
}

type GroupKey = "person" | "proceeding" | "waiting" | "auto" | "done";
const GROUPS: Array<{ key: GroupKey; label: string }> = [
  { key: "person", label: t(m.groupPerson) },
  { key: "proceeding", label: t(m.groupProceeding) },
  { key: "waiting", label: t(common.laneWaits) },
  { key: "auto", label: t(common.laneActive) },
  { key: "done", label: t(m.groupDone) },
];

// a held one is still the person's to answer; one the work went on from with its recommendation is looked at later, in a group of its own,
// unless a PBI's 実装 waits for its confirmation (core marks it `needs: "person"`): that one is the person's to answer now;
// one that cannot be answered now (`deferred`) and one that waits on a PR, an Issue or a job by itself (`isWaitAsk`) are 待機中,
// not among what the person is asked; the other ones that go on by themselves (a usage limit's resume, a retry) are 実行中
const groupKeyOf = (a: Ask): GroupKey =>
  (a.state === "open" || a.state === "held") && a.deferred ? "waiting" : a.state === "open" ? (a.proceeding && a.needs !== "person" ? "proceeding" : a.needs === "auto" && isWaitAsk(a) ? "waiting" : a.needs) : a.state === "held" ? "person" : "done";

/**
 * A question about a wait on something else — a PBI's wait on a PR or an Issue, a `depends` stop — rather than a run that
 * goes on by itself (a usage limit, a retry): it is 待機中, as a Task stopped on the same wait is. A stop question's reason
 * starts with its stop reason (core's `stopAsk`).
 */
export const isWaitAsk = (a: Pick<Ask, "kind" | "reason">): boolean => a.kind === "wait" || (a.kind === "stop" && (a.reason ?? "").startsWith("depends:"));

/** How many of the done ones are questions whose PBI closed with the recommendation standing (推奨で確定した). */
export const settledCount = (asks: Ask[]): number => asks.filter((a) => a.proceeding && a.state === "resolved").length;

/** How many of the questions going on by their recommendation 「全部推奨のままで確定」 confirms: the open ones with a recommendation to confirm. */
export const confirmable = (asks: Ask[]): number => asks.filter((a) => a.proceeding && a.state === "open" && a.recommendation !== null).length;

/** The screen's groups, in order and without the empty ones: open ones by who has to act, then the done ones (answered and resolved, whoever). */
export function groupAsks(asks: Ask[]): Array<{ key: GroupKey; label: string; asks: Ask[] }> {
  return GROUPS.map((g) => ({ ...g, asks: asks.filter((a) => groupKeyOf(a) === g.key) })).filter((g) => g.asks.length > 0);
}

/** The heading of the questions whose Workspace is not known. */
export const UNKNOWN_WORKSPACE = t(m.unknownWorkspace);

/** The Workspace a question is filtered by: its id, "" when not known. */
export const workspaceKey = (a: Pick<Ask, "workspace">) => a.workspace?.id ?? "";

/**
 * The questions of a group under one heading per Workspace: the most questions first, then by name, the unknown
 * one last; each keeps the order it was given.
 */
export function workspaceSections(asks: Ask[]): Array<{ key: string; name: string; asks: Ask[] }> {
  const by = new Map<string, { key: string; name: string; asks: Ask[] }>();
  for (const a of asks) {
    const key = workspaceKey(a);
    const s = by.get(key) ?? { key, name: a.workspace?.name ?? UNKNOWN_WORKSPACE, asks: [] };
    s.asks.push(a);
    by.set(key, s);
  }
  return [...by.values()].sort((x, y) => Number(x.key === "") - Number(y.key === "") || y.asks.length - x.asks.length || x.name.localeCompare(y.name));
}

/**
 * The filter's buttons: every Workspace of the questions, in the headings' order, with how many are the person's to
 * answer — `needsCount` of each Workspace's questions.
 */
export const workspaceChips = (asks: Ask[]) => workspaceSections(asks).map((s) => ({ key: s.key, name: s.name, count: needsCount(s.asks) }));

/**
 * One line of 要対応 (Home's list and the 判断待ち heading's count): a tool approval, a wait past its limit that is answered
 * here (each a card of its own), or a row — the person's questions that wait on the same PBI (else the same Task).
 */
export type NeedsItem = { key: string; kind: "approval" | "wait" | "row"; asks: Ask[]; row: AskRow | null };

/** The person's to answer, in the order given (each item at its first question): approvals and waits past their limit one by one, the rest as `askRows` make them. */
export function needsItems(asks: Ask[]): NeedsItem[] {
  const mine = asks.filter((a) => groupKeyOf(a) === "person");
  // a wait past its limit that is answered here is a card of its own under its kind's heading, not part of a row
  const waits = new Set(waitGroups(mine).flatMap((g) => g.asks));
  const rows = new Map(askRows(mine.filter((a) => a.kind !== "approval" && !waits.has(a))).map((r) => [r.key, r]));
  const items: NeedsItem[] = [];
  for (const a of mine) {
    if (a.kind === "approval") items.push({ key: a.id, kind: "approval", asks: [a], row: null });
    else if (waits.has(a)) items.push({ key: a.id, kind: "wait", asks: [a], row: null });
    else {
      const r = rows.get(rowKey(a));
      if (r) items.push({ key: r.key, kind: "row", asks: r.asks, row: r });
      rows.delete(rowKey(a));
    }
  }
  return items;
}

/**
 * What of the Tasks moves Home's read of the questions: each Task's status, its judged outcome and 確認済み. Not `updatedAt`
 * (it moves on every event), and not `statusAt` alone: a judgement and 確認済み change which Tasks need the person without it.
 * A running Task is left out: it has no question of its own (a tool approval is `approvals`' key), so one that starts adds no read,
 * and one that stops or resumes moves the key by entering or leaving it.
 */
export const asksReadKey = (tasks: Array<{ id: string; status?: string; statusAt: number; outcome?: string | null; reviewedAt?: number | null }>): string =>
  tasks.filter((x) => x.status !== "running").map((x) => `${x.id}:${x.statusAt}:${x.outcome ?? ""}:${x.reviewedAt ?? ""}`).sort().join(" ");

/**
 * Whether going from one screen to another reads the questions again. An answer given on the approvals screen sends no event
 * the app sees, so the screen's arrival and its leaving read; Home reads on arriving. Opening a Task from Home does not: what
 * changed since came as events, which read on their own. Nothing is read for the first screen (the launch read is its own).
 */
export const asksReadOnView = (from: string, to: string): boolean => from !== "" && to !== "" && from !== to && (from === "approvals" || to === "approvals" || to === "home");

/** How many lines the person has to answer: Home's heading and the 判断待ち heading count with this one function. */
export const needsCount = (asks: Ask[]): number => needsItems(asks).length;

/** The live tool approvals the list does not have yet (it is loading, failed, or older): still answered with one tap, and counted besides the list's. */
export const unlistedApprovals = (asks: Ask[], live: PendingApproval[]): PendingApproval[] => live.filter((a) => !asks.some((x) => x.id === `approval:${a.taskId}:${a.id}`));

/** The count of 要対応 (Home's heading and the rail's line): the questions' and the approvals' not among them, else the Tasks' own `fallback` when they could not be read. */
export const needsTotal = (asks: Ask[] | null, approvals: PendingApproval[], fallback: number): number => (asks ? needsCount(asks) + unlistedApprovals(asks, approvals).length : fallback);

/** A question that sends a grant: a stop's own, a choice's ` — 許可: `, or the same in the description of a question tool's option. */
export const carriesGrant = (a: Pick<Ask, "grant" | "grants" | "choices" | "questions">): boolean =>
  a.grant !== null || a.grants.some((g) => g !== null) || a.choices.some((c) => grantOf(c) !== null) || a.questions.some((q) => q.options.some((o) => grantOf(o.description ?? "") !== null));

/** A line that is never folded away: a tool approval, or one with a grant in it (`carriesGrant`). */
export const alwaysShown = (i: NeedsItem): boolean => i.asks.some((a) => a.kind === "approval" || carriesGrant(a));

/** The headings the waits past their limit are put under, in the screen's order: what each kind of wait is called. A kind not here has no heading (a running Task's wait is not answered here). */
export const WAIT_KIND_LABEL: Partial<Record<WaitKind, string>> = {
  depends: t(pm.waitKindDepends),
  job: t(pm.waitKindJob),
  date: t(pm.waitKindDate),
  resume: t(pm.waitKindResume),
  stop: t(pm.waitKindStop),
};

// the two choices of a wait past its limit, as the daemon writes them: found by their value in the question's own `choices`
// (never by position), and that value is what is sent back — the buttons' wording is the dictionary's
const WAIT_CHOICE = { stop: "止める", keep: "待ち続ける" } as const;

/**
 * The answers of a wait past its limit — the question's own choices, sent as they are; `keep` is null when the wait has
 * only 止める (it is retrying: there is nothing to keep waiting for). null = it is not answered here (not open, a running
 * Task's wait with no `choice`, or no 止める among the choices). The one place that tells which choice stops and which
 * keeps waiting.
 */
export function waitChoices(a: Pick<Ask, "kind" | "state" | "answers" | "choices" | "wait">): { stop: string; keep: string | null } | null {
  if (a.kind !== "wait" || !a.wait || a.state !== "open" || !a.answers.includes("choice")) return null;
  const stop = a.choices.find((c) => c === WAIT_CHOICE.stop);
  const keep = a.choices.find((c) => c === WAIT_CHOICE.keep);
  return stop !== undefined ? { stop, keep: keep ?? null } : null;
}

/** The waits past their limit that are answered here, under one heading per kind of wait in WAIT_KIND_LABEL's order; a kind with none has no heading, and each keeps the order it was given. */
export function waitGroups(asks: Ask[]): Array<{ kind: WaitKind; label: string; asks: Ask[] }> {
  return (Object.keys(WAIT_KIND_LABEL) as WaitKind[])
    .map((kind) => ({ kind, label: WAIT_KIND_LABEL[kind]!, asks: asks.filter((a) => a.wait?.kind === kind && waitChoices(a) !== null) }))
    .filter((g) => g.asks.length > 0);
}

/** One line of the 判断待ち screen: the questions of one Workspace that wait on the same PBI (else the same Task). */
export interface AskRow {
  key: string;
  title: { text: string; link?: IssueRef };
  /** The first question, else the first stop's reason. */
  lead: string | null;
  kinds: Ask["kind"][];
  /** The frontmost tier of its questions still open (one just answered may come back with the tier it had); null = none of them is the person's to answer. */
  tier: Ask["tier"];
  unblocks: Ask["unblocks"];
  /** The PBIs that wait for the row's PBI to be done and that no answer of the row lets go on. */
  waiting: Ask["waiting"];
  asks: Ask[];
  /** One of its questions is open or held, whoever it waits on (the screen passes only the person's). */
  open: boolean;
}

/** The Task a question belongs to: the one it stopped (`task`), else the one whose record it is written from (`source.taskId`, a PBI's wait lists its last stage Task). */
export const askTaskId = (a: Pick<Ask, "source" | "task">): string | null => a.source.taskId ?? a.task?.id ?? null;

/**
 * Where a row of 待機中 leads to: the Task of its first question that has one, else its PBI's page in the app, else nowhere.
 * Every place that lists these rows (the rail, Home, 判断待ち) decides the press with this, so they open the same thing.
 */
export function waitRowTarget(r: Pick<AskRow, "asks">): { taskId: string } | { issue: { workspaceId: string; number: number; url: string } } | null {
  for (const a of r.asks) {
    const taskId = askTaskId(a);
    if (taskId) return { taskId };
  }
  // a notice is not about going to its PBI (its title has no link); a wait, a deferred confirmation, check or stop is
  const a = r.asks.find((x) => x.kind !== "notice" && x.pbi && x.workspace);
  return a ? { issue: { workspaceId: a.workspace!.id, number: a.pbi!.number, url: a.pbi!.url } } : null;
}

/** The PBI page a card of 判断待ち's 待機中 opens from its title: a wait with no Task (as `waitRowTarget` decides); null = the title keeps its link. */
export function waitCardPage(a: Ask): { workspaceId: string; number: number; url: string } | null {
  const to = isWaitAsk(a) ? waitRowTarget({ asks: [a] }) : null;
  return to && "issue" in to ? to.issue : null;
}

/** What a question is grouped under: its Workspace and PBI, else its Task; one without either (a notice) is alone. */
export const rowKey = (a: Ask): string => (a.pbi ? `${workspaceKey(a)}:pbi:${a.pbi.number}` : a.task ? `${workspaceKey(a)}:task:${a.task.id}` : `ask:${a.id}`);

/** The questions but the tool approvals (each stays a card) as rows, in the order of the topmost question of each. */
export function askRows(asks: Ask[]): AskRow[] {
  const by = new Map<string, Ask[]>();
  for (const a of asks) if (a.kind !== "approval") by.set(rowKey(a), [...(by.get(rowKey(a)) ?? []), a]);
  return [...by].map(([key, list]) => {
    const parts = list.map(askCardParts);
    const lead = parts.find((p) => p.question)?.question ?? list.find((a) => (a.kind === "stop" || a.kind === "wait") && a.reason)?.reason ?? null;
    const unblocks = new Map<number, Ask["unblocks"][number]>();
    for (const u of list.flatMap((a) => a.unblocks)) if (!unblocks.has(u.number)) unblocks.set(u.number, u);
    const waiting = new Map<number, Ask["waiting"][number]>();
    for (const u of list.flatMap((a) => a.waiting)) if (!unblocks.has(u.number) && !waiting.has(u.number)) waiting.set(u.number, u);
    return {
      key,
      title: parts[0]!.title ?? { text: parts[0]!.question ?? KIND_LABEL[list[0]!.kind] },
      lead,
      kinds: [...new Set(list.map((a) => a.kind))],
      tier: tierOfRow(list.filter((a) => a.state === "open" || a.state === "held")),
      unblocks: [...unblocks.values()],
      waiting: [...waiting.values()],
      asks: list,
      open: list.some((a) => a.state === "open" || a.state === "held"),
    };
  });
}

/**
 * A question answered here: its id and row, and the decisions the list already had answered in that row then. A decision is
 * named anew once answered (the time of the answer, and the PBI's number where it was asked on a Task's Issue), so it is
 * matched by its row instead of its id.
 */
export interface AnsweredHere { id: string; kind: Ask["kind"]; key: string; before: Set<string>; /** The tier it was answered in: its row, once nothing is left to answer, stays under that heading (`tierSections`). */ tier?: Ask["tier"] }
export const answeredHere = (list: Ask[], x: Ask): AnsweredHere => ({
  id: x.id,
  kind: x.kind,
  key: rowKey(x),
  tier: x.tier,
  before: new Set(list.filter((y) => y.kind === "decision" && y.state === "answered" && rowKey(y) === rowKey(x)).map((y) => y.id)),
});

/** A question the list has answered that was answered here (the same id, or the row's decision answered since): it stays in its row; one answered elsewhere goes where the list has it. */
export const answeredInRow = (a: Ask, here: AnsweredHere[]) =>
  a.kind !== "approval" && a.state === "answered" && here.some((h) => h.id === a.id || (h.kind === "decision" && a.kind === "decision" && h.key === rowKey(a) && !h.before.has(a.id)));

/** What a fact the daemon did not record reads as; the 判断待ち screen greys it out. */
export const UNKNOWN = t(m.unknown);

/** The facts of one question card, in the PBI's order; a value the records do not have says 不明. Choices and conditions only when there are some. */
export function askFacts(a: Ask): Array<{ label: string; value: string; link?: IssueRef }> {
  const r = a.recommendation;
  // a daemon's notice has no PBI, Task or choice: what it is about, why, what to do, and what put it there
  if (a.kind === "notice")
    return [
      { label: t(m.kindNotice), value: a.question ?? UNKNOWN },
      ...(a.reason ? [{ label: t(m.factContent), value: a.reason }] : []),
      ...(a.next ? [{ label: t(m.factTodo), value: a.next }] : []),
      { label: t(m.factSource), value: a.source.label },
    ];
  return [
    { label: t(m.factRepo), value: a.workspace?.name ?? UNKNOWN },
    a.pbi ? { label: "PBI", value: `#${a.pbi.number} ${a.pbi.title}`, link: { workspaceId: a.workspace?.id ?? null, number: a.pbi.number, url: a.pbi.url } } : { label: "PBI", value: UNKNOWN },
    { label: "Task", value: a.task ? (a.task.title ?? a.task.id) : UNKNOWN },
    { label: t(m.factReason), value: a.reason ?? UNKNOWN },
    { label: t(m.factQuestion), value: a.question ?? UNKNOWN },
    ...(a.choices.length ? [{ label: t(m.factChoices), value: a.choices.join("\n") }] : []),
    // a question tool's options carry their own ` (Recommended)`: the card shows it there, not as a fact; nor is one whose
    // reason the card says under the recommended button
    ...(a.kind === "check" || shownWhy(a) !== null ? [] : [{ label: t(m.factRecommendation), value: r ? (r.why ? `${r.choice} — ${r.why}` : r.choice) : UNKNOWN }]),
    { label: t(m.factAfter), value: a.next ?? UNKNOWN },
    ...(a.conditions.length ? [{ label: t(m.factConditions), value: a.conditions.map((c) => `${c.key}: ${c.value}${c.met ? t(m.conditionMet) : ""}`).join("\n") }] : []),
    a.source.url ? { label: t(m.factRecord), value: a.source.label, link: { workspaceId: a.workspace?.id ?? null, url: a.source.url } } : { label: t(m.factRecord), value: a.source.label },
  ];
}

/** One answer button of a card: what it sends, where it is written and what goes on after it. */
export interface AnswerButton {
  label: string;
  answer: AskAnswer;
  /** The answer as written / sent. */
  send: string;
  /** The grant it sends: the stop's, or the choice's ` — 許可: `; shown on a line of its own. */
  grant: string | null;
  /** Where it goes: the Issue it is written on, or the Task it is sent to. */
  target: string;
  next: string;
  /** The button's second line: a choice's impact, or what a hold / deny / dismiss does; null = none. */
  sub: string | null;
  primary: boolean;
}

/** The recommendation's reason as said under the buttons: only where one of them takes the recommendation, else null. */
export function shownWhy(a: Ask): string | null {
  const why = a.recommendation?.why;
  if (!why) return null;
  return answerButtons(a).some((b) => (b.answer.kind === "choice" ? isRecommendedChoice(b.answer.choice, a.recommendation) : b.answer.kind === "confirm" && a.proceeding)) ? why : null;
}

/** Where an answer goes: the Issue it is written on (a decision, a confirmation), else the Task it is sent to. */
export const answerTarget = (a: Pick<Ask, "kind" | "issue" | "task">) =>
  a.kind === "decision" || a.kind === "confirmation" ? (a.issue ? `Issue #${a.issue.number}` : "Issue") : a.task ? t(m.taskTarget, { title: a.task.title ?? a.task.id }) : "Task";

/** A choice's grant: what follows ` — 許可: ` in its line; null = none. The daemon's parseAskBlock reads the same. */
export function grantOf(choice: string): string | null {
  const m = / — 許可[:：]\s*(.+)$/.exec(choice); // compared with the daemon's choice line
  return m ? m[1]!.trim() : null;
}

/** A choice's text before its grant: the grant goes on a line of its own. */
export const withoutGrant = (choice: string) => choice.replace(/ — 許可[:：]\s*.+$/, ""); // compared with the daemon's choice line

/** A choice split into what the button says (`head`), its ` — 影響: ` (`impact`) and its ` — 許可: ` (`grant`). */
export function choiceParts(choice: string): { head: string; impact: string | null; grant: string | null } {
  const grant = grantOf(choice);
  const rest = withoutGrant(choice);
  const hit = / — 影響[:：]/.exec(rest); // compared with the daemon's choice line
  if (!hit) return { head: rest.trim(), impact: null, grant };
  const impact = rest.slice(hit.index + 3).trim();
  return { head: rest.slice(0, hit.index).trim(), impact: impact || null, grant };
}

/** Whether a question's answer is written on an Issue: a decision's or a confirmation's. */
const answersOnIssue = (a: Pick<Ask, "kind">) => a.kind === "decision" || a.kind === "confirmation";

/** The one line of a question that says where its answer goes and what goes on after it: the same target its buttons send to. */
export function answerRoute(a: Ask): string {
  const next = a.next ?? UNKNOWN;
  if (!answersOnIssue(a)) return t(m.answerRouteTask, { target: answerTarget(a), next });
  return t(m.answerRouteIssue, { target: a.issue ? `Issue #${a.issue.number}` : "Issue", next });
}

/**
 * The buttons of a question, from what it takes (`answers`), its choices and its recommendation: a stop's grant
 * (この操作だけ許可して続ける), an approval's 承認して続行 / 拒否, one per choice (its head, the recommended one first with （推奨）; a wait past its limit: 待ち続ける / 止める), 確認した, a notice's 誤検知として閉じる, and 保留. None when it takes
 * no answer; free text (and a confirmation's 違う) is the card's text box.
 */
export function answerButtons(a: Ask): AnswerButton[] {
  const takes = new Set(a.answers);
  const target = answerTarget(a);
  const next = a.next ?? t(m.unknown);
  const out: AnswerButton[] = [];
  if (takes.has("grant") && a.grant) out.push({ label: t(m.btnGrant), answer: { kind: "grant", grant: a.grant }, send: a.grant, grant: a.grant, target, next, sub: null, primary: true });
  if (takes.has("allow")) {
    // `send` (here and below) is sent to the daemon as the answer: it stays Japanese in either language
    // ui-strings: value "ツール" — part of the answer sent to the daemon
    const tool = a.reason?.split(": ").at(-1) ?? "ツール";
    out.push({ label: t(m.btnAllow), answer: { kind: "allow" }, send: `${tool} を許可`, grant: null, target, next, sub: null, primary: true });
  }
  if (takes.has("deny")) out.push({ label: t(m.deny), answer: { kind: "deny" }, send: "拒否" /* sent to the daemon */, grant: null, target, next: t(m.denyNext), sub: t(m.denyNext), primary: false });
  // one the work went on from: 「<推奨> のまま」 confirms it, 「<ほか> にする」 overturns it (and a Task redoes that part)
  if (a.proceeding) {
    // the recommended choice by its own line when the question lists it (`A: 置き換える`), else as the recommendation names it
    const kept = a.choices.find((x) => isRecommendedChoice(x, a.recommendation));
    if (takes.has("confirm") && a.recommendation) out.push({ label: t(m.btnKeep, { choice: kept ? choiceParts(kept).head : choiceKey(a.recommendation.choice) }), answer: { kind: "confirm", ok: true }, send: `推奨のまま ${choiceKey(a.recommendation.choice)}` /* sent to the daemon */, grant: null, target, next: t(a.needs === "person" ? m.keepNextHeld : m.keepNext), sub: kept ? choiceParts(kept).impact : null, primary: true });
    for (const c of takes.has("choice") ? a.choices.filter((x) => !isRecommendedChoice(x, a.recommendation)) : []) {
      const { head, impact } = choiceParts(c);
      out.push({ label: t(m.btnSwitch, { choice: head }), answer: { kind: "choice", choice: c }, send: c, grant: grantOf(c), target, next: t(m.switchNext), sub: impact, primary: false });
    }
    return out;
  }
  // a wait past its limit: 待ち続ける (when it has one) then 止める, neither the recommended one; what is sent is the question's own choice
  const wait = waitChoices(a);
  if (wait) {
    if (wait.keep !== null) out.push({ label: t(pm.waitKeep), answer: { kind: "choice", choice: wait.keep }, send: wait.keep, grant: null, target, next, sub: null, primary: false });
    out.push({ label: t(pm.waitStop), answer: { kind: "choice", choice: wait.stop }, send: wait.stop, grant: null, target, next, sub: null, primary: false });
  } else if (takes.has("choice")) {
    const rec = a.recommendation ? choiceKey(a.recommendation.choice) : null;
    const choices = [...a.choices].sort((x, y) => Number(choiceKey(y) === rec) - Number(choiceKey(x) === rec));
    for (const c of choices) {
      const recommended = choiceKey(c) === rec;
      const { head, impact } = choiceParts(c);
      out.push({ label: recommended ? head + t(m.recommendedSuffix) : head, answer: { kind: "choice", choice: c }, send: c, grant: grantOf(c), target, next, sub: impact, primary: recommended && !takes.has("grant") });
    }
  }
  if (takes.has("confirm")) out.push({ label: t(m.btnConfirm), answer: { kind: "confirm", ok: true }, send: `受け入れ条件「${a.question ?? ""}」を確認しました` /* sent to the daemon */, grant: null, target, next, sub: null, primary: true });
  if (takes.has("dismiss")) out.push({ label: t(m.btnDismiss), answer: { kind: "dismiss" }, send: "誤検知として閉じる" /* sent to the daemon */, grant: null, target, next: t(m.dismissNext), sub: t(m.dismissNext), primary: false });
  if (takes.has("hold")) {
    // a confirmation is put off in the app's setting (nothing is written on its Issue), and taken back the same way; a decision's hold is written on its Issue
    if (a.kind === "confirmation") {
      const back = a.deferred === "later";
      // ui-strings: value "要対応に戻す" "あとで" — part of the answer sent to the daemon
      const sent = back ? "要対応に戻す" : "あとで";
      out.push({ label: t(back ? m.btnLaterBack : m.btnLater), answer: back ? { kind: "hold", release: true } : { kind: "hold" }, send: sent, grant: null, target, next: t(back ? m.laterBackNext : m.laterNext), sub: t(back ? m.laterBackNext : m.laterNext), primary: false });
    } else out.push({ label: t(m.btnHold), answer: { kind: "hold" }, send: "## 保留 を書く。判断待ちのまま" /* sent to the daemon */, grant: null, target, next: t(m.holdNext), sub: t(m.holdNext), primary: false });
  }
  return out;
}

/** The one line of a question that cannot be answered now (`deferred`): why it waits. */
export function deferredLine(a: Pick<Ask, "deferred" | "blockers" | "conditions">): string {
  if (a.deferred === "later") return t(m.deferredLater);
  if (a.deferred === "due") return t(m.deferredDue, { when: a.conditions.find((c) => c.key === "after")?.value ?? UNKNOWN });
  return blockerLines(a)[0] ?? t(m.deferredBlocked);
}

/** The second line of a 待機中 question row: why it waits (`deferredLine`), else the head of its question. The rail says it with this; Home's folded list draws the same two parts (`deferredLine`, `askHead`) in their own places. */
export function deferredRowLine(a: Ask): string {
  return a.deferred ? deferredLine(a) : askHead(a);
}

/** The first lines of a question (its reason when it has no question text). */
export const askHead = (a: Ask): string => questionHead(askCardParts(a).question ?? a.reason ?? "").head;

/** The rows of the questions that cannot be answered now (`deferred`): Home draws them under 待機中. */
export const deferredRows = (asks: Ask[]): AskRow[] => askRows(asks.filter((a) => (a.state === "open" || a.state === "held") && !!a.deferred && a.kind !== "approval"));

/**
 * The question rows 待機中 lists besides its Tasks: the ones that cannot be answered now (`deferredRows`) and the open waits
 * that go on by themselves (`isWaitAsk`, needs auto) — leaving out the stop of a Task the screen lists by itself (`taskIds`,
 * `listedTaskIds`): that Task's row says it, under 待機中 while it waits and under 要対応 once its wait is past its limit.
 */
export function waitingAskRows(asks: Ask[], taskIds: ReadonlySet<string>): AskRow[] {
  const ownWait = (a: Ask) => a.state === "open" && a.needs === "auto" && !a.proceeding && isWaitAsk(a) && !taskIds.has(askTaskId(a) ?? "");
  return askRows(asks.filter((a) => a.kind !== "approval" && (((a.state === "open" || a.state === "held") && !!a.deferred) || ownWait(a))));
}

/**
 * Whether a Task's person's question has a choice, a question tool's option or a grant to press: then a one-press reply is
 * not offered beside it. The Task's questions are those on its id and, when the caller knows the Issue a stage Task works
 * on (`stage`), those of that Issue in the same Workspace: a stage Task's question written as its Issue's ## 判断待ち is
 * listed on the Issue, with no Task on it The match is the one `dedupeAsks` folds by (the question's Issue and its PBI), so a child Task's ## 判断待ち counts for its PBI's stage Task: the stage Task's own question may have been folded into it, and hiding a one-press reply loses nothing (the box takes any reply). `asks` is the whole list, not a screen's part of it (a wait past its limit has
 * choices too). A Task row of the Task list does not carry its stage, so there only the Task's id is read.
 */
export const hasChoices = (asks: Ask[], taskId: string, stage: { workspaceId: string | null; issue: number } | null = null): boolean =>
  asks.some(
    (a) =>
      (a.task?.id === taskId || a.source.taskId === taskId || (stage !== null && (a.workspace?.id ?? null) === stage.workspaceId && [a.pbi?.number, a.issue?.number, a.task?.stageIssue].includes(stage.issue))) &&
      (a.state === "open" || a.state === "held") &&
      a.needs === "person" &&
      (a.answers.includes("choice") || a.answers.includes("grant") || a.questions.some((q) => q.options.length > 0)),
  );

/** The questions of one Task its screen answers: its open operational checks and stops a person answers. */
export const taskAsks = (list: Ask[], taskId: string) => list.filter((a) => a.task?.id === taskId && (a.kind === "check" || a.kind === "stop") && a.state === "open" && a.needs === "person" && !isReplyAsk(a));

/** The confirmations the person answered "違う" that wait to be fixed (answered, with `rejected`): the rows of 要対応's folded section, never of its open questions. */
export const fixWaitRows = (asks: Ask[]): AskRow[] => askRows(asks.filter((a) => a.kind === "confirmation" && a.state === "answered" && Boolean(a.rejected)));

/** What the fixing does now, one line for the card: the Task is running, or why it waits / did not start; null = nothing recorded yet. */
export function fixWaitLine(a: Pick<Ask, "state" | "resume">): string | null {
  if (!a.resume) return null;
  if (a.resume.state === "running") return t(home.fixWaitRunning);
  return resumeLabel(a)?.text ?? null;
}

/**
 * Whether a Task's screen reads the open questions for it: the 「いま」 tab (`always`: drawn only for a 要対応 or 待機中
 * Task, whose approvals and waits past their limit are not told by the stored outcome or a stop) always does; the
 * conversation only while the Task can have one (stopped 要対応, or a stop a person decides).
 */
export const readsTaskAsks = (task: Pick<Task, "outcome" | "status">, stops: Pick<StopSummary, "next">[], always: boolean): boolean =>
  always || (task.outcome === "needs_action" && (task.status === "waiting" || !isWorkingStatus(task.status)) && task.status !== "idle") || stops.some((s) => s.next === "decide");

/** The source label of a question read from the Task's last reply (core's `REPLY_SOURCE_LABEL`). */
// ui-strings: value "最後の返答から" — compared with the source label the daemon gives
const LAST_REPLY_SOURCE = "最後の返答から";

/**
 * The questions the 「いま」 tab of a Task answers: its open approvals, checks, stops and waits past their limit that a person answers (`taskAsks` and the approvals the conversation draws as its own cards). A reply-waiting line (`isReplyAsk`) is one of them when its question was read from the Task's last reply; any other holds the judge's reason or only 返事待ち in `question`, which is nothing to answer, and the Task's box takes the reply.
 */
export const nowAsks = (list: Ask[], taskId: string) => list.filter((a) => a.task?.id === taskId && (a.kind === "approval" || a.kind === "check" || a.kind === "stop" || a.kind === "wait") && a.state === "open" && a.needs === "person" && (!isReplyAsk(a) || a.source.label === LAST_REPLY_SOURCE));

/** The line made for a Task that needs the person and has no question of its own (`reply:<taskId>@<statusAt>`): the Task's screen has the box for it. */
export const isReplyAsk = (a: Pick<Ask, "id">): boolean => a.id.startsWith("reply:");

/** How the work goes on after the answer, as the card's badge; null while nothing is answered. */
export function resumeLabel(a: Pick<Ask, "state" | "resume">): { text: string; tone: "ok" | "wait" | "bad" } | null {
  const r = a.resume;
  if (!r) return a.state === "answered" ? { text: t(m.stateAnswered), tone: "ok" } : null;
  if (r.state === "running") return { text: t(m.running), tone: "ok" };
  if (r.state === "queued") return { text: r.reason ? t(m.resumeQueuedWhy, { reason: r.reason }) : t(m.resumeQueued), tone: "wait" };
  if (r.state === "failed") return { text: r.reason ? t(m.resumeFailedWhy, { reason: r.reason }) : t(m.resumeFailed), tone: "bad" };
  return { text: t(m.stateAnswered), tone: "ok" };
}

/** An answer that was taken while the Task did not go on (a refused send): why, for a screen that draws no resume state on the row; null = it went on or nothing resumes. */
export const notResumed = (r: { ask: Pick<Ask, "state" | "resume"> | null }): string | null => (r.ask?.resume?.state === "failed" ? resumeLabel(r.ask)!.text : null);

/** An answer that was taken while the work waits to resume: a line that says so and why, for where the answered row was; null for any other state. */
export const waitsToResume = (r: { ask: Pick<Ask, "state" | "resume"> | null }): string | null => (r.ask?.resume?.state === "queued" ? t(pm.answerWaits, { why: resumeLabel(r.ask)!.text }) : null);

/** The Issues an Ask unblocks, each with its link — null when the Issue has no url (a workspace without GitHub sync). */
export const unblockLinks = (unblocks: Ask["unblocks"], workspaceId: string | null): Array<IssueRef & { number: number; title: string }> => unblocks.map((u) => ({ workspaceId, number: u.number, title: u.title, url: u.url }));

/** Where "open the Issue" goes: the Issue the Ask has (a decision's or a confirmation's PBI, a stage Task's Issue) in the Ask's workspace unless it routes nowhere, else null (no link to show). */
export const issueOpenLink = (x: Pick<Ask, "route" | "issue" | "workspace">): IssueRef | null => (x.route !== "none" && x.issue ? { workspaceId: x.workspace?.id ?? null, number: x.issue.number, url: x.issue.url } : null);

/** How many other PBIs wait on the question; null = none. */
export const unblocksLine = (a: Pick<Ask, "unblocks">) => (a.unblocks.length ? t(m.unblocks, { count: a.unblocks.length }) : null);

/** How many other PBIs wait for the question's PBI to be done when no answer here lets them go on; null = none, or `unblocksLine` says it. */
export const waitingLine = (a: Pick<Ask, "unblocks" | "waiting">) => (a.unblocks.length === 0 && a.waiting.length ? t(m.waitingForPbi, { count: a.waiting.length }) : null);

/** The one badge about the PBIs behind a question: what an answer lets go on, else what waits for its PBI. */
export const waitersLine = (a: Pick<Ask, "unblocks" | "waiting">) => unblocksLine(a) ?? waitingLine(a);

/** What an answer does not take away, one line each, shown above the buttons. */
// a runner's refusal already says it
export const blockerLines = (a: Pick<Ask, "blockers">) => a.blockers.map((b) => (b.kind === "runner" ? b.detail : t(m.blocker, { detail: b.detail })));

/**
 * What a card answered on this screen shows: the question the answer returned (`changed` = a 409: what changed,
 * kept on the question now, under its id).
 */
export type Answered = { ask: Ask; changes?: string[]; changed?: boolean };

/**
 * The list has moved past the question answered here: a decision answered under another id (its id names the answer's
 * time); a Task's question, once the list has any other question of the same Task (the Task went on and stopped
 * again — open or answered, the card answered here gives way to it).
 */
const answeredIn = (x: Ask, list: Ask[]) =>
  list.some((y) =>
    y.id !== x.id && y.workspace?.id === x.workspace?.id &&
    (x.pbi ? y.kind === x.kind && y.state !== "open" && y.state !== "held" && y.pbi?.number === x.pbi.number : !!x.task && !y.pbi && y.task?.id === x.task.id),
  );

/**
 * What stays of the answers given here once a newer list comes: an answer the list has the question of gives way to
 * the list, one whose question left the list (a check whose Task went on) stays until the list has moved past it
 * (answeredIn: the decision answered under a new id, the Task's next question — dropped then, so a later list without
 * that question does not bring the card back); a 409's notice stays on its question until the list has that
 * question changed again (or no longer has it).
 */
export function pruneAnswered(answered: Map<string, Answered>, list: Ask[]): Map<string, Answered> {
  return new Map(
    [...answered].filter(([id, v]) => {
      const now = list.find((x) => x.id === id);
      return v.changed ? !!now && now.changedAt === v.ask.changedAt : !now && !answeredIn(v.ask, list);
    }),
  );
}

/**
 * The answers given here that the list no longer has, as their cards: not when the list has the decision answered under a
 * new id, nor once the list has another question of the same Task.
 */
export const keptAnswers = (answered: Map<string, Answered>, list: Ask[]) =>
  [...answered.entries()].filter(([id, v]) => !v.changed && !list.some((y) => y.id === id) && !answeredIn(v.ask, list)).map(([, v]) => v.ask);

/* ---------- answer policies ---------- */

const DAY_MS = 86_400_000;
const dayOf = jstDay;

/** The range a policy is saved under, as the card says it. */
export function scopeLabel(scope: PolicyScope, ask: Pick<Ask, "pbi" | "workspace" | "task">): string {
  if (scope === "once") return t(m.scopeOnce);
  if (scope === "pbi") return t(m.scopePbi, { ref: ask.pbi ? `#${ask.pbi.number}` : ask.task?.stageIssue ? `#${ask.task.stageIssue}` : t(m.unknown) });
  return t(m.scopeRepo, { name: ask.workspace?.name ?? t(m.unknown) });
}

/** `{a,b}` alternatives spelled out (`npm{,x}` → npm, npmx). */
function expandBraces(word: string): string[] {
  const m = /\{([^{}]*)\}/.exec(word);
  if (!m) return [word];
  return m[1]!.split(",").flatMap((alt) => expandBraces(word.slice(0, m.index) + alt + word.slice(m.index + m[0].length)));
}

/**
 * An exec target that fixes only the program and wildcards the rest (`bun *`, `cmd:git *`): the program names, else null.
 * A program written as a prefix wildcard with a `*` (`cmd:bun*`, `cmd:npm{,x}*`, `bun* *`) may stand alone with `cmd:` or be followed by wildcards only; its names keep the trailing wildcard.
 * A bare `bun*` (no `cmd:`, no space) is a path pattern to core's `globMatch` and never matches a command, so it is not broad.
 */
export function broadTarget(op: string, target: string): string[] | null {
  if (op !== "exec") return null;
  const trimmed = target.trim();
  const [program, ...rest] = trimmed.replace(/^cmd:/, "").split(/\s+/);
  if (!program || !rest.every((w) => /^[*?]+$/.test(w))) return null;
  const command = rest.length > 0 || trimmed.startsWith("cmd:");
  if (/^[^*?[\s]+[*?]+$/.test(program) && program.includes("*") && command) return expandBraces(program);
  if (/[*?[]/.test(program) || rest.length === 0) return null;
  return expandBraces(program);
}

/** The warning line for a broad target, or none. */
export const broadLines = (op: string, target: string): string[] => {
  const names = broadTarget(op, target);
  if (!names) return [];
  if (!/[*?]$/.test(names[0]!)) return [t(m.broad, { names: names.join(" / ") })];
  return [t(m.broadPrefix, { names: names.join(" / "), stems: names.map((n) => n.replace(/[*?]+$/, "")).join(" / ") })];
};

/** What the person confirms before a policy is saved: operation, target (and a broad target's warning), conditions, expiry and what is answered. */
export function policySummary(ask: Pick<Ask, "subject">, input: PolicyInput, answerText = t(m.allow), now = Date.now()): string[] {
  const left = input.expiresAt === null ? null : Math.max(0, Math.ceil((input.expiresAt - now) / DAY_MS));
  return [
    t(m.sumOp, { op: ask.subject?.op ?? t(m.unknown) }),
    t(m.sumTarget, { target: input.target }),
    ...broadLines(ask.subject?.op ?? "", input.target),
    t(m.sumWhen, { when: input.when.length ? input.when.map((w) => `${w.key}=${w.value}`).join(" ") : t(m.none) }),
    t(m.sumExpires, { expires: input.expiresAt === null ? t(m.none) : t(m.expiresLeft, { day: dayOf(input.expiresAt), left: left ?? 0 }) }),
    t(m.answerLine, { answer: answerText }),
  ];
}

/** The earlier answer that no longer applies, and why, and what differs (the card says it will ask again). */
export function previousLines(ask: Pick<Ask, "policy">): string[] {
  const p = ask.policy.previous;
  if (!p) return [];
  const said = p.answer.kind === "choice" ? p.answer.choice : p.answer.kind === "text" ? p.answer.text : p.answer.kind === "allow" ? t(m.allow) : p.answer.kind;
  return [t(m.prevAnswer, { said, day: dayOf(p.at), id: p.id }), t(m.prevWhy, { why: p.why }), ...p.changes];
}

/** The policy that answered this question, as one line. */
export const appliedLine = (ask: Pick<Ask, "policy">): string | null => (ask.policy.applied ? t(m.applied, { summary: ask.policy.applied.summary }) : null);

/** The "次回も使う" form of a card. */
export interface PolicyForm {
  scope: PolicyScope;
  target: string;
  when: Array<{ key: string; value: string; on: boolean }>;
  /** YYYY-MM-DD */
  expires: string;
  /** The person opened the form: 今回のみ is then kept as a one-time policy (its history), not just answered. */
  opened: boolean;
}

/** The form a card starts with (the server's defaults), or null when there is nothing to choose (once only, or none). */
export function initialPolicyForm(ask: Pick<Ask, "policy">): PolicyForm | null {
  const d = ask.policy.defaults;
  if (ask.policy.scopes.length < 2 || !d) return null;
  return { scope: "once", target: d.target, when: d.when.map((w) => ({ ...w, on: true })), expires: dayOf(d.expiresAt ?? Date.now() + 30 * DAY_MS), opened: false };
}

/** What goes with the answer: nothing until the form is opened; 今回のみ is a one-time policy (no expiry), else the policy to save (the day's end as its expiry). */
export function policyInput(form: PolicyForm | null): PolicyInput | undefined {
  if (!form || !form.opened) return undefined;
  if (form.scope === "once") return { scope: "once", target: form.target.trim(), when: [], expiresAt: null };
  return { scope: form.scope, target: form.target.trim(), when: form.when.filter((w) => w.on).map(({ key, value }) => ({ key, value })), expiresAt: Date.parse(`${form.expires}T23:59:59+09:00`) };
}

/* ---------- batches ---------- */

export const BATCH_LABEL: Record<AskBatch["kind"], string> = { sso: t(m.batchSso), deploy: t(m.batchDeploy), aws: t(m.batchAws) };

/** A batch's Task lines: the Task, its operation and when it stopped. */
export const batchLines = (b: Pick<AskBatch, "asks">, now = Date.now()) => b.asks.map((a) => ({ taskId: a.taskId, text: `${a.title} — ${a.op} — ${jstClock(a.at, now)}` }));

/**
 * The questions a batch shows: their own cards are left out of the list (answered on the batch's card), and so are the
 * open stop / check of the Task logging in for it (the card says it logs in).
 */
export function hiddenByBatches(asks: Ask[], batches: AskBatch[]): Ask[] {
  const ids = new Set(batches.flatMap((b) => b.asks.map((a) => a.askId)));
  const loggingIn = new Set(batches.flatMap((b) => (b.loggingIn ? [b.loggingIn.taskId] : [])));
  return asks.filter((a) => !ids.has(a.id) && !(a.task && loggingIn.has(a.task.id) && a.state === "open" && (a.kind === "stop" || a.kind === "check")));
}

/** The sources whose line is read under the question: a question taken out of a last reply, and the merge gate's record. */
// ui-strings: value "マージ判定の記録" — compared with the source label the daemon gives
const FROM_SOURCES = [LAST_REPLY_SOURCE, "マージ判定の記録"];

/**
 * A question card's parts in the order a phone reads them: what it is about (the PBI, else the Task, else
 * nothing), the question itself (above the answer buttons), the facts that are known, and the labels of the ones the
 * records do not have — one line 「不明: …」 instead of a row each (docs/design/asks.md still says they are 不明).
 * `confirm`: for a notice the person confirms (a change of a workspace's settings), what the confirmation is of — its
 * content and what confirming does — shown above the answer buttons and never among the folded facts: a safety
 * confirmation's substance is not behind a closed section while its button is in view (README, Design rules).
 */
export function askCardParts(a: Ask): { title: { text: string; link?: IssueRef } | null; question: string | null; from: string | null; confirm: Array<{ label: string; value: string }>; facts: Array<{ label: string; value: string; link?: IssueRef }>; unknown: string[] } {
  const all = askFacts(a);
  const questionLabel = a.kind === "notice" ? t(m.kindNotice) : t(m.factQuestion);
  const q = all.find((f) => f.label === questionLabel);
  const unfolded = a.kind === "notice" && a.answers.includes("confirm") ? [t(m.factTodo), t(m.factContent)] : [];
  const confirm = unfolded.flatMap((label) => all.filter((f) => f.label === label && f.value !== UNKNOWN));
  // a question taken out of a last reply, and the merge gate's: the source is read right under the question, so it is not a fact again
  const from = FROM_SOURCES.includes(a.source.label) ? t(m.askFrom, { label: a.source.label }) : null;
  const rest = all.filter((f) => f !== q && !confirm.includes(f) && !(from && f.label === t(m.factRecord)));
  const title = a.kind === "notice" ? null : a.pbi ? { text: `#${a.pbi.number} ${a.pbi.title}`, link: { workspaceId: a.workspace?.id ?? null, number: a.pbi.number, url: a.pbi.url } } : a.task ? { text: a.task.title ?? a.task.id } : null;
  return {
    title,
    question: q && q.value !== UNKNOWN ? q.value : null,
    from,
    confirm,
    facts: rest.filter((f) => f.value !== UNKNOWN),
    unknown: [...(q && q.value === UNKNOWN ? [q.label] : []), ...rest.filter((f) => f.value === UNKNOWN).map((f) => f.label)],
  };
}

/** How much of a long question a card shows before 全文: six lines, and about 300 characters (a short screenful of Japanese on a phone). */
export const QUESTION_HEAD = 300;

/** A question's first part and whether there is more: at most six lines, cut at a line end within QUESTION_HEAD characters when there is one; counted in characters, so an emoji is not split. */
export function questionHead(q: string): { head: string; more: boolean } {
  const lines = q.split("\n");
  let head = lines.slice(0, 6).join("\n");
  const chars = Array.from(head);
  if (chars.length > QUESTION_HEAD) {
    const within = chars.slice(0, QUESTION_HEAD).join("");
    const cut = within.lastIndexOf("\n");
    head = cut > within.length / 2 ? within.slice(0, cut) : within;
  }
  return head.length < q.length ? { head: head.trimEnd() + " …", more: true } : { head: q, more: false };
}

/** How much of a Task's last reply a stop's row shows before 全文: six lines, and 400 characters. */
export const REPLY_HEAD = 400;

/** A last reply's first part and whether there is more: at most six lines and REPLY_HEAD characters (counted in characters, so an emoji is not split). */
export function replyPreview(text: string): { head: string; more: boolean } {
  const head = Array.from(text.split("\n").slice(0, 6).join("\n")).slice(0, REPLY_HEAD).join("");
  // trailing blank lines are not more to read
  return head.length < text.trimEnd().length ? { head: head.trimEnd(), more: true } : { head: text, more: false };
}

/** The line that says a stop's reply reaches the Task (its title, else its id) and the Task goes on. */
export const replyTarget = (a: Pick<Ask, "task">): string => t(pm.replyTarget, { title: a.task?.title ?? a.task?.id ?? "Task" });

/** A stop the person answers in words, and a check with no question and no choice that takes words (a reply-waiting line): the reply is sent to its Task. */
export const takesReply = (a: Pick<Ask, "kind" | "answers" | "questions" | "choices">) => a.answers.includes("text") && (a.kind === "stop" || (a.kind === "check" && a.questions.length === 0 && a.choices.length === 0));

/** Whether an answer to this card goes to its Task, as the daemon routes it (`answerAsk`): a stop's, and a check's with no Issue. The others are written to the Issue. */
export const reachesTask = <T extends Pick<Ask, "kind" | "task" | "issue">>(a: T): a is T & { task: NonNullable<Ask["task"]> } => !!a.task && (a.kind === "stop" || (a.kind === "check" && !a.issue));

/** Whether words typed in this card's box reach its Task (also a box beside choices). */
export const repliesToTask = <T extends Pick<Ask, "kind" | "answers" | "task" | "issue">>(a: T): a is T & { task: NonNullable<Ask["task"]> } => a.answers.includes("text") && reachesTask(a);

/** The PRs of `heads` a permission sentence names (`PR #n`, a change's `変更 Ln`). */
// ui-strings: value "変更 L" — matched against the permission sentence
export const headsOfGrant = (heads: Ask["grantHeads"], grant: string): Ask["grantHeads"] => heads.filter((h) => new RegExp(`${h.repo.startsWith("local:") ? "変更 L" : "PR #"}${h.pr}(?!\\d)`).test(grant));

/** The PRs of `heads` none of the permission sentences shown names. */
export const headsBeside = (heads: Ask["grantHeads"], grants: Array<string | null | undefined>): Ask["grantHeads"] => heads.filter((h) => !grants.some((g) => g && headsOfGrant([h], g).length));

export const grantHeadLine = (h: Ask["grantHeads"][number]): string => {
  const head = h.head ? t(pm.grantHeadSha, { sha: h.head.slice(0, 9) }) : t(pm.grantHeadUnread);
  return h.repo.startsWith("local:") ? t(pm.grantHeadChange, { pr: h.pr, head }) : t(pm.grantHeadPr, { repo: h.repo, pr: h.pr, head });
};
