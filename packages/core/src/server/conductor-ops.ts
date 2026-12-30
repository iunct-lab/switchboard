/**
 * What the conductor asked for in its reply, carried out by the app after its turn: answer a question, file a request,
 * start a stage of a request or PBI, start a Task, or tell a Task, at work or finished. The conductor writes nothing itself, and its reply may hold what other Tasks
 * wrote, so nothing here is taken on its say: an operation goes only from a turn the person's message from the screen
 * started, an answer only to a question open now that words may answer, and none ever grants a permission.
 */
import { existsSync } from "node:fs";
import { choiceKey, myTurnAsks, type AgentEvent, type Ask, type AskAnswer, type AskAnswerResult, type ConductFence, type ConductOp, type Workspace } from "@switchboard/protocol";
import { GATE_PREFIX } from "../asks-gate.ts";
import { ACTION_NAME } from "../backlog-prompt.ts";
import { storedIssueReader } from "../backlog-stored.ts";
import { findGrantSentences, parseMergeGrants } from "../merge-grants.ts";
import { inReleaseFolder, RELEASE_FOLDER_CLOSED } from "../release-folder.ts";
import { isWorking } from "../task-status.ts";
import { noSendReason, takeWords, type Heard } from "./conductor.ts";
import { awaitReturn } from "./conductor-returns.ts";
import type { ServerContext } from "./context.ts";
import { isConfigAsk } from "./workspace-config.ts";

type Context = Pick<ServerContext, "db" | "cfg" | "tasks" | "currentAsks" | "submitAnswer" | "startRequestTask" | "createRouted" | "choiceOf" | "deviceAuths" | "judgeStop" | "requestStage" | "activeStageTask">;
type Result = Omit<Extract<AgentEvent, { t: "conduct.result" }>, "t" | "op">;
type Answer = Extract<ConductOp, { op: "answer" }>;

/** The kinds of question words may answer. A tool approval, a wait and a notice are answered by their buttons. */
const BY_WORDS: ReadonlySet<Ask["kind"]> = new Set(["decision", "check", "stop", "confirmation"]);

const holdsGrant = (s: string): boolean => findGrantSentences(s).length > 0 || s.split(/\r?\n/).some((line) => parseMergeGrants(line).length > 0);
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
/** A title or an answer as a result names it: its first words. */
const short = (s: string): string => {
  const chars = [...oneLine(s)];
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : chars.join("");
};
/** The person's messages as they wrote them, each line quoted: a quoted line is read for no grant anywhere. */
const quoteOf = (words: string[]): string => `利用者の発言（指揮の会話）:\n${words.flatMap((w) => (w.trim() ? w.split(/\r\n|\r|\n/) : ["（添付のみ）"])).map((l) => `> ${l}`).join("\n")}`;

const subjectOf = (op: ConductOp): string =>
  op.op === "answer" ? `問い ${oneLine(op.ask)} への回答` : op.op === "send" ? `Task ${oneLine(op.taskId)} への連絡` : `workspace ${oneLine(op.workspaceId)} への${op.op === "request" ? "要望" : " Task の開始"}`;
const idsOf = (op: ConductOp): Pick<Result, "askId" | "taskId" | "workspaceId"> =>
  op.op === "answer" ? { askId: op.ask } : op.op === "send" ? {} : { workspaceId: op.workspaceId };
/** A result of an operation not carried out. A `taskId` is a link to that Task, so it names one that exists. */
const refused = (op: ConductOp, why: string, taskId?: string): Result => ({
  ok: false,
  text: op.op === "stage" ? `#${op.issue} の工程は始めていません: ${why}` : `${subjectOf(op)}は実行していません: ${why}`,
  ...idsOf(op),
  ...(taskId ? { taskId } : {}),
});

