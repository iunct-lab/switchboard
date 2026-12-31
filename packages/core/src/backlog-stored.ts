/**
 * The stored reads: a workspace's backlog as the screens and the scheduler read it, from the copy the DB keeps
 * (backlog-sync.ts) with the edits made here on top — the whole backlog (`readStoredBacklog`), one Issue, the records
 * the kit's tools read, and how each stands against GitHub (`syncOf`).
 */
import { BacklogPullRequestData as PullSchema, taskLane, type ProceedingQuestion } from "@switchboard/protocol";
import type { Backlog, BacklogAction, BacklogFetchState, BacklogHeldEdit, BacklogIssueData, BacklogIssueDetail, BacklogIssuePage, BacklogItem, ChangeLink, BacklogWaitingSubIssue, BacklogProjectItemData, BacklogPullRequestData, BacklogRecord, BacklogSource, BacklogSyncInfo, BacklogSyncState } from "@switchboard/protocol";
import type { BacklogOperation, Db } from "./db.ts";
import { bodyRevisionOf, conflictRevision, withoutMarker } from "./backlog-merge.ts";
import { CONFIG_FILE, sharedFilesOf } from "../../../ops-kit/src/config.ts";
import { workspaceConfigPath } from "./workspace-config.ts";
import type { Turn } from "../../../scripts/parallel-guard.ts";
import { readdirSync } from "node:fs";
import type { StoredRecords } from "../../../ops-kit/src/backlog-client.ts";
import { machineOfOperation } from "./backlog-upbox.ts";
import { rejectionsOf } from "./asks-rejected.ts";
import { isRecordedAnswer, judgedComments, recordedAnswers } from "./backlog-answers.ts";
import { type BacklogWorkspace, localBacklogSource, syncsGithub, changesApart, changeSourceOf } from "./backlog-gh.ts";
import { changeTasksOf } from "./change-tasks.ts";
import { type RawBacklogIssue, FLOW_LABEL, confirmationsOf, toItem, derivedPbisOf, pullIssues, stageOf } from "./backlog-item.ts";
import { holder } from "../../../scripts/parallel-guard.ts";
import { claimOn, sessionOn, withOverlap } from "./backlog-overlap.ts";
import { claimTaskOf } from "./backlog-worker.ts";
import { awaitingReply, isUnblocked, isWaiting, notResumed, autoActionsOf } from "./backlog-pick.ts";
import { reduceStops } from "./stops.ts";
import { ANSWER_HEADING, DECISION_HEADING, type Comment, type SubTask, isRecordedDecision, isRecordedQuestion, latestDecision, latestAnswer, answerToCarry, proceedingOf, heldSince, questionIdsOnRecord, taskDecision, latestReport, PBI_COMPLETE_MARK } from "./backlog-comments.ts";
import { type PbiWait, waitsOf, type WaitTarget, storedIssueTarget, readClosedTasks, withWaits, withConfirmDecisions, withPrereqs } from "./backlog-waits.ts";
import { autoStartHeld, eventsOf } from "./stage-start-gate.ts";
import type { BacklogCreatePayload } from "./backlog-edit.ts";
import { ESTIMATE_DAYS, estimatesOf } from "./backlog-estimate.ts";

/**
 * What a stored record shows: an edit not sent yet over what GitHub answered, or one made here that GitHub does not have
 * yet. A record GitHub has that its last read did not get in full (404 / 403) shows nothing, edits or not.
 */
export const shown = (r: BacklogRecord) => (r.fetchState === "fetched" || !r.remote ? (r.local ?? r.remote) : null);

/** The workspace's Project item of Issue n, as shown. */
export const projectItemOf = (records: BacklogRecord[], source: BacklogSource, n: number) =>
  records.find((r) => {
    const v = r.objectKind === "project-item" ? (shown(r) as BacklogProjectItemData | null) : null;
    return !!v && v.issue === n && v.owner.toLowerCase() === source.project.owner.toLowerCase() && v.project === source.project.number;
  });

/** The Issue record of `ref`: a number, or the local id of an Issue made here (its create operation's id). */
/** The Issues' record ids by number, as issueRecord finds them: one GitHub no longer shows by the value kept here. */
const issueIds = (records: Iterable<BacklogRecord>) =>
  new Map([...records].flatMap((r) => {
    const n = ((r.local ?? r.remote) as BacklogIssueData | null)?.number;
    return n ? [[n, r.externalId] as const] : [];
  }));

/** A PBI's own record and its Tasks': an edit kept for one of them is the PBI's too (its stage and completion come from the Tasks). */
const familyOf = (own: string | undefined, subIssues: number[], ids: Map<number, string>) => new Set([own, ...subIssues.map((n) => ids.get(n))].filter((x): x is string => !!x));

/** Issue `n`'s record among the Issue records: one made here (sb:) with the number of one of GitHub's yields to GitHub's. */
const issueRecordOf = (issues: BacklogRecord[], n: number): BacklogRecord | undefined =>
  issues.filter((r) => ((r.local ?? r.remote) as BacklogIssueData | null)?.number === n).sort((a, b) => Number(a.externalId.startsWith("sb:")) - Number(b.externalId.startsWith("sb:")))[0];

export function issueRecord(db: Db, source: BacklogSource, ref: number | string): BacklogRecord | null {
  // while the sync is being turned on an Issue made here may still have the number of one of GitHub's: #N is GitHub's
  if (typeof ref === "number") return (ref > 0 && issueRecordOf(db.listBacklogRecords(source, "issue"), ref)) || null;
  const op = db.getBacklogOperation(ref);
  if (!op || op.kind !== "create" || op.repository !== source.repository || op.host !== source.host) return null;
  return db.getBacklogRecord({ ...source, objectKind: "issue", externalId: op.target });
}

/** What the check before a send, and the read with the history after it, keep and what they cannot (GitHub's values are read just before a send, and just after it with the edit history, so an edit made in between is caught where a history exists): told with every stored Issue. */
export const SYNC_LIMITS =
  "GitHub に送る編集は、送る直前に GitHub の値を確かめ、編集の元から変わっていれば止めて競合として残します。本文・題・状態・ラベル・Milestone・親・Project の Status は、書いた直後に GitHub の編集履歴も読み、確かめてから書くまでの間にほかの人が書いていれば、その値を添えて競合として残します（版の内容が履歴に残っていれば、上書きした値を選んで戻せます。消されていれば編集者と時刻だけが残ります）。Status 以外の Project フィールド（Priority・Story Points・Phase など）には履歴が無く、本文・コメントは 100 版を超えて押し出された版が残らないので、そこは確かめてから書くまでの間の編集を上書きしうる（気づけない）ことがあります。履歴を読めなかったときは、書いた編集を未確認の競合として残します。同じ GitHub アカウントで GitHub の画面から書いた編集は、ほかの人の編集と区別しません（利用者 1 人の運用を前提に、自分のログインの編集は相手と数えません）。GitHub Project の自動化が動かした Status は編集として数えず競合にしません（手元の値を送ります。Issue が閉じたことで動いた Status は GitHub の値のままにします）。";

/** The items whose comments are read: needs-decision, in-progress, derived requests (their answers), and Ready PBIs (their waits). */
const askedOf = (items: BacklogItem[]) => items.filter((i) => i.stage === "needs-decision" || i.stage === "in-progress" || i.stage === "derived" || (i.stage === "ready" && i.type === "pbi"));
/** In-progress PBIs, whose Tasks are read too. */
const buildingOf = (asked: BacklogItem[]) => asked.filter((i) => i.stage === "in-progress" && i.type === "pbi").map((i) => i.number);

/** The "違う" answers of a PBI still waiting on the words of its body's confirmation lines (`rejectionsOf`). */
function withRejected(i: BacklogItem, nodes: Comment[], body: string): void {
  const rejected = rejectionsOf(nodes, confirmationsOf(body));
  if (rejected.length) i.rejected = rejected;
}

/**
 * Gives the asked items what their comments say, wherever the comments came from (GitHub, or what is stored):
 * needs-decision items their open question, in-progress ones their last status report, their Tasks' questions and their
 * newest answer, derived requests the answer left to carry out. Returns the waits of Ready and in-progress PBIs, for `withWaits`.
 */
