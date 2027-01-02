/**
 * What the conductor asked for, carried out by the app: answer a question, file a request, start a stage of a request or
 * PBI, start a Task, tell a Task, at work or finished, or keep how the person wants to be told. The conductor writes nothing itself, and its reply may hold what
 * other Tasks wrote, so nothing here is taken on its say: an operation goes from a turn the person's message from the
 * screen started, after that turn, or from the person's press on a proposal of a patrol. An answer goes only from a turn,
 * to a question open now that words may answer, and none ever grants a permission. A way of telling is kept from a turn
 * alone.
 */
import { randomUUID } from "node:crypto";
import { choiceKey, ConductOp, myTurnAsks, type AgentEvent, type Ask, type AskAnswer, type AskAnswerResult, type BacklogAction, type ConductFence, type ConductProposalRef, type NotifyWhen, type Workspace } from "@switchboard/protocol";
import { GATE_PREFIX } from "../asks-gate.ts";
import { isWithdrawnAsk, QUESTION_WITHDRAWN } from "../backlog-edit.ts";
import { ACTION_NAME, PROPOSAL_PRESSED } from "../backlog-prompt.ts";
import { storedIssueReader } from "../backlog-stored.ts";
import { hidesNudges, MAX_RULES, rulesOf } from "../conductor-rules.ts";
import type { Db } from "../db.ts";
import { isWorking } from "../task-status.ts";
import { takeWords, type Heard } from "./conductor.ts";
import { keepRules } from "./conductor-nudges.ts";
import { awaitReturn } from "./conductor-returns.ts";
import { actionOf, holdsGrant, otherStage, proposalRefusal, refusalOf, replacedSentence, whatStops } from "./conductor-proposals.ts";
import type { ServerContext } from "./context.ts";
import { isConfigAsk } from "./workspace-config.ts";

type Context = Pick<ServerContext, "db" | "cfg" | "tasks" | "currentAsks" | "submitAnswer" | "startRequestTask" | "createRouted" | "choiceOf" | "deviceAuths" | "judgeStop" | "requestStage" | "activeStageTask" | "broadcast" | "opts" | "storedBacklogReleased" | "backlogReads" | "DEVELOP_SELF_OFF" | "metaWorkspace" | "leaseRepository" | "leases" | "stageRefusal" | "workspaceRefusal" | "upstreamFor">;
type ResultEvent = Extract<AgentEvent, { t: "conduct.result" }>;
type Result = Omit<ResultEvent, "t" | "op" | "proposal">;
/** What an operation goes on: the person's messages of the turn that wrote it, or their press on a patrol's proposal. */
type From = { words: string[] } | { pressed: true };
type Answer = Extract<ConductOp, { op: "answer" }>;
type Show = NonNullable<Result["shows"]>[number];

/** The kinds of question words may answer. A tool approval, a wait and a notice are answered by their buttons. */
const BY_WORDS: ReadonlySet<Ask["kind"]> = new Set(["decision", "check", "stop", "confirmation"]);

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
/** A title or an answer as a result names it: its first words. */
const short = (s: string): string => {
  const chars = [...oneLine(s)];
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : chars.join("");
};
/** The person's messages as they wrote them, each line quoted: a quoted line is read for no grant anywhere. */
const quoteOf = (words: string[]): string => `利用者の発言（指揮の会話）:\n${words.flatMap((w) => (w.trim() ? w.split(/\r\n|\r|\n/) : ["（添付のみ）"])).map((l) => `> ${l}`).join("\n")}`;

/** What a Task is given after the conductor's text: whose it is. A pressed proposal holds no words of the person's. */
const saidBy = (from: From): string => ("words" in from ? quoteOf(from.words) : PROPOSAL_PRESSED);

const titleOf = (ask: Ask): string => (ask.pbi ? `#${ask.pbi.number} ${ask.pbi.title}` : (ask.task?.title ?? ask.source.label));

/** The choice of the question `said` names: its whole line, or its short head. None when it names none, or more than one. */
const choiceNamed = (ask: Ask, said: string): string | undefined => {
  const whole = ask.choices.filter((c) => c === said);
  const hits = whole.length ? whole : ask.choices.filter((c) => choiceKey(c) === said);
  return hits.length === 1 ? hits[0] : undefined;
};