async function answer(sc: Context, op: Answer, words: string[]): Promise<Result> {
  const no = (why: string) => refused(op, why);
  const buttons = (why: string) => no(`${why}。画面のボタンで答えてください`);
  // the button asks for the passkey again before a confirmation (routes/asks.ts); words carry no such check
  if (op.ask.startsWith("proceed:") && sc.cfg.sessionPublicKey) return buttons("パスキーで確かめる問いです");
  if (op.ask.startsWith("batch:") || op.ask.startsWith("proceed-all:")) return buttons("まとまりへの回答です");
  if (isConfigAsk(op.ask)) return buttons("workspace の設定の変更です");
  // the id whole, as the state gave it: none is guessed from a part of it
  const ask = myTurnAsks((await sc.currentAsks()).asks).find((a) => a.id === op.ask);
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
    const whole = ask.choices.filter((c) => c === op.choice);
    const hits = whole.length ? whole : ask.choices.filter((c) => choiceKey(c) === op.choice);
    if (hits.length !== 1) return no("その選択肢は今の問いにありません");
    given = { kind: "choice", choice: hits[0]!, note: quote };
    said = hits[0]!;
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
  const title = ask.pbi ? `#${ask.pbi.number} ${ask.pbi.title}` : (ask.task?.title ?? ask.source.label);
  const taskId = resume?.taskId ?? ask.task?.id;
  return {
    ok: true,
    text: `回答しました: ${short(title)} → ${short(said)}${after}`,
    askId: ask.id,
    ...(taskId ? { taskId } : {}),
    ...(ask.workspace ? { workspaceId: ask.workspace.id } : {}),
  };
}

async function request(sc: Context, op: ConductOp & { op: "request" }, ws: Workspace, words: string[]): Promise<Result> {
  const r = await sc.startRequestTask({ text: `${op.text}\n\n${quoteOf(words)}`, workspaceId: ws.id });
  if ("error" in r) return refused(op, r.error);
  if ("upstream" in r) return refused(op, `この構成では Switchboard への要望は上流に出します${r.upstream.url ? `: ${r.upstream.url}` : ""}`);
  sc.deviceAuths.arm(r.task.id);
  return { ok: true, text: `要望にしました（${ws.name}）: ${short(r.task.title)}`, workspaceId: ws.id, taskId: r.task.id };
}

async function stage(sc: Context, op: ConductOp & { op: "stage" }, ws: Workspace, words: string[]): Promise<Result> {
  const r = await sc.requestStage({ ws, number: op.issue, action: op.do, words: `指揮の読み取り: ${op.text}\n\n${quoteOf(words)}` });
  // the Task at the Issue's stage, when one is: a refusal by the item's stage does not look for it
  if ("error" in r) return refused(op, r.error, r.taskId ?? sc.activeStageTask(ws.id, op.issue)?.id);
  sc.deviceAuths.arm(r.task.id);
  return { ok: true, text: `#${op.issue} の工程「${ACTION_NAME[r.action]}」を始めました（${ws.name}）: ${short(r.item.title)}`, workspaceId: ws.id, taskId: r.task.id };
}

function start(sc: Context, op: ConductOp & { op: "start" }, ws: Workspace, words: string[]): Result {
  if (sc.cfg.releaseOnly && (ws.kind === "meta" || inReleaseFolder(sc.cfg.home, ws.path))) return refused(op, RELEASE_FOLDER_CLOSED);
  if (!existsSync(ws.path)) return refused(op, "workspace のフォルダがありません");
  const about = op.issue === undefined ? null : storedIssueReader(sc.db).issue(ws.id, op.issue);
  if (op.issue !== undefined && !about) return refused(op, `#${op.issue} はこの workspace のバックログの写しにありません`);
  const { runner, model, effort } = sc.choiceOf("manual");
  // `#<number> ` at the head of a title is what ties a Task of no stage to its Issue
  const title = op.issue === undefined ? {} : { title: `#${op.issue} ${short(op.text)}` };
  const task = sc.createRouted({ runner, model: model || undefined, effort: effort || undefined, cwd: ws.path, workspaceId: ws.id, ...title, processReason: "conductor start", prompt: `${op.text}\n\n（指揮が利用者の発言から起こした依頼です）\n${quoteOf(words)}` });
  sc.deviceAuths.arm(task.id);
  const what = about ? `${about.labels.includes("type:request") ? "要望" : about.labels.includes("type:pbi") ? "PBI" : "Issue"} #${op.issue} についての Task を始めました（工程ではない）` : "工程に当たらない Task を始めました";
  return { ok: true, text: `${what}（${ws.name}）: ${short(op.text)}`, workspaceId: ws.id, taskId: task.id };
}