function withComments(asked: BacklogItem[], building: number[], commentsOf: (n: number) => Comment[], tasksOf: (n: number) => SubTask[], bodyOf: (n: number) => string): Map<BacklogItem, PbiWait> {
  const waiting = new Map<BacklogItem, PbiWait>();
  for (const i of asked) {
    const nodes = commentsOf(i.number);
    if (i.stage === "needs-decision") {
      const d = latestDecision(nodes);
      i.decision = d && { ...d, issue: i.number };
      i.heldAt = heldSince(nodes, d);
      // a PBI held by a question still asks its user checks beside it, so a "違う" sent to one waits here too
      if (i.type === "pbi") withRejected(i, nodes, bodyOf(i.number));
      continue;
    }
    if (i.stage === "derived") {
      i.answeredAt = answerToCarry(nodes)?.at ?? null;
      continue;
    }
    if (i.stage === "ready") {
      // its own ## 回答: what lets its last stage Task that waits for the person go (`awaitingReply`)
      i.answeredAt = latestAnswer(nodes)?.at ?? null;
      const w = waitsOf(nodes);
      if (w) waiting.set(i, w);
      continue;
    }
    if (!building.includes(i.number)) {
      i.report = latestReport(nodes);
      continue;
    }
    const tasks = tasksOf(i.number);
    withRejected(i, nodes, bodyOf(i.number));
    i.answeredAt = [nodes, ...tasks.map((t) => t.comments.nodes)].map((c) => latestAnswer(c)?.at).filter((a): a is string => !!a).sort().at(-1) ?? null;
    const d = taskDecision(tasks, i.updatedAt);
    if (d) {
      // a Task's question holds its PBI: shown and answered where the PBI's own questions are
      i.stage = "needs-decision";
      i.decision = d;
      i.heldAt = heldSince(tasks.find((t) => t.number === d.issue)?.comments.nodes ?? [], d);
    } else {
      i.report = latestReport(nodes);
      const w = waitsOf(nodes);
      if (w) waiting.set(i, w);
    }
  }
  return waiting;
}

/**
 * Puts each unanswered 推奨で進める question of an open PBI (`proceeding`, read from the stored comments) into `unconfirmed` of the
 * items it keeps from implementing on their own: the PBI, the Issue the question is asked on when that is the request itself,
 * and the request the PBI came from. A question closed (the PBI closed), answered (`answer`) or taken back (`withdrawn`) holds nothing. A question the
 * app has on record also goes into `unconfirmedRecorded` (the prompts of a planning stage name it).
 */
export function markUnconfirmed(items: BacklogItem[], proceeding: ProceedingQuestion[]): void {
  for (const q of proceeding) {
    if (q.answer !== null || q.withdrawn !== null || !q.pbi.open) continue;
    const named = new Set([q.pbi.number, q.issue.number]);
    const origins = new Set(items.filter((i) => named.has(i.number) && i.origin !== null).map((i) => i.origin!));
    for (const i of items) {
      if (!named.has(i.number) && !origins.has(i.number) && !(i.origin !== null && named.has(i.origin))) continue;
      if (!i.unconfirmed.includes(q.issue.number)) i.unconfirmed.push(q.issue.number);
      if (q.recorded && !i.unconfirmedRecorded.includes(q.issue.number)) i.unconfirmedRecorded.push(q.issue.number);
    }
  }
}

/**
 * `shownRecords`, only those judging PBI `pbi`'s waits reads: what is stored under the numbers of the PBI, its Tasks,
 * whatever one of its /pbi-complete marks names and the parents of those. Going through every record for one PBI is too slow
 * for a Task's screen.
 */
export function waitRecordsOf(db: Db, source: BacklogSource, pbi: number): BacklogRecord[] {
  const numberOf = (r: BacklogRecord) => {
    const v = shown(r) as { number?: number; issue?: number } | null;
    return r.objectKind === "issue" || r.objectKind === "pull-request" ? v?.number : v?.issue;
  };
  const records = db.listBacklogRecords(source);
  const near = new Set([pbi]);
  for (const r of records) {
    if (numberOf(r) !== pbi) continue;
    if (r.objectKind === "issue") for (const n of (shown(r) as BacklogIssueData).subIssues) near.add(n);
    const mark = r.objectKind === "comment" ? PBI_COMPLETE_MARK.exec((shown(r) as { body: string }).body) : null;
    for (const n of /(?:waits|overlap)=([\d,]+)/.exec(mark?.[2] ?? "")?.[1]?.split(",") ?? []) near.add(Number(n));
  }
  for (const r of records) {
    const parent = r.objectKind === "issue" && near.has(numberOf(r)!) ? (shown(r) as BacklogIssueData).parent : null;
    if (parent !== null) near.add(parent);
  }
  return shownRecords(db, source, undefined, (r) => near.has(numberOf(r)!));
}

/** A Project item's fields in the shape `toItem` and `stageOf` read. */
const projectNodes = (item: BacklogProjectItemData): RawBacklogIssue["projectItems"]["nodes"] => [{
  project: { number: item.project },
  fieldValues: { nodes: Object.entries(item.fields).map(([name, v]) => (typeof v === "number" ? { number: v, field: { name } } : { name: v ?? undefined, field: { name } })) },
}];

/** A PBI's Tasks with their labels and comments, as `withComments` reads them. */
const subTasksOf = (issues: Map<number, BacklogIssueData>, commentsOf: (n: number) => Comment[]) => (n: number): SubTask[] =>
  (issues.get(n)?.subIssues ?? []).flatMap((m) => {
    const t = issues.get(m);
    return t ? [{ number: m, state: t.state, labels: { nodes: t.labels.map((name) => ({ name })) }, comments: { nodes: commentsOf(m) } }] : [];
  });

/**
 * What judging a PBI's waits reads from a workspace's stored records, looked up by number: for the whole backlog
 * (`readStoredBacklog`, `records` = `shownRecords`) and for the one PBI a Task's screen shows (`pbiHoldOf`, `records` =
 * `waitRecordsOf`), which must not read the whole backlog. `waitOf` = what the backlog's row of that PBI waits for (null = no wait is read for it).
 */