/** A question put into the conversation; `choice` is shown as chosen only when it is one of now and permits nothing. */
const shown = (ask: Ask, choice: string | undefined): Show =>
  choice === undefined || holdsGrant(choice) || ask.grants[ask.choices.indexOf(choice)] ? { askId: ask.id } : { askId: ask.id, choice };

const subjectOf = (op: ConductOp): string =>
  op.op === "show" ? "問いの表示" : op.op === "answer" ? `問い ${oneLine(op.ask)} への回答` : op.op === "notify" ? "知らせ方の追加" : op.op === "send" ? `Task ${oneLine(op.taskId)} への連絡` : `workspace ${oneLine(op.workspaceId)} への${op.op === "request" ? "要望" : " Task の開始"}`;
const idsOf = (op: ConductOp): Pick<Result, "askId" | "taskId" | "workspaceId"> =>
  op.op === "answer" ? { askId: op.ask } : op.op === "send" || op.op === "notify" || op.op === "show" ? {} : { workspaceId: op.workspaceId };
/** A result of an operation not carried out. A `taskId` is a link to that Task, so it names one that exists. */
const refused = (op: ConductOp, why: string, taskId?: string): Result => ({
  ok: false,
  text: op.op === "stage" ? `#${op.issue} の工程は始めていません: ${why}` : `${subjectOf(op)}は実行していません: ${why}`,
  ...idsOf(op),
  ...(taskId ? { taskId } : {}),
});

async function answer(sc: Context, op: Answer, words: string[]): Promise<Result> {
  const no = (why: string) => refused(op, why);
  // before the refusals that send the person to a button: a question taken back has none
  if (isWithdrawnAsk(sc.db, op.ask)) return no(QUESTION_WITHDRAWN);
  // the id whole, as the state gave it: none is guessed from a part of it
  const ask = myTurnAsks((await sc.currentAsks()).asks).find((a) => a.id === op.ask);
  // the question's buttons come with the refusal, so the person has them where they are
  const buttons = (why: string): Result => ({ ...no(`${why}。画面のボタンで答えてください`), ...(ask ? { shows: [{ askId: ask.id }] } : {}) });
  if (op.ask.startsWith("batch:") || op.ask.startsWith("proceed-all:")) return buttons("まとまりへの回答です");
  if (isConfigAsk(op.ask)) return buttons("workspace の設定の変更です");
  if (!ask) return no("開いている利用者の番の問いに、この id はありません");
  if (ask.kind === "approval") return buttons("ツールの承認です");
  if (ask.id.startsWith(GATE_PREFIX)) return buttons("マージ判定の問いです");
  if (ask.grant !== null || ask.grants.some((g) => g !== null) || ask.choices.some(holdsGrant)) return buttons("許可文のある問いです");
  if (ask.blockers.some((b) => b.kind === "runner")) return buttons("ランナーが断った操作の問いです");
  if (!BY_WORDS.has(ask.kind)) return buttons("言葉では答えられない種類の問いです");
  if (words.some(holdsGrant)) return buttons("発言に許可の文があります");
  if ([("choice" in op ? op.choice : op.text) ?? ""].some(holdsGrant)) return buttons("答えの文に許可の文があります");

  const quote = quoteOf(words);
  const read = (text: string) => `指揮の読み取り: ${text}\n\n${quote}`;
  let given: AskAnswer;
  let said: string;
  if ("choice" in op) {
    const hit = choiceNamed(ask, op.choice);
    if (hit === undefined) return no("その選択肢は今の問いにありません");
    given = { kind: "choice", choice: hit, note: quote };
    said = hit;
  } else if ("confirm" in op) {
    if (!op.confirm && !op.text) return no("違うときは理由が要ります");
    given = { kind: "confirm", ok: op.confirm, text: op.text ? read(op.text) : quote };
    said = op.confirm ? "確認した" : `違う（${op.text}）`;
  } else {
    given = { kind: "text", text: read(op.text) };
    said = op.text;
  }
  if (!ask.answers.includes(given.kind)) return no("この問いは、その形の答えを受けません");

  // `words`: the answer is the person's (it came in on the screen) and no permission is read from it
  const r = await sc.submitAnswer(ask.id, given, undefined, null, null, false, "screen", true);
  if (r.status !== 200) return no((r.body as { error?: string }).error ?? `回答を記録できません（${r.status}）`);
  const done = r.body as AskAnswerResult;
  if (done.already) return no("すでに回答されています");
  const resume = done.ask?.resume;
  // a reply that did not reach the Task leaves the question as it was
  if (resume?.state === "failed" && done.ask?.state === ask.state) return no(resume.reason ?? "Task に届きませんでした");
  const after = resume?.state === "failed" ? `（続きは始まっていません: ${resume.reason}）` : resume?.state === "queued" ? `（続きは待ちです: ${resume.reason}）` : "";
  const taskId = resume?.taskId ?? ask.task?.id;
  return {
    ok: true,
    text: `回答しました: ${short(titleOf(ask))} → ${short(said)}${after}`,
    askId: ask.id,
    ...(taskId ? { taskId } : {}),
    ...(ask.workspace ? { workspaceId: ask.workspace.id } : {}),
  };
}

