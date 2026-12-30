/**
 * A request to start the next stage of one backlog item: the checks of the Backlog row's button, then `startStage`. The
 * button's route and the conductor's `stage` operation both come here, so what one refuses the other refuses too.
 */
import { existsSync } from "node:fs";
import type { BacklogAction, BacklogItem, RunnerId, Task, Workspace } from "@switchboard/protocol";
import { ACTION_FOR_STAGE } from "../backlog-item.ts";
import { isOverlapped, overlapLine } from "../backlog-overlap.ts";
import { answerLeft } from "../backlog-pick.ts";
import { canStartStoredBacklog, withStageTask } from "../backlog-stored.ts";
import type { ServerContext } from "./context.ts";
import { DEV_FLOW_OFF } from "./helpers.ts";

export interface StageRequest {
  ws: Workspace;
  /** The Issue's number; as the caller wrote it, for the refusal of one that names none. */
  number: number | string;
  /** `advance`: the app picks the stage from where the item is (an in-progress one is resumed). */
  action: BacklogAction | "advance";
  process?: "p4-drive";
  extra?: { runner: RunnerId; model?: string; effort?: string };
  /** The person's words to the conductor, for the stage Task to read; given by the conductor's operation alone. */
  words?: string;
}

/** `taskId` of a refusal: the stage Task already at the Issue. */
export type StageRequested = { task: Task; item: BacklogItem; action: BacklogAction } | { error: string; status: number; taskId?: string };

export const requestStage = async (sc: Pick<ServerContext, "db" | "cfg" | "backlog" | "backlogReads" | "DEVELOP_SELF_OFF" | "metaWorkspace" | "storedBacklogReleased" | "UPSTREAM_FAILED" | "adapterMap" | "activeStageTask" | "driveTaskOf" | "startStage">, input: StageRequest): Promise<StageRequested> => {
  const { ws, number, extra, words } = input;
  const no = (error: string, status: number) => ({ error, status });
  if (!existsSync(ws.path)) return no("workspace directory does not exist", 409);
  if (!sc.backlogReads(ws)) return no(ws.devFlow === false ? DEV_FLOW_OFF : sc.DEVELOP_SELF_OFF, 409);
  const meta = sc.metaWorkspace();
  if (ws.kind !== "meta" && !meta) return no("meta workspace がありません（工程のスキルはそこから読みます）", 409);
  const n = Number(number);
  // the stored data is what is true: GitHub is brought up to date first when it can be reached, and a
  // limit or an outage does not hold the start
  await sc.backlog.settle(ws).catch(() => undefined);
  const stored = await sc.storedBacklogReleased(ws);
  if (stored.fetchedAt === null) return no(stored.error ?? "まだ GitHub から取り込んでいません", sc.UPSTREAM_FAILED);
  const item = stored.items.find((i) => i.number === n);
  if (!item) return no(`#${number} はバックログにありません`, 404);
  const can = canStartStoredBacklog(item);
  if (!can.ok) return no(`#${n} は始めません: ${can.why}`, 409);
  if (extra && !sc.adapterMap.has(extra.runner)) return no("ランナーが検出されていません", 409);
  // an item in progress is taken further by its implementation, not by the status check its stage maps to
  const action = input.action !== "advance" ? input.action : item.stage === "in-progress" ? "complete" : ACTION_FOR_STAGE[item.stage];
  if (!action) return no(`#${n} は ${item.stage} なので進められる工程がありません`, 409);
  // 閉じる goes with progress.closableByApi (Tasks all closed, 利用者確認 may remain), not with a stage; complete on an in-progress item is backlog-next's resume
  // of a stalled one, started from a waiting row's 続きを始める
  const resume = action === "complete" && item.stage === "in-progress";
  // 直行で直す only from a request with no PBI yet, like PBI にする; it is not a stage (backlog-next never starts a request in p1-direct by itself)
  if (action === "direct" && item.stage !== "request") return no(`直行で始められるのは派生 PBI の無い要望だけです（#${n} は ${item.stage}）`, 409);
  if (action === "direct" && ws.kind === "meta" && sc.cfg.releaseOnly) return no("この構成では Switchboard 自身のフォルダに Task を始められません（Release から入れた版は書き換えても次の更新で替わります）", 409);
  if (action !== "direct" && (action === "close" ? !item.progress.closableByApi : !(ACTION_FOR_STAGE[item.stage] === action || resume))) return no(`#${n} は ${item.stage}${action === "close" ? "（閉じられない）" : ""} なので ${action} は始められません`, 409);
  // a request with PBIs takes a stage only to carry out an answer; its running stage Task is the 409 with its taskId below
  if (item.stage === "derived" && !sc.activeStageTask(ws.id, n) && !answerLeft(withStageTask(sc.db, item))) return no(`#${n} には未反映の回答がありません`, 409);
  // the row's button does not start what backlog-next leaves for its overlap: the reason is the log's;
  // a running stage Task is the 409 with its taskId below (the row opens it), not a refusal
  if (action === "complete" && !sc.activeStageTask(ws.id, n) && isOverlapped(item)) return no(overlapLine([item]).join("・"), 409);
  // 進行型: the PBI's one Task is what the entry names; the count is checked here, not on the screen only
  let drive: { task: number } | undefined;
  if (input.process) {
    if (action !== "complete") return no("進行型で始められるのは実装（complete）だけです", 409);
    const d = sc.driveTaskOf(ws, item);
    if ("why" in d) return no(d.why, d.status);
    drive = d;
  }
  const r = await sc.startStage({ ws, meta: meta!, item, action, resume: resume || undefined, ...(drive ? { drive } : {}), ...(extra ? { extra } : {}), ...(words ? { words, processReason: "conductor" } : {}) });
  if ("active" in r) return { error: r.awaits ? `#${n} の工程 Task ${r.active.id} が待っています（${r.awaits.join("・")}）。先に進めるならその Task に返信してください` : `#${n} の工程 Task が実行中です`, status: 409, taskId: r.active.id };
  return "task" in r ? { task: r.task, item, action } : no(r.error, r.status);
};