export function waitReaderOf(db: Db, ws: Pick<BacklogWorkspace, "id">, source: BacklogSource, records: BacklogRecord[], opts: { active?: (pbi: number) => boolean; parked?: (pbi: number) => boolean }) {
  const issues = new Map<number, BacklogIssueData>();
  const prTargets = new Map<number, WaitTarget>();
  const comments = new Map<number, Comment[]>();
  const commentIds = new Map<Comment, string>();
  const storedIssues = new Map(db.listBacklogRecords(source, "issue").map((r) => [r.externalId, r]));
  const readOf = new Map<number, { externalId: string; fetchedAt: number | null; fetchState: BacklogFetchState }>();
  const ids = issueIds(storedIssues.values());
  const waitingChildren = waitingChildrenOf(records);
  for (const r of records) {
    // an Issue made here has no number until GitHub gives it one: read by its local id (readStoredIssue)
    if (r.objectKind === "issue" && r.remote?.number === 0) continue;
    if (r.objectKind === "issue" && r.remote) {
      issues.set(r.remote.number, r.remote);
      // as GitHub last answered, not as shown
      const stored = storedIssues.get(r.externalId);
      readOf.set(r.remote.number, { externalId: r.externalId, fetchedAt: stored?.fetchedAt ?? null, fetchState: stored?.fetchState ?? "unfetched" });
    } else if (r.objectKind === "pull-request" && r.remote) {
      prTargets.set(r.remote.number, { kind: "pr", state: r.remote.state, isDraft: r.remote.isDraft, labels: r.remote.labels, closes: pullIssues(r.remote), mergeCommit: r.remote.mergeCommit, stateReason: null, confirmOnly: false });
    }
    else if (r.objectKind === "comment" && r.remote) {
      const list = comments.get(r.remote.issue);
      if (list) list.push(r.remote);
      else comments.set(r.remote.issue, [r.remote]);
      commentIds.set(r.remote, r.externalId);
    }
  }
  const unread = (n: number) => readOf.get(n)?.fetchState !== "fetched";
  // an Issue's number wins over a PR's of the same one
  const targetOf = (n: number): WaitTarget | undefined => storedIssueTarget(n, issues, unread, (m) => waitingChildren.get(m) ?? []) ?? prTargets.get(n);
  for (const c of comments.values()) c.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // who answered what is read from the app's own record of the answers it wrote, not from the stored `## 回答` comments
  // (judgedComments): every reader below gets the same list. `commentedAt` alone reads the comments as stored
  const numbers = new Map([...ids].map(([n, id]) => [id, n] as const));
  const sentAt = new Map(records.flatMap((r) => (r.objectKind === "comment" && r.remote ? [[r.externalId, r.remote.createdAt] as const] : [])));
  const answers = recordedAnswers(db.listBacklogAnswerOperations(source, ANSWER_HEADING), (id) => numbers.get(id), (id) => sentAt.get(id));
  const judged = new Map<number, Comment[]>();
  // the questions and withdrawals the app wrote, by the same record the view's mark reads (`questionIdsOnRecord`); read when
  // the first such comment is met (the query goes through every operation, too slow to run for nothing on a Task's screen)
  let questions: Map<string, string> | null = null;
  const asRecorded = (c: Comment) => c.body.trimStart().startsWith(DECISION_HEADING) && isRecordedDecision(c.body, commentIds.get(c) ?? "", (questions ??= questionIdsOnRecord(db.listBacklogAnswerOperations(source, DECISION_HEADING))));
  const commentsOf = (n: number) => {
    if (!judged.has(n)) judged.set(n, judgedComments(comments.get(n) ?? [], answers.get(n) ?? []).map((c) => (asRecorded(c) ? { ...c, recorded: true as const } : c)));
    return judged.get(n)!;
  };
  // a claim left by a stage Task that ended is no session at work (`sessionOn`), unless the PBI's Task only waits for a planned resume
  const ended = (n: number, at: number) => !opts.parked?.(n) && db.endedStageRanAt(ws.id, n, at);
  // the Task that wrote a claim comment (a stored comment's id is the operation's target), so a claim another Task holds counts while that Task works or waits for the person
  const taskOf = claimTaskOf(db, source);
  const claimTask = (c: Comment) => { const id = commentIds.get(c); return id === undefined ? null : taskOf(id); };
  const parentOf = (n: number) => issues.get(n)?.parent ?? null;
  const worked = sessionOn({ active: opts.active, commentsOf, unread, ended, claimTask });
  const waitOf = (n: number): PbiWait | null => {
    const i = issues.get(n);
    if (!i || i.state !== "OPEN" || !i.labels.includes("type:pbi")) return null;
    const project = projectItemOf(records, source, n)?.remote as BacklogProjectItemData | undefined;
    const raw = { body: i.body, labels: { nodes: i.labels.map((name) => ({ name })) }, projectItems: { nodes: project ? projectNodes(project) : [] } };
    // the backlog's own row, as far as `withComments` reads it
    const item = { number: n, type: "pbi", stage: stageOf(raw as RawBacklogIssue, source.project.number), updatedAt: i.updatedAt } as BacklogItem;
    const asked = askedOf([item]);
    return withComments(asked, buildingOf(asked), commentsOf, subTasksOf(issues, commentsOf), (m) => issues.get(m)?.body ?? "").get(item) ?? null;
  };
  return { issues, comments, commentIds, storedIssues, readOf, ids, waitingChildren, unread, targetOf, parentOf, commentsOf, ended, claimTask, worked, waitOf };
}

/**
 * The backlog of a workspace as stored by its last import, without asking GitHub: the same items, stages,
 * questions, reports, answers and waits as GitHub's own answer would give, from the records read in full (`fetched`). `fetchedAt` = when
 * the last complete import was stored. A workspace never imported answers `fetchedAt: null` and no items — never an
 * empty list as if read.
 */
