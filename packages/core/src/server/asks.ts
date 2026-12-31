import { seenGrantHeads, shownGrantHeads, storedOpenHead, withGrantHeads } from "./ask-grant-heads.ts";
import { isWorkMachine, otherMachineOf } from "../machine.ts";
import { existsSync } from "node:fs";
import { configAsks } from "./workspace-config.ts";
import { personWait, taskLane, type RunnerId, type AnswerPolicy, type Ask, type AskAnswer, type AskAnswerInput, type AskAnswerResult, type AskChanged, type AskBatch, type Backlog, type BacklogItem, type PolicyInput, type PolicySubject, type StopRecord, type Task, choiceKey, isRecommendedChoice } from "@switchboard/protocol";
import { subjectsOf } from "../approval.ts";
import { unusableWorkspaces } from "../workspace-clone.ts";
import { grantHeadKey, parseMergeGrants, type GrantHeads } from "../merge-grants.ts";
import { readQueue } from "../backlog-queue.ts";
import { queueStallAsk, staleGrant } from "../queue-stall.ts";
import { proceedAnswerLine } from "../backlog-comments.ts";
import { readStoredRecords, storedEnds } from "../backlog-stored.ts";
import type { Db } from "../db.ts";
import { TURN_DONE } from "../task-status.ts";
import { ACTION_FOR_STAGE } from "../backlog-item.ts";
import { answerStoredConfirmation, answerStoredDecision, BacklogEditError, holdStoredDecision, isWithdrawnAsk, QUESTION_WITHDRAWN } from "../backlog-edit.ts";
import { overlapLine, isOverlapped } from "../backlog-overlap.ts";
import { heldByQuestion, unconfirmedReason } from "../backlog-pick.ts";
import { drainNote, promotionNote, tagCiNote, diskNote } from "../promotion.ts";
import { AFTER_KEY, lastStopMark, reduceStops } from "../stops.ts";
import { markUsual, usualWaits } from "../wait-usual.ts";
import { dbPeers, holderOwner, markWaitFacts, ownerReads, refKey, refOwners, taskOwner, waitMarkEnv } from "../wait-owner.ts";
import { dependsResumePrompt } from "../depends-resume.ts";
import { ResumeSupersededError } from "../tasks/state.ts";
import { askedVerdict, GATE_PREFIX, gateAsks } from "../asks-gate.ts";
import { onceEach, withTier } from "../asks-tier.ts";
import { REPLY_PREFIX, replyAsks } from "../asks-reply.ts";
import { stopsAnswered } from "../stop-answer.ts";
import { approvalBatches, approvalWindowNote, awsStillWaiting, BatchAnswers } from "../approval-batch.ts";
import { awsSessionStopId, resumeAwsSession } from "../aws-session.ts";
import { awsLoginTarget } from "./logins.ts";
import { ASK_HISTORY_MS, ON_HOLD_RESUME, REPLY_SOURCE_LABEL, askIdBase, asksFromBacklog, stopAskId, asksFromTasks, blockersOf, dedupeAsks, policyPbi, proceedingAsks, rankAsks, grantOfChoice, questionsChosen, questionsReply, resumeOfTask, withGone, type GoneFacts, type PolicyEnv, type PrFacts, type SummaryAsk } from "../asks.ts";
import { LATER_KEY, setLater, withDeferred, type Later } from "../asks-deferred.ts";
import { readPrFacts } from "../remote-heads.ts";
import { gateRecordsOf, STACK_GATE_LOOKBACK_MS } from "../gate-records.ts";
import { closedHits, noticeAsks, type NoticeRecord } from "../asks-notices.ts";
import { boundsOf, metStopOf, metStopsOf, readWaitFiles, refreshTaskWaits, stoppedWait, stopsOfWait, WAIT_CLEAR_CHOICE, WAIT_CONTINUE_CHOICE, WAIT_CONTINUED_ACTION, WAIT_KEPT_ACTION, WAIT_STOP_CHOICE, WAIT_STOPPED_ACTION, waitAnswerAction, waitMetOfAskId, waitOfAskId, waitsDirOf, wokenCutStops } from "../waits.ts";
import { checkPolicy, matchPolicies, readPolicies, recordUse, subjectChanges, writePolicies } from "../policies.ts";
import { listRefusedDeltas } from "../uplink-s3.ts";
import { listWorkMachines } from "../work-machine-bundle.ts";
import { listRefused } from "../backlog-upbox.ts";
import type { ServerContext, ServerContextInit } from "./context.ts";

/** A start that failed after an answer, by the question's id: kept in `ask_answers` for a day. */
export const failed = (sc: Pick<ServerContext, "db">, id: string) => sc.db.askAnswer(id)?.failure ?? null;

/** What the saved policies need from the daemon: the subject of a tool approval and the Knowledge confirm rules. */
export const policyEnv = (sc: Pick<ServerContext, "db" | "approval">, b: Backlog): PolicyEnv => ({
  policies: readPolicies(sc.db),
  pbiOpen: (n) => b.items.some((i) => i.number === n),
  approval: (a) => {
    const t = sc.db.getTask(a.taskId);
    if (!t || (a.kind !== "exec" && a.kind !== "write")) return { subject: null, confirmHit: null };
    const ev = { t: "permission.ask" as const, id: a.id, kind: a.kind, tool: a.tool, input: a.input, detail: a.detail };
    const s = subjectsOf(ev, t);
    const confirmHit = sc.approval.confirmHit(t, ev);
    return { subject: s.blocked || s.values.length !== 1 ? null : { kind: "approval", op: a.kind, target: s.values[0]!, conditions: [], head: null }, confirmHit };
  },
  confirm: (workspaceId, command) => {
    const sp = command.indexOf(" ");
    return sc.approval.confirmOf(workspaceId, "decision", command.slice(0, sp), command.slice(sp + 1));
  },
});

/**
 * The questions now: the open ones and those answered / resolved within the day, one per
 * question, from the stored backlog (no GitHub call) and the Tasks.
 */
/**
 * A policy that did not apply because the PR's head changed, by the question's id: the list does not read PRs, so
 * the difference is kept when applying read it, and shown as the question's `previous` until it is answered or gone.
 */
/**
 * A decision's id names its answer's time, so the question a policy answered shows under another id once the answer is
 * read back: each use of a decision is tied to the answered question of its Issue, in order, and kept.
 */
export const tieAnswers = (sc: Pick<ServerContext, "db">, all: Ask[]) => {
  const list = readPolicies(sc.db);
  const claimed = new Set(list.flatMap((p) => p.uses.flatMap((u) => (u.answered ? [u.answered] : []))));
  const open = list.flatMap((p) => p.uses.filter((u) => !u.answered && u.askId.startsWith("decision:")).map((u) => ({ p, u }))).sort((x, y) => x.u.at - y.u.at);
  if (!open.length) return;
  let changed = false;
  for (const { p, u } of open) {
    const found = all.filter((a) => a.state === "answered" && a.kind === "decision" && askIdBase(a.id) === askIdBase(u.askId) && !claimed.has(a.id) && a.changedAt >= u.at - 60_000).sort((x, y) => x.changedAt - y.changedAt)[0];
    if (!found) continue;
    claimed.add(found.id);
    u.answered = found.id;
    void p;
    changed = true;
  }
  if (changed) writePolicies(sc.db, list);
};

/**
 * The daemon's notices from the current state: a workspace a Task cannot use (a rebuild that cloned it
 * from elsewhere, or could not). Their first sight and resolution are kept in one setting, written only when they move.
 */
export const currentNotices = (sc: Pick<ServerContext, "db" | "cfg" | "opts" | "NOTICES_KEY" | "promotionHold" | "busyTasks" | "drainHold" | "promotionDrain" | "metaWorkspace">, now: number, batches: AskBatch[], asks: Ask[]): Ask[] => {
  let unusable: ReturnType<typeof unusableWorkspaces> = [];
  try {
    unusable = unusableWorkspaces(sc.db, sc.opts.gitOrigin);
  } catch (e) {
    console.warn(`workspaces: could not check the checkouts: ${String((e as Error).message ?? e)}`);
  }
  const had = sc.db.getSetting<NoticeRecord>(sc.NOTICES_KEY, {});
  const where = (id: string) => {
    const w = sc.db.getWorkspace(id);
    return w ? { id: w.id, name: w.name } : null;
  };
  // a disabled scan's last findings are still there: only a clean result resolves them
  const scans = sc.db.listSchedules().filter((s) => s.action === "secret-scan").map((s) => ({ schedule: { id: s.id, title: s.title }, workspace: where(s.workspaceId), result: s.lastResult }));
  // approval-window: once a firing ran, the batches still waiting, as of now
  const windows = sc.db.listSchedules().filter((s) => s.action === "approval-window" && s.enabled && s.lastResult).map((s) => ({ schedule: { id: s.id, title: s.title }, workspace: where(s.workspaceId), note: approvalWindowNote(batches, asks) }));
  // the same firing: the newest tag held for running Tasks since before it fired
  const promotions = sc.db.listSchedules().filter((s) => s.action === "approval-window" && s.enabled && s.lastRunAt).map((s) => ({ schedule: { id: s.id, title: s.title }, workspace: where(s.workspaceId), note: promotionNote(sc.promotionHold, sc.busyTasks(), s.lastRunAt, now) }));
  // a promotion that waited past its limit for the Tasks: told at once, by itself (no Task is cut for it)
  sc.drainHold();
  const meta = sc.metaWorkspace();
  const drain = { note: drainNote(sc.promotionDrain, sc.db.listWorkingTasks("gate"), now), workspace: meta ? { id: meta.id, name: meta.name } : null };
  // a tag the tag CI holds back: told at once too (no Task ending brings it in)
  const tagCi = { note: tagCiNote(sc.promotionHold), workspace: drain.workspace };
  // a tag held for lack of room on the disk: told the same way
  const disk = { note: diskNote(sc.promotionHold), workspace: drain.workspace };
  // what a work machine put and this instance passed over (none without registered machines)
  const refused = [...listRefusedDeltas(sc.db), ...listRefused(sc.db).flatMap((r) => (r.machine ? [{ machine: r.machine, key: r.key, reason: r.reason }] : []))];
  // a host CLI's version not put in; a version that went in after it settles it (the notice resolves), `untested` and `waiting` are not told
  const cliRefused = (["claude", "codex"] as const).flatMap((runner) => {
    const r = sc.db.lastCliUpdate(runner, "refused");
    const done = sc.db.lastCliUpdate(runner, "installed");
    return r && !(done && done.id > r.id) ? [{ runner, version: r.toVersion, reason: r.reason, current: r.fromVersion, at: r.at }] : [];
  });
  // a work machine's first intake that failed its memory check (its record's item 5; a machine with no record has none)
  const firstIntake = listWorkMachines(sc.cfg.home).flatMap((m) => { const c = m.checks?.find((x) => x.item === 5); return c && !c.ok ? [{ machine: m.name, at: c.at }] : []; });
  const noticed = noticeAsks({ unusable, scans, windows, promotions, drain, tagCi, disk, refused, firstIntake, cliRefused, now }, had);
  if (noticed.record !== had) sc.db.setSetting(sc.NOTICES_KEY, noticed.record);
  return noticed.asks;
};

