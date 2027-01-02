/**
 * The judgement of a conductor's proposal, without starting it: what `carryOut` refuses before it acts, and for a stage
 * the same `stageRefusal` a Backlog row's button gets. A refused stage is replaced by another stage of the same Issue the
 * app can start (`otherStage`), or the app says what stops it and what the person does (`whatStops`). Nothing here starts
 * or records anything.
 */
import { existsSync } from "node:fs";
import { type Ask, type BacklogAction, type BacklogItem, type ConductOp, myTurnAsks, type Workspace } from "@switchboard/protocol";
import type { Judged } from "../conductor-patrol.ts";
import { isOverlapped, overlapLine } from "../backlog-overlap.ts";
import { heldIn, isWaiting } from "../backlog-pick.ts";
import { ACTION_NAME } from "../backlog-prompt.ts";
import { ACTION_FOR_STAGE } from "../backlog-item.ts";
import { storedIssueReader } from "../backlog-stored.ts";
import { findGrantSentences, parseMergeGrants } from "../merge-grants.ts";
import { inReleaseFolder, RELEASE_FOLDER_CLOSED } from "../release-folder.ts";
import type { ServerContext } from "./context.ts";
import { noSendReason } from "./conductor.ts";
import { DEV_FLOW_OFF, HELD_LINES, heldWhy } from "./helpers.ts";

export type ProposalCtx = Pick<ServerContext, "db" | "cfg" | "backlogReads" | "DEVELOP_SELF_OFF" | "metaWorkspace" | "activeStageTask" | "leaseRepository" | "leases" | "stageRefusal" | "workspaceRefusal" | "upstreamFor">;

/** What a PBI whose prerequisites or PR release are not met says of its implementation (the refusal the patrol judges by). */
const WAITING = "前提か待ちが済んでいないので、実装は始めません";

/**
 * The refusal a proposal is judged by: `proposalRefusal` over the stored Issue, and the implementation of a PBI that waits
 * is refused too (the press starts it, and it stops at once). null = it can start.
 */
export function refusalOf(sc: ProposalCtx, op: ConductOp, item: BacklogItem | null): string | null {
  const why = proposalRefusal(sc, op, item);
  if (why !== null) return why;
  return op.op === "stage" && item && isWaiting(item) && actionOf(item, op.do) === "complete" ? WAITING : null;
}

/** The newest change of what a proposal is about: a stage's Issue events, a send's Task update; 0 for none. */
const latestOf = (sc: ProposalCtx, op: ConductOp, item: BacklogItem | null): number => {
  if (op.op === "stage") return item ? Math.max(0, ...item.events.map((e) => e.at)) : 0;
  return op.op === "send" ? (sc.db.getTask(op.taskId)?.updatedAt ?? 0) : 0;
};

/**
 * A proposal judged now, over the stored Issue it is about (`item`, null when none) and the questions read with it: it can
 * start (`startable`), or it is offered as the other stage of its Issue that can start, or it is held with what stops it.
 * Nothing starts or records anything.
 */
export function judgeProposal(sc: ProposalCtx, op: ConductOp, item: BacklogItem | null, asks: Ask[]): Judged {
  const latest = latestOf(sc, op, item);
  const refusal = refusalOf(sc, op, item);
  if (refusal === null) return { startable: true, op, latest };
  if (op.op === "stage" && item) {
    const ws = sc.db.getWorkspace(op.workspaceId);
    const other = ws && !sc.workspaceRefusal(ws) ? otherStage(sc, ws, item, op.do) : null;
    if (other) return { startable: true, op: { op: "stage", workspaceId: op.workspaceId, issue: op.issue, do: other.do, text: replacedSentence(actionOf(item, op.do), refusal, other.action) }, latest };
  }
  const stops = whatStops(op, item, asks, refusal);
  return { startable: false, op, why: stops.why, refusal, todo: stops.todo, askIds: stops.askIds, latest };
}

/** The sentences of a grant, in a conductor's text: none goes anywhere. */
export const holdsGrant = (s: string): boolean => findGrantSentences(s).length > 0 || s.split(/\r?\n/).some((line) => parseMergeGrants(line).length > 0);

/** The stage a proposal's `do` starts on this item: `advance` is the app's pick (an in-progress one is taken further). */
export const actionOf = (item: BacklogItem, asked: "advance" | "check" | "close"): BacklogAction | undefined => (asked !== "advance" ? asked : item.stage === "in-progress" ? "complete" : ACTION_FOR_STAGE[item.stage]);

/**
 * Why the operation cannot be carried out, as the refusal says it; null = it can. `item` is the stored Issue of a stage
 * proposal (its stage checks are `stageRefusal`'s), null when the stored backlog has none; left out, only the checks
 * before the backlog is read are made (`carryOut`: `requestStage` reads the backlog itself and makes the rest). `filed` is
 * the whole text a request would be filed with, for the link that opens it upstream.
 */
export function proposalRefusal(sc: ProposalCtx, op: ConductOp, item?: BacklogItem | null, filed?: string): string | null {
  if ("text" in op && op.text !== undefined && holdsGrant(op.text)) return "許可の文は、指揮からは運びません";
  if (op.op === "answer" || op.op === "show") return null;
  if (op.op === "send") {
    const to = sc.db.getTask(op.taskId);
    if (!to) return "その id の Task はありません";
    return noSendReason(sc.db, to);
  }
  if (op.op === "notify") return null;
  const ws = sc.db.getWorkspace(op.workspaceId);
  if (!ws) return "その workspace はありません";
  if (op.op === "start") return startRefusal(sc, op, ws);
  if (op.op === "request") return requestRefusal(sc, ws, filed ?? op.text);
  const bad = sc.workspaceRefusal(ws);
  if (bad) return bad.error;
  if (item === undefined) return null;
  if (item === null) return `#${op.issue} はバックログにありません`;
  const choice = sc.stageRefusal({ ws, item, action: op.do });
  return "error" in choice ? choice.error : null;
}