export function readStoredBacklog(db: Db, ws: Pick<BacklogWorkspace, "id" | "name" | "path">, opts: { released?: (oid: string) => boolean | null; runningSince?: number | null; importFailed?: boolean; now?: number; active?: (pbi: number) => boolean; parked?: (pbi: number) => boolean } = {}): { fetchedAt: number | null; items: BacklogItem[]; changes: Backlog["changes"]; turns?: Turn[]; unheld?: number[]; replyWaiting?: number[]; proceeding?: ProceedingQuestion[] } {
  const source = db.getWorkspaceBacklogSource(ws.id);
  const fetchedAt = source ? db.getBacklogRepository(source)?.lastSuccessfulSync ?? null : null;
  if (!source || fetchedAt === null) return { fetchedAt: null, items: [], changes: [] };
  const records = shownRecords(db, source);
  const ops = db.listPendingBacklogOperations(source);
  const madeHere = db.listBacklogCreateTargets(source);
  const repoSync = db.getBacklogRepository(source);
  const now = opts.now ?? Date.now();
  const read = waitReaderOf(db, ws, source, records, opts);
  const { issues, comments, readOf, ids, waitingChildren, unread, commentsOf, ended, claimTask } = read;
  // what each waited-for number is, judged when first asked: judging every Issue's body for the few numbers named is too slow
  const judgedTargets = new Map<number, WaitTarget | undefined>();
  const target = (n: number) => {
    if (!judgedTargets.has(n)) judgedTargets.set(n, read.targetOf(n));
    return judgedTargets.get(n);
  };
  const targets = { get: target, has: (n: number) => target(n) !== undefined };
  const fields = new Map<number, RawBacklogIssue["projectItems"]["nodes"]>();
  const pulls: Array<NonNullable<Extract<BacklogRecord, { objectKind: "pull-request" }>["remote"]>> = [];
  const statuses = new Map<number, string | number | null>();
  for (const r of records) {
    if (r.objectKind === "pull-request" && r.remote) pulls.push(r.remote);
    // the Project the workspace reads, by owner (GitHub ignores its case; the URL is written by hand) and number:
    // another owner's Project #n is another Project
    else if (r.objectKind === "project-item" && r.remote && r.remote.owner.toLowerCase() === source.project.owner.toLowerCase() && r.remote.project === source.project.number) {
      fields.set(r.remote.issue, projectNodes(r.remote));
      statuses.set(r.remote.issue, r.remote.fields.Status ?? null);
    }
  }

  const items: BacklogItem[] = [];
  for (const i of issues.values()) {
    if (i.state !== "OPEN" || !i.labels.some((l) => l === "type:pbi" || l === "type:request")) continue;
    const closedSubs = readClosedTasks(i.subIssues, issues, unread);
    const waiting = waitingChildren.get(i.number) ?? [];
    const raw: RawBacklogIssue = {
      number: i.number, title: i.title, url: i.url, createdAt: i.createdAt, updatedAt: i.updatedAt, body: i.body,
      labels: { nodes: i.labels.map((name) => ({ name })) },
      subIssuesSummary: {
        total: i.subIssues.length + waiting.length, completed: closedSubs.length + waiting.filter((w) => w.state === "CLOSED").length,
        doneAt: closedSubs.map((n) => issues.get(n)!.closedAt ?? issues.get(n)!.updatedAt).sort().at(-1) ?? null,
      },
      projectItems: { nodes: fields.get(i.number) ?? [] },
    };
    const item = toItem(raw, source.project.number, ws);
    if (item.pbis) {
      const derived = derivedPbisOf(i.body).flatMap((n) => {
        const d = issues.get(n);
        return d?.labels.some((l) => l === "type:pbi" || l === "type:request") ? [d] : [];
      });
      item.pbis = { total: derived.length, done: derived.filter((d) => d.state === "CLOSED").length, answerLeft: false };
    }
    // the Task that asked for the create (its operation's task_id), null when none; undefined = not made here
    const creator = madeHere.get(readOf.get(i.number)?.externalId ?? "");
    item.createdInApp = creator !== undefined;
    item.createdBy = creator ?? null;
    // as times: GitHub's `…:00Z` and a written `…:00.500Z` do not sort as text
    item.commentedAt = (comments.get(i.number) ?? []).reduce<string | null>((a, c) => (a === null || Date.parse(c.createdAt) > Date.parse(a) ? c.createdAt : a), null);
    const read = readOf.get(i.number);
    const family = familyOf(read?.externalId, i.subIssues, ids);
    item.sync = syncOf(db, ops.filter((o) => family.has(o.issue)), { lastSuccessfulSync: freshAt(repoSync?.lastSuccessfulSync ?? null, read), retryAt: repoSync?.retryAt ?? null, fetchState: read?.fetchState, importFailed: opts.importFailed, now });
    items.push(item);
  }
  // newest created first, as GitHub's list of Issues
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.number - b.number);
  // the open PBIs' estimates: the closed PBIs of the window are the actuals, their Story Points as the Project item shows them
  const storyPoints = (n: number) => fields.get(n)?.[0]?.fieldValues.nodes.find((v) => v.field?.name === "Story Points")?.number ?? null;
  const closed = [...issues.values()].filter((c) => c.state === "CLOSED" && c.labels.includes("type:pbi") && Date.parse(c.closedAt ?? "") >= now - ESTIMATE_DAYS * 86_400_000)
    .map((c) => ({ number: c.number, storyPoints: storyPoints(c.number), taskIssues: c.subIssues.length }));
  const open = items.filter((i) => i.type === "pbi");
  const estimates = estimatesOf(db.sqlite, ws.id, closed, open.map((i) => ({ number: i.number, storyPoints: i.storyPoints, taskCount: i.tasks?.total ?? 0 })));
  for (const i of open) i.estimate = estimates.get(i.number) ?? null;
  const asked = askedOf(items);
  const tasksOf = subTasksOf(issues, commentsOf);
  const claimed = claimOn({ commentsOf, ended, claimTask });
  for (const i of items) i.claim = claimed(i.number);
  withWaits(withComments(asked, buildingOf(asked), commentsOf, tasksOf, (n) => issues.get(n)?.body ?? ""), targets, issues, now, read.worked);
  withConfirmDecisions(items, targets);
  const startable = withPrereqs(items, issues, targets, opts.released ?? (() => null));
  for (const i of items) i.events = eventsOf({ item: i, issues, pulls, commentsOf, now, runningSince: opts.runningSince ?? null });
  // a PBI that waits for the person's reply (its stage Task is over, no answer came, it waits for nothing else, no session, claim or stage Task holds it) holds
  // nothing: read once per PBI, and only for those with an open PR or an In progress Task (the only ones a place of theirs is read for)
  const itemOf = new Map(items.map((i) => [i.number, i]));
  const restingOf = new Map<number, boolean>();
  const resting = (n: number): boolean => {
    const known = restingOf.get(n);
    if (known !== undefined) return known;
    const i = itemOf.get(n);
    let rests = false;
    // a stage Task with only a planned resume (`parked`: a usage limit's) still counts: its PBI resumes at that time, not on a reply
    if (i && i.type === "pbi" && !opts.active?.(n) && !opts.parked?.(n) && i.claim === null) {
      // the queue's own reply wait (`replyWaitingIn`): a PBI that waits for something else, or whose wait closed (the queue resumes it), is not one
      const s = { ...withStageTask(db, i), activeTaskId: null };
      rests = s.lastTask !== null && !isWaiting(s) && !isUnblocked(s) && awaitingReply(s);
    }
    restingOf.set(n, rests);
    return rests;
  };
  const turns = withOverlap(items, issues, startable, pulls, statuses, ws.path, { active: opts.active, parked: opts.parked, commentsOf, unread, ended, claimTask, resting, notResumed: (i) => {
    // a PBI whose stage Tasks are not on record (`lastTask` null) keeps its place: nothing says the queue left it
    if (opts.active?.(i.number)) return false;
    const s = withStageTask(db, i);
    return s.lastTask !== null && notResumed({ ...s, activeTaskId: null });
  }, sharedFiles: sharedFilesOf(ws.path, workspaceConfigPath(ws, ws.path) ?? CONFIG_FILE) });
  // the PBIs with a claim the app does not count as work: the guard in a Task counts the same
  const { worked } = read;
  const unheld = [...issues.values()].filter((t) => t.state === "OPEN" && t.labels.includes("type:pbi")).map((t) => t.number).filter((n) => !worked(n) && holder(commentsOf(n).map((c, k) => ({ id: k, body: c.body }))) !== null);
  // a workspace whose Issues are a service's keeps its changes apart (changeSourceOf)
  const apart = changesApart(source);
  const changeIssues = apart ? shownRecords(db, localBacklogSource(ws.id)).flatMap((r) => (r.objectKind === "issue" && r.remote ? [r.remote as BacklogIssueData] : [])) : issues.values();
  // the PBIs that wait for a reply among the parents of the open PRs' Tasks and of the In progress Tasks (what `resting` is read for)
  const holding = [...pulls.filter((p) => p.state === "OPEN").flatMap((p) => p.closes), ...[...issues.values()].filter((t) => t.state === "OPEN" && statuses.get(t.number) === "In progress").map((t) => t.number)];
  const replyWaiting = [...new Set(holding.map((t) => issues.get(t)?.parent ?? null).filter((p): p is number => p !== null))].filter(resting).sort((a, b) => a - b);
  const proceeding = proceedingOf(ws, issues, commentsOf, now);
  markUnconfirmed(items, proceeding);
  return { fetchedAt, items, changes: changesOf(ws.id, changeIssues, apart, (n) => issues.get(n), apart || db.getWorkspace(ws.id)?.localChanges === true), turns, unheld, replyWaiting, proceeding };
}

/**
 * The one place that applies the rule of stage-start-gate.ts to an item: null = an automatic start of `action` may go,
 * otherwise the previous automatic Task it is held for. `item.events` must be the item's whole events (with the person's
 * check of the last stage Task, which `withStageTask` adds).
 */
export function readAutoHeld(db: Db, workspaceId: string, item: Pick<BacklogItem, "number" | "events">, action: BacklogAction): { previousTaskId: string } | null {
  const prev = db.lastAutoStageTask(workspaceId, item.number, action);
  const running = prev ? db.activeStageTask(workspaceId, item.number)?.id === prev.id : false;
  return autoStartHeld(item.events, prev && { id: prev.id, createdAt: prev.createdAt, endedAt: running ? null : prev.statusAt });
}

/**
 * An item with its last stage Task (`lastTask`) and the record of how its stage Tasks stopped (`stopSummary`): the part of server/backlog-read.ts `withActive` that reads only the
 * stage Tasks' rows, which `readStoredBacklog` needs before it judges the places (`notResumed`). The person's check of the
 * last stage Task is an event too (it is on the Task's row, which the stored read does not have), so `autoHeld` is read here,
 * last, for the stage `autoActionsOf` names from the rest; a request is held when its one way (`to-pbi`) is (the start asks the
 * gate again for the way it takes).
 */
export function withStageTask(db: Db, i: BacklogItem): BacklogItem {
  const t = db.lastStageTask(i.workspaceId, i.number);
  // the newest 実装 / 閉じる, not the newest stage Task: a 状況確認 after it only reads, so it does not undo that the work went on
  const work = i.waitsAt ? [db.lastStageTask(i.workspaceId, i.number, "complete"), db.lastStageTask(i.workspaceId, i.number, "close")].map((x) => x?.createdAt ?? null) : [];
  const lastWorkAt = work.some((x) => x !== null) ? Math.max(...work.filter((x): x is number => x !== null)) : null;
  const reviewed = t?.reviewedAt != null ? [{ key: `reviewed:${t.id}`, at: t.reviewedAt }] : [];
  const s: BacklogItem = {
    ...i,
    events: [...i.events, ...reviewed],
    lastWorkAt,
    // an answer is left to carry out until a stage Task works after it (a `## 結果` after it already cleared `answeredAt`)
    pbis: i.pbis && { ...i.pbis, answerLeft: i.answeredAt !== null && (!t || Date.parse(i.answeredAt) > t.updatedAt) },
    lastTask: t ? { id: t.id, status: t.status, statusAt: t.statusAt, createdAt: t.createdAt, updatedAt: t.updatedAt, action: t.stage?.action ?? null, outcome: t.outcome, reviewedAt: t.reviewedAt, resumeAt: t.resumeAt, started: db.sessionReported(t.id), lane: taskLane(t, undefined, Date.now()) } : null,
    stopSummary: reduceStops(db.listStopRecords(db.stageTaskIds(i.workspaceId, i.number)), { newestTaskId: t?.id ?? null }),
  };
  // `autoHeld` is what this reads, so the stages are named as if the item were not held (`isUnblocked` reads it)
  const held = autoActionsOf({ ...s, autoHeld: null }).map((action) => ((h) => h && { ...h, action })(readAutoHeld(db, i.workspaceId, s, action)));
  return { ...s, autoHeld: held.length && held.every((h) => h !== null) ? held[0]! : null };
}