/** The page of the PR or Issue `key` (`pr#N` / `issue#N`): a PR's on GitHub, a stored Issue's; null = it cannot be told. */
const pageOf = (db: Db, reads: ReturnType<typeof ownerReads>, workspaceId: string, key: string): string | null => {
  const source = db.getWorkspaceBacklogSource(workspaceId);
  if (!source) return null;
  const [kind, n] = key.split("#");
  if (kind !== "pr") return reads.issue(source, Number(n))?.url ?? null;
  return source.service === "github" ? `https://${source.host}/${source.repository}/pull/${n}` : null;
};

/** Who has what a PBI waits for (`Ask.holders`); a read that fails leaves that one without, not the list of questions. */
const waitHolders = (db: Db, reads: ReturnType<typeof ownerReads>, now: number) => (workspaceId: string, key: string) => {
  try {
    return { url: pageOf(db, reads, workspaceId, key), owner: holderOwner(db, workspaceId, key, now, reads) };
  } catch (e) {
    console.warn(`asks: could not read who has ${key}: ${String((e as Error).message ?? e)}`);
    return null;
  }
};

/**
 * The notice of a stalled backlog queue (queue-stall.ts), with the PBIs and links read from the stored records of the
 * workspaces it names, and whether a stop asks again for a PR the person allowed its Task (`staleGrant`: the person's
 * grant to that Task is on record with a head, so its head has moved). None while the queue is not stalled, and
 * none when a record cannot be read (as the other notices).
 */
const queueStallNotice = (sc: Pick<ServerContext, "db" | "settings" | "queueRunning">, asks: Ask[], now: number, reads: ReturnType<typeof ownerReads>): Ask[] => {
  try {
    const queue = readQueue(sc.db);
    if (!queue.enabled || !queue.stall) return [];
    const stored = new Map<string, ReturnType<typeof readStoredRecords>>();
    const recordsOf = (id: string) => {
      if (!stored.has(id)) {
        const w = sc.db.getWorkspace(id);
        stored.set(id, w ? readStoredRecords(sc.db, w) : null);
      }
      return stored.get(id)!;
    };
    const issueOf = (w: string, n: number) => recordsOf(w)?.issues.find((i) => i.number === n) ?? null;
    const pbiOf = (w: string, n: number) => {
      const i = issueOf(w, n);
      return i ? { number: i.number, title: i.title, url: i.url } : null;
    };
    const refUrl = (w: string, ref: string) => {
      const key = refKey(ref);
      return key ? pageOf(sc.db, reads, w, key) : null;
    };
    const staleOf = (a: Ask) => staleGrant(a, a.workspace ? (sc.db.getWorkspaceBacklogSource(a.workspace.id)?.repository ?? null) : null, (taskId, repo, kind, target) => sc.db.lastOwnerGrant(taskId, repo, kind, target));
    const ownerOf = refOwners(sc.db, now, reads);
    const taskOf = (taskId: string) => taskOwner(sc.db, taskId, now);
    const ask = queueStallAsk({ queue, running: sc.queueRunning(queue), limitMs: sc.settings().quotaAndResume.queueStallMs, now, asks, pbiOf, refUrl, ownerOf, taskOf, staleGrant: staleOf, workspaceName: (id) => sc.db.getWorkspace(id)?.name ?? null });
    return ask ? [ask] : [];
  } catch (e) {
    console.warn(`queue: could not read the stall: ${String((e as Error).message ?? e)}`);
    return [];
  }
};

/**
 * What the Task's summary read the person is asked in its last reply: only while that reply is the Task's last word — the Task is
 * between turns and the summary read up to the end of the last turn. null = it read that reply and nothing is asked in it;
 * undefined = not read (a summary made before `ask` was read or mid-turn, one behind the last turn, a turn in progress or failed).
 */
const summaryAskOf = (db: Db, taskId: string, lastReply: (taskId: string) => ReturnType<Db["lastReply"]>): SummaryAsk | null | undefined => {
  const t = db.getTask(taskId);
  if (!t || !TURN_DONE.has(t.status)) return undefined;
  const stored = db.taskSummary(taskId);
  const ask = stored?.summary?.ask;
  if (ask === undefined) return undefined;
  const end = lastReply(taskId);
  return end && stored!.seq >= end.seq ? ask : undefined;
};

/**
 * An AWS batch shows its runner's login as it is in memory (the URL and code of a login in progress; never kept anywhere
 * else) and whether a login command is saved (its text is not shown). Other batches pass as they are.
 */
const withAwsLogin = (sc: Pick<ServerContext, "awsLogins" | "settings">, batches: AskBatch[]): AskBatch[] =>
  batches.map((b) => {
    if (b.kind !== "aws" || !b.runner) return b;
    const v = sc.awsLogins.get(b.runner as RunnerId);
    const awsLogin = v ? { state: v.state, ...(v.url ? { url: v.url } : {}), ...(v.code ? { code: v.code } : {}), ...(v.error ? { error: v.error } : {}) } : null;
    return { ...b, awsLogin, awsCommand: awsLoginTarget(sc, b.runner) !== null };
  });

/** The questions of `currentAsks` from a backlog already read: nothing here waits. */
export const asksOf = (sc: Pick<ServerContext, "db" | "grantPrs" | "shownHeads" | "policyEnv" | "tasks" | "failed" | "mockupsOf" | "approvalPendingOf" | "tieAnswers" | "headMisses" | "batchAnswers" | "currentNotices" | "settings" | "queueRunning" | "awsLogins">, b: Backlog): { backlog: Backlog; asks: Ask[]; batches: AskBatch[] } => {
  const now = Date.now();
  const live = new Map([...sc.db.listTasksUpdatedSince(now - ASK_HISTORY_MS), ...sc.db.listTasksWithResume(), ...sc.db.listTasksByStatus("waiting"), ...sc.db.listTasksByStatus("running"), ...sc.db.listTasksWithWaits(), ...sc.db.listTasksNeedingPerson(), ...sc.db.listTasksOnWaits()].filter((t) => t.origin !== "conductor").map((t) => [t.id, t]));
  const policy = sc.policyEnv(b);
  // each Task's stop records are read and reduced once in this call: asksFromTasks asks for a Task's stops several times, and the batches below read the same records
  const recorded = new Map<string, ReturnType<typeof sc.db.listStopRecords>>();
  const recordsOf = (id: string) => recorded.get(id) ?? recorded.set(id, sc.db.listStopRecords([id])).get(id)!;
  const reduced = new Map<string, ReturnType<typeof reduceStops>>();
  // a Task's last reply and what its summary read are read once too: the questions are built and tiered from them
  const replyOf = onceEach((id: string) => sc.db.lastReply(id));
  const lastReply = (id: string) => replyOf(id)?.text ?? null;
  const readAsk = onceEach((id: string) => summaryAskOf(sc.db, id, replyOf));
  const summaryAsk = (id: string) => readAsk(id) ?? null;
  const tiered = (asks: Ask[]) => withTier(asks, { summaryAsk: readAsk });
  let usual: ReturnType<typeof usualWaits> | undefined;
  let markEnv: ReturnType<typeof waitMarkEnv> | undefined;
  const fromTasks = asksFromTasks({
    approvals: sc.tasks.pendingApprovals(),
    tasks: [...live.values()],
    lastTurnQuestions: (id) => sc.db.lastTurnQuestions(id),
    permissionEvents: (ids) => sc.db.listPermissionEvents(ids),
    stops: (t) => reduced.get(t.id) ?? reduced.set(t.id, reduceStops(recordsOf(t.id))).get(t.id)!,
    stopMark: (t) => {
      const mark = lastStopMark(recordsOf(t.id));
      return mark && { ...mark, ...markWaitFacts(sc.db, t, mark, recordsOf(t.id), now, (markEnv ??= waitMarkEnv(sc.settings().quotaAndResume.waitLimitMs))), laterStage: laterStageOf(sc.db, t), usual: markUsual(sc.db, () => (usual ??= usualWaits(sc.db, now)), mark.conditions, recordsOf(t.id)) };
    },
    workspaceName: (id) => sc.db.getWorkspace(id)?.name ?? null,
    now,
    peer: dbPeers(sc.db),
    resumeFailures: sc.failed,
    policy,
    mockups: sc.mockupsOf,
    lastReply,
    summaryAsk,
  });
  // a question whose target is gone (its Issue closed, its PR ended, a newer stage Task of the Issue done) is over; each workspace's records are read when one is asked about
  const ends = new Map<string, ReturnType<typeof storedEnds>>();
  const gone: GoneFacts = {
    endOf: (w, n) => (ends.get(w) ?? ends.set(w, storedEnds(sc.db, { id: w })).get(w)!)(n),
    newerStageDone: (w, n, taskId) => {
      const last = sc.db.lastStageTask(w, n);
      const mine = sc.db.getTask(taskId);
      return last && mine && last.id !== taskId && last.createdAt > mine.createdAt && last.status === "done" && personWait(last) !== "needs" ? last.updatedAt : null;
    },
    jobEnded: (id) => {
      const j = sc.db.getJob(id);
      return j && j.status !== "running" ? (j.endedAt ?? j.startedAt) : null;
    },
    laterRunDone: (id) => sc.db.laterScheduleTaskDone(id),
  };
  // the stored Issues and PRs the owners are read from, once for the wait rows and the stall's notice
  const reads = ownerReads(sc.db);
  const built = withGone([...asksFromBacklog(b.items, now, { holderOf: waitHolders(sc.db, reads, now), approvalPending: sc.approvalPendingOf(), resumeFailures: sc.failed, policy, mockups: sc.mockupsOf, startedBy: (w, n) => sc.db.askAnswer(`started:${w}#${n}`)?.result?.ask?.resume?.taskId ?? null, lastReply, summaryAsk, taskOf: (id) => sc.db.getTask(id) }), ...fromTasks], gone, now);
  // a Task that needs the person and has no question of its own is a line of its own; a stage Task's newest sibling is read too, as it may have taken the work over
  const siblings = [...live.values()].flatMap((t) => (taskLane(t) === "needs" && t.workspaceId && t.stage?.issue != null ? (sc.db.lastStageTask(t.workspaceId, t.stage.issue) ?? []) : []));
  const later = sc.db.getSetting<Later>(LATER_KEY, {});
  const allTasks = [...new Map([...live.values(), ...siblings].map((t) => [t.id, t])).values()];
  // a Task whose merge verdict stopped to ask has the question of that verdict in place of the "返事待ち" line: the head stored of the PR has to be the one the verdict judged
  const gated = withGone(gateAsks({ tasks: allTasks, asks: withDeferred(built, later), lastGate: (ids) => sc.db.lastGateJobs(ids), prHead: (w, repo, pr) => storedOpenHead(sc.db, w, repo, pr), workspaceName: (id) => sc.db.getWorkspace(id)?.name ?? null, lastReply }), gone, now);
  const replies = withGone(replyAsks({ tasks: allTasks, asks: withDeferred([...built, ...gated], later), markKey: (t) => lastStopMark(recordsOf(t.id))?.key ?? null, lastReply, workspaceName: (id) => sc.db.getWorkspace(id)?.name ?? null, summaryAsk }), gone, now);
  // the confirmations the person put off: read once for both rankings below
  // a question the queue waits on for a PBI's 実装 is the person's: read from the same items the queue picks from
  const heldPbis = heldByQuestion(b.items);
  const unfolded = [...proceedingAsks(b.proceeding ?? [], now, { mockups: sc.mockupsOf, holds: (q) => heldPbis.get(`${q.workspaceId}#${q.issue.number}`) ?? [] }), ...built, ...gated, ...replies];
  const all = rankAsks(tiered(withDeferred(dedupeAsks(unfolded), later, unfolded)), b.items);
  sc.tieAnswers(all);
  for (const id of sc.headMisses.keys()) if (!all.some((a) => a.id === id && (a.state === "open" || a.state === "held"))) sc.headMisses.delete(id);
  const asks = all.map((a) => (sc.headMisses.has(a.id) ? { ...a, policy: { ...a.policy, previous: sc.headMisses.get(a.id)! } } : a));
  // the same stop records as above, each Task's own
  const batches = withAwsLogin(sc, sc.batchAnswers.decorate(approvalBatches([...live.values()].map((t) => ({ task: t, records: recordsOf(t.id) })), asks)));
  // the daemon's notices last: one of them reads the batches
  // the second pass folds nothing new of a Task's (it adds notices), so the grants are still read from before the first fold
  return { backlog: b, asks: rankAsks(tiered(withDeferred(dedupeAsks([...asks, ...sc.currentNotices(now, batches, asks), ...queueStallNotice(sc, asks, now, reads), ...configAsks(sc, now)]), later, unfolded)), b.items).map((a) => withGrantHeads(sc, a)), batches };
};

