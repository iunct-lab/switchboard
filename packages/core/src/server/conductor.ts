/**
 * The conductor: the one conversation the person gives goals to and answers in. It is one Task of the origin
 * `conductor`, in no Task list, run in the runner's read-only mode in an empty folder of its own, so it changes no
 * repository. Its turns start from the person's message alone (`CONDUCTOR_ONLY`, tasks/sending.ts).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { choiceFor, type Task } from "@switchboard/protocol";
import { resultsOf, situationOf } from "../conductor-context.ts";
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

/** The state of this moment as a turn of the conductor is given it: the questions as the screen reads them, the workspaces and the Tasks at work. */
export const conductorSituation = (sc: Pick<ServerContext, "db" | "cfg" | "settings" | "storedBacklogNow" | "asksOf">, words: string): string => {
  const own = conductorTask(sc);
  return situationOf({
    asks: sc.asksOf(sc.storedBacklogNow()).asks,
    workspaces: sc.db.listWorkspaces(),
    tasks: sc.db.listWorkingTasks("display").filter((t) => t.origin !== "conductor" && t.archivedAt === null),
    results: own ? resultsOf(sc.db.listEvents(own.id).map((e) => e.ev)) : [],
    words,
    passkey: !!sc.cfg.sessionPublicKey,
    maxBytes: sc.settings().conductor.situationBytes,
  });
};

/**
 * Hands the person's message to the conductor, making its Task on the first one. The caller has checked that the
 * request is the screen's. A changed runner setting, or a home that moved, puts the row right first, and the turn starts a new session.
 * Throws why the message cannot go.
 */
export const sendToConductor = async (sc: Pick<ServerContext, "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "settings">, text: string, attachmentIds?: string[]): Promise<Task> => {
  const choice = sc.choiceOf("conductor");
  const adapter = sc.adapterMap.get(choice.runner);
  if (!adapter) throw new Error(`runner "${choice.runner}" is not installed`);
  const permissionMode = readOnlyMode(adapter).mode;
  if (!permissionMode) throw new Error(`${choice.runner} には読み取り専用の権限モードが無いので、指揮は動かせません。設定で指揮のランナーを変えてください`);
  // made on every message: the folder is empty, so one that was removed or did not move with the home is only made again
  const cwd = join(sc.cfg.home, "conductor");
  mkdirSync(cwd, { recursive: true });
  const found = conductorTask(sc);
  if (!found) {
    return sc.tasks.create(
      { runner: choice.runner, model: choice.model || undefined, effort: choice.effort || undefined, permissionMode, prompt: text, attachmentIds, cwd, title: CONDUCTOR_TITLE, origin: "conductor", shadowRunner: null },
      null,
      // no budget: the one Task of every conversation would pass any, and no screen raises it
      (t) => {
        sc.db.updateTask(t.id, { budgetUsd: null });
        heard(sc, null, text);
      },
    );
  }
  const want = { cwd, runner: choice.runner, model: choice.model || null, effort: choice.effort || null, permissionMode };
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