/** Names the questions the screen draws in the conversation. Nothing is answered and no permission is recorded. */
async function show(sc: Context, op: ConductOp & { op: "show" }): Promise<Result> {
  const mine = myTurnAsks((await sc.currentAsks()).asks);
  const shows = new Map<string, Show>();
  const misses: string[] = [];
  // a later item that names no choice leaves the one an earlier item gave
  const put = (s: Show) => shows.set(s.askId, { ...shows.get(s.askId), ...s });
  for (const item of op.items) {
    if ("ask" in item) {
      const ask = mine.find((a) => a.id === item.ask);
      if (!ask) {
        misses.push(`問い ${oneLine(item.ask)} は開いている利用者の番の問いにありません`);
        continue;
      }
      const choice = item.choice === undefined ? undefined : choiceNamed(ask, item.choice);
      if (item.choice !== undefined && choice === undefined) misses.push(`${short(titleOf(ask))} の選択肢「${short(item.choice)}」は今の問いに無いので、選ばずに出します`);
      put(shown(ask, choice));
    } else {
      const found = mine.filter((a) => a.workspace?.id === item.workspaceId && [a.issue?.number, a.pbi?.number, a.task?.stageIssue].includes(item.issue));
      if (!found.length) misses.push(`#${item.issue} に開いている利用者の番の問いはありません`);
      for (const ask of found) put({ askId: ask.id });
    }
  }
  if (!shows.size) return refused(op, misses.join("／"));
  return { ok: true, text: `問いを ${shows.size} 件出しました${misses.length ? `（${misses.join("／")}）` : ""}`, shows: [...shows.values()] };
}

/** The text a request is filed with: the conductor's, and whose words it stands on. */
const filedText = (op: ConductOp & { op: "request" }, from: From): string => `${op.text}\n\n${saidBy(from)}`;

async function request(sc: Context, op: ConductOp & { op: "request" }, ws: Workspace, from: From): Promise<Result> {
  const r = await sc.startRequestTask({ text: filedText(op, from), workspaceId: ws.id });
  if ("error" in r) return refused(op, r.error);
  if ("upstream" in r) return refused(op, `この構成では Switchboard への要望は上流に出します${r.upstream.url ? `: ${r.upstream.url}` : ""}`);
  sc.deviceAuths.arm(r.task.id);
  return { ok: true, text: `要望にしました（${ws.name}）: ${short(r.task.title)}`, workspaceId: ws.id, taskId: r.task.id };
}

async function stage(sc: Context, op: ConductOp & { op: "stage" }, ws: Workspace, from: From): Promise<Result> {
  const r = await sc.requestStage({ ws, number: op.issue, action: op.do, words: `指揮の読み取り: ${op.text}\n\n${saidBy(from)}` });
  // the Task at the Issue's stage, when one is: a refusal by the item's stage does not look for it
  if ("error" in r) return refused(op, r.error, r.taskId ?? sc.activeStageTask(ws.id, op.issue)?.id);
  sc.deviceAuths.arm(r.task.id);
  return { ok: true, text: `#${op.issue} の工程「${ACTION_NAME[r.action]}」を始めました（${ws.name}）: ${short(r.item.title)}`, workspaceId: ws.id, taskId: r.task.id };
}