export const currentAsks = async (sc: Pick<ServerContext, "readBacklog" | "grantPrs" | "shownHeads" | "db" | "policyEnv" | "tasks" | "failed" | "mockupsOf" | "approvalPendingOf" | "tieAnswers" | "headMisses" | "batchAnswers" | "currentNotices" | "settings" | "queueRunning" | "awsLogins" | "lastAsks">): Promise<{ backlog: Backlog; asks: Ask[]; batches: AskBatch[] }> => {
  const backlog = await sc.readBacklog(false);
  // the list and the questions are two long computations: what waits (a request, `/api/health`) is let through between
  // them. A timer, not `setImmediate`: measured, the latter runs before the waiting requests are read
  await Bun.sleep(1);
  const read = asksOf(sc, backlog);
  // kept for the look for nudges, which then does not read them again (conductor-nudges.ts); not in `asksOf`, whose other
  // caller reads the backlog without the `（リリース）` answers
  sc.lastAsks = { at: Date.now(), asks: read.asks, backlog: read.backlog };
  return read;
};

/** A stage Task's permission stop with a tool approval waiting is answered by that approval, not refused. */
export const approvalPendingOf = (sc: Pick<ServerContext, "tasks" | "db">) => {
  const approving = sc.tasks.pendingApprovals().map((a) => sc.db.getTask(a.taskId)).filter((t) => t !== null);
  return (i: BacklogItem) => approving.some((t) => t.workspaceId === i.workspaceId && t.stage?.issue === i.number);
};

/** A Task's answer as it goes on now: its resume read again from the Task (running, the usage limit, failed). */
export const nowOf = (sc: Pick<ServerContext, "db" | "failed">, r: AskAnswerResult): AskAnswerResult => {
  const a = r.ask;
  // a stop of a Task, with an Issue or without, goes on as that Task, whether answered in words or by its grant
  const t = a && a.task && a.state === "answered" && a.kind !== "wait" && (!a.issue || a.kind === "stop") ? sc.db.getTask(a.task.id) : null;
  return t && a ? { ...r, ask: { ...a, resume: resumeOfTask({ task: t, repliedAt: a.changedAt, failure: sc.failed(a.id) }) } } : r;
};

const stoppedAlready = (): { status: number; body: object } => ({ status: 200, body: { ask: null, already: true, changes: [] } satisfies AskAnswerResult });

// What an answer answered, by the question's id, is `ask_answers` for a day: a resend whose reply was lost gets it again, nothing written twice.

/**
 * Answers a question for a wait past its limit on the Task's own open stops that make that wait (`stopsOfWait`); no
 * reply goes to the Task. 止める resolves them, so nothing resumes the Task when what it waited for ends; 待ち続ける
 * leaves them open with an action the wait's limit counts again from. The Task's waits are worked out again at once,
 * so the question is gone from the open ones. Nothing is written when the choice or the stops are no longer there (409).
 */
const answerWait = (sc: Pick<ServerContext, "db" | "tasks" | "settings" | "broadcast" | "cfg">, ask: Ask, answer: AskAnswer): { status: number; body: object } => {
  const changed = (error: string, current: Ask | null) => ({ status: 409, body: { error, changes: [error], current } satisfies AskChanged });
  if (answer.kind !== "choice" || !ask.answers.includes("choice") || !ask.choices.includes(answer.choice)) return changed("選択肢が変わりました", ask);
  const task = ask.task ? sc.db.getTask(ask.task.id) : null;
  const key = ask.wait?.key;
  const stopping = answer.choice === WAIT_STOP_CHOICE;
  // a stop being retried stays the daemon's to move: written again as it is, it would be taken for one more retry.
  // Only a stop under the Task's own id is written again (`recordStop` names it `<task>/<id>`): another would become a new stop
  const stops = task && key !== undefined ? stopsOfWait(sc.db.listStopRecords([task.id]), task.id, key).filter((s) => s.id.startsWith(`${task.id}/`) && (stopping || s.state !== "retrying")) : [];
  if (task && key !== undefined && !stops.length && stopping && stoppedWait(sc.db.listStopRecords([task.id]), task.id, key)) return stoppedAlready();
  if (!task || otherMachineOf(task) || key === undefined || !stops.length) return changed("問いがもうありません", null);
  const now = Date.now();
  for (const s of stops) {
    const actions = [...s.actions, { attempt: s.actions.length + 1, at: now, what: waitAnswerAction(stopping ? WAIT_STOPPED_ACTION : WAIT_KEPT_ACTION, key), ok: true }].slice(-20);
    const { id, work: _work, at: _at, answer: _answer, ...rest } = s;
    // 止める is the stop reported again as resolved, so what follows a stop's end follows (a planned resume is taken back).
    // 待ち続ける only adds its action to the record: reported again, a runner's limit would be planned again and the Task resumed
    if (stopping) sc.tasks.recordStop(task.id, { ...rest, id: id.slice(task.id.length + 1), state: "resolved", actions });
    else sc.tasks.recordStopEvent(task.id, { ...s, actions, at: now });
  }
  const after = sc.db.getTask(task.id) ?? task;
  refreshTaskWaits({ db: sc.db, bounds: () => boundsOf(sc.settings().quotaAndResume), broadcastTask: (t) => sc.broadcast({ type: "task.updated", task: t }) }, after, { files: readWaitFiles(waitsDirOf(sc.cfg.home)).waiting.get(task.id) ?? [], lastEventAt: sc.tasks.lastEvents().get(task.id) ?? null, hook: sc.tasks.lastHooks().get(task.id) ?? null, queue: sc.tasks.queueWait(), refusal: sc.tasks.queueRefusal(task.id) }, now);
  return { status: 200, body: { ask: { ...ask, state: "answered", changedAt: now, answers: [] }, already: false, changes: [] } satisfies AskAnswerResult };
};

/** Whether a later stage Task of the Task's Issue exists (`Db.lastStageTask` reads every Task, however old): 続ける would not belong to this one. */
const laterStageOf = (db: ServerContext["db"], t: Pick<Task, "id" | "workspaceId" | "stage">): boolean => t.stage?.issue != null && t.workspaceId !== null && (db.lastStageTask(t.workspaceId, t.stage.issue)?.id ?? t.id) !== t.id;