async function send(sc: Context, op: ConductOp & { op: "send" }): Promise<Result> {
  // by its whole id, whether it is at work, finished or archived
  const to = sc.db.getTask(op.taskId);
  if (!to) return refused(op, "その id の Task はありません");
  const why = noSendReason(sc.db, to);
  if (why) return refused(op, why, to.id);
  const finished = !isWorking(to, "display");
  // another Task's words to the runner: not the person's, and no answer to any of the Task's stops
  const now = await sc.tasks.send(to.id, `（指揮からの連絡。利用者の言葉そのものではありません）\n\n${op.text}`, { sender: "task", answers: () => false });
  const how = now.queuedAt !== null ? "（空きを待って始まります）" : finished ? "（会話の続きを始めました）" : "";
  return { ok: true, text: `Task に渡しました: ${short(to.title)}${how}`, taskId: to.id, ...(to.workspaceId ? { workspaceId: to.workspaceId } : {}) };
}

/** The Task a `send` names, when there is one. */
const taskOf = (sc: Context, op: ConductOp): string | undefined => (op.op === "send" ? sc.db.getTask(op.taskId)?.id : undefined);

async function carryOut(sc: Context, op: ConductOp, words: string[]): Promise<Result> {
  if (op.op === "answer") return answer(sc, op, words);
  // the text is the conductor's: a grant sentence in it goes nowhere
  if (holdsGrant(op.text)) return refused(op, "許可の文は、指揮からは運びません", taskOf(sc, op));
  if (op.op === "send") return send(sc, op);
  const ws = sc.db.getWorkspace(op.workspaceId);
  if (!ws) return refused(op, "その workspace はありません");
  return op.op === "request" ? request(sc, op, ws, words) : op.op === "stage" ? stage(sc, op, ws, words) : start(sc, op, ws, words);
}

/**
 * Carries out the fences of one turn of the conductor, in the order written, each recorded on its Task as a
 * `conduct.result`. `heard` = the person's messages the turn was given (none: it did not start from the screen's send).
 * One written during the turn stops all of its fences: whether the runner had read it when it wrote them is not known.
 * Nothing is tried again, and the fences are kept in memory alone, so none runs twice.
 */
export async function runConductOps(sc: Context, taskId: string, turn: { found: ConductFence[]; heard: Heard[]; ok: boolean }): Promise<void> {
  const record = (op: ConductOp | null, result: Result) => sc.tasks.record(taskId, { t: "conduct.result", op: op?.op ?? null, ...result });
  const words = turn.heard.map((h) => h.text);
  const done = new Set<string>();
  for (const f of turn.found) {
    if (sc.judgeStop.signal.aborted) return;
    if (!f.ok) {
      record(null, { ok: false, text: `指揮のフェンスを読めないので、実行していません（${f.why}）` });
      continue;
    }
    const why = !turn.ok ? "ターンが正常に終わりませんでした" : !words.length ? "画面の指揮の入力欄から始まったターンではありません（前のターンの途中の書き足しへの返事なら、もう一度書いてください）" : turn.heard.some((h) => h.added) ? "返答の途中で利用者の書き足しがありました。必要ならもう一度書いてください" : done.has(JSON.stringify(f.op)) ? "同じフェンスは 1 回だけ実行します" : null;
    if (why) {
      record(f.op, refused(f.op, why, taskOf(sc, f.op)));
      continue;
    }
    done.add(JSON.stringify(f.op));
    try {
      // read before the words go: the Task's next end from here is the answer to them
      const since = f.op.op === "send" ? sc.db.nextSeq(f.op.taskId) : 0;
      const result = await carryOut(sc, f.op, words);
      record(f.op, result);
      // every operation but an answer to a question sets a Task to work, whose end is told in the conversation
      if (result.ok && result.taskId && f.op.op !== "answer") awaitReturn(sc, result.taskId, since);
    } catch (e) {
      record(f.op, refused(f.op, String((e as Error).message ?? e), taskOf(sc, f.op)));
    }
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