function start(sc: Context, op: ConductOp & { op: "start" }, ws: Workspace, from: From): Result {
  const about = op.issue === undefined ? null : storedIssueReader(sc.db).issue(ws.id, op.issue);
  const { runner, model, effort } = sc.choiceOf("manual");
  // `#<number> ` at the head of a title is what ties a Task of no stage to its Issue
  const title = op.issue === undefined ? {} : { title: `#${op.issue} ${short(op.text)}` };
  const task = sc.createRouted({ runner, model: model || undefined, effort: effort || undefined, cwd: ws.path, workspaceId: ws.id, ...title, processReason: "conductor start", prompt: `${op.text}\n\n${"words" in from ? "（指揮が利用者の発言から起こした依頼です）\n" : ""}${saidBy(from)}` });
  sc.deviceAuths.arm(task.id);
  const what = about ? `${about.labels.includes("type:request") ? "要望" : about.labels.includes("type:pbi") ? "PBI" : "Issue"} #${op.issue} についての Task を始めました（工程ではない）` : "工程に当たらない Task を始めました";
  return { ok: true, text: `${what}（${ws.name}）: ${short(op.text)}`, workspaceId: ws.id, taskId: task.id };
}

async function send(sc: Context, op: ConductOp & { op: "send" }, from: From): Promise<Result> {
  // by its whole id, whether it is at work, finished or archived (carryOut has checked it is one)
  const to = sc.db.getTask(op.taskId)!;
  const finished = !isWorking(to, "display");
  // another Task's words to the runner: not the person's, and no answer to any of the Task's stops
  const pressed = "words" in from ? "" : `\n\n${PROPOSAL_PRESSED}`;
  const now = await sc.tasks.send(to.id, `（指揮からの連絡。利用者の言葉そのものではありません）\n\n${op.text}${pressed}`, { sender: "task", answers: () => false });
  const how = now.queuedAt !== null ? "（空きを待って始まります）" : finished ? "（会話の続きを始めました）" : "";
  return { ok: true, text: `Task に渡しました: ${short(to.title)}${how}`, taskId: to.id, ...(to.workspaceId ? { workspaceId: to.workspaceId } : {}) };
}

/** The same conditions written in another order are the same rule. */
const sameWhen = (when: NotifyWhen | null): string => JSON.stringify(when && [[...(when.kinds ?? [])].sort(), when.workspaceId, when.schedule, when.streak, when.only]);

function notify(sc: Context, op: ConductOp & { op: "notify" }): Result {
  const when = op.when && Object.keys(op.when).length ? op.when : null;
  const ws = when?.workspaceId === undefined ? null : sc.db.getWorkspace(when.workspaceId);
  if (when?.workspaceId !== undefined && !ws) return refused(op, "その workspace はありません");
  const rules = rulesOf(sc.db);
  const text = oneLine(op.text);
  const ids = ws ? { workspaceId: ws.id } : {};
  if (rules.some((r) => r.text === text && sameWhen(r.when) === sameWhen(when))) return { ok: true, text: `その知らせ方はもうあります: ${short(text)}`, ...ids };
  if (rules.length >= MAX_RULES) return refused(op, `知らせ方は ${MAX_RULES} 件までです。画面で要らないものを消してください`);
  const now = sc.opts.patrolNow?.() ?? Date.now();
  keepRules(sc, [...rules, { id: randomUUID(), text, when, at: now }], now);
  return { ok: true, text: `知らせ方を足しました: ${short(text)}${hidesNudges(when) ? "" : "（見回りの文にだけ効きます）"}`, ...ids };
}

/** The Task a `send` names, when there is one. */
const taskOf = (sc: Context, op: ConductOp): string | undefined => (op.op === "send" ? sc.db.getTask(op.taskId)?.id : undefined);