/**
 * Answers the question for a stop whose conditions all met (`waitmet:`), on every open stop of the Task whose conditions
 * all met, read again here and not taken from the question (the question names only the newest series): 片づける is 止める
 * (the stops are resolved, nothing resumes them); 続ける records them resolved first, as `resumeDepends` does, and only then
 * sends the one turn that says what was met, so a second answer, or the next `resumeDepends`, finds no open stop and sends
 * nothing. A turn that cannot be sent puts the stops back to waiting with the reason. 続ける is refused once a later stage
 * Task of the Task's Issue exists. Nothing is written when the choice or the stop is no longer there (409).
 */
const answerWaitMet = async (sc: Pick<ServerContext, "db" | "tasks">, ask: Ask, answer: AskAnswer): Promise<{ status: number; body: object }> => {
  const changed = (error: string, current: Ask | null) => ({ status: 409, body: { error, changes: [error], current } satisfies AskChanged });
  if (answer.kind !== "choice" || !ask.answers.includes("choice") || !ask.choices.includes(answer.choice)) return changed("選択肢が変わりました", ask);
  const named = waitMetOfAskId(ask.id);
  const task = named ? sc.db.getTask(named.taskId) : null;
  const records = task && named && !otherMachineOf(task) ? sc.db.listStopRecords([task.id]) : [];
  // the stop the question names, and every other open stop of the Task whose conditions all met: one answer settles them
  // all, so none is left waiting unasked (the question names only the newest series) and no older id of a series stays open
  const stops = task && named && metStopOf(records, task.id, named.key) ? metStopsOf(records, task.id) : [];
  if (!task || !stops.length) return changed("問いがもうありません", null);
  const now = Date.now();
  const report = (stop: StopRecord, state: "resolved" | "waiting", what: string, ok: boolean) => {
    const { id, work: _work, at: _at, answer: _answer, ...rest } = stop;
    return { ...rest, id: id.slice(task.id.length + 1), state, actions: [...stop.actions, { attempt: stop.actions.length + 1, at: now, what, ok }].slice(-20) };
  };
  const recordAll = (state: "resolved" | "waiting", what: string, ok: boolean) => stops.forEach((s) => sc.tasks.recordStop(task.id, report(s, state, what, ok)));
  const done = { ask: { ...ask, state: "answered" as const, changedAt: now, answers: [] }, already: false, changes: [] } satisfies AskAnswerResult;
  if (answer.choice === WAIT_CLEAR_CHOICE) {
    recordAll("resolved", waitAnswerAction(WAIT_STOPPED_ACTION, ask.id), true);
    return { status: 200, body: done };
  }
  if (answer.choice !== WAIT_CONTINUE_CHOICE) return changed("選択肢が変わりました", ask);
  // a later stage Task took the work over since the question was read: 続ける is not this Task's any more
  if (laterStageOf(sc.db, task)) return changed("同じ Issue の後の工程 Task が始まっています。片づけるで答えてください", ask);
  const conditions = stops.flatMap((s) => s.conditions);
  const keys = [...new Set(conditions.map((c) => c.key).filter((k) => k !== AFTER_KEY))];
  const afters = [...new Set(conditions.filter((c) => c.key === AFTER_KEY).map((c) => c.value))];
  recordAll("resolved", waitAnswerAction(WAIT_CONTINUED_ACTION, ask.id), true);
  try {
    await sc.tasks.send(task.id, dependsResumePrompt(keys, afters), { daemon: true });
  } catch (e) {
    // a turn that came first (a reply, a planned resume) goes on without this one; any other failure puts the stop back
    if (!(e instanceof ResumeSupersededError)) {
      const why = String((e as Error)?.message ?? e).slice(0, 150);
      recordAll("waiting", `続きを送れなかった: ${why}`, false);
      return { status: 409, body: { error: `続きを送れませんでした: ${why}`, changes: [], current: ask } satisfies AskChanged };
    }
  }
  return { status: 200, body: done };
};

/**
 * The person's own input in an answer to an Issue's question, apart from the lines the app puts in front of it: the chosen
 * option's own line (before its ` — 許可: `), its sentence and the memo, or the text; each a message of its own.
 * The Task wrote the option's own line, so it is never a whole message of fixed sentences: it is marked as the option
 * (`選択肢: …`), which leaves the sentence read at the end of a line (a merge outside the gate) read there as it always
 * was, and the ask sentence, read only from a whole message (`whole` in `merge-grants.ts`), unread.
 */
const ownParts = (answer: AskAnswer): string[] => {
  if (answer.kind === "choice") {
    const line = answer.choice.split(/ — 許可[:：]/)[0]?.trim();
    // a quoted option (`> …`) gives nothing, as before, its ` — 許可: ` sentence included: only the memo is the person's
    const quoted = answer.choice.trimStart().startsWith(">");
    return [quoted || !line ? null : `選択肢: ${line}`, quoted ? null : grantOfChoice(answer.choice), answer.note?.trim()].filter((p): p is string => !!p);
  }
  return (answer.kind === "text" || answer.kind === "confirm" ? [answer.text?.trim()] : []).filter((p): p is string => !!p);
};

/**
 * A stop's question gone (folded into another stop's card, or the stop changed its reason): the open question of another
 * stop of the same work (Task or Issue), which is what that work asks now. null for any other kind, or when none is open.
 */
const sameWork = (asks: Ask[], id: string): Ask | null => {
  const work = (x: string) => (x.startsWith("stop:") ? x.slice("stop:".length).split("|")[0]! : null);
  const w = work(id);
  return w === null ? null : (asks.find((a) => a.id !== id && work(a.id) === w && (a.state === "open" || a.state === "held")) ?? null);
};

/**
 * Answers one question of the backlog: checked against the question now (changed → 409 and nothing written),
 * written where it was asked (kept here and sent to GitHub), then — only after that, and unless a hold or something
 * an answer does not take away stands in the way — the work goes on through startStage.
 */
