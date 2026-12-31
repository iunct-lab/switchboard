/**
 * The conductor: the one conversation the person gives goals to and answers in. It is one Task of the origin
 * `conductor`, in no Task list, run in the runner's read-only mode in an empty folder of its own, so it changes no
 * repository. The turns of its conversation start from the person's message alone (`CONDUCTOR_ONLY`, tasks/sending.ts);
 * what the app looks around with by the clock is no turn of it (conductor-patrol.ts).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { choiceFor, type ConductorRead, type Task } from "@switchboard/protocol";
import { withoutAttachments } from "../attachments.ts";
import { storedIssueReader } from "../backlog-stored.ts";
import { handoverOf, idsIn, patrolsOf, reportsOf, resultsOf, returnsOf, situationOf, type NamedTask } from "../conductor-context.ts";
import { rulesOf } from "../conductor-rules.ts";
import { issueOfTask } from "../interventions.ts";
import { otherMachineOf } from "../machine.ts";
import { readOnlyMode } from "../suggest-llm.ts";
import { IN_FLIGHT } from "../task-status.ts";
import type { ServerContext } from "./context.ts";

export const CONDUCTOR_TITLE = "指揮";

/** The person's messages handed to the conductor whose turn has not ended yet: what its operations are carried out on. */
const WORDS_KEY = "conductorWords";
/** `added`: written while the turn was already under way, so what the turn wrote may be from before it was read. */
export type Heard = { text: string; added: boolean };

/** Records a message as it is handed over. What a turn that died (aborted, failed, cut by a restart) left is dropped. */
const heard = (sc: Pick<ServerContext, "db">, t: Task | null, text: string) => {
  const dead = !t || (t.queuedAt === null && (t.status === "aborted" || t.status === "error"));
  sc.db.setSetting(WORDS_KEY, [...(dead ? [] : sc.db.getSetting<Heard[]>(WORDS_KEY, [])), { text, added: !!t && t.queuedAt === null && IN_FLIGHT.has(t.status) }]);
};

/** The person's messages of the turn that just ended, once: empty = the turn did not start from the screen's send. */
export const takeWords = (sc: Pick<ServerContext, "db">): Heard[] => {
  const words = sc.db.getSetting<Heard[]>(WORDS_KEY, []);
  if (words.length) sc.db.setSetting(WORDS_KEY, []);
  return words;
};

export const conductorTask = (sc: Pick<ServerContext, "db">): Task | null => sc.db.conductorTask();

/** The settings row of how far the person has seen the conversation: one for the person, whatever the screen. */
const READ_KEY = "conductor.readSeq";

export const conductorRead = (sc: Pick<ServerContext, "db">): ConductorRead => {
  const t = conductorTask(sc);
  const readSeq = sc.db.getSetting(READ_KEY, 0);
  return { taskId: t?.id ?? null, readSeq, unread: t ? sc.db.unreadSince(t.id, readSeq) : 0 };
};

/**
 * The person has seen the conversation up to its event `seq`. The position only moves on, and not past the last event: a
 * late call of an old tab or another device brings nothing back. Nothing of the conversation or its turns changes.
 */
export const markConductorRead = (sc: Pick<ServerContext, "db" | "broadcast">, seq: number): ConductorRead => {
  const t = conductorTask(sc);
  const to = t ? Math.min(seq, sc.db.nextSeq(t.id) - 1) : 0;
  if (to <= sc.db.getSetting(READ_KEY, 0)) return conductorRead(sc);
  sc.db.setSetting(READ_KEY, to);
  const read = conductorRead(sc);
  sc.broadcast({ type: "conductor.read", read });
  return read;
};