async function carryOut(sc: Context, op: ConductOp, from: From): Promise<Result> {
  // whatever the record holds: a question is answered by the person's words or its buttons, never by a proposal
  if (op.op === "answer") return "words" in from ? answer(sc, op, from.words) : refused(op, "見回りの案からは、問いには答えません。問いのカードのボタンで答えてください");
  if (op.op === "show") return "words" in from ? show(sc, op) : refused(op, "見回りの案からは、問いは出しません");
  // the checks before any start are the proposal's judgement (conductor-proposals.ts): the same the patrol reads
  const why = proposalRefusal(sc, op, undefined, op.op === "request" ? filedText(op, from) : undefined);
  if (why) return refused(op, why, op.op === "stage" ? sc.activeStageTask(op.workspaceId, op.issue)?.id : taskOf(sc, op));
  // what the person is told is theirs to say: from their own turn alone
  if (op.op === "notify") return "words" in from ? notify(sc, op) : refused(op, "知らせ方は、指揮の入力欄で頼んでください");
  if (op.op === "send") return send(sc, op, from);
  const ws = sc.db.getWorkspace(op.workspaceId)!;
  return op.op === "request" ? request(sc, op, ws, from) : op.op === "stage" ? stage(sc, op, ws, from) : start(sc, op, ws, from);
}

/** Records what came of an operation on the conductor's Task. */
const record = (sc: Context, taskId: string, op: ConductOp | null, result: Result, proposal?: ConductProposalRef): ResultEvent => {
  const ev: ResultEvent = { t: "conduct.result", op: op?.op ?? null, ...result, ...(proposal ? { proposal } : {}) };
  sc.tasks.record(taskId, ev);
  return ev;
};

/**
 * What a refused proposal of a patrol leaves the person: the stage of the same Issue that can start instead (`next`,
 * pressed as the result's own), else what stops it and what they do about it (`todo`). Read from the store as it is now.
 * `atStart`: a stage or a send that the judgement passes now was refused at its start, not by the judgement, so the
 * patrol holds it back until its Issue or Task changes. A failure here leaves the refusal as it is, without them.
 */
async function afterRefusal(sc: Context, op: ConductOp, why: string): Promise<Pick<Result, "next" | "todo" | "atStart">> {
  try {
    const ws = op.op === "stage" ? sc.db.getWorkspace(op.workspaceId) : null;
    const item = (ws && op.op === "stage" && (await sc.storedBacklogReleased(ws)).items.find((i) => i.number === op.issue)) || null;
    const atStart = (op.op === "stage" || op.op === "send") && refusalOf(sc, op, item) === null ? { atStart: true } : {};
    if (op.op === "stage" && ws && item && !sc.workspaceRefusal(ws)) {
      const other = otherStage(sc, ws, item, op.do);
      if (other) return { next: { op: "stage", workspaceId: op.workspaceId, issue: op.issue, do: other.do, text: replacedSentence(actionOf(item, op.do), why, other.action) }, ...atStart };
    }
    const stops = whatStops(op, item, (await sc.currentAsks()).asks, why);
    return { todo: `止めているもの: ${stops.why}。あなたがすること: ${stops.todo}`, ...atStart };
  } catch (e) {
    console.warn(`conductor: what to do after a refused proposal is not known (${String((e as Error).message ?? e)})`);
    return {};
  }
}

/** Carries out one operation, records what came of it, and waits for the end of the Task it set to work. */
async function carryAndRecord(sc: Context, taskId: string, op: ConductOp, from: From, proposal?: ConductProposalRef): Promise<ResultEvent> {
  try {
    // read before the words go: the Task's next end from here is the answer to them
    const since = op.op === "send" ? sc.db.nextSeq(op.taskId) : 0;
    const result = await carryOut(sc, op, from);
    const after = proposal && !result.ok ? await afterRefusal(sc, op, result.text.slice(refused(op, "").text.length)) : {};
    const ev = record(sc, taskId, op, { ...result, ...after }, proposal);
    // every operation but an answer to a question (a shown one has no Task) sets a Task to work, whose end is told in the conversation
    if (result.ok && result.taskId && op.op !== "answer") awaitReturn(sc, result.taskId, since);
    return ev;
  } catch (e) {
    // an exception while the start is carried out: the judgement had passed the operation before it (a stage or a send)
    const atStart = proposal && (op.op === "stage" || op.op === "send") ? { atStart: true } : {};
    return record(sc, taskId, op, { ...refused(op, String((e as Error).message ?? e), taskOf(sc, op)), ...atStart }, proposal);
  }
}