export const answerAsk = async (sc: Pick<ServerContext, "deviceAuths" | "currentAsks" | "db" | "shownHeads" | "answerGrantHeads" | "pendingGrantHeads" | "NOTICES_KEY" | "answerTask" | "metaWorkspace" | "opts" | "UPSTREAM_FAILED" | "policyGone" | "storedBacklog" | "storedBacklogReleased" | "basisLine" | "backlog" | "withActive" | "approvalPendingOf" | "startStage" | "tasks" | "settings" | "broadcast" | "cfg">, id: string, answer: AskAnswer, pre: { pr: number; facts: PrFacts } | null = null, by: AnswerPolicy | null = null, batch = false, via: "screen" | "api" = "api", person = false, words = false, seen?: AskAnswerInput["seenHeads"]): Promise<{ status: number; body: object }> => {
  const changed = (error: string, changes: string[], current: Ask | null) => ({ status: 409, body: { error, changes, current } satisfies AskChanged });
  const { asks } = await sc.currentAsks();
  const ask = asks.find((a) => a.id === id);
  if (!ask || (ask.state !== "open" && ask.state !== "held")) {
    const current = asks.find((a) => a.id !== id && askIdBase(a.id) === askIdBase(id) && (a.state === "open" || a.state === "held")) ?? (ask ? null : sameWork(asks, id));
    // 止める on a wait whose stop another wait's 止める already resolved: what was asked has happened
    const waited = ask || current ? null : waitOfAskId(id);
    if (waited && answer.kind === "choice" && answer.choice === WAIT_STOP_CHOICE && stoppedWait(sc.db.listStopRecords([waited.taskId]), waited.taskId, waited.key)) return stoppedAlready();
    const why = isWithdrawnAsk(sc.db, id) ? QUESTION_WITHDRAWN : ask ? "回答済みです" : current ? "問いが新しくなりました" : "問いがもうありません（対象の Issue が閉じたか、別の所で答えられました）";
    return changed(why, [why], current);
  }
  if (!ask.answers.length) {
    const why = ask.blockers.length ? ask.blockers.map((b) => b.detail) : ["この問いには画面から答えられません"];
    return changed("回答だけでは進められない問いです", why, ask);
  }
  // a daemon's notice: only a scan's is answered, by closing it as a false positive — the same findings stay closed
  if (ask.kind === "notice") {
    if (answer.kind !== "dismiss" || !ask.answers.includes("dismiss")) return { status: 422, body: { error: "このお知らせは閉じるだけです" } };
    const record = sc.db.getSetting<NoticeRecord>(sc.NOTICES_KEY, {});
    const key = Object.keys(record).find((k) => record[k]!.id === id);
    if (!key) return changed("お知らせが新しくなりました", ["お知らせが新しくなりました"], ask);
    sc.db.setSetting(sc.NOTICES_KEY, { ...record, [key]: { ...record[key]!, dismissed: closedHits(record[key]!), closed: true, resolvedAt: Date.now() } });
    // the question as it is after the answer: closed, so the screen keeps no button on it
    return { status: 200, body: { ask: { ...ask, state: "resolved", changedAt: Date.now(), answers: [] }, already: false, changes: [] } satisfies AskAnswerResult };
  }
  // a confirmation put off ("あとで") or taken back: kept in a setting, nothing is written to the Issue; it stays the same id
  if (ask.kind === "confirmation" && answer.kind === "hold") {
    const release = answer.release === true;
    const present = new Set(asks.filter((a) => a.kind === "confirmation").map((a) => a.id));
    sc.db.setSetting(LATER_KEY, setLater(sc.db.getSetting<Later>(LATER_KEY, {}), ask, release, Date.now(), present));
    return { status: 200, body: { ask: { ...ask, state: release ? "open" : "held", deferred: release ? null : "later" }, already: false, changes: [] } satisfies AskAnswerResult };
  }
  // a wait past its limit is answered on the stops that make the wait, with no reply to the Task
  if (ask.kind === "wait") return ask.id.startsWith("waitmet:") ? answerWaitMet(sc, ask, answer) : answerWait(sc, ask, answer);
  // a stop of a Task, with an Issue or without, is answered as a reply to that Task, in words or by its grant
  if (ask.task && (ask.kind === "stop" || (!ask.issue && (ask.kind === "approval" || ask.kind === "check")))) return sc.answerTask(id, ask, answer, by, via, words, seen);
  if (ask.kind !== "decision" && ask.kind !== "confirmation") return { status: 422, body: { error: `${ask.kind} の問いにはここから答えられません` } };
  if (!ask.answers.includes(answer.kind) || (answer.kind === "choice" && !ask.choices.includes(answer.choice))) return changed("選択肢が変わりました", ["選択肢が変わりました"], ask);
  if (answer.kind === "confirm" && !answer.ok && !answer.text) return { status: 400, body: { error: "違うときは理由を書いてください" } };
  // one the work went on from: `confirm` (or the recommended choice) leaves the work as it is; any other answer overturns it
  const same = !!ask.proceeding && ((answer.kind === "confirm" && answer.ok) || (answer.kind === "choice" && isRecommendedChoice(answer.choice, ask.recommendation)));
  if (same && !ask.recommendation) return { status: 409, body: { error: "この問いには推奨が書かれていません。選択肢か自由文で答えてください" } };
  const ws = ask.workspace ? sc.db.getWorkspace(ask.workspace.id) : null;
  const source = ws ? sc.db.getWorkspaceBacklogSource(ws.id) : null;
  if (!ws || !source || !existsSync(ws.path)) return { status: 409, body: { error: "workspace がありません" } };
  const meta = sc.metaWorkspace();
  if (ws.kind !== "meta" && !meta) return { status: 409, body: { error: "meta workspace がありません（工程のスキルはそこから読みます）" } };
  // a held question held again (a resend whose reply was lost): nothing more to write
  if (ask.state === "held" && answer.kind === "hold") return { status: 200, body: { ask, already: true, changes: [] } satisfies AskAnswerResult };
  // a choice may be the PR's approval: not given to a PR that moved since. A text still goes (asking to check again),
  // written with what moved, so the work that reads it knows the answer was to the PR before
  let moved: string[] = [];
  // the head the answer is checked against: a grant of that PR in the answer is for this head (`answerGrantHeads`)
  const checked: GrantHeads = {};
  if (ask.place?.pr && !ask.proceeding && (answer.kind === "choice" || answer.kind === "text")) {
    try {
      const facts = pre?.pr === ask.place.pr ? pre.facts : await readPrFacts(sc, ws, source.repository, ask.place.pr, ask.at, gateRecordsOf(sc.db, source.repository, ask.place.pr, ask.at - STACK_GATE_LOOKBACK_MS), sc.opts.gh);
      moved = facts.changes;
      // the head read now is the head at the answer, also when the PR moved since the question (the answer then says so in its text); none read is none
      checked[grantHeadKey(source.repository, ask.place.pr)] = facts.head || null;
      if (moved.length && answer.kind === "choice") return changed("問いの後で対象の PR が変わりました。選択肢では答えられません。自由文で確かめ直しを頼むか、新しい問いを待ってください", moved, ask);
    } catch (e) {
      return { status: sc.UPSTREAM_FAILED, body: { error: `PR #${ask.place.pr} を確かめられない: ${String((e as Error).message ?? e)}` } };
    }
  }
  const pbi = ask.pbi!.number;
  const gone = sc.policyGone(by);
  if (gone) return changed(gone, [gone], ask);
  /**
   * Keeps the answer on the question's Issue. Whether the question can still be answered is checked where it is kept
   * (`answerStoredDecision`: another route may have answered it while the PRs were read above). The screen's answer is
   * kept with the heads its grants hold for, read before it is kept and checked against the ones the card showed
   * (`seenGrantHeads`), so the stage Task it starts records them; a refusal is returned and nothing is kept.
   * An answer in words (`words`) keeps no text to read a grant from (`parts` empty), so none is ever read from it.
   */
  const keep = async (written: string, screen: boolean, own: string[] = []): Promise<{ status: number; body: object } | void> => {
    const question = { at: new Date(ask.at).toISOString() };
    if (!screen) return void answerStoredDecision(sc.db, source, ask.issue!.number, written, Date.now(), { question, person: person && !by });
    if (words) return void answerStoredDecision(sc.db, source, ask.issue!.number, written, Date.now(), { question, screen: true, heads: {}, parts: [] });
    // the person's own input (a chosen option's sentence, the memo or text) is read apart from the lines the app put in front of it;
    // kept with the answer only when that reads other grants than the whole text would, so an answer that reads the same either way is kept as it always was
    const parts = JSON.stringify(own.flatMap((p) => parseMergeGrants(p))) !== JSON.stringify(parseMergeGrants(written)) ? own : undefined;
    const pending = sc.pendingGrantHeads(ws, written, checked, parts);
    // a read that fails leaves no head, and the grant answers for none
    const read = Object.keys(pending).length ? await sc.answerGrantHeads(ws, written, checked, parts).catch(() => pending) : pending;
    const kept = seenGrantHeads(sc, ws.id, seen, read);
    if (kept.refused) return changed(kept.refused.error, kept.refused.changes, (await sc.currentAsks()).asks.find((a) => a.id === id) ?? null);
    answerStoredDecision(sc.db, source, ask.issue!.number, written, Date.now(), { question, screen: true, heads: kept.heads, ...(parts ? { parts } : {}) });
  };
  try {
    if (answer.kind === "hold") holdStoredDecision(sc.db, source, ask.issue!.number, answer.text ?? "");
    else if (ask.proceeding) {
      // the first line says which question and whether the recommendation stood: the record of a confirmation or an overturn
      const said = answer.kind === "choice" ? `${answer.choice}${answer.note ? `\n\n${answer.note}` : ""}` : answer.kind === "text" || answer.kind === "confirm" ? (answer.text ?? "") : "";
      const line = proceedAnswerLine({ at: new Date(ask.at).toISOString(), recommended: ask.recommendation ? choiceKey(ask.recommendation.choice) : "（記載なし）" }, same ? { same, batch } : { same, choice: answer.kind === "choice" ? choiceKey(answer.choice) : null });
      // a confirmation is not the person's words to the next stage Task (`screen`): nothing goes on from it; nor is an answer that did not come in as the screen's (`via`)
      // an answer in words keeps the person's words with a confirmation too
      const written = same && !words ? line : `${line}\n\n${said}`;
      const screen = !same && via === "screen";
      const no = await keep(written, screen, ownParts(answer));
      if (no) return no;
    } else if (answer.kind === "confirm") {
      const n = Number(/:(\d+)$/.exec(id)?.[1]);
      const item = sc.storedBacklog(ws).items.find((i) => i.number === pbi);
      const c = item?.confirmations.find((x) => x.n === n);
      if (!c || !answerStoredConfirmation(sc.db, source, pbi, { ...c, ok: answer.ok, reason: answer.text ?? "" })) return changed("本文が変わりました", ["受け入れ条件の本文が変わりました"], null);
    } else {
      const said = answer.kind === "choice" ? `${answer.choice}${answer.note ? `\n\n${answer.note}` : ""}` : answer.kind === "text" ? answer.text : "";
      const text = moved.length ? `${said}\n\n（この回答は問いの時点の PR へのものです。回答の時点で: ${moved.join(" / ")}）` : said;
      const written = by ? `${text}\n\n${sc.basisLine(by, ask.subject)}` : text;
      const screen = !by && via === "screen";
      const no = await keep(written, screen, ownParts(answer));
      if (no) return no;
    }
  } catch (e) {
    if (e instanceof BacklogEditError) {
      if (e.status !== 409) return { status: e.status, body: { error: e.message } };
      // another route answered first: the screen is told the question as it is now (none when nothing is open), so it reads the list again
      const now = (await sc.currentAsks()).asks.filter((a) => a.state === "open" || a.state === "held");
      const current = now.find((a) => a.id === id) ?? now.find((a) => askIdBase(a.id) === askIdBase(id)) ?? sameWork(now, id);
      return changed(e.message, [e.message], current);
    }
    throw e;
  }
  sc.backlog.send(ws);
  const at = Date.now();
  // the recommendation stood: the work already went on with it, so nothing starts
  if (same) return { status: 200, body: { ask: { ...ask, state: "answered", changedAt: at, answers: [], resume: null }, already: false, changes: [] } satisfies AskAnswerResult };
  // an earlier answer's started Task is not this answer's resume
  if (sc.db.askAnswer(`started:${ws.id}#${pbi}`)) sc.db.rememberAskAnswer(`started:${ws.id}#${pbi}`, { at, result: null });
  const done = (resume: Ask["resume"]): { status: number; body: AskAnswerResult } => ({ status: 200, body: { ask: { ...ask, state: answer.kind === "hold" ? "held" : "answered", changedAt: at, answers: [], resume }, already: false, changes: moved } });
  if (answer.kind === "hold") return done(null);
  // the work goes on from the item as stored now (the answer is in it): a hold or what an answer does not take away stops it here
  const item = sc.withActive({ fetchedAt: 0, items: (await sc.storedBacklogReleased(ws)).items, errors: [], changes: [], syncs: [] }).items.find((i) => i.number === pbi);
  if (!item) return done({ state: "failed", reason: `#${pbi} がバックログに見つからない（閉じたか、種類のラベルが無い）ので、続きの工程は始まりません`, taskId: null, at });
  // a request with PBIs takes a stage only on the person's own answer (from the screen, or saved there as a policy)
  if (item.stage === "derived" && !person && (by !== null || via !== "screen")) return done(null);
  const blockers = blockersOf({ waits: item.waits, stops: item.stopSummary, approvalPending: sc.approvalPendingOf()(item) });
  if (blockers.length) return done({ state: "queued", reason: blockers.map((b) => b.detail).join("・"), taskId: null, at });
  // a saved policy's answer is backlog-next's, not the person's: an item on hold does not go on from it
  if (by && item.onHold) return done({ state: "queued", reason: ON_HOLD_RESUME, taskId: null, at });
  // a confirmation checked closes the PBI when it can; one answered 違う goes on with the stage that fixes it, as any other answer does
  const goOn = item.stage === "in-progress" ? "complete" : (ACTION_FOR_STAGE[item.stage] ?? null);
  const action = ask.kind === "confirmation" && !(answer.kind === "confirm" && !answer.ok) ? (item.closable ? "close" : null) : goOn;
  if (!action) return done(null);
  // an 実装 whose files other work touches is not started by an answer either, as backlog-next's pickNext leaves it;
  // one already running is the running answer below, not a refusal
  if (action === "complete" && !item.activeTaskId && isOverlapped(item)) return done({ state: "queued", reason: overlapLine([item]).join("・"), taskId: null, at });
  // a 推奨で進める question still not confirmed holds an automatic 実装, as backlog-next's pickNext leaves it (the row's button still starts it)
  // (the action this path starts, not the item's own automatic one: an answered closable PBI goes on with `complete` here)
  if (action === "complete" && !item.activeTaskId && item.unconfirmed.length > 0) return done({ state: "queued", reason: unconfirmedReason([item]), taskId: null, at });
  // a Task holds the item with a claim: no stage starts from the answer, as backlog-next's pickNext leaves it (an answer's resume is automatic)
  if (item.claim && !item.activeTaskId) return done({ state: "queued", reason: `占有中${item.claim.taskId ? `（Task ${item.claim.taskId}）` : ""}`, taskId: null, at });
  const r = await sc.startStage({ ws, meta: meta ?? ws, item, action, auto: true });
  // nothing happened since the last automatic start of this stage (an answer older than it): the card stays 再開待ち; the button still starts it
  if ("held" in r && !("error" in r)) return done({ state: "queued", reason: `前回の開始から出来事が増えていない（前回 ${r.held.previousTaskId}）`, taskId: null, at });
  // the Task the answer started is its resume even when GitHub's comment time (answeredAt after the next sync) is later than its start
  const started = (taskId: string) => {
    const d = done({ state: "running", reason: null, taskId, at });
    sc.db.rememberAskAnswer(`started:${ws.id}#${pbi}`, { at, result: d.body });
    return d;
  };
  // the person's own answer on the screen started this Task: its login may show its code
  // (`person`: an answer the person saved as a policy, which comes in as "api" for its grant record)
  if ("task" in r && !by && (via === "screen" || person)) sc.deviceAuths.arm(r.task.id);
  if ("task" in r) return started(r.task.id);
  // an active one is from before the answer (even an idle one awaiting judging), not started by it: the card stays 再開待ち
  if ("active" in r) return r.awaits ? done({ state: "queued", reason: `#${item.number} は工程 Task ${r.active.id} が待っている（${r.awaits.join("・")}）`, taskId: null, at }) : done({ state: "running", reason: null, taskId: r.active.id, at });
  // kept for the question and for the answered one it became (its id names the answer's time)
  const failure = { at, reason: r.error };
  sc.db.rememberAskAnswer(id, { at, failure });
  const now = (await sc.currentAsks()).asks.find((a) => a.kind === ask.kind && a.state === "answered" && a.pbi?.number === pbi && a.workspace?.id === ws.id);
  if (now) sc.db.rememberAskAnswer(now.id, { at, failure });
  return done({ state: "failed", reason: r.error, taskId: null, at });
};

