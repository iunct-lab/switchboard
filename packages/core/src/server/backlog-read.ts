import { existsSync } from "node:fs";
import type { Backlog, BacklogIssueRow, BacklogItem, Task, Workspace } from "@switchboard/protocol";
import { askBlock } from "../asks.ts";
import { type StoredBacklog, BacklogSync } from "../backlog-sync.ts";
import { type FlowWorkspace, FlowCache, flowScope, flowView } from "../flow.ts";
import { enablingOf } from "../backlog-enable.ts";
import { BacklogError, GithubBudgetCache } from "../backlog-gh.ts";
import { isReplyWaiting } from "../backlog-pick.ts";
import { workspaceSyncOf, withStageTask } from "../backlog-stored.ts";
import type { ReleaseState } from "../promotion.ts";
import { IN_FLIGHT, workPhase } from "../task-status.ts";
import type { ServerContext, ServerContextInit } from "./context.ts";
import { uplinkStores } from "../s3.ts";
import { Workbench } from "../backlog-replica.ts";
import { PbiLeases } from "../lease.ts";
import { originOf, remoteOf } from "../../../../ops-kit/src/forge.ts";
import { HeldViews } from "../sources.ts";
import { KERNEL_REPORT_KEYS } from "../kernel-report.ts";
import { WorkspaceClones } from "../workspace-clone.ts";
import { startSentShrink } from "../backlog-sent.ts";
import { unsentOf } from "../backlog-local.ts";

/** Whether the backlog reads the workspace: the meta workspace only on an instance that develops Switchboard itself. The one judgement; BacklogSync.sync and the lists use it, and so do the request Task's entry and the stage start. */
export function backlogReads(sc: Pick<ServerContext, "settings">, ws: Pick<Workspace, "kind" | "devFlow">): boolean {
  return readsWorkspace(() => sc.settings().developSelf, ws);
}

/** The judgement of `backlogReads`, with the setting given as a function so one read of many workspaces can parse the settings once. */
const readsWorkspace = (developSelf: () => boolean, ws: Pick<Workspace, "kind" | "devFlow">): boolean => ws.devFlow !== false && (ws.kind !== "meta" || developSelf());

// the flow of the closed PBIs: the stored backlog, and GitHub for the merged PRs, so an hour is held; the repository is the import's, as for the backlog
export const flowWorkspaces = (sc: Pick<ServerContext, "db">): FlowWorkspace[] => sc.db.listWorkspaces().filter((w) => w.devFlow !== false).map((w) => ({ id: w.id, name: w.name, path: w.path, repository: sc.db.getWorkspaceBacklogSource(w.id)?.repository ?? null }));

/** When this daemon started: a version that was promoted into is the running one from then (stage-start-gate.ts `release:`). */
const STARTED_AT = Date.now();

/** Which PBIs of a workspace are at work (`active`) or only wait for a planned resume (`parked`), as the stored backlog is read with. */
export const workOf = (sc: Pick<ServerContext, "db" | "leasedElsewhere">, ws: Workspace) => {
  // a PBI whose stage Task runs now counts as other work in the overlap judgement, before its Tasks are In progress (a planned resume alone does not)
  // and so does a PBI another machine holds the lease of: its Tasks' files are at work there
  const working = sc.db.workingStageIssues(ws.id);
  const active = (n: number) => working.has(n) || !!sc.leasedElsewhere(ws, n);
  // one whose stage Task only has a resume planned cannot move before that time: its place after an overlap is passed over until then
  const stage = sc.db.activeStageIssues(ws.id);
  const parked = (n: number) => !active(n) && stage.has(n);
  return { active, parked };
};

/**
 * A workspace's stored backlog, without waiting for GitHub. One never imported and not tried yet gets its import asked
 * for, once: a failed one is asked again by 再読込, the daemon's boot or the scheduled sweep, not by every look.
 */
export const storedBacklog = (sc: Pick<ServerContext, "db" | "leasedElsewhere" | "backlog">, ws: Workspace, released?: (oid: string) => boolean | null): StoredBacklog => {
  const { active, parked } = workOf(sc, ws);
  const stored = sc.backlog.read(ws, { released, active, parked, runningSince: STARTED_AT });
  if (stored.fetchedAt !== null || stored.error || stored.syncing) return stored;
  sc.backlog.request(ws);
  return sc.backlog.read(ws, { released, active, parked, runningSince: STARTED_AT });
};