/** Why the conductor can send nothing to `t`; null = it can (at work, or finished). */
export const noSendReason = (db: ServerContext["db"], t: Task): string | null => {
  if (t.origin === "conductor") return "指揮自身です";
  if (t.shadowOf) return "並走の Task です";
  if (otherMachineOf(t)) return "別のマシンの Task です";
  if (t.executionMode === "cloud") return "Cloud の Task です。公式の Web で操作してください";
  // a text pushed into a Task with an open approval can end it as denied
  if (t.status === "waiting") return "承認待ちです。承認に答えてから渡してください";
  // a turn sent before the planned start drops the request that waits for it
  if (t.deferredPrompt !== null) return "まだ始まっていない Task です。始まってから渡してください";
  // a text added to the queue marks the words already in it, the person's too, as not the person's
  if (t.queuedAt !== null) return "空き待ちの Task です。始まってから渡してください";
  // the runner waits for the person's answer as the next message, and an AG-UI one takes any text as that answer
  if (!IN_FLIGHT.has(t.status) && db.lastTurnQuestions(t.id)?.questions.length) return "質問の返事を待っている Task です。先にその質問に答えてください";
  return null;
};

/** The Tasks the ids in `texts` (newest first) name, each with the PBI or request it works on as the stored backlog has it. */
const namedTasks = (db: ServerContext["db"], texts: string[]): NamedTask[] => {
  const ids = idsIn(texts);
  if (!ids.length) return [];
  const byTaskId = new Map(ids.map((id) => [id, db.getTask(id)]));
  const bySession = db.tasksOfSessionIds(ids.filter((id) => !byTaskId.get(id)));
  const reader = storedIssueReader(db);
  const issueText = (t: Task): string => {
    const number = issueOfTask({ title: t.title, stageIssue: t.stage?.issue ?? null });
    if (number === null) return "PBI: 記録なし";
    const issue = t.workspaceId ? reader.issue(t.workspaceId, number) : null;
    if (!issue) return `PBI: 記録なし（Issue #${number} は写しにありません）`;
    if (issue.labels.includes("type:pbi")) return `PBI #${number}`;
    if (issue.labels.includes("type:task") && issue.parent !== null) return `PBI #${issue.parent}`;
    return issue.labels.includes("type:request") ? `要望 #${number}` : `PBI: 記録なし（Issue #${number}）`;
  };
  return ids.flatMap((id): NamedTask[] => {
    const direct = byTaskId.get(id);
    const tasks = direct ? [direct] : (bySession.get(id) ?? []);
    if (!tasks.length) return [{ id, task: null, workspace: null, issue: null, noSend: null }];
    return tasks.map((task) => ({ id, task, workspace: (task.workspaceId && db.getWorkspace(task.workspaceId)?.name) || null, issue: issueText(task), noSend: noSendReason(db, task) }));
  });
};

/** The state of this moment as a turn of the conductor is given it: the Tasks the ids in the person's words name, the questions as the screen reads them, the workspaces, the Tasks at work and the results that arrived. */
export const conductorSituation = (sc: Pick<ServerContext, "db" | "cfg" | "settings" | "storedBacklogNow" | "asksOf">, words: string): string => {
  const own = conductorTask(sc);
  const records = own ? sc.db.listEvents(own.id) : [];
  const events = records.map((e) => e.ev);
  // the ids of the earlier messages too: the next one may speak of the Task without its id
  const recent = handoverOf(events, sc.settings().conductor.recentExchanges).exchanges.reverse();
  const said = recent.map((e) => e.person);
  return situationOf({
    asks: sc.asksOf(sc.storedBacklogNow()).asks,
    workspaces: sc.db.listWorkspaces(),
    tasks: sc.db.listWorkingTasks("display").filter((t) => t.origin !== "conductor" && t.archivedAt === null),
    results: resultsOf(events),
    words,
    said: recent.flatMap((e) => [e.person, e.reply]).map(withoutAttachments),
    reports: reportsOf(events),
    returns: returnsOf(events),
    patrols: patrolsOf(records),
    rules: rulesOf(sc.db),
    named: namedTasks(sc.db, [words, ...said].map(withoutAttachments)),
    passkey: !!sc.cfg.sessionPublicKey,
    maxBytes: sc.settings().conductor.situationBytes,
  });
};