/** Why a policy picked to answer cannot be used now (revoked or expired while the answer was prepared), or null. */
export const policyGone = (sc: Pick<ServerContext, "db">, by: AnswerPolicy | null): string | null => {
  if (!by) return null;
  const cur = readPolicies(sc.db).find((p) => p.id === by.id);
  return !cur || cur.revokedAt !== null || (cur.expiresAt !== null && Date.now() >= cur.expiresAt) ? "方針が無効になったか期限が切れたため、答えませんでした" : null;
};

/** The one line that says a saved policy answered: written with the answer, where the person reads it. */
export const basisLine = (_sc: unknown, p: AnswerPolicy, subject: PolicySubject | null) => {
  const scope = { once: "今回のみ", pbi: "この PBI 内", repo: "このリポジトリ" }[p.scope];
  const when = [...p.when, ...(subject?.conditions.filter((c) => c.key === "merge-ask") ?? [])].map((c) => `${c.key}=${c.value}`).join(" ");
  return `（方針 ${p.id} を適用: ${scope} / ${p.op} ${p.target} / 条件 ${when || "なし"} / 期限 ${p.expiresAt === null ? "なし" : new Date(p.expiresAt).toISOString().slice(0, 10)}）`;
};

/**
 * One answer, once: a resend gets the first one's result, a second at the same time waits for the first. The
 * screen's POST and a saved policy's application both come through here.
 */
export const submitAnswer = async (sc: Pick<ServerContext, "db" | "nowOf" | "answering" | "answerWithPolicy" | "answerAsk" | "currentAsks">, id: string, answer: AskAnswer, policy?: PolicyInput, by: AnswerPolicy | null = null, pre: { pr: number; facts: PrFacts } | null = null, batch = false, via: "screen" | "api" = "api", words = false, seen?: AskAnswerInput["seenHeads"]): Promise<{ status: number; body: object }> => {
  // no await from here until the answer is in `answering` (a second one for the same question waits for it), but for the one
  // read of a confirmation kept as answered: `answering` is looked at after it
  sc.db.pruneAskAnswers(Date.now() - ASK_HISTORY_MS);
  let had = sc.db.askAnswer(id)?.result;
  // a confirmation answered 違う and fixed since is asked again under the same id (open, or held by あとで): the answer kept
  // for it is not this one's. Nothing is deleted here — a new answer's result replaces the kept one once it is written
  if (had && id.startsWith("confirm:") && !sc.answering.has(id) && (await sc.currentAsks()).asks.some((a) => a.id === id && (a.state === "open" || a.state === "held"))) had = undefined;
  if (had) {
    // a stop reported again with other content (its grant) is another question under another id: the answer kept for
    // the old id is not this one's, so the old id is told the question is new instead of "answered"
    // (said from the one read that found the newer question: nothing is written on this path)
    const newer = id.startsWith("stop:") ? (await sc.currentAsks()).asks.find((a) => a.id !== id && askIdBase(a.id) === askIdBase(id) && (a.state === "open" || a.state === "held")) : undefined;
    if (!newer) return { status: 200, body: { ...sc.nowOf(had), already: true } satisfies AskAnswerResult };
    return { status: 409, body: { error: "問いが新しくなりました", changes: ["問いが新しくなりました"], current: newer } satisfies AskChanged };
  }
  const first = sc.answering.get(id);
  if (first) {
    const r = await first;
    return r.status === 200 ? { status: 200, body: { ...sc.nowOf(r.body as AskAnswerResult), already: true } satisfies AskAnswerResult } : r;
  }
  const p = policy ? sc.answerWithPolicy(id, answer, policy) : sc.answerAsk(id, answer, pre, by, batch, via, false, words, seen);
  sc.answering.set(id, p);
  try {
    const r = await p;
    // only an answer closes the question: a hold leaves it open to the person, who answers it later by the same id
    // a notice closed by dismiss is remembered the same way: it comes back resolved
    const closed = (r.body as AskAnswerResult).ask;
    if (r.status === 200 && (closed?.state === "answered" || (closed?.kind === "notice" && closed.state === "resolved"))) sc.db.rememberAskAnswer(id, { at: Date.now(), result: r.body as AskAnswerResult });
    return r;
  } finally {
    sc.answering.delete(id);
  }
};

/**
 * 「全部推奨のままで確定」 of one Workspace: each of its open questions the work went on from gets its confirmation
 * (`## 回答` on its own Issue), through the same answer as one pressed alone. The planning already went on with these; what a
 * press lets through is only the 実装 (and a close) that waited for the confirmation, at the next firing — so one press may confirm them all; a question that waits, an approval or a stop is never
 * among them. One without a recommendation, or whose write is refused, stays open. A resend finds none left.
 * `shown`: the ids of the questions the person's screen listed when they pressed. Only those are confirmed: a question
 * that came up after the screen was drawn (a new id — the id carries the question's time) was not seen, and stays open.
 */
export const confirmProceeding = async (sc: Pick<ServerContext, "currentAsks" | "submitAnswer">, workspaceId: string, shown: readonly string[]): Promise<{ confirmed: string[] }> => {
  const confirmed: string[] = [];
  const seen = new Set(shown);
  for (const a of (await sc.currentAsks()).asks) {
    if (!seen.has(a.id) || !a.proceeding || a.state !== "open" || a.workspace?.id !== workspaceId || !a.recommendation) continue;
    const r = await sc.submitAnswer(a.id, { kind: "confirm", ok: true }, undefined, null, null, true);
    if (r.status === 200 && !(r.body as AskAnswerResult).already) confirmed.push(a.id);
  }
  return { confirmed };
};

