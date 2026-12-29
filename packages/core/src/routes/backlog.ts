import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { BacklogAnswerInput, BacklogCommentInput, BacklogCreateInput, BacklogEditInput, BacklogQueueInput, BacklogStartInput, BacklogSyncInput, RequestEvalInput, type RequestEval, type BacklogAllocation, type BacklogSource, type ChangeLink, type ClosedBacklog, type GrantHead } from "@switchboard/protocol";
import type { Db } from "../db.ts";
import { sameOrigin } from "../auth.ts";
import { githubOutage, outageRefusal } from "../forge-outage.ts";
import { landedTip } from "../landing.ts";
import { cleanModel } from "../model-id.ts";
import { noticeTargets } from "../backlog-sync.ts";
import { heldLine } from "../lease.ts";
import { DEV_FLOW_OFF } from "../server/helpers.ts";
import { applyLocalOperations, branchTip, checkFieldChoices, checkLocalChange, checkLocalFields, checkLocalParent, localProjectFields } from "../backlog-local.ts";
import { savedConfigFile } from "../workspace-config.ts";
import { readProjectFields } from "../backlog-send.ts";
import { appendCreated, entersQueueOnCreate, queuedRow, readQueue, saveQueue, takenOut } from "../backlog-queue.ts";
import { pendingRejection } from "../asks-rejected.ts";
import { ACTION_FOR_STAGE, ON_HOLD_LABEL, requestOf } from "../backlog-item.ts";
import { answerLeft } from "../backlog-pick.ts";
import { checkSeenHeads, grantHeadList } from "../server/ask-grant-heads.ts";
import { turnTimes } from "../db/issue-work.ts";
import { closedJudgement } from "../flow-outliers.ts";
import { checkFieldTypes, answerStoredConfirmation, answerStoredDecision, BacklogEditError, createStoredIssue, editStoredIssue, resolveStoredConflict, retryStoredOperation, cancelStoredOperation, withdrawStoredOperation, commentStoredIssue } from "../backlog-edit.ts";
import { changeSourceOf, changesApart, syncsGithub } from "../backlog-gh.ts";
import { issueRecord, readStoredIssue, readStoredPull, readStoredRecords, storedIssueReader, storedChildren, childNumbersOf, changeLinks, shownChangeTasks, childPulls, canStartStoredBacklog, withStageTask } from "../backlog-stored.ts";
import { changeDiff } from "../change-diff.ts";
import { closedBacklogOf } from "../backlog-closed.ts";
import { heldParentRefusal } from "../backlog-worker.ts";
import { overlapLine, isOverlapped } from "../backlog-overlap.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** GitHub's `sha256=<hex>` signature of the delivery body under the Webhook's Secret; no signature or another length is false. */
export function webhookSigned(body: Uint8Array, header: string | null, secret: string): boolean {
  if (!secret || !header) return false;
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** `?after=<seq>` of GET /api/tasks/:id: a positive whole seq, else 0 (= every event), like ?days= falling back instead of a 400. */
/** The request a request evaluation is written for: a stored `type:request` Issue of a registered workspace; null = there is none. */
export function requestEvalTarget(db: Db, workspaceId: string | null, raw: string): { workspaceId: string; number: number } | null {
  const ws = workspaceId ? db.getWorkspace(workspaceId) : null;
  const number = Number(raw);
  if (!ws || !Number.isSafeInteger(number) || number <= 0) return null;
  return storedIssueReader(db).issue(ws.id, number)?.labels.includes("type:request") ? { workspaceId: ws.id, number } : null;
}

/** Where an Issue the app made went in the queue: at its end (`end`), into a request's place (`request`), or not in (`why`). */
export type QueueEntered = { entered: "end" } | { entered: "request"; request: number } | { entered: null; why: "switch-off" | "on-hold" | "task" | "kind" | "failed" | "not-made-here" | "queued" | "removed" };

/**
 * An Issue the app made joins the end of the queue (`appendCreated`) when its workspace's switch is on (`queueCreated`)
 * and it is a request or a PBI that is neither a Task nor on hold. A PBI that names a request already in the queue is
 * not put in: that request's place takes it (`withDerived`). Called once by the save of `POST /api/backlog`, and by an
 * edit that takes the on-hold label off an Issue the app made (`queueTakenOffHold`). A row already queued stays where it
 * is, and a row the person took out is not put back. A failure is written to the schedules' log and leaves the queue as
 * it was; the Issue, already stored, stays. The answer says where it went, or why it did not go in (the create's output
 * tells the person).
 */
function queueCreatedIn(sc: Pick<ServerContext, "db" | "prunedQueue" | "onQueueSaved" | "scheduler">, workspaceId: string, localId: string | undefined, number: number | null, input: { labels: string[]; body: string }, madeHere: boolean): QueueEntered {
  try {
    if (!madeHere) return { entered: null, why: "not-made-here" };
    if (!sc.db.getWorkspace(workspaceId)?.queueCreated) return { entered: null, why: "switch-off" };
    if (!entersQueueOnCreate(input.labels)) {
      if (!input.labels.includes("type:request") && !input.labels.includes("type:pbi")) return { entered: null, why: "kind" };
      return { entered: null, why: input.labels.includes(ON_HOLD_LABEL) ? "on-hold" : "task" };
    }
    const before = readQueue(sc.db);
    // the read numbers a row waiting for its number, so the request's row is found by its number
    const queue = sc.prunedQueue();
    const row = { workspaceId, number, localId };
    if (takenOut(queue, row)) return { entered: null, why: "removed" };
    if (queuedRow(queue, row)) return { entered: null, why: "queued" };
    const origin = input.labels.includes("type:pbi") ? requestOf(input.body) : null;
    if (origin !== null && queue.items.some((e) => e.workspaceId === workspaceId && e.number === origin)) return { entered: "request", request: origin };
    sc.onQueueSaved(before, appendCreated(sc.db, row));
    return { entered: "end" };
  } catch (e) {
    sc.scheduler.note(`キュー: 起票を末尾に入れられなかった（起票は保存済み）: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return { entered: null, why: "failed" };
  }
}

/**
 * An edit took the on-hold label off an Issue: when the app made it, it joins the queue's end as a create's does (the
 * labels and body as stored after the edit). An Issue GitHub made is not put in (`not-made-here`). Nothing is answered.
 */
function queueTakenOffHold(sc: Pick<ServerContext, "db" | "prunedQueue" | "onQueueSaved" | "scheduler">, workspaceId: string, source: BacklogSource, ref: number | string, localId: string | null): void {
  const rec = issueRecord(sc.db, source, ref);
  const stored = readStoredIssue(sc.db, { id: workspaceId }, ref, { source });
  if (!rec || !stored) return;
  const madeHere = sc.db.listBacklogCreateTargets(source).has(rec.externalId);
  queueCreatedIn(sc, workspaceId, localId ?? undefined, stored.issue.number || null, { labels: stored.issue.labels, body: stored.issue.body }, madeHere);
}

/**
 * The PBIs the app made and stored open for a request (`origin`, the PBI's `## 元要望`) other than the one just made, and
 * the Task at work on the request (`activeStageTask`). Read once from the stored backlog; nothing is started or stopped.
 */
function originOf(sc: Pick<ServerContext, "db" | "storedBacklog" | "activeStageTask">, workspaceId: string, number: number | null, request: number): { request: number; pbis: number[]; tasks: string[] } {
  const ws = sc.db.getWorkspace(workspaceId)!;
  const pbis = sc.storedBacklog(ws).items.filter((i) => i.type === "pbi" && i.origin === request && i.number !== number).map((i) => i.number);
  const task = sc.activeStageTask(workspaceId, request);
  return { request, pbis, tasks: task ? [task.id] : [] };
}

/** The stage Tasks of a PBI's page with their run time (`runMs`, the turns they ran) and the start of a running turn (`openSince`). */
function withRunTimes<T extends { id: string }>(sqlite: Parameters<typeof turnTimes>[0], tasks: T[]): Array<T & { runMs: number; openSince: number | null }> {
  const times = turnTimes(sqlite, tasks.map((t) => t.id));
  return tasks.map((t) => ({ ...t, runMs: times.get(t.id)?.runMs ?? 0, openSince: times.get(t.id)?.openSince ?? null }));
}

/** The routes under /api/backlog. */
export function backlogRoutes(sc: Pick<ServerContext, "deviceAuths" | "screenLook" | "driveTaskOf" | "callingTask" | "grantSource" | "answerGrantHeads" | "pendingGrantHeads" | "json" | "readBacklog" | "bad" | "db" | "backlog" | "readCapped" | "WEBHOOK_MAX_BYTES" | "cfg" | "UPSTREAM_FAILED" | "backlogReads" | "syncEntry" | "lightBacklog" | "storedBacklog" | "storedBacklogReleased" | "prunedQueue" | "queuedIssues" | "onQueueSaved" | "readFlowLimit" | "readAllocation" | "issueRef" | "opts" | "readJson" | "leaseRepository" | "leases" | "DEVELOP_SELF_OFF" | "metaWorkspace" | "adapterMap" | "activeStageTask" | "startStage" | "scheduler">): Routes {
  return {
    /**
     * Open requests and PBIs of every registered workspace's repository and the stage each is at, as the
     * last import stored them: no GitHub call, no wait. A workspace never imported is in `errors` (its import is
     * asked for, see `storedBacklog`); one whose import failed keeps its stored items and has the reason there. ?refresh=1 (the screen's 再読込) imports
     * every workspace first and answers what is stored then — a failed import (a limit, an outage) still answers the
     * stored copy, with the reason.
     */
    "/api/backlog": {
      GET: async (req) => sc.json(await sc.readBacklog(new URL(req.url).searchParams.get("refresh") === "1")),
      /** A new Issue in the workspace's repository: stored here (202, its `localId` and `number`) and created on GitHub later. */
      POST: async (req, srv) => {
        const parsed = BacklogCreateInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const { workspaceId, ...input } = parsed.data;
        const source = sc.db.getWorkspaceBacklogSource(workspaceId);
        if (!sc.db.getWorkspace(workspaceId)) return sc.bad("workspace not found", 404);
        if (!source) return sc.bad("まだ GitHub から取り込んでいません", 409);
        try {
          // a local change: its branches are read in the workspace's checkout. It is kept apart from a service's
          // Issues (changeSourceOf), decided at once there and never sent
          if (input.change) {
            const kept = changeSourceOf(sc.db, workspaceId)!;
            if (input.change.pr !== undefined && !changesApart(source)) return sc.bad("PR の無い workspace です（pr は付けられません）", 422);
            if (changesApart(source)) {
              if (input.parent !== null || input.fields || input.milestone !== null) return sc.bad("変更に親・フィールド・マイルストーンは付けられません", 422);
              // a change that stands in for a pull request is made only while the daemon itself sees GitHub out of use for
              // now (its own wait, or its own call just now): never on the caller's word, and never for a login or
              // permission failure, which waiting does not mend (forge-outage.ts)
              if (source.service !== "github") return sc.bad("PR の代わりのローカルの変更は GitHub の workspace だけです", 422);
              // on the setting path the change is the delivery itself, never a stand-in for a PR
              if (input.change.pr !== undefined && sc.db.getWorkspace(workspaceId)!.localChanges) return sc.bad("変更の道の workspace の変更は PR の代わりではありません（pr は付けられません）", 422);
              // the workspace's setting (Workspace.localChanges) keeps its changes here whatever GitHub does, and then the outage is not asked
              if (!sc.db.getWorkspace(workspaceId)!.localChanges) {
                const outage = await githubOutage({ gh: sc.opts.gh, waitUntil: sc.backlog.waitUntil({ id: workspaceId }) }, sc.db.getWorkspace(workspaceId)!.path);
                if (!outage.unusable) return sc.bad(outageRefusal(outage), 409);
              }
              checkLocalChange(sc.db, kept, sc.db.getWorkspace(workspaceId)!.path, input.change);
              const made = createStoredIssue(sc.db, kept, input, Date.now(), sc.callingTask(req, srv));
              applyLocalOperations(sc.db, kept);
              return sc.json({ ...made, number: readStoredIssue(sc.db, { id: workspaceId }, made.localId, { source: kept })?.issue.number || null }, 202);
            }
            checkLocalChange(sc.db, source, sc.db.getWorkspace(workspaceId)!.path, input.change);
          }
          // a backlog kept here only has no service to refuse a parent that is not there, and its fields take
          // the choices of the workspace's ops.config.json
          if (!syncsGithub(source)) {
            checkLocalParent(sc.db, source, input.parent);
            input.fields = checkLocalFields(sc.db.getWorkspace(workspaceId)!.path, input, savedConfigFile(workspaceId)) ?? null;
          } else if (source.service === "github") {
            // a choice is fixed to the config's spelling or refused before it is stored
            input.fields = checkFieldChoices(sc.db.getWorkspace(workspaceId)!.path, input.fields, savedConfigFile(workspaceId)) ?? null;
          }
          const caller = sc.callingTask(req, srv);
          const held = heldParentRefusal(sc.db, source, input.parent, caller);
          if (held) return sc.bad(held, 409);
          const made = createStoredIssue(sc.db, source, input, Date.now(), caller);
          sc.backlog.send(sc.db.getWorkspace(workspaceId)!);
          // a backlog kept here only numbers it at once; GitHub's numbers it once it is sent (null until then)
          const number = readStoredIssue(sc.db, { id: workspaceId }, made.localId)?.issue.number || null;
          if (input.change) return sc.json({ ...made, number }, 202);
          const queue = queueCreatedIn(sc, workspaceId, made.localId, number, input, true);
          // a PBI that names its request tells what is already there for that request (nothing is stopped or started)
          const request = input.labels.includes("type:pbi") ? requestOf(input.body) : null;
          return sc.json({ ...made, number, queue, origin: request === null ? null : originOf(sc, workspaceId, number, request) }, 202);
        } catch (e) {
          if (e instanceof BacklogEditError) return sc.bad(e.message, e.status);
          throw e;
        }
      },
    },
    /**
     * A GitHub Webhook delivery: open without the token (GitHub cannot carry it) once the user opened it
     * (`cfg.githubWebhook` and `cfg.githubWebhookSecret`; else the token is asked as anywhere). The delivery must carry
     * X-Hub-Signature-256, the HMAC-SHA256 of the body under the Secret; a missing or wrong one is 401 and
     * starts nothing. It is only a notice — the
     * workspaces of the repository / Project it names are imported (BacklogSync.hint: at most one per minute each,
     * ten in all), and nothing of the payload is stored or followed. The body is read up to 64 KiB. The answer is the
     * same whether it named any (nothing about what is registered is told). The cloud host's edge check still applies.
     */
    "/api/backlog/webhooks/github": {
      POST: async (req) => {
        if (!sameOrigin(req)) return sc.bad("cross-origin request refused", 403);
        const body = await sc.readCapped(req, sc.WEBHOOK_MAX_BYTES);
        if (body === null) return sc.bad("too large", 413);
        if (!webhookSigned(body, req.headers.get("x-hub-signature-256"), sc.cfg.githubWebhookSecret ?? "")) return sc.bad("signature does not match", 401);
        let payload: unknown;
        try {
          payload = JSON.parse(new TextDecoder().decode(body));
        } catch {
          return sc.bad("not JSON", 400);
        }
        const all = sc.db.listWorkspaces();
        const targets = new Set(noticeTargets(payload, all.map((w) => ({ id: w.id, source: sc.db.getWorkspaceBacklogSource(w.id) }))));
        for (const ws of all) if (targets.has(ws.id) && existsSync(ws.path)) sc.backlog.hint(ws);
        return sc.json({ accepted: true }, 202);
      },
    },
    /**
     * Brings one workspace's stored backlog up to date (the kit's `backlog … --fresh`): what is kept here is sent,
     * then the repository is imported (`BacklogSync.settle`). 200 once stored (read it then with GET); 424 with the reason when GitHub cannot be
     * read now (a limit, an outage) — the kit then answers what is stored, said to be not synced.
     */
    "/api/backlog/sync": {
      POST: async (req) => {
        const parsed = BacklogSyncInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const ws = sc.db.getWorkspace(parsed.data.workspaceId);
        if (!ws) return sc.bad("workspace not found", 404);
        if (!existsSync(ws.path)) return sc.bad("workspace directory does not exist", 409);
        try {
          const timings = await sc.backlog.settle(ws);
          return sc.json({ workspaceId: ws.id, timings });
        } catch (e) {
          return sc.bad((e as Error).message, sc.UPSTREAM_FAILED);
        }
      },
    },
    /**
     * Only the `syncs` of GET /api/backlog: each workspace's id, repository and sync state, with no record read
     * (the kit looks its workspace up by it before every command). Same rows, so a workspace never imported has its
     * import asked for here too (`storedBacklog`).
     */
    "/api/backlog/syncs": {
      GET: () => sc.json({ syncs: sc.db.listWorkspaces().filter((ws) => sc.backlogReads(ws) && existsSync(ws.path)).map((ws) => sc.syncEntry(ws, sc.lightBacklog(ws))) }),
    },
    /**
     * The stored records of one workspace: what the kit's lint and parallel guard read instead of asking GitHub
     * (`readStoredRecords`). 409 = never imported (nothing is read as current); bring it up to date with POST /sync first.
     */
    /**
     * Whether GitHub cannot be used for now for a workspace whose Issues are GitHub's, as the daemon observes it
     * (forge-outage.ts): what a local change may be made for, and what scripts/local-merge.ts asks before it merges one.
     * A workspace that keeps its changes itself by design is not asked about (`apart: false`).
     */
    "/api/backlog/outage": {
      GET: async (req) => {
        const ws = sc.db.getWorkspace(new URL(req.url).searchParams.get("workspaceId") ?? "");
        if (!ws) return sc.bad("workspace not found", 404);
        const source = sc.db.getWorkspaceBacklogSource(ws.id);
        if (!changesApart(source)) return sc.json({ apart: false });
        if (source!.service !== "github") return sc.json({ apart: true, unusable: false, reason: "unknown", detail: "GitHub の workspace でない" });
        return sc.json({ apart: true, ...(await githubOutage({ gh: sc.opts.gh, waitUntil: sc.backlog.waitUntil(ws) }, ws.path)) });
      },
    },
    "/api/backlog/records": {
      GET: async (req) => {
        const ws = sc.db.getWorkspace(new URL(req.url).searchParams.get("workspaceId") ?? "");
        if (!ws) return sc.bad("workspace not found", 404);
        const records = readStoredRecords(sc.db, ws);
        // the places the app's own overlap judgement counts: the guard in a Task yields to the same ones. Read with the
        // release's answers as the start reads them (storedBacklogReleased): without them a PBI waiting on a （リリース）
        // prerequisite holds no place, a place it kept out comes back, and the guard stops what the app just started
        // `unheld`: the PBIs whose claim the app does not count as work (a stage Task that ended left it); the guard counts the same
        const read = records ? await sc.storedBacklogReleased(ws) : null;
        // `replyWaiting`: the PBIs waiting for the person's reply, whose open PRs and In progress Tasks the guard does not count (the app's judgement leaves them out too)
        return records ? sc.json({ ...records, turns: read?.turns ?? [], unheld: read?.unheld ?? [], replyWaiting: read?.replyWaiting ?? [] }) : sc.bad("まだ GitHub から取り込んでいません", 409);
      },
    },
    /**
     * The backlog queue: the PBIs to implement, in the order the person chose, kept in the daemon. GET drops the
     * PBIs whose stored Issue is closed (to `ended`, stored); PUT changes the fields it names (400 when one does
     * not parse) and answers the queue as stored.
     */
    "/api/backlog/queue": {
      GET: () => sc.json(sc.prunedQueue()),
      PUT: async (req) => {
        const parsed = BacklogQueueInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        // read and written with no wait between, so two requests do not write over each other
        const before = readQueue(sc.db);
        const issueOf = sc.queuedIssues();
        // a PBI whose stage Task runs or waits keeps its place when `place` moves the others (any stage); read only for `place`
        const stageTasks = parsed.data.place ? sc.db.listActiveStageTasks().flatMap((t) => (t.workspaceId && t.stage ? [{ workspaceId: t.workspaceId, number: t.stage.issue }] : [])) : [];
        const running = (e: { workspaceId: string; number: number | null }) => stageTasks.some((s) => s.workspaceId === e.workspaceId && s.number === e.number);
        const queue = saveQueue(sc.db, parsed.data, (e) => issueOf(e)?.title ?? null, Date.now(), running);
        sc.onQueueSaved(before, queue);
        return sc.json(queue);
      },
    },
    /**
     * Each workspace's share, mode, actual part of the week's spend and shortfall, and the flow-improvement part
     * against its limit, with where the window begins. A route of its own: `GET /api/workspaces` is read at every change.
     */
    "/api/backlog/allocation": {
      GET: () => {
        return sc.readFlowLimit().then((flowLimit) => sc.json({ ...sc.readAllocation(), flowLimit } satisfies BacklogAllocation));
      },
    },
    /**
     * Closed requests and PBIs as stored, newest closed first: every workspace the backlog reads, or the one
     * `workspaceId` names. A route of its own, so the list the screen reads on every change does not carry them.
     */
    "/api/backlog/closed": {
      GET: (req) => {
        const id = new URL(req.url).searchParams.get("workspaceId");
        const one = id ? sc.db.getWorkspace(id) : null;
        if (id && !one) return sc.bad("workspace not found", 404);
        return sc.json({ items: closedBacklogOf(sc.db, one ? [one] : sc.db.listWorkspaces().filter(sc.backlogReads)) } satisfies ClosedBacklog);
      },
    },
    /**
     * One stored Issue: body, comments and the Project's fields as shown (with the edits not sent yet),
     * without asking GitHub. `:number` is its number, or the local id of an Issue made here. 404 = not stored.
     */
    "/api/backlog/:number": {
      GET: async (req) => {
        const ws = sc.db.getWorkspace(new URL(req.url).searchParams.get("workspaceId") ?? "");
        if (!ws) return sc.bad("workspace not found", 404);
        // ?pull=1: the stored open pull request of that number with the stack around it (what the merge judgment reads), not the Issue
        if (new URL(req.url).searchParams.get("pull") === "1") {
          if (!sc.db.getWorkspaceBacklogSource(ws.id)) return sc.bad("まだ GitHub から取り込んでいません", 409);
          const pulled = readStoredPull(sc.db, ws, Number(req.params.number));
          return pulled ? sc.json(pulled) : sc.bad(`#${req.params.number} の PR は保存されていません`, 404);
        }
        // ?change=1: the workspace's local change of that number, not the Issue (they are numbered apart where the Issues are a service's)
        const asChange = new URL(req.url).searchParams.get("change") === "1";
        // ?page=1: what a PBI's page reads besides the Issue (its row, its stage Tasks, its child Issues), all from what is stored
        const asPage = new URL(req.url).searchParams.get("page") === "1";
        if (asPage && asChange) return sc.bad("page=1 と change=1 は一緒に使えません", 400);
        // ?diff=1: a local change's diff, with change=1 only
        const asDiff = new URL(req.url).searchParams.get("diff") === "1";
        if (asDiff && !asChange) return sc.bad("diff=1 は change=1 と一緒に使います", 400);
        const detail = readStoredIssue(sc.db, ws, sc.issueRef(req.params.number ?? ""), { importFailed: sc.backlog.importError(ws) !== null, ...(asChange ? { source: changeSourceOf(sc.db, ws.id) } : {}) });
        if (!detail || (asChange && !detail.issue.change)) return sc.bad(asChange ? `変更 #${req.params.number} は保存されていません` : `#${req.params.number} は保存されていません`, 404);
        // a local change's tips, read now: they move with every commit and are not kept
        const change = detail.issue.change;
        const source = sc.db.getWorkspaceBacklogSource(ws.id);
        const projectFields = source && !syncsGithub(source) ? localProjectFields(ws.path, savedConfigFile(ws.id)) : detail.projectFields;
        // the base a change is judged and merged on: the branch, or where the local merges of it landed (landing.ts)
        const n = detail.issue.number;
        // a closed PBI's judgement is read only for one (an open PBI's page reads no closed PBIs)
        const judged = asPage && detail.issue.state === "CLOSED" && detail.issue.labels.includes("type:pbi");
        const childNumbers = childNumbersOf(detail.issue.subIssues, detail.waitingSubIssues);
        // the local changes that close each Issue, read once for the page and its children's rows
        const links = asPage ? changeLinks(sc.db, ws) : new Map<number, ChangeLink[]>();
        const page = asPage ? { stageTasks: withRunTimes(sc.db.sqlite, sc.db.listStageTasks(ws.id, n)), children: storedChildren(sc.db, ws, childNumbers, links), pulls: source ? childPulls(sc.db, source)(n) : [], judgement: judged ? closedJudgement(sc.db, ws, n, Date.now()) : null, changes: links.get(n) ?? [] } : null;
        // a change's Tasks: the Issues it closes (its body, its branch), with the PBI each is under
        const reader = asChange ? storedIssueReader(sc.db) : null;
        const changeTasks = change && reader ? shownChangeTasks(detail.issue, changesApart(source), (t) => reader.issue(ws.id, t)).map((t) => { const i = reader.issue(ws.id, t)!; return { number: t, title: i.title, parent: i.parent }; }) : [];
        const diff = change && asDiff ? await changeDiff(ws.path, change, detail.comments) : null;
        return sc.json({ ...detail, projectFields, page, changeTasks, diff, changeRefs: change ? { head: branchTip(ws.path, change.head), base: landedTip(ws.path, change.base)?.sha ?? null } : null, localChanges: ws.localChanges });
      },
      /**
       * Edits it: stored here at once (202, the operations) and sent to GitHub later. Or, with `resolve` alone,
       * a choice on a held conflict: 202 with the operation, 409 when none is held there or it moved since read.
       * With `retry` alone, a failed operation of the Issue sent again: 202, 409 when it is not a failed one of it.
       * With `cancel` alone, a comment still inside its 60 s send window taken back: 202, 409 when it is past it or not one.
       * With `withdraw` alone, an `unknown` / `failed` operation of it taken back, nothing sent: 202, 409 likewise.
       */
      PATCH: async (req, srv) => {
        const parsed = BacklogEditInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const { workspaceId, ...input } = parsed.data;
        if (!sc.db.getWorkspace(workspaceId)) return sc.bad("workspace not found", 404);
        const source = sc.db.getWorkspaceBacklogSource(workspaceId);
        if (!source) return sc.bad("まだ GitHub から取り込んでいません", 409);
        try {
          const { resolve, retry, cancel, withdraw, ...edit } = input;
          // ?change=1: the edit is of the workspace's local change of that number. Where the changes are kept apart
          // from a service's Issues it is decided there at once and nothing is sent
          const asChange = new URL(req.url).searchParams.get("change") === "1";
          if (asChange && changesApart(source)) {
            const kept = changeSourceOf(sc.db, workspaceId)!;
            const ref = sc.issueRef(req.params.number ?? "");
            if (resolve || retry || cancel || withdraw || edit.parent !== undefined || edit.fields || edit.project !== undefined || edit.milestone !== undefined) return sc.bad("変更に送れるのは題・本文・状態・ラベル・マージの記録だけです", 422);
            if (!readStoredIssue(sc.db, { id: workspaceId }, ref, { source: kept })?.issue.change) return sc.bad(`変更 #${req.params.number} は保存されていません`, 404);
            const edited = editStoredIssue(sc.db, kept, ref, edit, Date.now(), sc.callingTask(req, srv));
            applyLocalOperations(sc.db, kept);
            return sc.json(edited, 202);
          }
          if (edit.change && source.service !== "switchboard") return sc.bad("変更の編集は change=1 を付けて送ります", 422);
          if (!syncsGithub(source)) {
            // the Issue's own number, whether named by it or by its local id
            checkLocalParent(sc.db, source, edit.parent, readStoredIssue(sc.db, { id: workspaceId }, sc.issueRef(req.params.number ?? ""))?.issue.number);
            edit.fields = checkLocalFields(sc.db.getWorkspace(workspaceId)!.path, edit, savedConfigFile(workspaceId));
          } else if (source.service === "github" && edit.fields && !resolve && !retry && !cancel && !withdraw) {
            edit.fields = checkFieldChoices(sc.db.getWorkspace(workspaceId)!.path, edit.fields, savedConfigFile(workspaceId));
            const fixed = edit.fields!;
            // a value that does not fit its field is refused before it is stored; GitHub out of reach (or waited
            // for: nothing is asked of it meanwhile, docs/design/github-api-budget.md) stores it, the send checks last
            const defs = sc.backlog.waitUntil({ id: workspaceId }) > Date.now() ? null : await readProjectFields(sc.opts.gh, sc.db, sc.db.getWorkspace(workspaceId)!.path, source).catch(() => null);
            if (defs) checkFieldTypes(defs, fixed);
          }
          const ref = sc.issueRef(req.params.number ?? "");
          if (typeof edit.parent === "number") {
            const held = heldParentRefusal(sc.db, source, edit.parent, sc.callingTask(req, srv));
            if (held) return sc.bad(held, 409);
          }
          const edited = resolve ? resolveStoredConflict(sc.db, source, ref, resolve) : retry ? retryStoredOperation(sc.db, source, ref, retry.operation) : cancel ? cancelStoredOperation(sc.db, source, ref, cancel.operation) : withdraw ? withdrawStoredOperation(sc.db, source, ref, withdraw) : editStoredIssue(sc.db, source, ref, edit, Date.now(), sc.callingTask(req, srv));
          sc.backlog.send(sc.db.getWorkspace(workspaceId)!);
          // a PATCH that takes on-hold off (an edit, not a resolve, retry, cancel or withdraw) puts an Issue the app made in the queue
          if (!resolve && !retry && !cancel && !withdraw && edit.labels?.remove.includes(ON_HOLD_LABEL)) queueTakenOffHold(sc, workspaceId, source, ref, "localId" in edited ? edited.localId : null);
          return sc.json(edited, 202);
        } catch (e) {
          if (e instanceof BacklogEditError) return sc.bad(e.message, e.status);
          throw e;
        }
      },
    },
    /**
     * Answers a needs-decision item: `## 回答` on the Issue, then its label off — stored here at once (202) and
     * sent to GitHub in that order, so an answer is not lost while GitHub cannot be reached. With `confirm`,
     * answers one confirmation of an in-progress PBI instead (`answerStoredConfirmation`).
     */
    "/api/backlog/:number/answer": {
      POST: async (req, srv) => {
        const parsed = BacklogAnswerInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const ws = sc.db.getWorkspace(parsed.data.workspaceId);
        if (!ws) return sc.bad("workspace not found", 404);
        if (!existsSync(ws.path)) return sc.bad("workspace directory does not exist", 409);
        const n = Number(req.params.number);
        const stored = sc.storedBacklog(ws);
        if (stored.fetchedAt === null) return sc.bad(stored.error ?? "まだ GitHub から取り込んでいません", sc.UPSTREAM_FAILED);
        const source = sc.db.getWorkspaceBacklogSource(ws.id)!;
        const item = stored.items.find((i) => i.number === n);
        if (!item) return sc.bad(`#${req.params.number} はバックログにありません`, 404);
        const { confirm } = parsed.data;
        let granted: GrantHead[] | undefined;
        try {
          if (confirm) {
            // a confirmation of an in-progress PBI: that line of its body as stored, the body it is sent with
            const c = item.confirmations.find((x) => x.n === confirm.n);
            if (!c) return sc.bad(`#${n} に確認待ちの受け入れ条件 ${confirm.n} はありません`, 409);
            const waiting = confirm.ok === false ? pendingRejection(item, confirm.n) : null;
            if (waiting) return sc.bad(`受け入れ条件 ${confirm.n} は違うと送った後で、直し待ちです`, 409);
            if (!answerStoredConfirmation(sc.db, source, n, { ...c, ok: confirm.ok, reason: parsed.data.text })) return sc.bad(`#${n} の本文が変わりました。再読込してください`, 409);
            sc.backlog.send(ws);
            return sc.json({ ok: true }, 202);
          }
          if (item.stage !== "needs-decision") return sc.bad(`#${n} は判断待ちではありません`, 409);
          // a question asked on one of an in-progress PBI's Tasks is answered on that Task, the one on screen only
          const asked = item.decision?.issue ?? n;
          if (parsed.data.issue !== undefined && parsed.data.issue !== asked) return sc.bad(`#${n} の問いは #${asked} に変わりました。読み直してから回答してください`, 409);
          // the person's words to the next stage Task (and a grant sentence in them) only when the request came in as the
          // screen's: one that names a sending Task, or a bare call, still answers the question — as that Task's / a call's
          const by = await sc.grantSource(req, srv, parsed.data.from);
          // the question answered: the one that was on screen (`at`), else the newest now (the kit's call names none).
          // Whether it can still be answered is checked where the answer is kept (`answerStoredDecision`), with nothing awaited in between
          const at = parsed.data.at ?? item.decision?.at;
          const question = at === undefined ? undefined : { at };
          const { text } = parsed.data;
          if (by.via === "screen") {
            // a grant sentence in the screen's answer is for a PR and head the screen showed: the heads are read before
            // anything is saved, and one not shown is 409 with the heads now. A head that cannot be read is kept as none
            // (its grant answers for no head), so the answer is not lost while GitHub cannot be reached. An answer with
            // no grant sentence reads nothing
            const pending = sc.pendingGrantHeads(ws, text);
            const heads = Object.keys(pending).length ? await sc.answerGrantHeads(ws, text).catch(() => pending) : pending;
            const changed = checkSeenHeads(parsed.data.seenHeads ?? [], heads);
            if (changed) return sc.json(changed, 409);
            answerStoredDecision(sc.db, source, asked, text, Date.now(), { question, screen: true, heads });
            if (Object.keys(heads).length) granted = grantHeadList(heads);
          } else answerStoredDecision(sc.db, source, asked, text, Date.now(), { question, by: by.sender ? `task:${by.sender}` : "api" });
          sc.backlog.send(ws);
        } catch (e) {
          if (e instanceof BacklogEditError) return sc.bad(e.message, e.status);
          throw e;
        }
        return sc.json({ ok: true, ...(granted ? { grantHeads: granted } : {}) }, 202);
      },
    },
    /** A plain comment on a stored Issue: kept here at once (202) and sent to GitHub later, as an answer is. */
    "/api/backlog/:number/comment": {
      POST: async (req, srv) => {
        const parsed = BacklogCommentInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const ws = sc.db.getWorkspace(parsed.data.workspaceId);
        const source = ws && sc.db.getWorkspaceBacklogSource(ws.id);
        if (!ws) return sc.bad("workspace not found", 404);
        if (!source) return sc.bad("まだ GitHub から取り込んでいません", 409);
        try {
          // ?change=1: on the workspace's local change of that number (kept apart from a service's Issues: decided at once, not sent)
          if (new URL(req.url).searchParams.get("change") === "1" && changesApart(source)) {
            const kept = changeSourceOf(sc.db, ws.id)!;
            if (!readStoredIssue(sc.db, ws, Number(req.params.number), { source: kept })?.issue.change) return sc.bad(`変更 #${req.params.number} は保存されていません`, 404);
            const made = commentStoredIssue(sc.db, kept, Number(req.params.number), parsed.data.text, Date.now(), sc.callingTask(req, srv));
            applyLocalOperations(sc.db, kept);
            return sc.json(made, 202);
          }
          const made = commentStoredIssue(sc.db, source, Number(req.params.number), parsed.data.text, Date.now(), sc.callingTask(req, srv));
          sc.backlog.send(ws);
          return sc.json(made, 202);
        } catch (e) {
          if (e instanceof BacklogEditError) return sc.bad(e.message, e.status);
          throw e;
        }
      },
    },
    /**
     * Takes or gives back the PBI's lease for a session that starts a PBI by itself (`scripts/parallel-guard.ts`
     * claim / release). The daemon holds and renews it, so it outlives the script. `enabled: false` = this daemon runs
     * alone, or the workspace's backlog is not synced with its service: there is no lease and S3 is not asked.
     */
    "/api/backlog/:number/lease": {
      POST: async (req) => {
        const body = await sc.readJson(req, (x) => x as { workspaceId?: unknown; action?: unknown } | null);
        const ws = typeof body?.workspaceId === "string" ? sc.db.getWorkspace(body.workspaceId) : null;
        if (!ws) return sc.bad("workspace not found", 404);
        const n = Number(req.params.number);
        if (!Number.isInteger(n) || n <= 0 || (body!.action !== "acquire" && body!.action !== "release")) return sc.bad("action is acquire or release");
        const repository = sc.leaseRepository(ws);
        if (!repository) return sc.json({ enabled: false });
        try {
          if (body!.action === "release") return (await sc.leases!.release(repository, n), sc.json({ enabled: true, ok: true }));
          const got = await sc.leases!.acquire(repository, n);
          return sc.json(got.ok ? { enabled: true, ok: true } : { enabled: true, ok: false, holder: got.holder, until: got.until, error: heldLine(n, got.holder, got.until) });
        } catch (e) {
          return sc.bad(`リースを確かめられません: ${String((e as Error)?.message ?? e).slice(0, 200)}`, sc.UPSTREAM_FAILED);
        }
      },
    },
    /**
     * Starts the next stage of one backlog item as a Task with the stage skill's fixed prompt, on the workspace
     * whose repository the Issue is in; another workspace's Task reads the skills from the meta workspace.
     */
    "/api/backlog/:number/start": {
      POST: async (req, srv) => {
        const parsed = BacklogStartInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const ws = sc.db.getWorkspace(parsed.data.workspaceId);
        if (!ws) return sc.bad("workspace not found", 404);
        if (!existsSync(ws.path)) return sc.bad("workspace directory does not exist", 409);
        if (!sc.backlogReads(ws)) return sc.bad(ws.devFlow === false ? DEV_FLOW_OFF : sc.DEVELOP_SELF_OFF, 409);
        const meta = sc.metaWorkspace();
        if (ws.kind !== "meta" && !meta) return sc.bad("meta workspace がありません（工程のスキルはそこから読みます）", 409);
        const n = Number(req.params.number);
        // the stored data is what is true: GitHub is brought up to date first when it can be reached, and a
        // limit or an outage does not hold the start
        await sc.backlog.settle(ws).catch(() => undefined);
        const stored = await sc.storedBacklogReleased(ws);
        if (stored.fetchedAt === null) return sc.bad(stored.error ?? "まだ GitHub から取り込んでいません", sc.UPSTREAM_FAILED);
        const items = stored.items;
        const item = items.find((i) => i.number === n);
        if (!item) return sc.bad(`#${req.params.number} はバックログにありません`, 404);
        const can = canStartStoredBacklog(item);
        if (!can.ok) return sc.bad(`#${n} は始めません: ${can.why}`, 409);
        const { action, runner: wantRunner, model: rawModel, effort: wantEffort, process: wantProcess } = parsed.data;
        const wantModel = rawModel === undefined ? undefined : cleanModel(rawModel);
        if (wantRunner && !sc.adapterMap.has(wantRunner)) return sc.bad("ランナーが検出されていません", 409);
        // 閉じる goes with progress.closableByApi (Tasks all closed, 利用者確認 may remain), not with a stage; complete on an in-progress item is backlog-next's resume
        // of a stalled one, started from a waiting row's 続きを始める
        const resume = action === "complete" && item.stage === "in-progress";
        // 直行で直す only from a request with no PBI yet, like PBI にする; it is not a stage (backlog-next never starts a request in p1-direct by itself)
        if (action === "direct" && item.stage !== "request") return sc.bad(`直行で始められるのは派生 PBI の無い要望だけです（#${n} は ${item.stage}）`, 409);
        if (action === "direct" && ws.kind === "meta" && sc.cfg.releaseOnly) return sc.bad("この構成では Switchboard 自身のフォルダに Task を始められません（Release から入れた版は書き換えても次の更新で替わります）", 409);
        if (action !== "direct" && (action === "close" ? !item.progress.closableByApi : !(ACTION_FOR_STAGE[item.stage] === action || resume))) return sc.bad(`#${n} は ${item.stage}${action === "close" ? "（閉じられない）" : ""} なので ${action} は始められません`, 409);
        // a request with PBIs takes a stage only to carry out an answer; its running stage Task is the 409 with its taskId below
        if (item.stage === "derived" && !sc.activeStageTask(ws.id, n) && !answerLeft(withStageTask(sc.db, item))) return sc.bad(`#${n} には未反映の回答がありません`, 409);
        // the row's button does not start what backlog-next leaves for its overlap: the reason is the log's;
        // a running stage Task is the 409 with its taskId below (the row opens it), not a refusal
        if (action === "complete" && !sc.activeStageTask(ws.id, n) && isOverlapped(item)) return sc.json({ error: overlapLine([item]).join("・") }, 409);
        // 進行型: the PBI's one Task is what the entry names; the count is checked here, not on the screen only
        let drive: { task: number } | undefined;
        if (wantProcess) {
          if (action !== "complete") return sc.bad("進行型で始められるのは実装（complete）だけです", 409);
          const d = sc.driveTaskOf(ws, item);
          if ("why" in d) return sc.bad(d.why, d.status);
          drive = d;
        }
        const r = await sc.startStage({ ws, meta: meta!, item, action, resume: resume || undefined, ...(drive ? { drive } : {}), ...(wantRunner ? { extra: { runner: wantRunner, model: wantModel, effort: wantEffort } } : {}) });
        // started from the screen: its login may show its code
        if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
        if ("active" in r) return sc.json({ error: r.awaits ? `#${n} の工程 Task ${r.active.id} が待っています（${r.awaits.join("・")}）。先に進めるならその Task に返信してください` : `#${n} の工程 Task が実行中です`, taskId: r.active.id }, 409);
        return "task" in r ? sc.json(r.task, 201) : sc.bad(r.error, r.status);
      },
    },
    // The person's evaluation of a closed request with its PBIs as one unit: the stages that went wrong, a rating and a
    // note, one row per request (the latest). Only a stored type:request Issue of the workspace takes one.
    "/api/backlog/:number/evals/human": {
      PUT: async (req) => {
        const parsed = RequestEvalInput.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const at = requestEvalTarget(sc.db, parsed.data.workspaceId, String(req.params.number));
        if (!at) return sc.bad("not found", 404);
        const row: RequestEval = { stages: parsed.data.stages, rating: parsed.data.rating, comment: parsed.data.comment, by: "user", ts: Date.now() };
        sc.db.upsertRequestEval(at.workspaceId, at.number, row);
        return sc.json(row);
      },
      DELETE: (req) => {
        const at = requestEvalTarget(sc.db, new URL(req.url).searchParams.get("workspaceId"), String(req.params.number));
        if (!at) return sc.bad("not found", 404);
        sc.db.deleteRequestEval(at.workspaceId, at.number);
        return sc.json({ ok: true });
      },
    },
  };
}