/** What the conductor's Task runs with, by the settings of now. Throws why it cannot run. */
export const conductorRun = (sc: Pick<ServerContext, "cfg" | "adapterMap" | "choiceOf">) => {
  const choice = sc.choiceOf("conductor");
  const adapter = sc.adapterMap.get(choice.runner);
  if (!adapter) throw new Error(`runner "${choice.runner}" is not installed`);
  const permissionMode = readOnlyMode(adapter).mode;
  if (!permissionMode) throw new Error(`${choice.runner} には読み取り専用の権限モードが無いので、指揮は動かせません。設定で指揮のランナーを変えてください`);
  // made every time: the folder is empty, so one that was removed or did not move with the home is only made again
  const cwd = join(sc.cfg.home, "conductor");
  mkdirSync(cwd, { recursive: true });
  return { cwd, runner: choice.runner, model: choice.model || null, effort: choice.effort || null, permissionMode };
};

/** The conductor's Task, made without a turn when there is none yet (a report may come before the person's first message). Throws why it cannot run. */
export const ensureConductor = (sc: Pick<ServerContext, "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf">): Task => {
  const found = conductorTask(sc);
  if (found) return found;
  const { model, effort, ...run } = conductorRun(sc);
  return sc.tasks.create(
    { ...run, model: model ?? undefined, effort: effort ?? undefined, prompt: "", title: CONDUCTOR_TITLE, origin: "conductor", shadowRunner: null },
    null,
    // no budget: the one Task of every conversation would pass any, and no screen raises it
    (t) => sc.db.updateTask(t.id, { budgetUsd: null }),
    { rowOnly: true },
  );
};

/**
 * Parts the conversation where the person starts a new topic: the next turn starts a new session, which is handed none
 * of what was said before. No turn is started and nothing is removed. The caller has checked that the request is the
 * screen's. Throws why it cannot be parted now.
 */
export const cutConductor = async (sc: Pick<ServerContext, "db" | "tasks">): Promise<void> => {
  const t = conductorTask(sc);
  if (!t) return;
  if (IN_FLIGHT.has(t.status) || t.status === "background" || t.queuedAt !== null || t.resumeAt !== null) throw new Error("指揮の返答や待ちが終わってから区切ってください");
  // nothing said yet, or already parted by the person. A line of the app's with nothing said since is no such cut: the
  // session it was recorded for did not take the message, and the next one would be handed what was said before it
  if (!sc.db.lastUserMessage(t.id) || sc.db.conductorCut(t.id) === "person") return;
  sc.db.sqlite.transaction(() => {
    sc.tasks.record(t.id, { t: "conduct.cut", by: "person", exchanges: 0 });
    // forgotten now, not when the next turn starts: a start that fails after taking the message must not leave the old session to go on in
    sc.db.dropConductorSession(t.id);
  })();
  await sc.tasks.releaseAndWait(t.id);
};

/**
 * Hands the person's message to the conductor, making its Task on the first one. The caller has checked that the
 * request is the screen's. A changed runner setting, or a home that moved, puts the row right first, and the turn starts a new session.
 * Throws why the message cannot go.
 */
export const sendToConductor = async (sc: Pick<ServerContext, "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "settings">, text: string, attachmentIds?: string[]): Promise<Task> => {
  const want = conductorRun(sc);
  const found = ensureConductor(sc);
  const changed = (t: Task) => t.cwd !== want.cwd || t.runner !== want.runner || t.model !== want.model || t.effort !== want.effort || t.permissionMode !== want.permissionMode;
  // a turn under way keeps its session: the change is taken by a message after it
  const between = (t: Task) => !IN_FLIGHT.has(t.status) && t.status !== "background";
  if (changed(found) && between(found)) {
    await sc.tasks.releaseAndWait(found.id);
    const now = conductorTask(sc)!;
    const sub = choiceFor(sc.settings(), `subagent:${want.runner}`);
    if (between(now)) sc.db.retargetConductor(now.id, { ...want, subagentEffort: sub.effort || null, subagentModel: sub.model || null });
  }
  return sc.tasks.send(found.id, text, { conductor: true, attachmentIds, going: () => heard(sc, sc.db.getTask(found.id), text) });
};