export const applyPolicies = (sc: Pick<ServerContext, "cfg" | "applying" | "judgeStop" | "db" | "currentAsks" | "opts" | "approval" | "headMisses" | "submitAnswer">): Promise<void> => {
  // a work machine answers nothing by itself: a saved policy is applied by the instance only (machine.ts)
  if (isWorkMachine(sc.cfg)) return sc.applying;
  sc.applying = sc.applying.then(async () => {
    if (sc.judgeStop.signal.aborted || !readPolicies(sc.db).some((p) => p.revokedAt === null)) return;
    const { asks, backlog: b } = await sc.currentAsks();
    for (const ask of asks) {
      if (sc.judgeStop.signal.aborted) return;
      if (ask.state !== "open" || ask.needs !== "person" || ask.kind !== "decision" || !ask.subject || !ask.answers.length || ask.blockers.some((b) => b.kind === "runner")) continue;
      let subject = ask.subject;
      const ws = ask.workspace ? sc.db.getWorkspace(ask.workspace.id) : null;
      const source = ws ? sc.db.getWorkspaceBacklogSource(ws.id) : null;
      let pre: { pr: number; facts: PrFacts } | null = null;
      // a PR's head and merge check can only be read with its repository: without it nothing is answered
      if (ask.place?.pr && (!ws || !source)) continue;
      if (ask.place?.pr && ws && source) {
        try {
          const facts = await readPrFacts(sc, ws, source.repository, ask.place.pr, ask.at, gateRecordsOf(sc.db, source.repository, ask.place.pr, ask.at - STACK_GATE_LOOKBACK_MS), sc.opts.gh);
          // no verdict of the app judged the head now: what the question asks about (a security merge check or not) is not known, so it is asked
          if (!facts.judged) continue;
          pre = { pr: ask.place.pr, facts };
          subject = { ...subject, head: facts.head, conditions: facts.mergeAsk ? [...subject.conditions, { key: "merge-ask", value: facts.mergeAsk }] : subject.conditions };
        } catch {
          continue;
        }
      }
      // what always asks: a security merge check, and a Knowledge confirm rule
      if (subject.conditions.some((c) => c.key === "merge-ask" && c.value.includes("security")) || sc.approval.confirmOf(ask.workspace?.id ?? null, subject.kind, subject.op, subject.target)) continue;
      const matched = matchPolicies(readPolicies(sc.db), { id: ask.id, subject, workspaceId: ask.workspace?.id ?? null, pbi: policyPbi(ask), pbiOpen: policyPbi(ask) !== null && b.items.some((i) => i.number === policyPbi(ask)), choices: ask.choices }, Date.now());
      const hit = matched.hit;
      // the policy was saved on another head of this PR: nothing is answered, and the card says what differs
      const moved = hit ? undefined : matched.misses.find((x) => x.why === "PR の差分が変わった");
      if (moved) sc.headMisses.set(ask.id, { id: moved.policy.id, answer: moved.policy.answer, at: moved.policy.updatedAt, why: moved.why, changes: subjectChanges(moved.policy.uses[0]?.subject ?? moved.policy.from, subject) });
      else sc.headMisses.delete(ask.id);
      if (!hit) continue;
      const bare = (c: string) => c.replace(/^[^:]*: /, "");
      if (!ask.answers.includes(hit.answer.kind)) continue;
      const answer: AskAnswer = hit.answer.kind === "choice" ? { kind: "choice", choice: ask.choices.find((c) => bare(c) === bare((hit.answer as { choice: string }).choice)) ?? hit.answer.choice, ...(hit.answer.note ? { note: hit.answer.note } : {}) } : hit.answer;
      const r = await sc.submitAnswer(ask.id, answer, undefined, hit, pre);
      if (r.status === 200 && !(r.body as AskAnswerResult).already) {
        writePolicies(sc.db, recordUse(readPolicies(sc.db), hit.id, { at: Date.now(), askId: ask.id, taskId: ask.task?.id ?? null, issue: ask.issue?.number ?? null, subject }));
      }
    }
  }).catch((e) => console.warn(`policies: not applied (${String((e as Error).message ?? e)})`));
  return sc.applying;
};

/**
 * An answer that is saved as a policy too: the policy is checked first (a refusal is 409 and nothing is written or
 * sent), the answer goes the usual way, and only an answer that was written saves it.
 */
export const answerWithPolicy = async (sc: Pick<ServerContext, "deviceAuths" | "currentAsks" | "answerAsk" | "db" | "opts" | "UPSTREAM_FAILED" | "approval">, id: string, answer: AskAnswer, input: PolicyInput): Promise<{ status: number; body: object }> => {
  const { asks } = await sc.currentAsks();
  const ask = asks.find((a) => a.id === id);
  // a question that is gone or not open is answerAsk's 409
  if (!ask || (ask.state !== "open" && ask.state !== "held")) return sc.answerAsk(id, answer, null, null, false, "api");
  const refuse = (error: string) => ({ status: 409, body: { error, changes: [error], current: ask } satisfies AskChanged });
  if (!ask.policy.scopes.length) return refuse(ask.policy.note ?? "この問いは方針にできません");
  if (!ask.policy.scopes.includes(input.scope)) return refuse(ask.policy.note ?? "この範囲では保存できません");
  let pre: { pr: number; facts: PrFacts } | null = null;
  let subject = ask.subject;
  if (subject && ask.place?.pr) {
    const ws = ask.workspace ? sc.db.getWorkspace(ask.workspace.id) : null;
    const source = ws ? sc.db.getWorkspaceBacklogSource(ws.id) : null;
    if (ws && source) {
      try {
        const facts = await readPrFacts(sc, ws, source.repository, ask.place.pr, ask.at, gateRecordsOf(sc.db, source.repository, ask.place.pr, ask.at - STACK_GATE_LOOKBACK_MS), sc.opts.gh);
        // no verdict of the app judged the head now: what the question asks about is not known, so it is not saved as a policy either
        if (!facts.judged) return refuse("この PR の今の head を判定した記録が無いため、方針にできません");
        pre = { pr: ask.place.pr, facts };
        subject = { ...subject, head: facts.head, conditions: facts.mergeAsk ? [...subject.conditions, { key: "merge-ask", value: facts.mergeAsk }] : subject.conditions };
      } catch (e) {
        return { status: sc.UPSTREAM_FAILED, body: { error: `PR #${ask.place.pr} を確かめられない: ${String((e as Error).message ?? e)}` } };
      }
    }
  }
  const confirmHit = subject ? sc.approval.confirmOf(ask.workspace?.id ?? null, subject.kind, subject.op, subject.target) : null;
  const checked = checkPolicy(input, { subject, workspaceId: ask.workspace?.id ?? null, pbi: policyPbi(ask), askId: id, answer, confirmHit, runnerRefusal: ask.blockers.some((b) => b.kind === "runner"), now: Date.now() });
  if (!checked.ok) return refuse(checked.error);
  // saved as a policy only by the person (the route's humanCheck): the reply it sends to a Task is the person's signal
  if (ask.task) sc.deviceAuths.arm(ask.task.id);
  // the stage Task this answer starts (an Issue's question has no Task of its own) may show its code too; one already running is not armed
  const r = await sc.answerAsk(id, answer, pre, null, false, "api", true);
  const body = r.body as AskAnswerResult;
  if (r.status !== 200 || body.already || body.ask?.state !== "answered") return r;
  const saved: AnswerPolicy = { ...checked.policy, id: `pol_${crypto.randomUUID().slice(0, 12)}`, uses: [], useCount: 0, firstUsedAt: null };
  writePolicies(sc.db, [...readPolicies(sc.db), saved]);
  return { status: 200, body: { ...body, policy: saved } satisfies AskAnswerResult };
};

/** The stop the person saw is no longer the one that stands, found right before the reply was handed over (`answerTask`). */
class StopMoved extends Error {
  constructor() {
    super("問いが新しくなりました");
  }
}

/**
 * Answers one question of a Task: a tool approval through the Task's pending permission, a check of a Task with no Issue or a stop of
 * any Task as the person's reply — the reply is its record and its resume. A Task's question reads no PR: the
 * Task checks what it stopped at again when it goes on (a merge goes through merge-gate again).
 * An answer to a stop is for the stop the person saw, by the one check `stopsAnswered`: a grant comes with the sentence
 * the screen showed (`answer.grant`), and that sentence has to be the stop's grant when the answer comes in and again
 * after everything that is waited for (the PR's head, what can refuse the reply, the process that closes first) — else
 * 409 with the question now, and nothing is sent or recorded. The order is: check, read the heads, ask early whether the
 * reply can go (`checkSend`), check again, `send`'s own checks, the last check right before the hand-over (`going`),
 * hand over, record the grant (`sent`) — so a reply the Task refuses or cannot start records no grant (the question
 * stays open, its resume failed), and nothing is waited for between the last check and the hand-over or between the
 * hand-over and the record. The reply marks only the stops it answers (`answers`): one that came with another grant
 * while it was sent stays open. An answer in words (`words`: the conductor carries the person's message) grants nothing.
 * A grant read from a screen answer is for a PR and head the card showed (`seen`, `seenGrantHeads`).
 */