/**
 * Whether the stored Issue or PR `n` of the workspace has ended, and when: an Issue closed, a PR merged or closed
 * (they share one run of numbers). null = open, or not stored. The records are read when the first number is asked.
 */
export function storedEnds(db: Db, ws: Pick<BacklogWorkspace, "id">): (n: number) => { kind: "issue" | "pr"; state: "CLOSED" | "MERGED"; at: number | null } | null {
  let ends: Map<number, { kind: "issue" | "pr"; state: "CLOSED" | "MERGED"; at: number | null }> | null = null;
  const read = () => {
    const out = new Map<number, { kind: "issue" | "pr"; state: "CLOSED" | "MERGED"; at: number | null }>();
    const source = db.getWorkspaceBacklogSource(ws.id);
    const at = (s: string | null | undefined) => (s ? Date.parse(s) : null);
    for (const rec of source ? db.listBacklogRecords(source, "pull-request") : []) {
      const v = (shown(rec) ?? rec.remote) as BacklogPullRequestData | null;
      if (v && v.state !== "OPEN") out.set(v.number, { kind: "pr", state: v.state, at: at(v.mergedAt ?? v.closedAt ?? v.updatedAt) });
    }
    // an Issue last: a number is an Issue's when both are stored (a workspace kept only here numbers its own)
    for (const [n, h] of source ? storedIssueStates(db.listBacklogRecords(source, "issue")) : []) {
      if (h.state === "CLOSED") out.set(n, { kind: "issue", state: "CLOSED", at: at(h.closedAt ?? h.updatedAt) });
      else out.delete(n);
    }
    return out;
  };
  return (n) => (ends ??= read()).get(n) ?? null;
}

/** Each stored Issue as shown, by number: one made here (sb:) with the number of one of GitHub's yields to GitHub's (as issueRecord). */
export function storedIssueStates(records: BacklogRecord[]): Map<number, BacklogIssueData> {
  const heads = new Map<number, { value: BacklogIssueData; own: boolean }>();
  for (const rec of records) {
    const value = (shown(rec) ?? rec.local ?? rec.remote) as BacklogIssueData | null;
    if (!value?.number) continue;
    const own = rec.externalId.startsWith("sb:");
    if (!heads.has(value.number) || (heads.get(value.number)!.own && !own)) heads.set(value.number, { value, own });
  }
  return new Map([...heads].map(([n, h]) => [n, h.value]));
}

/**
 * The local changes among a workspace's Issues: every open one, then the newest 10 closed; newest first each. Where they
 * stand in for a service's PRs (`apart`), a merged one whose summary is not on the service yet stays listed past the 10:
 * the report after the service is back reads them here. So does a merged one of a workspace with the setting `localChanges`
 * that origin does not have yet (`reportedAt` is set once it is sent): the record check of a later push reads it. `unsent`
 * keeps those; `apart` says the changes are numbered apart from the Issues (what each row's `tasks` reads).
 */
export function changesOf(workspaceId: string, issues: Iterable<BacklogIssueData>, apart = false, issueOf: (n: number) => BacklogIssueData | null | undefined = () => null, unsent = apart): Backlog["changes"] {
  const all = [...issues].flatMap((i) => (i.change ? [{ workspaceId, number: i.number, title: i.title, state: i.state, head: i.change.head, base: i.change.base, mergeCommit: i.change.mergeCommit, mergedAt: i.change.mergedAt, updatedAt: i.updatedAt, pr: i.change.pr ?? null, reportedAt: i.change.reportedAt ?? null, issue: i }] : []));
  const newest = (a: { updatedAt: string; number: number }, b: { updatedAt: string; number: number }) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
  const closed = all.filter((c) => c.state === "CLOSED").sort(newest);
  // the Tasks are read only for the rows kept
  return [...all.filter((c) => c.state === "OPEN").sort(newest), ...closed.filter((c, i) => i < 10 || (unsent && c.mergeCommit !== null && c.reportedAt === null))].map(({ issue, ...row }) => ({ ...row, tasks: shownChangeTasks(issue, apart, issueOf) }));
}

/**
 * The records as shown, each with its shown value as `remote` (and `fetched`): an edit not sent yet over what GitHub answered,
 * and the records made here. A Project item whose last edit takes it out of the Project is not shown. Of one kind when `kind` is given.
 */
export function shownRecords(db: Db, source: BacklogSource, kind?: BacklogRecord["objectKind"], keep: (r: BacklogRecord) => boolean = () => true): BacklogRecord[] {
  const member = new Map(db.listPendingBacklogOperations(source).filter((o) => o.kind === "set" && o.field === "member").map((o) => [o.target, o.payload]));
  return db.listBacklogRecords(source, kind).flatMap((r) => {
    const seen = keep(r) ? shownOnce(r) : null;
    // whether an edit takes it out of the Project is not the record's own value: looked at every time
    return seen && !(r.objectKind === "project-item" && member.get(r.externalId) === false) ? [seen] : [];
  });
}

/** What `shownOnce` made of each frozen record. A record that changes is another object, so nothing has to be thrown away. */
const shownMemo = new WeakMap<BacklogRecord, BacklogRecord | null>();

/**
 * One record as `shownRecords` shows it, but for the Project removal; null = it shows nothing. It is frozen, and of a
 * frozen record (the DB's kept copy) it is made once and shared by every reader: reading every body of a large backlog
 * again each time is too slow.
 */
function shownOnce(r: BacklogRecord): BacklogRecord | null {
  const known = shownMemo.get(r);
  if (known !== undefined) return known;
  const v = shown(r);
  const value = v && (r.objectKind === "issue" || r.objectKind === "comment") ? { ...v, body: withoutMarker((v as { body: string }).body) } : v;
  // read like a record GitHub answered with that value
  const out = value ? Object.freeze({ ...r, remote: Object.freeze(value), local: null, fetchState: "fetched" } as BacklogRecord) : null;
  if (Object.isFrozen(r)) shownMemo.set(r, out);
  return out;
}

/**
 * The state and title of every stored Issue of the workspace, read in one pass: what the queue needs of a PBI, as
 * `readStoredIssue` shows it, without its comments, Project item or sync state. Empty when the workspace has no source.
 */
export function storedIssueHeads(db: Db, ws: Pick<BacklogWorkspace, "id">): Map<number, { state: BacklogIssueData["state"]; title: string }> {
  const source = db.getWorkspaceBacklogSource(ws.id);
  return new Map([...storedIssueStates(source ? db.listBacklogRecords(source, "issue") : [])].map(([n, v]) => [n, { state: v.state, title: v.title }]));
}

/** The numbers of the workspace's stored Issues (closed ones too) that carry the flow-improvement label. Unlike `storedIssueHeads`, a number counts when either of its records (one made here, or GitHub's) carries the label. */
export function storedFlowIssues(db: Db, ws: Pick<BacklogWorkspace, "id">): Set<number> {
  const source = db.getWorkspaceBacklogSource(ws.id);
  const out = new Set<number>();
  for (const rec of source ? db.listBacklogRecords(source, "issue") : []) {
    const value = (shown(rec) ?? rec.local ?? rec.remote) as BacklogIssueData | null;
    if (value?.number && value.labels.includes(FLOW_LABEL)) out.add(value.number);
  }
  return out;
}

/** What `storedIssueReader` reads: an Issue as `readStoredIssue` shows it, and its Project fields as shown. */
export interface StoredIssueReader {
  issue(workspaceId: string, number: number): BacklogIssueData | null;
  /** The Project item's fields of the Issue, as shown (a pending "remove from Project" hides them); null = none. */
  fields(workspaceId: string, number: number): Record<string, string | number | null> | null;
  /**
   * The workspace's requests (`type:request`) closed in [from, to) (ms), oldest first, each with the numbers of its
   * `## 派生 PBI` in the order written. One closed as a duplicate is another request's, not a unit of its own.
   */
  closedRequests(workspaceId: string, from: number, to: number): Array<{ issue: BacklogIssueData; pbis: number[] }>;
}