/** What `storedBacklog` answers apart from the items (no record read); a workspace never imported and not tried yet gets its import asked for, as there. */
export const lightBacklog = (sc: Pick<ServerContext, "db" | "backlog">, ws: Workspace): Pick<StoredBacklog, "fetchedAt" | "syncing" | "error"> => {
  const source = sc.db.getWorkspaceBacklogSource(ws.id);
  const fetchedAt = source ? sc.db.getBacklogRepository(source)?.lastSuccessfulSync ?? null : null;
  const before = sc.backlog.state(ws);
  if (fetchedAt !== null || before.error || before.syncing) return { fetchedAt, ...before };
  sc.backlog.request(ws);
  return { fetchedAt, ...sc.backlog.state(ws) };
};

export const metaWorkspace = (sc: Pick<ServerContext, "db">) => sc.db.listWorkspaces().find((w) => w.kind === "meta");

/** Why `backlog.settle` failed, for a line in backlog-next's log. */
export const notSettled = (_sc: unknown, e: unknown) => (e instanceof BacklogError ? e.message : String((e as Error)?.message ?? e).slice(0, 200));

/** What an active stage Task (Db's activeStage) is at, for a line in backlog-next's log: its status, else what its ended turn still waits on. */
export const activeAs = (_sc: unknown, t: Task): string =>
  t.queuedAt !== null ? "実行枠待ち" : IN_FLIGHT.has(t.status) ? t.status : t.status === "background" ? "裏の処理を待っている" : workPhase(t) === "resume" ? "再開を待っている" : t.judgingAt !== null ? "最後の返答の判定を待っている" : "デーモンのジョブを待っている";

/** A Task's screen mockups: its HTML artifacts, not removed; none for a Task that does not exist. */
export const mockupsOf = (sc: Pick<ServerContext, "artifacts">, id: string) => sc.artifacts.list(id).filter((a) => a.removedAt === null && a.kind !== "url" && (a.mime === "text/html" || a.mime === "application/xhtml+xml"));

export const withActive = (sc: Pick<ServerContext, "db" | "activeStageTask" | "mockupsOf">, b: Backlog): Backlog => {
  // the Tasks at work, read once for the whole list: an item whose creating Task still works is left by the automatic starts
  const flying = sc.db.inFlightTaskIds();
  // the Issues with a stage Task at work, read once per workspace: most items have none and are not asked about one by one
  const staged = new Map<string, Set<number>>();
  const stagedIn = (workspaceId: string) => {
    let issues = staged.get(workspaceId);
    if (!issues) staged.set(workspaceId, (issues = sc.db.activeStageIssues(workspaceId)));
    return issues;
  };
  return {
    ...b,
    items: b.items.map((i) => {
      const stage = withStageTask(sc.db, i);
      const item: BacklogItem = {
        ...stage,
        creatorTaskId: i.createdBy !== null && flying.has(i.createdBy) ? i.createdBy : null,
        activeTaskId: stagedIn(i.workspaceId).has(i.number) ? (sc.activeStageTask(i.workspaceId, i.number)?.id ?? null) : null,
        mockups: i.mockupTask ? sc.mockupsOf(i.mockupTask) : [],
        // here, so a question's card does not read the whole asks list for them
        decision: i.decision && { ...i.decision, mockups: askBlock(i.decision.body, sc.mockupsOf).mockups },
      };
      return { ...item, replyWaiting: isReplyWaiting(item) };
    }),
  };
};

/** The workspaces the backlog is read from, the settings parsed once for this read and only when a meta workspace asks (a setting saved before the read is in it). */
const readWorkspaces = (sc: Pick<ServerContext, "db" | "settings">): Workspace[] => {
  let developSelf: boolean | undefined;
  return sc.db.listWorkspaces().filter((ws) => readsWorkspace(() => (developSelf ??= sc.settings().developSelf), ws));
};

/**
 * The rows a row's page reads besides its own (`relatedItems`): the PBIs its waits name and the PBIs those PBIs wait for, in turn (a
 * number once seen is not followed again, so a cycle stops); the PBIs its overlap names (`hits`, `uncounted`), one step only. Each
 * is the list's row, and a PBI the list does not hold is left out (the page reads it as 不明).
 */