export const answerTask = async (sc: Pick<ServerContext, "deviceAuths" | "tasks" | "grantRecorder" | "taskGrantHeads" | "currentAsks" | "db" | "shownHeads" | "policyGone" | "basisLine" | "opts">, id: string, ask: Ask, answer: AskAnswer, by: AnswerPolicy | null = null, via: "screen" | "api" = "api", words = false, seen?: AskAnswerInput["seenHeads"]): Promise<{ status: number; body: object }> => {
  const taskId = ask.task!.id;
  const changed = (error: string, changes: string[]) => ({ status: 409, body: { error, changes, current: ask } satisfies AskChanged });
  // the question as it is now goes back with the 409, read again (the one in hand is from before the change)
  const renewed = async (): Promise<{ status: number; body: object }> => {
    const now = (await sc.currentAsks()).asks.filter((a) => a.state === "open" || a.state === "held");
    const current = now.find((a) => a.id === id) ?? now.find((a) => askIdBase(a.id) === askIdBase(id)) ?? sameWork(now, id);
    return { status: 409, body: { error: "問いが新しくなりました", changes: ["問いが新しくなりました"], current } satisfies AskChanged };
  };
  // the stops that are there as the answer comes in: words answer these and no stop that comes while the reply is sent
  // (not one resolved by then: reported again as a new question while the reply is sent, it was not on the card)
  // — but for the cut stop the daemon closed when it woke the Task: the person's words answer that one too
  const stopsNow = sc.db.listStopRecords([taskId]);
  const there = new Set([...[...new Map(stopsNow.map((r) => [r.id, r] as const)).values()].filter((r) => r.state !== "resolved"), ...wokenCutStops(stopsNow)].map((r) => r.id));
  // a grant for a question that no longer takes one: the stop moved on (its grant is gone), the question is read again
  if (answer.kind === "grant" && !ask.answers.includes("grant")) return renewed();
  if (!ask.answers.includes(answer.kind) || (answer.kind === "choice" && !ask.choices.includes(answer.choice))) return changed("選択肢が変わりました", ["選択肢が変わりました"]);
  // a question tool's questions are answered all at once, each with what it offers now
  const toQuestions = answer.kind === "questions" ? questionsReply(ask.questions, answer.answers) : null;
  // the questions are the Task's words: what is read as the person's is only what they chose
  const chosen = answer.kind === "questions" ? questionsChosen(ask.questions, answer.answers) : null;
  if (answer.kind === "questions" && toQuestions === null) return changed("選択肢が変わりました", ["選択肢が変わりました"]);
  const at = Date.now();
  const result = (state: Ask["state"], resume: Ask["resume"]): { status: number; body: AskAnswerResult } => ({ status: 200, body: { ask: { ...ask, state, changedAt: at, answers: state === "answered" ? [] : ask.answers, resume }, already: false, changes: [] } });
  if (ask.kind === "approval") {
    // the person's allow from the screen (not a saved policy's) is a reply from the screen: the signal a login may show its code on
    if (answer.kind === "allow" && !by && via === "screen") sc.deviceAuths.arm(taskId);
    try {
      const t = sc.tasks.respondPermission(taskId, id.slice(`approval:${taskId}:`.length), answer.kind === "allow" ? "allow" : "deny");
      return result("answered", resumeOfTask({ task: t, repliedAt: at, failure: null }));
    } catch {
      return changed("承認は既に答えられたか、Task が終わりました", ["承認は既に答えられたか、Task が終わりました"]);
    }
  }
  // the stops this answer is an answer to, from the Task's records as they are now; null = the question the person saw is not the one that stands
  const answered = () => stopsAnswered(ask, answer, sc.db.listStopRecords([taskId]), there);
  // whether the stop the card is (its own question) is one the answer leaves open: a pressed grant borrowed from another stop
  const ownLeft = (marks: (s: StopRecord) => boolean): boolean => {
    if (ask.kind !== "stop" || answer.kind !== "grant") return false;
    const records = sc.db.listStopRecords([taskId]);
    const own = reduceStops(records).find((s) => stopAskId(s) === ask.id);
    const r = own && records.filter((x) => x.id === own.id).at(-1);
    return !!r && !marks(r);
  };
  const failedWith = (e: unknown) => {
    const failure = { at, reason: String((e as Error).message ?? e) };
    sc.db.rememberAskAnswer(id, { at, failure });
    return result(ask.state, { state: "failed", reason: failure.reason, taskId, at });
  };
  // a grant goes as it is, once: the person's say on the refused operation, no policy basis. Its sentence is the one the Task wrote in its stop
  const grant = answer.kind === "grant" ? answer.grant : null;
  const text = answer.kind === "choice" ? `${answer.choice}${answer.note ? `\n\n${answer.note}` : ""}` : answer.kind === "text" ? answer.text : (toQuestions ?? "");
  // a question made from a merge verdict (gate:) is answered only while every PR the verdict judged has, read now, the head it judged
  if (id.startsWith(GATE_PREFIX)) {
    const job = sc.db.getJob(Number(id.slice(id.lastIndexOf("@") + 1)));
    const verdict = job && job.taskId === taskId ? askedVerdict(job) : null;
    const ws = ask.workspace ? sc.db.getWorkspace(ask.workspace.id) : null;
    const source = ws ? sc.db.getWorkspaceBacklogSource(ws.id) : null;
    if (!job || !verdict || !ws || !source) return renewed();
    try {
      for (const h of verdict.heads) {
        const facts = await readPrFacts(sc, ws, source.repository, h.pr, ask.at, gateRecordsOf(sc.db, source.repository, h.pr, ask.at - STACK_GATE_LOOKBACK_MS), sc.opts.gh);
        if (facts.head.toLowerCase() !== h.head) return renewed();
      }
    } catch (e) {
      return failedWith(e);
    }
  }
  if (!answered()) return renewed();
  if (grant === null) {
    const gone = sc.policyGone(by);
    if (gone) return changed(gone, [gone]);
  }
  // what a grant is read from: the pressed sentence, or the person's own words (an answer a saved policy made is not the person's grant)
  const noted = words ? null : (grant ?? (by ? null : (chosen?.said ?? text)));
  // the texts read by letters, each as a message of its own (a chosen option's sentence, a free text); none = `noted` is one
  // a choice of a reply question, or of a stop question whose choices were read from the reply, is a sentence a model wrote: it is sent as a reply and read as neither a grant nor the person's consent;
  // a note the person typed with it is still read for the fixed grant sentences
  const modelChoice = answer.kind === "choice" && (id.startsWith(REPLY_PREFIX) || (ask.kind === "stop" && ask.source.label === REPLY_SOURCE_LABEL));
  const parts = modelChoice ? [answer.note?.trim()].filter((p): p is string => !!p) : grant !== null || by ? undefined : chosen ? chosen.parts : answer.kind === "choice" ? [grantOfChoice(answer.choice), answer.note?.trim()].filter((p): p is string => !!p) : undefined;
  let heads: GrantHeads = {};
  try {
    // everything waited for comes before the last check: the heads of the PRs a grant names (only a record marked the
    // person's — `via`, how the request looked (routes/asks.ts) — keeps a head), then what can refuse the reply
    const task = sc.db.getTask(taskId);
    if (noted !== null && via === "screen" && task) heads = await sc.taskGrantHeads(task, noted, parts);
    await sc.tasks.checkSend(taskId);
  } catch (e) {
    return failedWith(e);
  }
  // a grant of a head the card did not show: nothing is sent or recorded, and the question is read again with that head
  if (via === "screen" && noted !== null) {
    const kept = seenGrantHeads(sc, sc.db.getTask(taskId)?.workspaceId, seen, heads);
    if (kept.refused) {
      const current = (await sc.currentAsks()).asks.find((a) => a.id === id) ?? null;
      return { status: 409, body: { ...kept.refused, current } satisfies AskChanged };
    }
    heads = kept.heads;
  }
  // words read for a grant grant only what the screen showed (a reply typed, an option chosen): nothing when the answer
  // does not say what that was
  const shown = via === "screen" ? shownGrantHeads(seen) : undefined;
  // checked again after the waits above, before `send` forgets the planned resume and waits for the process that closes
  let answers = answered();
  if (!answers) return renewed();
  // what the reply grants is taken now (the time of the grant, the heads read above) and recorded once it is handed over:
  // a reply that was refused or did not start leaves none
  const record = noted !== null ? sc.grantRecorder(taskId, noted, { via, heads, ...(shown ? { shown } : {}), ...(chosen ? { read: { said: chosen.readerSaid, asked: chosen.readerAsked, full: chosen.questionsText } } : {}), ...(parts ? { parts } : {}), ...(grant !== null || modelChoice ? { taskWrote: true } : {}) }) : undefined;
  // the person's own answer on the card (not a saved policy's) is a reply from the screen: the signal a login may show its code on
  if (!by && via === "screen") sc.deviceAuths.arm(taskId);
  try {
    // the person allowed this Task's own refused operation: a pressed grant is not copied to a shadow running alongside it
    const t = await sc.tasks.send(taskId, grant ?? (by ? `${sc.basisLine(by, ask.subject)}\n\n${text}` : text), {
      answers: (s) => answers!(s),
      // a reply held for the Task's background jobs and then not handed over (dropped, or its stop moved by then) leaves
      // this question unanswered, so the person can answer it again
      dropped: () => sc.db.rememberAskAnswer(id, { at: Date.now(), result: null }),
      ...(grant !== null ? { mirror: false } : {}),
      // the last check, right before the hand-over: what `send` waits for (the process that closes) comes before it
      going: () => {
        answers = answered();
        if (!answers) throw new StopMoved();
      },
      ...(record ? { sent: record } : {}),
    });
    // a borrowed grant answered only the stop that shows it: the card's own question is still the person's, so it is
    // not given back (or kept by submitAnswer) as answered — a later answer to it under the same id is taken
    if (ownLeft(answers)) return { status: 200, body: { ask: { ...ask, grant: null, answers: ask.answers.filter((k) => k !== "grant"), changedAt: at, resume: resumeOfTask({ task: t, repliedAt: at, failure: null }) }, already: false, changes: [] } satisfies AskAnswerResult };
    return result("answered", resumeOfTask({ task: t, repliedAt: at, failure: null }));
  } catch (e) {
    if (e instanceof StopMoved) return renewed();
    return failedWith(e);
  }
};

export function setupAsks(sc: Pick<ServerContextInit, "headMisses" | "shownHeads" | "batchAnswers" | "tasks" | "db" | "currentAsks" | "deviceAuths" | "answering" | "applying" | "onAwsLoginDone">): void {
  sc.shownHeads = new Map();
  sc.headMisses = new Map<string, NonNullable<Ask["policy"]["previous"]>>();
  // an AWS login that exited 0 sends on the Tasks of its runner that wait on their lost AWS session (aws-session.ts)
  sc.onAwsLoginDone = (runner) => {
    void resumeAwsSession({
      waiting: async (r) => ((await sc.currentAsks()).batches.find((b) => b.id === `batch:aws:${r}`)?.asks ?? []).map((a) => a.taskId),
      send: (taskId, text, opts) => sc.tasks.send(taskId, text, { ...opts, mirror: false }),
      stillWaiting: (taskId, r) => awsStillWaiting(sc.db.getTask(taskId), sc.db.listStopRecords([taskId]), r),
      stopOf: (taskId) => sc.db.listStopRecords([taskId]).filter((r) => r.id === awsSessionStopId(taskId)).at(-1),
      recordStop: (taskId, report) => sc.tasks.recordStop(taskId, report, "daemon"),
    }, runner).catch((e) => console.warn(`aws: could not resume the Tasks: ${String((e as Error).message ?? e)}`));
  };
  /** One login / one approval for the Tasks of a batch. */
  sc.batchAnswers = new BatchAnswers({
    // the person approved this Task's own operation: not copied to a shadow running alongside it
    send: (taskId, text, opts) => sc.tasks.send(taskId, text, { ...opts, mirror: false }),
    task: (id) => sc.db.getTask(id),
    stopRecords: (id) => sc.db.listStopRecords([id]),
    batches: async () => (await sc.currentAsks()).batches,
    deviceAuth: (id) => sc.deviceAuths.get(id),
    arm: (id) => sc.deviceAuths.arm(id),
  });
  /** An answer being written, by the question's id: a second answer to the same question waits for it. */
  sc.answering = new Map<string, Promise<{ status: number; body: object }>>();

  /**
   * Answers the open questions a saved policy matches, through the same answer as the screen's, with the policy and
   * its basis written with it. Run when a Task's turn ends and when backlog-next fires; never on a timer of its own. A
   * question the policy does not match, or whose answer is refused (changed, GitHub down), stays the person's.
   */
  sc.applying = Promise.resolve();
}