/**
 * `readStoredIssue`'s Issue and Project fields for many Issues of a request: a workspace's records are read the first
 * time they are asked and kept for the reader's life, so a list of rows that look up a few Issues each reads them once.
 * Make one per request.
 */
export function storedIssueReader(db: Db): StoredIssueReader {
  const issues = new Map<string, BacklogRecord[]>();
  const shownAll = new Map<string, BacklogRecord[]>();
  return {
    issue(workspaceId, number) {
      const source = db.getWorkspaceBacklogSource(workspaceId);
      if (!source || number <= 0) return null;
      if (!issues.has(workspaceId)) issues.set(workspaceId, db.listBacklogRecords(source, "issue"));
      const rec = issueRecordOf(issues.get(workspaceId)!, number);
      const value = rec && ((shown(rec) ?? rec.local ?? rec.remote) as BacklogIssueData | null);
      return value ? { ...value, body: withoutMarker(value.body) } : null;
    },
    closedRequests(workspaceId, from, to) {
      const source = db.getWorkspaceBacklogSource(workspaceId);
      if (!source) return [];
      if (!issues.has(workspaceId)) issues.set(workspaceId, db.listBacklogRecords(source, "issue"));
      return [...storedIssueStates(issues.get(workspaceId)!).values()]
        .flatMap((issue) => {
          const at = issue.closedAt ? Date.parse(issue.closedAt) : NaN;
          return issue.state === "CLOSED" && issue.stateReason !== "DUPLICATE" && issue.labels.includes("type:request") && at >= from && at < to ? [{ issue: { ...issue, body: withoutMarker(issue.body) }, pbis: derivedPbisOf(issue.body), at }] : [];
        })
        .sort((a, b) => a.at - b.at || a.issue.number - b.issue.number)
        .map(({ issue, pbis }) => ({ issue, pbis }));
    },
    fields(workspaceId, number) {
      const source = db.getWorkspaceBacklogSource(workspaceId);
      if (!source || number <= 0) return null;
      if (!shownAll.has(workspaceId)) shownAll.set(workspaceId, shownRecords(db, source));
      const item = projectItemOf(shownAll.get(workspaceId)!, source, number);
      return item ? (item.remote as BacklogProjectItemData).fields : null;
    },
  };
}

/**
 * The pull requests that close an Issue, as stored (number and state, by number), for a function of the Issue's number. Read from
 * the stored PR records; a PR not stored as read is left out. Shared by the Task overview and a PBI's page.
 */
export function childPulls(db: Db, source: BacklogSource): (issue: number) => Array<{ number: number; state: "OPEN" | "CLOSED" | "MERGED" }> {
  const pulls = db.listBacklogRecords(source, "pull-request").flatMap((r) => {
    const v = r.fetchState === "fetched" && r.remote ? PullSchema.safeParse(r.remote) : null;
    return v?.success ? [v.data] : [];
  });
  return (issue) => pulls.filter((p) => p.closes.includes(issue)).map((p) => ({ number: p.number, state: p.state })).sort((a, b) => a.number - b.number);
}

/** The child Issues of a PBI's page as stored (number, title, state, Project Status, the PRs that close them); a number with no stored Issue is left out. */
export function storedChildren(db: Db, ws: Pick<BacklogWorkspace, "id">, numbers: number[], links: Map<number, ChangeLink[]> = new Map()): BacklogIssuePage["children"] {
  const reader = storedIssueReader(db);
  const source = db.getWorkspaceBacklogSource(ws.id);
  const pullsOf = source ? childPulls(db, source) : () => [];
  return numbers.flatMap((n) => {
    const issue = reader.issue(ws.id, n);
    if (!issue) return [];
    const status = reader.fields(ws.id, n)?.Status;
    return [{ number: n, title: issue.title, state: issue.state, status: typeof status === "string" ? status : null, pulls: pullsOf(n), changes: links.get(n) ?? [] }];
  });
}

/**
 * The local changes of the workspace that close each Issue (`changeTasksOf`), by the Issue's number: the workspace's changes
 * read once (`changeSourceOf`), no git. An Issue no change closes has no entry.
 */
export function changeLinks(db: Db, ws: Pick<BacklogWorkspace, "id">): Map<number, ChangeLink[]> {
  const source = changeSourceOf(db, ws.id);
  const out = new Map<number, ChangeLink[]>();
  if (!source) return out;
  const apart = changesApart(db.getWorkspaceBacklogSource(ws.id));
  const reader = storedIssueReader(db);
  // open changes first, then the newest (by number)
  const changes = [...storedIssueStates(db.listBacklogRecords(source, "issue")).values()].filter((i) => i.change).sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.number - a.number);
  for (const i of changes) {
    for (const t of shownChangeTasks(i, apart, (n) => reader.issue(ws.id, n))) out.set(t, [...(out.get(t) ?? []), { number: i.number, state: i.state, merged: i.change!.mergeCommit !== null }]);
  }
  return out;
}

/**
 * The Tasks a change closes as the app links them: `changeTasksOf` read as the merge reads it (where changes are numbered
 * apart from a service's Issues, a change's own number is an Issue's too, so it is not left out), kept to the stored
 * `type:task` Issues (`issueOf`, the Issue side) that are not changes themselves.
 */
export function shownChangeTasks(change: Pick<BacklogIssueData, "number" | "body" | "change">, apart: boolean, issueOf: (n: number) => Pick<BacklogIssueData, "labels" | "change"> | null | undefined): number[] {
  if (!change.change) return [];
  return changeTasksOf(apart ? 0 : change.number, change.body, change.change.head).filter((t) => {
    const issue = issueOf(t);
    return !!issue && !issue.change && issue.labels.includes("type:task");
  });
}

/**
 * The operation that gave comment `commentId` on the app's screen, as it was given: its operation carries the screen mark, is
 * not one taken in from a work machine (the screen meant is this instance's), and its body is still the comment's (one edited
 * on GitHub after it was sent is not the person's words any more). null = not given on the screen. `ops` = db.listBacklogOperations.
 */
export function givenOnScreen(ops: BacklogOperation[], commentId: string, body: string): BacklogOperation | null {
  const sent = ops.find((o) => o.kind === "comment" && o.target === commentId && machineOfOperation(o.id) === null && (o.payload as { screen?: unknown } | null)?.screen === true);
  const given = (sent?.payload as { body?: unknown } | undefined)?.body;
  return sent && typeof given === "string" && given.trim() === body.trim() ? sent : null;
}

/**
 * The Issues kept here that name a parent GitHub's list of that parent's sub-issues does not hold yet: one made here with no
 * number, or one numbered whose parent's list has not been read since. Each parent's Tasks as the app counts them are its
 * list plus these (`tasks.total`), so a PBI whose Tasks were just made does not read as having none.
 */
export function waitingChildrenOf(records: BacklogRecord[]): Map<number, BacklogWaitingSubIssue[]> {
  const issues = records.flatMap((r) => (r.objectKind === "issue" && r.remote ? [{ id: r.externalId, issue: r.remote as BacklogIssueData }] : []));
  const listed = new Map(issues.filter((x) => x.issue.number > 0).map((x) => [x.issue.number, x.issue.subIssues]));
  const out = new Map<number, BacklogWaitingSubIssue[]>();
  for (const { id, issue } of issues) {
    if (issue.parent === null || issue.change || (issue.number > 0 && listed.get(issue.parent)?.includes(issue.number))) continue;
    out.set(issue.parent, [...(out.get(issue.parent) ?? []), { localId: id.startsWith("local:") ? id.slice("local:".length) : null, number: issue.number, title: issue.title, state: issue.state }]);
  }
  return out;
}

/**
 * The numbers of a parent's children, for every list of them: its sub-issue list (`subIssues`), then each numbered one of
 * `waiting` (`waitingChildrenOf`) the list does not hold. One with no number has no page to open and is left out.
 */