const relatedItems = (item: BacklogItem, items: BacklogItem[]): BacklogItem[] => {
  const byNumber = new Map(items.filter((i) => i.workspaceId === item.workspaceId).map((i) => [i.number, i]));
  const seen = new Set([item.number]);
  const out: BacklogItem[] = [];
  const pending: BacklogItem[] = [item];
  while (pending.length) {
    const cur = pending.pop()!;
    for (const w of cur.waits) {
      if (!w.pbi || seen.has(w.pbi.number)) continue;
      seen.add(w.pbi.number);
      const next = byNumber.get(w.pbi.number);
      if (next) {
        out.push(next);
        pending.push(next);
      }
    }
  }
  for (const side of [...(item.overlap?.hits ?? []), ...(item.overlap?.uncounted ?? [])]) {
    if (side.pbi === null || seen.has(side.pbi)) continue;
    seen.add(side.pbi);
    const next = byNumber.get(side.pbi);
    if (next) out.push(next);
  }
  return out;
};

/**
 * The place of a queued PBI among the waiting entries of the queue (1 from the top): the entries whose stage Task runs are left out,
 * as the queue's view counts them, and the whole queue is counted (every workspace), as the queue shows its numbers. An entry of a workspace
 * the list does not read counts even when its Task runs: the view has no row there to tell it by. null = not waiting in it.
 */
const queuePlaceOf = (sc: Pick<ServerContext, "db" | "backlogReads" | "prunedQueue" | "activeStageTask">, workspaceId: string, number: number): number | null => {
  const listed = new Set(sc.db.listWorkspaces().filter((ws) => sc.backlogReads(ws) && existsSync(ws.path)).map((ws) => ws.id));
  let place = 0;
  for (const e of sc.prunedQueue().items) {
    if (e.number !== null && listed.has(e.workspaceId) && sc.activeStageTask(e.workspaceId, e.number)) continue;
    place += 1;
    if (e.workspaceId === workspaceId && e.number === number) return place;
  }
  return null;
};

/**
 * One PBI's row for its page (`?row=1`): the list's row (`withActive` over the same `storedBacklogReleased` items the list reads), the rows
 * `relatedItems` names, and its queue place. One workspace's stored records are read once; a workspace not read or whose folder is gone has no row.
 */
export const issueRow = async (sc: Pick<ServerContext, "db" | "backlogReads" | "storedBacklogReleased" | "withActive" | "prunedQueue" | "activeStageTask">, ws: Workspace, number: number): Promise<BacklogIssueRow> => {
  const queuePlace = queuePlaceOf(sc, ws.id, number);
  if (!sc.backlogReads(ws) || !existsSync(ws.path)) return { item: null, related: [], queuePlace };
  const items = (await sc.storedBacklogReleased(ws)).items;
  const one = items.find((i) => i.number === number);
  if (!one) return { item: null, related: [], queuePlace };
  const shown = sc.withActive({ fetchedAt: 0, items: [one, ...relatedItems(one, items)], errors: [], changes: [], syncs: [] }).items;
  return { item: shown[0]!, related: shown.slice(1), queuePlace };
};

/** The one backlog of what was read of each workspace (`stored` null = its folder is gone). */
const assembled = (sc: Pick<ServerContext, "withActive" | "syncEntry">, read: Array<{ ws: Workspace; stored: StoredBacklog | null }>): Backlog => {
  const errors = read.flatMap(({ ws, stored }) => {
    const message = !stored ? "workspace directory does not exist" : (stored.error ?? (stored.fetchedAt === null ? "まだ GitHub から取り込んでいません" : null));
    return message ? [{ workspaceId: ws.id, workspaceName: ws.name, message, kind: stored?.errorKind ?? ("other" as const) }] : [];
  });
  // a workspace kept only here was never read from GitHub: its time is not "imported from GitHub"
  const imported = read.flatMap(({ ws, stored }) => (ws.backlog === "github" && stored?.fetchedAt != null ? [stored.fetchedAt] : []));
  return sc.withActive({
    fetchedAt: imported.length ? Math.min(...imported) : Date.now(),
    items: read.flatMap(({ stored }) => stored?.items ?? []),
    changes: read.flatMap(({ stored }) => stored?.changes ?? []),
    errors,
    syncs: read.flatMap(({ ws, stored }) => (stored ? [sc.syncEntry(ws, stored)] : [])),
    proceeding: read.flatMap(({ stored }) => stored?.proceeding ?? []),
  });
};