/**
 * Carries out the fences of one turn of the conductor, in the order written, each recorded on its Task as a
 * `conduct.result`. `heard` = the person's messages the turn was given (none: it did not start from the screen's send).
 * One written during the turn stops all of its fences: whether the runner had read it when it wrote them is not known.
 * Nothing is tried again, and the fences are kept in memory alone, so none runs twice.
 */
export async function runConductOps(sc: Context, taskId: string, turn: { found: ConductFence[]; heard: Heard[]; ok: boolean }): Promise<void> {
  const words = turn.heard.map((h) => h.text);
  const done = new Set<string>();
  for (const f of turn.found) {
    if (sc.judgeStop.signal.aborted) return;
    if (!f.ok) {
      record(sc, taskId, null, { ok: false, text: `指揮のフェンスを読めないので、実行していません（${f.why}）` });
      continue;
    }
    const why = !turn.ok ? "ターンが正常に終わりませんでした" : !words.length ? "画面の指揮の入力欄から始まったターンではありません（前のターンの途中の書き足しへの返事なら、もう一度書いてください）" : turn.heard.some((h) => h.added) ? "返答の途中で利用者の書き足しがありました。必要ならもう一度書いてください" : done.has(JSON.stringify(f.op)) ? "同じフェンスは 1 回だけ実行します" : null;
    if (why) {
      record(sc, taskId, f.op, refused(f.op, why, taskOf(sc, f.op)));
      continue;
    }
    done.add(JSON.stringify(f.op));
    await carryAndRecord(sc, taskId, f.op, { words });
  }
}

/** The proposals being carried out, by daemon: marked before anything is waited for, so two presses at once are one. */
const pressing = new WeakMap<Db, Set<string>>();

/**
 * Carries out a proposal of a patrol the person pressed, as the record holds it: the screen gives its numbers alone. One
 * that was carried out is not again, by the record; a refused or failed one may be pressed again. The caller has checked
 * that the request is the screen's.
 */
export async function runProposal(sc: Context, { seq, index }: ConductProposalRef): Promise<ResultEvent | { error: string; status: 404 | 409 }> {
  const conductor = sc.db.conductorTask();
  const ev = conductor ? sc.db.getEvent(conductor.id, seq)?.ev : null;
  // a refused stage's replacement is the result's own `next`, pressed as `{ seq: the result, index: 0 }`
  const op = ev?.t === "conduct.patrol" ? ConductOp.safeParse(ev.proposals[index]).data : ev?.t === "conduct.result" && index === 0 && ev.next ? ConductOp.safeParse(ev.next).data : undefined;
  if (!conductor || !op) return { error: "その案はありません", status: 404 };
  const running = pressing.get(sc.db) ?? new Set<string>();
  pressing.set(sc.db, running);
  const key = `${seq}:${index}`;
  if (running.has(key)) return { error: "この案は実行中です", status: 409 };
  if (sc.db.listEvents(conductor.id, seq).some(({ ev }) => ev.t === "conduct.result" && ev.ok && ev.proposal?.seq === seq && ev.proposal.index === index))
    return { error: "この案は実行済みです", status: 409 };
  running.add(key);
  try {
    return await carryAndRecord(sc, conductor.id, op, { pressed: true }, { seq, index });
  } finally {
    running.delete(key);
  }
}

/** Runs the conductor's operations when its turn ends, one turn's after another's. */
export function setupConductorOps(sc: Context): void {
  let running = Promise.resolve();
  sc.tasks.onTurnEnd((taskId, t, turn) => {
    if (t.origin !== "conductor") return;
    // taken now, whatever the turn wrote: a turn the runner starts by itself after this one has none
    const heard = takeWords(sc);
    const found = turn.conduct;
    if (!found) return;
    running = running.then(() => runConductOps(sc, taskId, { found, heard, ok: turn.end.status === "ok" })).catch((e) => console.warn(`conductor: operations not carried out (${String((e as Error).message ?? e)})`));
  });
}