export function childNumbersOf(subIssues: number[], waiting: Array<{ number: number }>): number[] {
  return [...subIssues, ...waiting.map((w) => w.number).filter((n) => n > 0 && !subIssues.includes(n))];
}

/**
 * One stored Issue of the workspace's repository, without asking GitHub; null = not stored. `ref`: its number, or
 * the local id of an Issue made here — before GitHub numbers it and after. It shows the edits not sent yet.
 */
export function readStoredIssue(db: Db, ws: Pick<BacklogWorkspace, "id">, ref: number | string, opts: { importFailed?: boolean; now?: number; source?: BacklogSource | null } = {}): BacklogIssueDetail | null {
  // `source`: the workspace's changes, where they are kept apart from its Issues (changeSourceOf)
  const source = opts.source ?? db.getWorkspaceBacklogSource(ws.id);
  const rec = source ? issueRecord(db, source, ref) : null;
  // one GitHub no longer showed (404 / 403) is still read as stored, with its fetchState; it is not edited (409)
  const value = rec && ((shown(rec) ?? rec.local ?? rec.remote) as BacklogIssueData | null);
  if (!source || !rec || !value) return null;
  const issue = { ...value, body: withoutMarker(value.body) };
  const records = shownRecords(db, source);
  // a comment made here is named by its `local:` id before it is sent and by the service's after: both find its operation.
  // Oldest last: one sent again when GitHub is turned on (backlog-enable.ts) keeps the seq it was written with
  const ops = db.listBacklogCommentOperations(source, rec.externalId);
  const written = new Map([...ops].reverse().flatMap((o) => (o.kind === "comment" ? [[o.target, o.seq] as const, ...(o.remoteId ? [[o.remoteId, o.seq] as const] : [])] : [])));
  // the answers the app wrote, by their comment (before it is sent and after), as every reader of who answered counts them
  // An answer on record is shown with the words the app was given, whatever the service's copy says now (rewritten
  // there, it would otherwise carry the mark over words the app never took), and whatever that copy starts with
  const answered = new Map(ops.filter(isRecordedAnswer).flatMap((o) => [o.target, ...(o.remoteId ? [o.remoteId] : [])].map((id) => [id, (o.payload as { body: string }).body] as const)));
  // a `## 判断待ち` the app wrote is marked too: the view says the question is on record (`DECISION_ON_RECORD`)
  const questions = questionIdsOnRecord(ops);
  const marks = (id: string, body: string) => {
    const mine = answered.get(id);
    return { ...(body.trimStart().startsWith(ANSWER_HEADING) && givenOnScreen(ops, id, body) ? { screen: true as const } : {}), ...(mine !== undefined ? { body: mine, recorded: true as const } : {}), ...(isRecordedQuestion(body, id, questions) ? { recordedQuestion: true as const } : {}) };
  };
  const comments = issue.number ? records.flatMap((r) => (r.objectKind === "comment" && r.remote?.issue === issue.number ? [{ ...r.remote, id: r.externalId, seq: written.get(r.externalId) ?? null, ...marks(r.externalId, r.remote.body) }] : [])) : [];
  const item = issue.number ? projectItemOf(records, source, issue.number) : undefined;
  const all = db.listPendingBacklogOperations(source);
  const pending = all.filter((o) => o.issue === rec.externalId);
  // as its list row
  const family = familyOf(rec.externalId, value.subIssues ?? [], issueIds(db.listBacklogRecords(source, "issue")));
  const create = pending.find((o) => o.kind === "create")?.payload as BacklogCreatePayload | undefined;
  const held = pending.flatMap((o): BacklogHeldEdit[] => {
    if (o.status !== "conflict" && o.status !== "failed" && o.status !== "unknown") return [];
    const conflict = o.status === "conflict" ? conflictOf(db, o) : null;
    return [{ operation: o.id, kind: o.kind, field: o.field, status: o.status, reason: o.error, updatedAt: o.updatedAt, conflict }];
  });
  return {
    workspaceId: ws.id, issue, bodyRevision: bodyRevisionOf(issue.body), comments: comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    fields: item ? (item.remote as BacklogProjectItemData).fields : (create?.project?.fields ?? null), projectFields: source.projectFields ?? [], page: null, fetchedAt: rec.fetchedAt, fetchState: rec.fetchState,
    localId: typeof ref === "string" ? ref : rec.externalId.startsWith("local:") ? rec.externalId.slice("local:".length) : null, pending: pending.length,
    held, limits: SYNC_LIMITS, changeRefs: null, changeTasks: [], diff: null, waitingSubIssues: waitingChildrenOf(records).get(issue.number) ?? [],
    sync: syncOf(db, all.filter((o) => family.has(o.issue)), { lastSuccessfulSync: freshAt(db.getBacklogRepository(source)?.lastSuccessfulSync ?? null, rec), retryAt: db.getBacklogRepository(source)?.retryAt ?? null, fetchState: rec.externalId.startsWith("local:") && !rec.remote ? "fetched" : rec.fetchState, importFailed: opts.importFailed, now: opts.now ?? Date.now() }),
  };
}

/**
 * One stored open pull request as the merge judgment reads it, with the stack around it: `below` = the open stored PR whose
 * head branch is this one's base branch, `above` = the open ones based on this one's head branch (all of them: more than
 * one is a fork, left for the reader to decide). null = not stored or not read as current (`fetchState` is not fetched).
 * A merged or closed PR is returned too (its `state` says so); a field the last import did not store reads null.
 */
export type StoredPull = { pull: BacklogPullRequestData; fetchedAt: number | null; stack: { below: number | null; above: number[] } };
export function readStoredPull(db: Db, ws: Pick<BacklogWorkspace, "id">, number: number): StoredPull | null {
  const source = db.getWorkspaceBacklogSource(ws.id);
  if (!source) return null;
  const pulls = db.listBacklogRecords(source, "pull-request").flatMap((r) => {
    // a record stored before a field was added has no key for it: parsed, the field reads null as the type says
    const v = r.fetchState === "fetched" && r.remote ? PullSchema.safeParse(r.remote) : null;
    return v?.success ? [{ at: r.fetchedAt, v: v.data }] : [];
  });
  const self = pulls.find((p) => p.v.number === number);
  if (!self) return null;
  const open = pulls.filter((p) => p.v.state === "OPEN" && p.v.number !== number);
  const { headRefName, baseRefName } = self.v;
  const below = baseRefName ? open.filter((p) => p.v.headRefName === baseRefName).map((p) => p.v.number).sort((a, b) => a - b)[0] ?? null : null;
  const above = headRefName ? open.filter((p) => p.v.baseRefName === headRefName).map((p) => p.v.number).sort((a, b) => a - b) : [];
  return { pull: self.v, fetchedAt: self.at, stack: { below, above } };
}

/**
 * The stored records of a workspace as the kit's checks read them (`GET /api/backlog/records`): every Issue as
 * shown with its Project fields, the pull requests, the checkout's top level (what a Task body's paths are read
 * against) and the Issues whose last read was not complete (`unread`: never read as current). null = never imported.
 */