/** Every workspace's stored backlog with its stage Tasks (withActive); `refresh` imports each first (GET /api/backlog). */
export const readBacklog = async (sc: Pick<ServerContext, "db" | "settings" | "backlog" | "storedBacklogReleased" | "withActive" | "syncEntry">, refresh: boolean): Promise<Backlog> => {
  const read = await Promise.all(readWorkspaces(sc).map(async (ws) => {
    if (!existsSync(ws.path)) return { ws, stored: null };
    if (refresh) await sc.backlog.sync(ws, undefined, { full: true }).catch(() => undefined);
    // the prerequisites judged as backlog-next judges them
    return { ws, stored: await sc.storedBacklogReleased(ws) };
  }));
  return assembled(sc, read);
};

/**
 * `readBacklog` for a caller that cannot wait (the start of a runner): what is stored now, with no `（リリース）` answer asked
 * for, so a prerequisite of that kind reads as not met.
 */
export const storedBacklogNow = (sc: Pick<ServerContext, "db" | "settings" | "storedBacklog" | "withActive" | "syncEntry">): Backlog =>
  assembled(sc, readWorkspaces(sc).map((ws) => ({ ws, stored: existsSync(ws.path) ? sc.storedBacklog(ws) : null })));

/** One workspace's row of `syncs`: what GET /api/backlog and GET /api/backlog/syncs both answer. */
export const syncEntry = (sc: Pick<ServerContext, "db">, ws: Workspace, stored: Pick<StoredBacklog, "fetchedAt" | "syncing" | "error">) => ({ workspaceId: ws.id, backlog: ws.backlog, enabling: enablingOf(sc.db, sc.db.getWorkspaceBacklogSource(ws.id)), repository: sc.db.getWorkspaceBacklogSource(ws.id)?.repository ?? null, syncing: stored.syncing, syncedAt: stored.fetchedAt, unsent: unsentOf(ws), ...workspaceSyncOf(sc.db, ws, { importFailed: stored.error !== null }) });

/**
 * The stored backlog with the `（リリース）` answers: read once with what is known; only when that read asked about a commit
 * with no answer yet, the answers are got and it is read again (a full read of the stored records is the cost, so a
 * request whose commits are all known reads once).
 */
export const storedBacklogReleased = async (sc: Pick<ServerContext, "storedBacklog" | "releaseStatus" | "releaseKnown" | "git">, ws: Workspace): Promise<StoredBacklog> => {
  if (ws.kind !== "meta") return sc.storedBacklog(ws);
  const current = await runningVersion(sc);
  if (!current) return sc.storedBacklog(ws);
  const known = knownOf(sc, current);
  const asked = new Set<string>();
  const stored = sc.storedBacklog(ws, (oid) => known.of.get(oid) ?? (asked.add(oid), null));
  if (!asked.size) return stored;
  for (const oid of asked) await containedIn(sc, known, oid);
  return sc.storedBacklog(ws, (oid) => known.of.get(oid) ?? null);
};

/** The commit the daemon runs (sb-rescue's `current`); null when it does not run under sb-rescue. */
const runningVersion = async (sc: Pick<ServerContext, "releaseStatus">): Promise<string | null> => {
  const status = await sc.releaseStatus();
  return status.managed ? ((status as ReleaseState).current ?? null) : null;
};

/** The answers kept for `current`: a different `current` throws the table away. */
const knownOf = (sc: Pick<ServerContext, "releaseKnown">, current: string): NonNullable<ServerContext["releaseKnown"]> => {
  if (sc.releaseKnown?.current !== current) sc.releaseKnown = { current, of: new Map() };
  return sc.releaseKnown;
};

/** Whether `oid` is in the running version, asked of git once per `current` (the table). Exit 1 = not an ancestor; any other failure (a commit this checkout does not have, a time out) cannot tell, and is not kept. */
const containedIn = async (sc: Pick<ServerContext, "git">, known: NonNullable<ServerContext["releaseKnown"]>, oid: string): Promise<boolean | null> => {
  const kept = known.of.get(oid);
  if (kept !== undefined) return kept;
  const r = await sc.git(["merge-base", "--is-ancestor", oid, known.current]).then(() => true, (e: { exitCode?: number }) => (e.exitCode === 1 ? false : null));
  if (r !== null) known.of.set(oid, r);
  return r;
};

/**
 * Whether the running version contains `sha`, for a Task waiting on a promotion (`promoted#<sha>`). Null when it cannot be
 * told: the daemon does not run under sb-rescue, no meta workspace is registered, or the checkout does not have the commit.
 * It shares the table of `storedBacklogReleased`: a yes or no is kept for the same `current`; a "cannot tell" is not, and is asked again
 * on the next look (the checkout may have fetched the commit by then).
 */