function requestRefusal(sc: ProposalCtx, ws: Workspace, filed: string): string | null {
  if (!sc.metaWorkspace()) return "meta workspace がありません";
  if (ws.devFlow === false) return DEV_FLOW_OFF;
  if (sc.backlogReads(ws)) return null;
  const { url } = sc.upstreamFor(ws, filed);
  return `この構成では Switchboard への要望は上流に出します${url ? `: ${url}` : ""}`;
}

function startRefusal(sc: ProposalCtx, op: Extract<ConductOp, { op: "start" }>, ws: Workspace): string | null {
  if (sc.cfg.releaseOnly && (ws.kind === "meta" || inReleaseFolder(sc.cfg.home, ws.path))) return RELEASE_FOLDER_CLOSED;
  if (!existsSync(ws.path)) return "workspace のフォルダがありません";
  if (op.issue !== undefined && !storedIssueReader(sc.db).issue(ws.id, op.issue)) return `#${op.issue} はこの workspace のバックログの写しにありません`;
  return null;
}

/** Whether another stage of the same Issue can start now instead of the refused one (`advance`, then `close`, then `check`). */
export function otherStage(sc: ProposalCtx, ws: Workspace, item: BacklogItem, refused: "advance" | "check" | "close"): { do: "advance" | "check" | "close"; action: BacklogAction } | null {
  const refusedAction = actionOf(item, refused);
  for (const asked of ["advance", "close", "check"] as const) {
    const choice = sc.stageRefusal({ ws, item, action: asked });
    if ("error" in choice) continue;
    // a PBI waiting on a PR, an Issue or a date is not implemented by the replacement either
    if (choice.action === refusedAction || (choice.action === "complete" && isWaiting(item))) continue;
    // a status check that ran and has nothing new since is not offered again (`events` are all the item ever had)
    const last = asked === "check" ? sc.db.lastStageTask(ws.id, item.number) : null;
    if (last?.stage?.action === "check" && !item.events.some((e) => e.at > last.createdAt)) continue;
    return { do: asked, action: choice.action };
  }
  return null;
}

/** The sentence of a replacement proposal: which stage was refused, why, and which one is offered instead. */
export const replacedSentence = (refused: BacklogAction | undefined, why: string, other: BacklogAction): string =>
  `「${refused ? ACTION_NAME[refused] : ""}」は始められないので（${why}）、始められる「${ACTION_NAME[other]}」に替えた案です。`;

/** What holds a proposal that cannot start, what the person does about it, and the questions of theirs that hold it. */
export interface Stops { why: string; todo: string; askIds: string[] }

/**
 * What stops a refused operation: for a stage the item's waits, prerequisites and overlap, else the reason of the refusal
 * (`refusal`). What the person does: answers a question of theirs on the Issue or on what holds it (for a `send`, the
 * Task's), mends a withdrawn / missing / cyclic prerequisite, or resolves a conflict. `item` is a stage's stored Issue.
 */
export function whatStops(op: ConductOp, item: BacklogItem | null, asks: Ask[], refusal: string): Stops {
  const mine = myTurnAsks(asks);
  if (op.op === "send") {
    const own = mine.filter((a) => a.task?.id === op.taskId);
    return { why: refusal, todo: own.length ? "その Task の問いに答える" : NO_ASK, askIds: own.map((a) => a.id) };
  }
  if (op.op !== "stage" || !item) return { why: refusal, todo: NO_ASK, askIds: [] };
  const stops: string[] = [];
  const [held] = heldIn([item], "implement");
  if (held) for (const [label, of] of HELD_LINES) {
    const named = of(held.pending, held.stuck);
    if (named.length) stops.push(`${label}: ${named.map(heldWhy).join("・")}`);
  }
  if (item.waitsUntil && !item.waitsUntil.met) stops.push(`期日待ち: ${item.waitsUntil.at} まで`);
  if (isOverlapped(item)) stops.push(...overlapLine([item]));
  const unmet = [...item.waits, ...item.prereqs].filter((x) => x.state !== "met");
  const holders = (item.overlap?.hits ?? []).flatMap((h) => [Number(/#(\d+)/.exec(h.ref)?.[1]), h.pbi, h.turn]);
  const related = new Set([item.number, ...unmet.map((x) => x.number), ...holders]);
  const numberOf = (a: Ask) => [a.issue?.number, a.pbi?.number, a.task?.stageIssue].find((n) => typeof n === "number" && related.has(n));
  // the same number in another workspace is another Issue
  const own = mine.flatMap((a) => { const n = a.workspace?.id === op.workspaceId ? numberOf(a) : undefined; return n === undefined ? [] : [{ id: a.id, n }]; });
  const todo = own.length ? `${[...new Set(own.map((x) => `#${x.n}`))].join("・")} の問いに答える` : unmet.some(toMend) ? "前提の行を直す" : item.sync.conflicts.length ? "Backlog で競合を解消する" : NO_ASK;
  return { why: stops.length ? stops.join(" / ") : refusal, todo, askIds: own.map((x) => x.id) };
}

/** A prerequisite only its line can settle; one whose release cannot be told yet (`unknown`) is no work of the person's. */
const toMend = (x: BacklogItem["waits"][number] | BacklogItem["prereqs"][number]): boolean =>
  x.state === "withdrawn" || x.state === "missing" || x.state === "cycle" || (x.state === "unknown" && x.kind === "issue" && "need" in x && x.need === "release");

const NO_ASK = "ありません（この件であなたの返事を待つ問いは無い）";