export function readStoredRecords(db: Db, ws: Pick<BacklogWorkspace, "id" | "path">): StoredRecords | null {
  const source = db.getWorkspaceBacklogSource(ws.id);
  const fetchedAt = source ? db.getBacklogRepository(source)?.lastSuccessfulSync ?? null : null;
  if (!source || fetchedAt === null) return null;
  const records = shownRecords(db, source);
  const fields = new Map<number, BacklogProjectItemData["fields"]>();
  for (const r of records) {
    if (r.objectKind === "project-item" && r.remote && r.remote.owner.toLowerCase() === source.project.owner.toLowerCase() && r.remote.project === source.project.number) fields.set(r.remote.issue, r.remote.fields);
  }
  let top: StoredRecords["top"] = [];
  try {
    top = readdirSync(ws.path, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch {
    // the checkout is gone: the kit adds the PRs' files' top level
  }
  // one the last import did not read in full is not shown, but is listed with what GitHub last answered: a check then
  // knows it is a typed open Issue it cannot judge (unread), not one that does not exist
  const unread = db.listBacklogRecords(source, "issue").flatMap((r) => (r.fetchState !== "fetched" && (r.remote as BacklogIssueData | null)?.number ? [r.remote as BacklogIssueData] : []));
  const issues = records.flatMap((r) => (r.objectKind === "issue" && r.remote && r.remote.number > 0 ? [r.remote] : []));
  const waiting = waitingChildrenOf(records);
  return {
    workspaceId: ws.id, service: syncsGithub(source) ? source.service : "switchboard", repository: source.repository, project: source.project, fetchedAt, top, shared: sharedFilesOf(ws.path, workspaceConfigPath(ws, ws.path) ?? CONFIG_FILE),
    issues: [...issues, ...unread.filter((u) => !issues.some((i) => i.number === u.number))].map((i) => ({ ...i, fields: fields.get(i.number) ?? null, waitingSubIssues: waiting.get(i.number) ?? [] })),
    unread: unread.map((i) => i.number),
    pulls: records.flatMap((r) => (r.objectKind === "pull-request" && r.remote ? [r.remote] : [])),
    comments: records.flatMap((r) => (r.objectKind === "comment" && r.remote ? [{ issue: r.remote.issue, body: r.remote.body, createdAt: r.remote.createdAt }] : [])).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
}

/**
 * The three values of a held conflict and the revision a choice names. A conflict the write found afterwards
 * shows the other's value from the history, not GitHub's (which is the value made here); its revision still
 * names what GitHub has, as the choice does.
 */
function conflictOf(db: Db, o: BacklogOperation): NonNullable<BacklogHeldEdit["conflict"]> {
  const read = db.backlogRemoteValue(o);
  return o.overwritten
    ? { base: o.base, local: o.payload, remote: o.overwritten.value ?? null, remoteRead: "value" in o.overwritten, revision: conflictRevision(o, read) }
    : { base: o.base, local: o.payload, remote: read ?? null, remoteRead: read !== undefined, revision: conflictRevision(o, read) };
}

/**
 * When an Issue was last known to be current: an import reads only what changed since its cursor, so a complete
 * one vouches for every record it did not return (`repoAt`), and the record's own read can only be as late. A record GitHub
 * did not answer for (404 / 403 / never read) is vouched for by neither: its last own read.
 */
const freshAt = (repoAt: number | null, rec: { fetchedAt: number | null; fetchState: BacklogFetchState } | undefined) =>
  rec && rec.fetchState === "fetched" ? Math.max(rec.fetchedAt ?? 0, repoAt ?? 0) || null : rec?.fetchedAt ?? null;

/** What a sync is judged on besides the operations. `importFailed`: the workspace's last import failed or is held back. */
interface SyncAt { lastSuccessfulSync: number | null; retryAt: number | null; fetchState?: BacklogFetchState; importFailed?: boolean; now: number }

/**
 * How one Issue, or a workspace's whole repository, stands against GitHub, from the stored operations and when it
 * was last read. Conflict wins, then what cannot be sent or told (a refused edit, a record GitHub no longer shows or
 * never read, a failed import), then what waits; `unknown` (a lost answer) waits, to be looked for before it is sent again.
 * A failed read never moves `lastSuccessfulSync`.
 */
export function syncOf(db: Db, ops: BacklogOperation[], at: SyncAt): BacklogSyncInfo {
  const open = ops.filter((o) => o.status !== "done");
  const conflicts = open.filter((o) => o.status === "conflict").map((o) => ({ field: o.field, ...conflictOf(db, o) }));
  const has = (status: BacklogOperation["status"]) => open.some((o) => o.status === status);
  const fetchState = at.fetchState ?? "fetched";
  const wait = at.retryAt !== null && at.retryAt > at.now ? at.retryAt : null;
  let state: BacklogSyncState = "synced";
  let reason: BacklogSyncInfo["reason"] = null;
  if (conflicts.length) state = "conflict";
  else if (has("failed")) [state, reason] = ["error", "failed"];
  else if (fetchState !== "fetched") [state, reason] = ["error", fetchState];
  // an edit waiting is "pending" even while GitHub is out of reach (the reason says so, and `retryAt` when it is tried again)
  else if (open.length) [state, reason] = ["pending", has("unknown") ? "unknown" : at.importFailed || wait !== null ? "import" : null];
  else if (at.importFailed || wait !== null) [state, reason] = ["error", "import"];
  const nextOp = open.flatMap((o) => (o.status === "pending" && o.retryAt && o.retryAt > at.now ? [o.retryAt] : []));
  return {
    state, reason, lastSuccessfulSync: at.lastSuccessfulSync,
    retryAt: wait ?? (nextOp.length ? Math.min(...nextOp) : null),
    pendingCount: open.length, conflicts, guarantee: "A",
  };
}

/**
 * A workspace's sync as a whole: its repository's operations, when it was last imported, the Issues made here
 * that GitHub has not numbered yet (no number: no stage can start on them), and the numbered Issues that hold operations
 * not sent — a conflict or a send held by an Issue with no row in the list (Closed ones) is opened from here.
 * A workspace never imported is `unfetched`.
 */
export function workspaceSyncOf(db: Db, ws: Pick<BacklogWorkspace, "id">, opts: { importFailed?: boolean; now?: number } = {}): {
  sync: BacklogSyncInfo;
  creates: Array<{ localId: string; title: string; state: BacklogSyncState }>;
  issues: Array<{ number: number; title: string; url: string; closed: boolean; state: BacklogSyncState; pendingCount: number; conflictCount: number }>;
} {
  const now = opts.now ?? Date.now();
  const source = db.getWorkspaceBacklogSource(ws.id);
  const repo = source ? db.getBacklogRepository(source) : null;
  const ops = source ? db.listPendingBacklogOperations(source) : [];
  const last = repo?.lastSuccessfulSync ?? null;
  // the worst of the Issues: one GitHub no longer shows, refused, or never read in full makes the workspace say so
  const unread = source ? db.listBacklogRecords(source, "issue").find((r) => !r.externalId.startsWith("local:") && r.fetchState !== "fetched") : undefined;
  const base = syncOf(db, ops, { lastSuccessfulSync: last, retryAt: repo?.retryAt ?? null, importFailed: opts.importFailed, now, fetchState: last === null ? "unfetched" : unread?.fetchState ?? "fetched" });
  // only those GitHub has not numbered yet (a create whose Issue exists keeps its follow-ups, not a place here)
  const creates = ops.filter((o) => o.kind === "create" && !o.remoteId).map((o) => ({
    localId: o.id,
    title: String((o.payload as { title?: unknown } | null)?.title ?? ""),
    state: syncOf(db, [o], { lastSuccessfulSync: last, retryAt: null, now }).state,
  }));
  const held = new Map<string, BacklogOperation[]>();
  for (const o of ops) if (o.status !== "done") held.set(o.issue, [...(held.get(o.issue) ?? []), o]);
  const issues = (source ? db.listBacklogRecords(source, "issue") : []).flatMap((r) => {
    const own = held.get(r.externalId);
    const v = (shown(r) ?? r.local ?? r.remote) as BacklogIssueData | null;
    if (!own || !v || !(v.number > 0)) return [];
    const s = syncOf(db, own, { lastSuccessfulSync: last, retryAt: null, now });
    return [{ number: v.number, title: v.title, url: v.url, closed: v.state === "CLOSED", state: s.state, pendingCount: s.pendingCount, conflictCount: s.conflicts.length }];
  }).sort((a, b) => a.number - b.number);
  // a work machine's records are a copy of the instance's: said with when the copy was taken
  const takenAt = source ? db.getSetting<Record<string, number>>("backlog.replica", {})[`${source.service}/${source.host}/${source.repository}`] : undefined;
  return { sync: takenAt === undefined ? base : { ...base, replica: { takenAt } }, creates, issues };
}

/**
 * Whether a stage may start on this item: the stored data is what is true, so only a conflict held here
 * stops it. GitHub's side of the sync (edits waiting to be sent, a failed or old import, an Issue it did not return) is
 * shown, never a reason not to start — what is kept here is sent once GitHub can be reached.
 */
export function canStartStoredBacklog(item: Pick<BacklogItem, "sync">): { ok: true } | { ok: false; why: string } {
  const c = item.sync.conflicts;
  return c.length ? { ok: false, why: `競合が解消されていない（${c.map((x) => x.field ?? "作成").join("・")}）` } : { ok: true };
}