export const releasedOf = async (sc: Pick<ServerContext, "db" | "releaseStatus" | "releaseKnown" | "git">, sha: string): Promise<boolean | null> => {
  if (!sc.db.listWorkspaces().some((w) => w.kind === "meta")) return null;
  const current = await runningVersion(sc);
  return current ? containedIn(sc, knownOf(sc, current), sha) : null;
};

export const isMeta = (sc: Pick<ServerContext, "db">, t: { workspaceId: string | null }) => !!t.workspaceId && sc.db.getWorkspace(t.workspaceId)?.kind === "meta";

/** A Task on the meta row of an install that develops Switchboard: only that one is checked after a turn. A release-only install runs the tree it was given and has no checks to run on it. */
export const selfDevOn = (sc: Pick<ServerContext, "db" | "cfg">, t: { workspaceId: string | null }) => !sc.cfg.releaseOnly && isMeta(sc, t);

export function setupBacklog(sc: Pick<ServerContextInit, "ghRaw" | "githubCalls" | "githubGate" | "backlog" | "db" | "opts" | "cfg" | "backlogReads" | "uplink" | "s3" | "leases" | "clones" | "broadcast" | "githubBudget" | "sources" | "kernelReport" | "flowWorkspaces" | "flow" | "DEVELOP_SELF_OFF" | "stopSentShrink">): void {
  // the backlog is read from what was imported; GitHub is asked by the sync only, and for its budget (below)
  // the candidate runs on a copy of the database: it sends nothing, or what it sent would be sent again
  sc.backlog = new BacklogSync(sc.db, sc.ghRaw, undefined, sc.githubCalls.sink, !sc.cfg.candidate, (ws) => { const w = sc.db.getWorkspace(ws.id); return !w || sc.backlogReads(w); }, sc.githubGate);
  sc.backlog.artifactsDir = sc.cfg.artifactsDir;
  // Two machines sharing work (cfg.uplink): none of this exists on a daemon that runs alone, and S3 is never asked.
  // sb-rescue's candidate runs on a copy of the database and neither sends, takes in nor holds a lease.
  sc.uplink = sc.cfg.uplink;
  const stores = !sc.uplink.mode || sc.cfg.candidate ? null : uplinkStores(sc.uplink);
  sc.s3 = stores && (sc.opts.s3 ?? stores.s3);
  const leaseStore = sc.s3 && (sc.opts.s3 ?? stores!.leases);
  sc.leases = leaseStore ? new PbiLeases(leaseStore, { machine: sc.uplink.machine, ttlMs: sc.uplink.leaseTtlMs }) : null;
  // a work machine reads the instance's copy and never asks the backlog's service
  if (sc.s3 && sc.uplink.mode === "send")
    sc.backlog.workbench = new Workbench(sc.db, {
      intervalMs: sc.uplink.backlogCopyIntervalMs,
      maxBytes: sc.uplink.backlogExportMaxBytes,
      machine: sc.uplink.machine,
      store: sc.s3,
      repositoryOf: (ws) => {
        const origin = (sc.opts.gitOrigin ?? originOf)(ws.path);
        return (origin && remoteOf(origin)?.path) || null;
      },
    });
  sc.clones = new WorkspaceClones(sc.db, sc.opts.gh, sc.cfg.reposDir, () => sc.broadcast({ type: "workspaces.updated" }));
  // GitHub's GraphQL budget: read at most once a minute, for backlog-next, the stage buttons and the ledger
  sc.githubBudget = new GithubBudgetCache(sc.opts.gh, undefined, undefined, undefined, () => sc.githubGate.waiting(), () => sc.githubGate.heldBudget());
  sc.sources = new HeldViews(() => flowScope(sc.flowWorkspaces()));
  sc.kernelReport = new HeldViews(() => flowScope(sc.flowWorkspaces()), undefined, undefined, KERNEL_REPORT_KEYS);
  sc.flow = new FlowCache((now) => flowView(sc.opts.gh, sc.flowWorkspaces(), sc.db, 30, now), () => flowScope(sc.flowWorkspaces()), undefined, undefined, () => sc.githubGate.heldBudget() !== null);
  // a request that was out when the daemon stopped is looked for before it is sent again
  sc.db.recoverBacklogOperations();
  sc.stopSentShrink = startSentShrink(sc.db);
  sc.DEVELOP_SELF_OFF = "Switchboard 自体を開発しない設定です（設定画面で切り替え）";
}
