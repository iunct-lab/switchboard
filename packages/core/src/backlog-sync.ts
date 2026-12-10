/**
 * Imports a repository's GitHub backlog into the database: its requests, PBIs and Tasks (closed ones too), every
 * comment of them, their Project items, and the pull requests a PBI waits for. Stored only when every page was
 * read (Db.putBacklogSnapshot): a failed import stores nothing, and the cursor and lastSuccessfulSync stay where the
 * last complete one left them.
 *
 * One import is up to four reads. 1. The Issues updated since the cursor (all of them the first time), in full. 2. The
 * open Issues with their Project items and Milestone only: a Project field change and a deleted Milestone do not
 * touch the Issue's updatedAt. This one is read only by a full import (`full`): it costs what the open Issues number.
 * 3. The open pull requests with their changed files (the pages after the first only when there are more than 50),
 * by every import. In place of
 * 2, the Project items of the Issues named only (`items`). 4. Per number,
 * the stored open Issues (full imports only) and open PRs the lists no longer have (closed into another label, moved, deleted, hidden), the
 * targets of the PBIs' waits, of the Tasks' depends stops and the prerequisites open PBIs and Tasks name (`**前提**:`; a pull request with its
 * merge commit, an Issue with how it was closed): an Issue comes back in full, a 404 marks the record `unavailable` and a 403 `forbidden`,
 * neither erases what was stored. A comment or Project item that a complete read of its Issue no longer lists is
 * marked `unavailable`.
 *
 * What it does not see: a comment edited or deleted without the Issue's updatedAt moving is seen at the Issue's next
 * update; a closed Issue that left the labels is not asked again (closed records stay as they were), except as a
 * wait or a prerequisite: one on a closed request / PBI / Task is answered by what is stored, on any other closed Issue
 * it is asked again by every import. A record marked
 * `unavailable` / `forbidden` that was open is asked again by every full import, so one that comes back is seen.
 */
import { existsSync } from "node:fs";
import type { Backlog, BacklogErrorKind, BacklogIssueData, BacklogItem, BacklogProjectField, BacklogRecord, BacklogRepositoryKey, BacklogSource } from "@switchboard/protocol";
import type { BacklogSnapshotEntry, Db } from "./db.ts";
import { savedConfigFile } from "./workspace-config.ts";
import { BacklogError, backlogRepoOf, projectOf, syncsGithub, type BacklogWorkspace, type GhRunner } from "./backlog-gh.ts";
import { readStoredBacklog } from "./backlog-stored.ts";
import { Limit, sendGithubOperations } from "./backlog-send.ts";
import { applyLocalOperations } from "./backlog-local.ts";
import { advanceEnabling, enablingWaits } from "./backlog-enable.ts";
import { stopWaitNumbers } from "./depends-resume.ts";
import { storedAnswers } from "./backlog-answers.ts";
import { forgeTargetOf, ForgeUnsupported, originOf, remoteOf, runForgeOperation, type ForgeTarget } from "../../../ops-kit/src/forge.ts";
import { GitlabError, readGitlabIssue, readGitlabIssues, readGitlabNotes, runGlab, type GitlabIssue, type Sh } from "../../../ops-kit/src/forge-gitlab.ts";
import { githubTrigger, outsideTrigger, withTrigger } from "./github-calls.ts";
import { GithubGate, holdMessage } from "./github-gate.ts";
import { callMetric, githubHost, noCall, retryAtFromResponse, waitMessage, type GithubResponse, type MetricSink } from "../../../ops-kit/src/gh.ts";
import { TYPES, fetchGithubSnapshot, issuesEtag, requireReadableProject } from "./backlog-fetch.ts";

/** How long after its creation an Issue's Project items are read by every light import. */
const NEW_ISSUE_ITEMS_MS = 60 * 60_000;

/**
 * How many `gh` one import has running at once: each is a process waiting on GitHub, so the host's cores are not the
 * bound. `SWITCHBOARD_BACKLOG_GH_READS` (a whole number ≥ 1) overrides it on a host that wants fewer (or more).
 */
export const GH_CONCURRENCY = ghConcurrency(process.env.SWITCHBOARD_BACKLOG_GH_READS);

export function ghConcurrency(v: string | undefined): number {
  const n = Number(v);
  return v !== undefined && Number.isInteger(n) && n >= 1 ? n : 4;
}

/**
 * `gh` run at most `max` at a time, in the order asked. `stop(e)`: no call starts after it (each throws `e`, those
 * waiting for a turn too), and it resolves once the calls under way have ended — a failed import leaves nothing reading.
 */
export function limitGh(gh: GhRunner, max: number): { run: GhRunner; stop: (e: unknown) => Promise<void> } {
  let active = 0;
  let stopped: { e: unknown } | null = null;
  const refuse = () => {
    if (stopped) throw stopped.e;
  };
  const waiting: Array<() => void> = [];
  const running = new Set<Promise<unknown>>();
  const run: GhRunner = async (args, cwd) => {
    refuse();
    if (active >= max) await new Promise<void>((go) => waiting.push(go));
    else active++;
    try {
      refuse();
      // started at once (not a turn later): a caller may look at what was asked right after asking
      const call = (async () => gh(args, cwd))();
      running.add(call);
      try {
        return await call;
      } finally {
        running.delete(call);
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  const stop = async (e: unknown) => {
    stopped ??= { e };
    while (running.size) await Promise.allSettled([...running]);
  };
  return { run, stop };
}

/**
 * Imports the backlog of the repository checked out at `ws.path` and stores it when complete — unless
 * `superseded` says a write to the repository came after it began (nothing is stored then) — with the
 * repository and the Project the workspace reads (`projectOf`). On a failure
 * nothing is stored; when GitHub said when to come back (a limit), that time is kept as the repository's `retryAt`.
 * `changed` = it read something other than what was stored (a value, or how a record was read). It reads the Project
 * items of `items` and of the open Issues made in the last NEW_ISSUE_ITEMS_MS: the
 * Project's auto-add comes after the Issue, without moving its updatedAt. Throws BacklogError.
 * `numbersOnly` (the stored GitHub `source`) reads none of the lists, only what is asked by number, and neither
 * `gh repo view` nor the Project when no Project item is asked: it is for a read made after the repository's Issues
 * were seen unchanged. A checkout whose `origin` is no longer that repository is imported the usual way.
 */
export async function importGithubSnapshot(gh: GhRunner, db: Db, ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, now = Date.now(), superseded = (_key: BacklogRepositoryKey) => false, enabling = false, full = true, items: number[] = [], numbersOnly?: { source: BacklogSource }, before?: Promise<unknown>): Promise<{ key: BacklogRepositoryKey; changed: boolean; project: BacklogSource["project"] | null }> {
  const limited = limitGh(gh, GH_CONCURRENCY);
  gh = limited.run;
  const only = numbersOnly && numbersOnly.source.service === "github" && sameOrigin(ws.path, numbersOnly.source) ? numbersOnly.source : null;
  const onlyKey: BacklogRepositoryKey | null = only ? { service: only.service, host: only.host, repository: only.repository } : null;
  const onlyStored = onlyKey ? db.listBacklogRecords(onlyKey) : [];
  const recentOf = (stored: BacklogRecord[]) =>
    stored.flatMap((r) => {
      const issue = r.objectKind === "issue" && r.fetchState === "fetched" && !r.externalId.startsWith("sb:") ? (r.remote as BacklogIssueData | null) : null;
      return issue?.state === "OPEN" && Date.parse(issue.createdAt) >= now - NEW_ISSUE_ITEMS_MS ? [issue.number] : [];
    });
  // the Project is asked only when a Project item is: otherwise the stored source stays as it is
  const guarded = !only || items.length > 0 || recentOf(onlyStored).length > 0;
  // the Project (and its guard) is asked without waiting for the repository: both need only the checkout's path
  const guard = (guarded ? projectOf(gh, ws).then(async (p) => ({ project: p, fields: await requireReadableProject(gh, ws.path, p) })) : Promise.resolve({ project: only!.project, fields: only!.projectFields ?? [] })) as Promise<{ project: BacklogSource["project"]; fields: BacklogProjectField[] }>;
  guard.catch(() => {});
  const { repo, owner, name, private: isPrivate } = await (async () => {
    if (only) return { repo: only.repository, owner: only.repository.split("/")[0]!, name: only.repository.split("/")[1]!, private: only.private ?? false };
    try {
      const found = await backlogRepoOf(gh, ws.path);
      await refuseAnotherCheckout(gh, ws, db.getWorkspaceBacklogSource(ws.id), found.repo);
      return found;
    } catch (e) {
      await limited.stop(e);
      await Promise.allSettled([guard]);
      throw e;
    }
  })();
  const key: BacklogRepositoryKey = { service: "github", host: githubHost(), repository: repo };
  let changed = false;
  let project: BacklogSource["project"] | null = null;
  try {
    // `before` (never rejects) is what the lists' read must come after: the ETag the caller stores with what this reads
    if (before) await before;
    // the Project's guard (started above) and the read go at once; nothing is stored unless the guard passed too
    const stored = db.listBacklogRecords(key);
    const recent = recentOf(stored);
    const reading = fetchGithubSnapshot(gh, ws.path, { owner, name }, stored, db.getBacklogRepository(key)?.cursor ?? null, only ? false : full, [...items, ...recent], stopWaitNumbers(db, ws.id, now), !only, storedAnswers(db, key, stored));
    reading.catch(() => {});
    // one failed read stops the others: no page is asked after the import failed, and it ends once those under way have
    const [readable, snap] = await Promise.all([guard, reading]).catch(async (e: unknown) => {
      await limited.stop(e);
      await Promise.allSettled([guard, reading]);
      throw e;
    });
    project = readable.project;
    const projectFields = readable.fields;
    changed = changedFrom(stored, db.asBacklogStored(key, snap.records));
    // the daemon wrote to the repository while this read: what it read is older than what the read-back stores; or
    // the workspace's GitHub sync was turned off meanwhile, its first import too: nothing of GitHub is stored then
    // — unless this is the read that turns it on (enableGithubSync: it writes the source itself, after the records moved)
    const current = db.getWorkspaceBacklogSource(ws.id);
    if (superseded(key) || (!enabling && current && !syncsGithub(current))) return { key, changed, project };
    db.putBacklogSnapshot(key, { ...snap, syncedAt: now });
    if (enabling || !guarded) return { key, changed, project };
    // which repository and Project this workspace reads, so its backlog is read from storage without asking GitHub;
    // not when its Project variable changed meanwhile (that forgot the source, and the next import reads the new one).
    // Turning the sync on and the numbers it gave stay
    const kept = current?.service === key.service && current.host === key.host && current.repository === key.repository ? { ...(current.enabling ? { enabling: current.enabling } : {}), ...(current.numbers ? { numbers: current.numbers } : {}) } : {};
    if ((db.getWorkspace(ws.id)?.projectVar ?? null) === (ws.projectVar ?? null)) db.setWorkspaceBacklogSource(ws.id, { ...key, project: readable.project, private: isPrivate, projectFields, ...kept });
  } catch (e) {
    const at = e instanceof BacklogError && e.response ? retryAtFromResponse(e.response, now)?.at : null;
    if (at) db.setBacklogRetryAt(key, at);
    throw e;
  }
  return { key, changed, project };
}

/** Whether the checkout at `dir` still has the repository of `source` as its `origin` (read from git, no API call). */
function sameOrigin(dir: string, source: BacklogSource): boolean {
  const url = originOf(dir);
  const at = url ? remoteOf(url) : null;
  return !!at && at.host.toLowerCase() === source.host.toLowerCase() && at.path.toLowerCase() === source.repository.toLowerCase();
}

/** Whether `records` read something other than what was `stored` (a value, or how a record was read). */
function changedFrom(stored: BacklogRecord[], records: BacklogSnapshotEntry[]): boolean {
  const was = new Map(stored.map((r) => [`${r.objectKind}:${r.externalId}`, r]));
  return records.some((e) => {
    const r = was.get(`${e.objectKind}:${e.externalId}`);
    return !r || r.fetchState !== e.fetchState || (e.fetchState === "fetched" && JSON.stringify(r.remote) !== JSON.stringify(e.remote));
  });
}

/**
 * Reads what one import of a GitLab project stores, against what is `stored` for it; `since` = the cursor (the
 * newest `updated_at` of the last import). Every open Issue is listed each time and the closed ones updated since the
 * cursor (all the first time); an Issue's comments are read again when its `updated_at` moved. A stored open Issue
 * neither list has (deleted, moved) is read by number: 404 → `unavailable`, 403 → `forbidden`. GitLab CE has no
 * sub-issues: the parent is the body's `## 親 PBI` (no such section: the stored one), and a parent's `subIssues` are the
 * Issues whose parent it is. No Project
 * item is made (a board's column is its label). docs/design/forge-integration.md.
 */
export async function fetchGitlabSnapshot(sh: Sh, target: ForgeTarget, stored: BacklogRecord[], since: string | null): Promise<{ records: BacklogSnapshotEntry[]; cursor: string | null }> {
  const out = new Map<string, BacklogSnapshotEntry>();
  const put = (e: BacklogSnapshotEntry) => out.set(`${e.objectKind}:${e.externalId}`, e);
  const was = new Map<number, { id: string; value: BacklogIssueData; fetched: boolean }>();
  for (const r of stored) if (r.objectKind === "issue" && r.remote) was.set((r.remote as BacklogIssueData).number, { id: r.externalId, value: r.remote as BacklogIssueData, fetched: r.fetchState === "fetched" });
  const listed = [...(await readGitlabIssues(sh, target, "opened", null)), ...(await readGitlabIssues(sh, target, "closed", since))];
  let cursor = since;
  const read = new Map<number, GitlabIssue>();
  for (const i of listed) {
    if (!cursor || i.updatedAt > cursor) cursor = i.updatedAt;
    // the backlog's Issues, and any stored one (it may have left the labels)
    if (TYPES.some((t) => i.labels.includes(t)) || was.has(i.number)) read.set(i.number, i);
  }
  for (const [n, prev] of was) {
    if (prev.value.state !== "OPEN" || listed.some((i) => i.number === n)) continue;
    const got = await readGitlabIssue(sh, target, n);
    if (typeof got === "string") put({ objectKind: "issue", externalId: prev.id, remote: null, fetchState: got });
    else read.set(n, got);
  }
  // the parents, over what is stored and what was read
  const parentOf = new Map<number, number | null>([...was].map(([n, p]) => [n, p.value.parent]));
  // a body without the section keeps the one stored (set by an edit here)
  for (const [n, i] of read) parentOf.set(n, i.parent !== undefined ? i.parent : (was.get(n)?.value.parent ?? null));
  const subIssues = (n: number) => [...parentOf].flatMap(([m, p]) => (p === n ? [m] : [])).sort((a, b) => a - b);
  for (const [n, i] of read) {
    const prev = was.get(n)?.value;
    const { id, parent: _, ...rest } = i;
    const value: BacklogIssueData = { ...rest, parent: parentOf.get(n) ?? null, subIssues: subIssues(n) };
    // unchanged and read as it was: nothing to store (one stored 403 / 404 that reads again is stored again)
    if (prev && was.get(n)!.fetched && JSON.stringify(prev) === JSON.stringify(value)) continue;
    put({ objectKind: "issue", externalId: id, remote: value, fetchState: "fetched" });
    if (prev && prev.updatedAt === i.updatedAt) continue;
    const notes = await readGitlabNotes(sh, target, n);
    notes.forEach((c) => put({ objectKind: "comment", externalId: c.id, remote: { issue: n, body: c.body, createdAt: c.createdAt }, fetchState: "fetched" }));
    const seen = new Set(notes.map((c) => c.id));
    for (const r of stored) if (r.objectKind === "comment" && r.remote && (r.remote as { issue: number }).issue === n && !seen.has(r.externalId)) put({ objectKind: "comment", externalId: r.externalId, remote: null, fetchState: "unavailable" });
  }
  // a stored parent whose children changed
  for (const [n, p] of was) {
    if (read.has(n) || out.has(`issue:${p.id}`)) continue;
    const subs = subIssues(n);
    if (JSON.stringify(subs) !== JSON.stringify(p.value.subIssues)) put({ objectKind: "issue", externalId: p.id, remote: { ...p.value, subIssues: subs }, fetchState: "fetched" });
  }
  return { records: [...out.values()], cursor };
}

/**
 * Imports the GitLab project `target` names for the workspace and stores it when complete — unless `superseded`
 * says a write came after it began, or the workspace's sync was turned off meanwhile. The workspace's source is the
 * project (no GitHub Project: `project` is the project path with number 0). A failed GitLab call is a BacklogError
 * with the HTTP status only. glab carries the login (`forge-gitlab.ts`).
 */
export async function importGitlabSnapshot(sh: Sh, db: Db, ws: Pick<BacklogWorkspace, "id">, target: ForgeTarget, now = Date.now(), superseded = (_key: BacklogRepositoryKey) => false): Promise<{ key: BacklogRepositoryKey; changed: boolean }> {
  const key: BacklogRepositoryKey = { service: "gitlab", host: target.host, repository: target.repository! };
  const stored = db.listBacklogRecords(key);
  let snap;
  try {
    snap = await fetchGitlabSnapshot(sh, target, stored, db.getBacklogRepository(key)?.cursor ?? null);
  } catch (e) {
    if (e instanceof GitlabError) throw new BacklogError(`GitLab（${target.host}）: ${e.message}`);
    throw e;
  }
  const changed = changedFrom(stored, snap.records);
  const current = db.getWorkspaceBacklogSource(ws.id);
  if (superseded(key) || (current && !syncsGithub(current))) return { key, changed };
  db.putBacklogSnapshot(key, { ...snap, syncedAt: now });
  const same = current?.service === key.service && current.host === key.host && current.repository === key.repository;
  db.setWorkspaceBacklogSource(ws.id, { ...(same ? current : {}), ...key, project: { owner: key.repository, number: 0 } });
  return { key, changed };
}

/**
 * Refuses an import whose checkout is not the workspace's registered GitHub repository, so a clone of another
 * repository (a rebuild that cloned a public one of the same name) does not overwrite the registration the rebuild
 * clones from. A registered name GitHub forwards to the checkout's (a rename) is followed. Throws BacklogError.
 */
async function refuseAnotherCheckout(gh: GhRunner, ws: Pick<BacklogWorkspace, "path">, source: BacklogSource | null, repo: string): Promise<void> {
  if (source?.service !== "github" || source.repository.toLowerCase() === repo.toLowerCase()) return;
  const r = await gh(["api", `repos/${source.repository}`, "--jq", ".full_name"], ws.path).catch(() => null);
  if (r?.code === 0 && r.stdout.trim().toLowerCase() === repo.toLowerCase()) return;
  throw new BacklogError(`workspace の checkout は ${repo}、登録は ${source.repository} です。違うリポジトリの clone なので取り込みません。origin を確かめてください`);
}

/**
 * How often a workspace's backlog is read again by itself when no Webhook says so: every minute while it
 * changes; each read that finds nothing new (or fails) doubles the wait, up to 15 minutes. A limit's time comes first.
 */
export const POLL_MIN_MS = 60_000;
export const POLL_MAX_MS = 15 * 60_000;
/** How long a workspace goes without a full import (`importGithubSnapshot`'s `full`) once the daemon made one. */
export const FULL_READ_MS = 6 * 3600_000;
/** A notice (a Webhook) starts at most one import per workspace in this time, and at most HINT_BUDGET in all. */
export const HINT_WINDOW_MS = 60_000;
export const HINT_BUDGET = 10;

/**
 * The workspaces a GitHub Webhook delivery names: those whose stored backlog is of its `repository.full_name`
 * (Issues, comments, sub-issues), or whose Project's owner is its `organization.login` (a Project item: an
 * Organization's Webhook carries no repository). Nothing else of the payload is read: it is not signed in, and what is
 * stored is only what an import reads from GitHub. Anything not of that shape names none.
 */
export function noticeTargets(payload: unknown, workspaces: Array<{ id: string; source: BacklogSource | null }>): string[] {
  const p = payload as { repository?: { full_name?: unknown }; organization?: { login?: unknown } } | null;
  const name = (v: unknown) => (typeof v === "string" && v.length <= 200 ? v.toLowerCase() : null);
  const repo = name(p?.repository?.full_name);
  const org = repo ? null : name(p?.organization?.login);
  return workspaces.flatMap(({ id, source }) =>
    source?.service === "github" && !source.disabled && ((repo && source.repository.toLowerCase() === repo) || (org && source.project.owner.toLowerCase() === org)) ? [id] : [],
  );
}

const repoName = (k: BacklogRepositoryKey) => `${k.service} ${k.host} ${k.repository}`;

/** A workspace's stored backlog and how its sync stands. */
export interface StoredBacklog {
  /** When the last complete import was stored (ms); null = never imported. */
  fetchedAt: number | null;
  items: BacklogItem[];
  /** Its local changes (readStoredBacklog); absent where none are read. */
  changes?: Backlog["changes"];
  /** The questions the work went on from with their recommendation (readStoredBacklog); absent where none are read. */
  proceeding?: Backlog["proceeding"];
  /** The places of the PBIs that yielded on an overlap, as the overlap judgement of this read counted them (readStoredBacklog); absent where none are read. */
  turns?: ReturnType<typeof readStoredBacklog>["turns"];
  /** An import of the workspace is under way. */
  syncing: boolean;
  /** Why the last import failed (or is not asked, during a limit); null = it succeeded. */
  error: string | null;
  /** What the owner has to do about `error`; null with no error. */
  errorKind: BacklogErrorKind | null;
  /** The PBIs with a claim of /pbi-complete that this read does not count as work (a stage Task that ended left it; readStoredBacklog); absent where none are read. */
  unheld?: number[];
  /** The open PBIs that wait for the person's reply (their stage Task is over, no answer came; readStoredBacklog): the places they hold are no other work for the overlap judgement; absent where none are read. */
  replyWaiting?: number[];
}

/**
 * Where the time of one `settle` went (ms, real time): `queueMs` = waiting for the repository's earlier send, `sendMs` =
 * this send itself, `importMs` = the import — including the time spent riding on an import already under way and the
 * one queued after a write.
 */
export interface SettleTimings {
  queueMs: number;
  sendMs: number;
  importMs: number;
}

/**
 * Keeps each workspace's stored backlog in step with GitHub: one import at a time per workspace, which every
 * caller of `sync` shares. After a limit or an outage GitHub is not asked until its time (the daemon's `GithubGate`,
 * and the `retryAt` stored with the repository, which outlives a restart): the call is refused with the reason.
 * Reading (`read`) never asks GitHub.
 */
export class BacklogSync {
  /** `since` = the last write (`seq`) when the import began. */
  private running = new Map<string, { since: number; run: Promise<void>; full: boolean }>();
  /** The import that follows one begun before a write (an answer must not come back with an older copy). */
  private next = new Map<string, Promise<void>>();
  /**
   * Writes are numbered (`seq`; not timed: the read-back import starts in the same millisecond), and the last one is
   * kept per repository and per workspace (`lastWrite`). Per repository: two checkouts of one repository store into
   * the same records. Per workspace: a workspace not imported yet, or whose Project variable changed, has no repository.
   */
  private seq = 0;
  private lastWrite = new Map<string, number>();
  /** Per workspace, the `since` of its last import that stored: what it stored is newer than every write up to it. */
  private stored = new Map<string, number>();
  /** When each workspace's last full import that stored began. In memory only: the first import after a start is full. */
  private fullAt = new Map<string, number>();
  /** Workspaces a full import was asked for (`opts.full`), until one has stored. */
  private fullAsked = new Set<string>();
  /** Per workspace, the Issues whose Project item the daemon sent, until an import has stored what they are now. */
  private touched = new Map<string, Set<number>>();
  /** The last import's failure per workspace; `until` = a refusal during a wait, which is over at that time. */
  private failures = new Map<string, { message: string; until?: number; kind?: BacklogErrorKind }>();
  private gh: GhRunner;
  /** How GitLab is asked: the signed-in glab. */
  glab: Sh = runGlab;
  /** The daemon's artifacts directory: where a closed PBI's reports are read from when they are attached to its Issue. Unset = none can be sent. */
  artifactsDir: string | undefined;
  /**
   * Set on a work machine (backlog-replica.ts `Workbench`): the backlog's service is then never asked, by an import or
   * by a send. An import lays the instance's copy under the workspace (`pull`; `force` = 再読込), a send puts the
   * workspace's edits in the uplink bucket and leaves them `pending` until a copy brings back what came of them.
   */
  workbench: { pull(ws: Pick<BacklogWorkspace, "id" | "path">, force: boolean): Promise<void>; push(ws: Pick<BacklogWorkspace, "id">, source: BacklogSource): Promise<unknown> } | null = null;
  private pulling = new Map<string, Promise<void>>();
  /** A work machine's import: one per workspace at a time; its failure is kept for `read` like any import's. */
  private pull(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, force: boolean): Promise<void> {
    const under = this.pulling.get(ws.id);
    if (under && !force) return under;
    const run = (under ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.workbench!.pull(ws, force))
      .then(
        () => {
          this.failures.delete(ws.id);
          void this.send(ws);
          for (const l of [...this.imported, ...this.everyImport]) {
            try {
              outsideTrigger(() => l(ws.id));
            } catch (e) {
              console.error(`[backlog] after the copy of ${ws.id}: ${String((e as Error)?.message ?? e)}`);
            }
          }
        },
        (e: unknown) => {
          const message = String((e as Error)?.message ?? e).slice(0, 300);
          this.failures.set(ws.id, { message });
          throw new BacklogError(message);
        },
      )
      .finally(() => this.pulling.get(ws.id) === run && this.pulling.delete(ws.id));
    this.pulling.set(ws.id, run);
    return run;
  }
  /** `sink`: gets the measure of every gh call and of every sync answered without one. */
  /** `gate`: the daemon's one GitHub wait; `gh` is the runner `gate.wrap` made (the daemon's `startServer` does it once), which records the host's failures. */
  /** `reads`: whether the workspace is read at all (the `developSelf` setting leaves the meta workspace out); judged at each call. */
  /** `sends`: false on a daemon that must not write to GitHub (sb-rescue's candidate runs on a copy of the database: what it sent, the daemon would send again). */
  constructor(private db: Db, gh: GhRunner, private clock = () => Date.now(), private sink?: MetricSink, private sends = true, private reads: (ws: Pick<BacklogWorkspace, "id">) => boolean = () => true, readonly gate = new GithubGate(db, clock)) {
    this.gh = !sink ? gh : async (args, cwd) => {
      // a runner that throws (or rejects) is a failed call too
      const r = await Promise.resolve().then(() => gh(args, cwd)).catch((e: unknown) => {
        sink(callMetric(args, "", String((e as Error)?.message ?? e), 1, clock()));
        throw e;
      });
      const refused = this.gate.refusalOf(r);
      sink(refused ? noCall(callMetric(args, "", "", 1, clock()).op, "waited", clock(), refused) : callMetric(args, r.stdout, r.stderr, r.code, clock()));
      return r;
    };
  }

  /**
   * Imports the workspace's backlog; one under way is shared, unless it began before the last write to the repository —
   * then the import after it is. Rejects with BacklogError (the reason is kept for `read`). `notice`: a Webhook's
   * notice asked for it (`hint`); `echo` = it came within a minute of the daemon's own write to the repository.
   * `opts.full` (再読込): a full import, which a light one under way does not answer. Otherwise it is full only as the
   * first after a start or FULL_READ_MS after the last one. `opts.readBack`: it reads back the daemon's own write, so
   * what it finds is no reason to read again within a minute (one shared with an import under way goes by that import's).
   * `opts.background`: only the workspace's own timer says it (`pollLater`): while the foreground's share of GitHub's
   * GraphQL limit is held (`GithubGate.backgroundHold`) it asks nothing and plans the next read for the window's end.
   * A notice, a read-back, a refresh, a start's settle and the boot's import are not background.
   * `opts.poll`: the workspace's own timer asked for it; such an import that is not a full one nor reads a notice first asks
   * whether the repository's Issues changed (`detect`), and reads only the numbers asked when they did not.
   */
  sync(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, notice?: { echo: boolean }, opts?: { full?: boolean; readBack?: boolean; poll?: boolean; background?: true }): Promise<void> {
    // a workspace the instance does not read: nothing is asked of GitHub, by a hint or a poll either (both come here)
    if (!this.reads(ws)) return Promise.resolve();
    // the calls it makes are named by why it was asked: a full import is a refresh, one that reads back the daemon's write a read-back
    const named = opts?.full ? "refresh" : opts?.readBack ? "read-back" : null;
    if (named && githubTrigger.getStore() !== named) return withTrigger(named, () => this.sync(ws, notice, opts));
    const now = this.clock();
    // the repository the workspace reads, for the measures of what asks nothing (null before its first import)
    const source = this.db.getWorkspaceBacklogSource(ws.id);
    // a backlog kept here only, or one whose GitHub sync is off: what is stored is the newest there is —
    // nothing is asked, waited for or read again
    if (source && !syncsGithub(source)) {
      this.db.putBacklogSnapshot(source, { records: [], cursor: null, syncedAt: now });
      this.failures.delete(ws.id);
      // a read planned while it still synced is not made
      clearTimeout(this.polls.get(ws.id)?.timer);
      this.polls.delete(ws.id);
      return Promise.resolve();
    }
    if (this.workbench) return this.stopped ? Promise.resolve() : this.pull(ws, !!opts?.full);
    const repo = source?.repository ?? null;
    if (opts?.full) this.fullAsked.add(ws.id);
    const under = this.running.get(ws.id);
    if (under) {
      const lighter = this.fullAsked.has(ws.id) && !under.full;
      // joining the import under way asks nothing; the one queued after a write will ask
      if (!lighter && !this.writtenSince(ws, null, under.since)) {
        this.sink?.(noCall("backlog", "shared", now, null, repo));
        return under.run;
      }
      let next = this.next.get(ws.id);
      if (!next) {
        next = under.run.catch(() => undefined).then(() => {
          this.next.delete(ws.id);
          // the import before it may have stored what came after the write already (it followed a superseded one)
          const readBack = this.writtenSince(ws, null, this.stored.get(ws.id) ?? -1);
          if (!this.fullAsked.has(ws.id) && !readBack) return;
          return this.sync(this.current(ws), undefined, { readBack });
        });
        this.next.set(ws.id, next);
      } else this.sink?.(noCall("backlog", "shared", now, null, repo));
      return next;
    }
    // the repository's service (its ops.config.json `forge`); a waiting limit is its host's: GitHub's wait does not hold a GitLab import
    let target: ForgeTarget | null = null;
    let refused: unknown = null;
    try {
      target = forgeTargetOf(ws.path, originOf(ws.path), savedConfigFile(ws.id));
    } catch (e) {
      refused = e;
    }
    const host = target?.host ?? githubHost();
    const wait = this.gate.waiting(host);
    if (wait) {
      const said = { until: wait.until, reason: wait.reason ?? ("primary" as const) };
      this.sink?.(noCall("backlog", "waited", now, said.reason, repo));
      this.failures.set(ws.id, { message: waitMessage(said), until: wait.until });
      this.pollLater(ws);
      return Promise.reject(new BacklogError(waitMessage(said)));
    }
    // a notice folded before this import begins is read by it, whatever comes of it
    const folded = (this.noticed.get(ws.id) ?? Infinity) <= now;
    // a timer's read that carries a folded notice is the notice's, not background: it is not held
    const hold = opts?.background && !folded && host === githubHost() ? this.gate.backgroundHold() : null;
    if (hold !== null) {
      // no limit was met: the hold is measured and told as itself, not as GitHub's limit
      this.sink?.(noCall("backlog", "waited", now, null, repo));
      this.failures.set(ws.id, { message: holdMessage(hold), until: hold });
      this.pollLater(ws);
      return Promise.reject(new BacklogError(holdMessage(hold)));
    }
    const reads = !!notice || folded;
    // notices that all came right after the daemon's own write (its echo) find nothing new, which says nothing of notices
    const echo = (notice?.echo ?? true) && (!folded || (this.noticeEcho.get(ws.id) ?? true));
    if (folded) this.noticed.delete(ws.id), this.noticeEcho.delete(ws.id);
    const since = this.seq;
    let superseded = false;
    const lastFull = this.fullAt.get(ws.id);
    const full = this.fullAsked.has(ws.id) || lastFull === undefined || now - lastFull >= FULL_READ_MS;
    const items = [...(this.touched.get(ws.id) ?? [])];
    // the repository's Issues as they were before this import read: stored as the ETag only if this import stored
    const etagKey = source && target?.service === "github" ? repoName(source) : null;
    let seen: string | null = null;
    // a service not supported (or a GitLab checkout of another project) is the import's failure, said as it is
    const read = (ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">) => async () => {
      const known = etagKey ? this.etags.get(etagKey) : undefined;
      // only a poll that reads neither in full nor a notice asks with the ETag; any other asks without, to have one for the next
      const asks = !!opts?.poll && !full && !reads && known !== undefined;
      const asking = source && etagKey ? this.detect(etagKey, ws.path, source.repository, asks ? known! : null) : Promise.resolve(null);
      // the ETag is taken before the lists are read (a change between the two is then read by the next poll). The poll
      // waits for it to choose what to read, and its limit is the import's failure; any other import starts at once (the
      // repository and the Project are asked meanwhile), reads the lists after the answer, and keeps no ETag on a failure
      if (asks) {
        const found = await asking;
        const imported = await importGithubSnapshot(this.gh, this.db, ws, now, (key) => (superseded = this.writtenSince(ws, key, since)), false, full, items, found?.status === 304 && source ? { source } : undefined);
        seen = found?.etag ?? null;
        return imported;
      }
      const answered = asking.catch(() => null);
      const imported = await importGithubSnapshot(this.gh, this.db, ws, now, (key) => (superseded = this.writtenSince(ws, key, since)), false, full, items, undefined, answered);
      seen = (await answered)?.etag ?? null;
      return imported;
    };
    // (an async body runs at once up to its first wait: the read starts now, as it did before)
    const readGitlab = (op: { target: ForgeTarget }) => importGitlabSnapshot(this.glab, this.db, ws, op.target, now, (key) => (superseded = this.writtenSince(ws, key, since)));
    const imported = (async () => {
      if (!target) throw refused;
      return runForgeOperation({ kind: "read", target, payload: null }, { github: { read: read(ws) }, gitlab: { read: readGitlab } });
    })().then(
      ({ changed }) => {
        // what one a write superseded read was not stored: the import after it reads it
        this.every.set(ws.id, changed && !opts?.readBack && !superseded ? POLL_MIN_MS : this.longer(ws.id));
        if (reads && (changed || !echo)) this.hintEvery.set(ws.id, changed ? HINT_WINDOW_MS : Math.min(POLL_MAX_MS, 2 * this.hintWindow(ws.id)));
        this.failures.delete(ws.id);
        if (!superseded) this.stored.set(ws.id, since);
        if (!superseded && etagKey && seen) this.etags.set(etagKey, seen);
        if (!superseded && full) this.fullAt.set(ws.id, now), this.fullAsked.delete(ws.id);
        if (!superseded) for (const n of items) this.touched.get(ws.id)?.delete(n);
        // GitHub answers again: what was kept while it did not is sent
        this.send(ws);
        // what was stored changed: a wait it closed may let a PBI go on now; one that stored nothing is followed by one that does
        // and every one that stored, changed or not, to whatever waits on what is stored
        const listeners = superseded ? [] : [...(changed ? this.imported : []), ...this.everyImport];
        for (const l of listeners) {
          try {
            outsideTrigger(() => l(ws.id));
          } catch (e) {
            console.error(`[backlog] after the import of ${ws.id}: ${String((e as Error)?.message ?? e)}`);
          }
        }
      },
      (e: unknown) => {
        const until = e instanceof BacklogError ? this.waitAfter(host, e.response) : null;
        if (until && source) this.db.setBacklogRetryAt(source, until);
        this.failures.set(ws.id, { message: e instanceof BacklogError || e instanceof ForgeUnsupported ? e.message : `想定外のエラー: ${String((e as Error)?.message ?? e).slice(0, 200)}`, kind: e instanceof BacklogError ? e.kind : undefined });
        this.every.set(ws.id, this.longer(ws.id));
        // a notice that could not be read in is no reason to read every minute either (forged during an outage)
        if (reads && !echo) this.hintEvery.set(ws.id, Math.min(POLL_MAX_MS, 2 * this.hintWindow(ws.id)));
        throw e;
      },
    ).finally(() => {
      this.running.delete(ws.id);
      this.pollLater(ws);
    });
    // one that stored nothing (a write came while it read) is followed by one that reads the write, and its callers
    // (the sweep, 再読込) wait for that: they decide on what is stored after it, not on the copy from before
    const run = imported.then(() => (superseded ? this.sync(this.current(ws), undefined, { readBack: true }) : undefined));
    this.running.set(ws.id, { since, run, full });
    return run;
  }

  /** The ETag of each repository's Issues (`repoName`) as it was before the import that last stored; memory only: the first import after a start reads in full and takes it again. */
  private etags = new Map<string, string>();
  /** The one question of a repository's ETag under way, shared by every workspace that reads that repository. */
  private checking = new Map<string, Promise<{ status: 200 | 304; etag: string | null }>>();

  /**
   * One REST call: whether the repository's Issues changed since `etag` (null = no condition, to have the current one).
   * A limit is the import's failure (waited for as any); any other failure is null: the import reads as it did and says why.
   */
  private async detect(key: string, cwd: string, repository: string, etag: string | null): Promise<{ status: 200 | 304; etag: string | null } | null> {
    let run = this.checking.get(key);
    if (!run) {
      run = issuesEtag(this.gh, cwd, repository, etag).finally(() => this.checking.delete(key));
      this.checking.set(key, run);
    }
    try {
      return await run;
    } catch (e) {
      const kind = e instanceof BacklogError && e.response ? retryAtFromResponse(e.response, this.clock())?.kind : null;
      if (kind === "primary" || kind === "secondary") throw e;
      return null;
    }
  }

  private imported = new Set<(wsId: string) => void>();
  private everyImport = new Set<(wsId: string) => void>();
  /**
   * Called with the workspace's id after an import that stored a change; returns the unsubscribe. `every`: after every
   * import that stored, changed or not (a wait closed before the stop was reported is in no change).
   */
  onImported(l: (wsId: string) => void, opts: { every?: boolean } = {}): () => void {
    const set = opts.every ? this.everyImport : this.imported;
    set.add(l);
    return () => set.delete(l);
  }

  /** The workspace as it is now: a `projectVar` changed since the caller read it is the one imported. */
  private current(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">): Pick<BacklogWorkspace, "id" | "path" | "projectVar"> {
    return this.db.getWorkspace(ws.id) ?? ws;
  }

  /**
   * Whether the daemon wrote, after write `since`, to this workspace or to the repository its records are stored under
   * (`key`, when the import knows it; else the workspace's last import's).
   */
  private writtenSince(ws: Pick<BacklogWorkspace, "id">, key: BacklogRepositoryKey | null, since: number): boolean {
    const repo = key ?? this.db.getWorkspaceBacklogSource(ws.id);
    const last = Math.max(this.lastWrite.get(`workspace ${ws.id}`) ?? 0, repo ? (this.lastWrite.get(repoName(repo)) ?? 0) : 0);
    return last > since;
  }

  /** After the daemon wrote to the workspace's repository: an import that reads it back is asked for. */
  wrote(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">): void {
    this.written(ws);
    this.request(ws, true);
  }

  /** Numbers a write: an import begun before it stores nothing (what it read may be older than the write). */
  private written(ws: Pick<BacklogWorkspace, "id">): void {
    const at = this.clock();
    this.writtenAt.set(`workspace ${ws.id}`, at);
    const n = ++this.seq;
    this.lastWrite.set(`workspace ${ws.id}`, n);
    const repo = this.db.getWorkspaceBacklogSource(ws.id);
    if (repo) this.lastWrite.set(repoName(repo), n), this.writtenAt.set(repoName(repo), at);
  }

  /** The daemon wrote to the workspace's repository (through any checkout of it) within a minute before `at`. */
  private wroteRecently(ws: Pick<BacklogWorkspace, "id">, at: number): boolean {
    const repo = this.db.getWorkspaceBacklogSource(ws.id);
    const last = Math.max(this.writtenAt.get(`workspace ${ws.id}`) ?? -Infinity, repo ? (this.writtenAt.get(repoName(repo)) ?? -Infinity) : -Infinity);
    return last >= at - HINT_WINDOW_MS;
  }

  /** The send under way per repository: one at a time; one asked for meanwhile runs after it. */
  private sending = new Map<string, Promise<void>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  /**
   * Sends the workspace's repository's edits kept here (backlog-send.ts), never during a limit or an outage of the
   * host (the same wait as the imports); what was sent is imported back. Tried again by itself at the time the first
   * operation still waiting may go. Resolves when this send is over; never rejects.
   */
  send(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">): Promise<void> {
    return this.sendTimed(ws);
  }

  /** `send`, filling `t` (when given) with the wait behind the repository's earlier send and the time of this one's own. */
  private sendTimed(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, t?: Pick<SettleTimings, "queueMs" | "sendMs">): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const source = this.db.getWorkspaceBacklogSource(ws.id);
    // a backlog kept here only, or one whose GitHub sync is off: applied at once, nothing goes out — on
    // sb-rescue's candidate too (it sends nothing). An edit of a GitHub record of the latter waits (applyLocalOperations)
    if (source && !syncsGithub(source)) {
      try {
        applyLocalOperations(this.db, source, this.clock());
        this.failures.delete(ws.id);
      } catch (e) {
        this.failures.set(ws.id, { message: `保存できませんでした: ${String((e as Error)?.message ?? e).slice(0, 200)}` });
      }
      return Promise.resolve();
    }
    if (!source || !this.sends) return Promise.resolve();
    if (this.workbench) {
      // put where the instance takes it from; `pending` stays (the copy that shows it sent ends it). Not reached = tried again in a minute
      return this.workbench.push(ws, source).then(
        () => undefined,
        (e: unknown) => {
          this.failures.set(ws.id, { message: `上り箱に置けません: ${String((e as Error)?.message ?? e).slice(0, 200)}` });
          this.later(ws, source, this.clock() + 60_000);
        },
      );
    }
    const key = repoName(source);
    const queued = performance.now();
    const run = (this.sending.get(key) ?? Promise.resolve())
      .then(async () => {
        const began = performance.now();
        if (t) t.queueMs = began - queued;
        try {
          await withTrigger("send", () => this.sendNow(ws, source));
        } finally {
          if (t) t.sendMs = performance.now() - began;
        }
      })
      .catch(() => undefined);
    this.sending.set(key, run);
    void run.finally(() => this.sending.get(key) === run && this.sending.delete(key));
    return run;
  }

  private async sendNow(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, source: BacklogSource): Promise<void> {
    // one queued behind another send while the workspace's GitHub sync was turned off sends nothing
    if (!syncsGithub(this.db.getWorkspaceBacklogSource(ws.id))) return;
    const now = this.clock();
    // the wait is the host's: GitHub's does not hold a GitLab project's sends
    const until = this.gate.waiting(source.host)?.until;
    if (until) return this.later(ws, source, until);
    // what was written is imported back, whatever came of the rest of the run (a conflict, a limit) — after a wait
    // is recorded, so the import waits with it
    let wrote = false;
    const held = new Set(this.db.listPendingBacklogOperations(source).flatMap((o) => (o.status === "conflict" ? [o.id] : [])));
    try {
      // each write at once, not at the end of the run: an import that read before it must not judge the edits after
      // it on the older value
      await sendGithubOperations(this.gh, this.db, ws.path, source, this.clock, () => {
        wrote = true;
        this.written(ws);
      }, () => syncsGithub(this.db.getWorkspaceBacklogSource(ws.id)), (op) => enablingWaits(this.db.getWorkspaceBacklogSource(ws.id), op), this.glab, (issue) => this.touched.set(ws.id, (this.touched.get(ws.id) ?? new Set()).add(issue)), this.artifactsDir);
    } catch (e) {
      if (!(e instanceof Limit)) throw e;
      // turned off meanwhile: nothing more goes, nothing waits for a time
      if (e.kind === "off") return;
      // a login refused waits for the next send (an edit, an import), and says why where the backlog shows errors (an
      // import would only fail the same way); a limit is the host's, as the imports' are
      if (e.kind === "auth") return void this.failures.set(ws.id, { message: e.message, kind: source.service === "github" ? "gh-login" : undefined });
      const until = this.waitAfter(source.host, e.response) || e.until;
      this.db.setBacklogRetryAt(source, until);
      if (wrote) this.wrote(ws);
      return this.later(ws, source, until);
    }
    // turning the sync on: once every Issue made here has GitHub's number, its bodies, parents and comments are
    // sent next; once they are, GitHub's Project items replace the ones kept here (a create resumed after an outage
    // wrote no post, so nothing else reads them)
    const step = this.db.getWorkspaceBacklogSource(ws.id)?.enabling ? advanceEnabling(this.db, ws.id, this.clock()) : null;
    if (step === "queued") void this.send(ws);
    if (step === "ended") this.request(ws);
    const pending = this.db.listPendingBacklogOperations(source);
    if (wrote) this.wrote(ws);
    // held at the check before the write: nothing written, but GitHub's value it read is not stored — an import
    // reads it, so the choice on the conflict is offered with GitHub's value, not the older copy
    else if (pending.some((o) => o.status === "conflict" && !held.has(o.id))) this.request(ws);
    // only a time still to come when this run began: one past it was looked at in the run (sent, or held behind another
    // operation of its Issue — a comment whose send window ran out there would set a timer for now over and over; it
    // goes when what holds it does). One skipped for its time whose time came during the run still gets its timer
    const next = pending.flatMap((o) => (o.status === "pending" && o.retryAt && o.retryAt > now ? [o.retryAt] : []));
    if (next.length) this.later(ws, source, Math.min(...next));
  }

  /** At the daemon's stop: no send or read waits on a timer any more (it would find the database closed). */
  stop(): void {
    // a send or an import under way that ends after this neither sends nor sets a timer (one that did, on a closed database)
    this.stopped = true;
    this.polling = false;
    for (const t of this.timers.values()) clearTimeout(t);
    for (const p of this.polls.values()) clearTimeout(p.timer);
    this.timers.clear();
    this.polls.clear();
  }

  /** The wait before the next read of each workspace (POLL_MIN_MS … POLL_MAX_MS); none yet = the shortest. */
  private every = new Map<string, number>();
  private polling = false;
  /** The next read of each workspace by itself: when, and its timer (which does not keep the daemon up). */
  private polls = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();

  private longer(id: string): number {
    return Math.min(POLL_MAX_MS, 2 * (this.every.get(id) ?? POLL_MIN_MS));
  }

  /**
   * From now on, every workspace asked for is read again by itself: after its wait (`every`; POLL_MAX_MS for one
   * never imported), and not before the host's or the repository's wait is over. Each import (or refusal during a wait) sets
   * the next time. Per workspace: two checkouts of one repository are read each on their own and wait each their own time;
   * the question whether the repository changed is asked once for both (`detect`).
   */
  startPolling(): void {
    this.polling = true;
  }

  /** When a notice last started an import, per workspace; and every one that did within the last HINT_WINDOW_MS. */
  private hinted = new Map<string, number>();
  private hints: number[] = [];
  /** The notice window per workspace (`hintWindow`). */
  private hintEvery = new Map<string, number>();
  /** A notice folded into a later read, per workspace: its time, until an import begins after it. */
  private noticed = new Map<string, number>();
  /** Whether every notice folded in `noticed` came right after the daemon's own write (an echo). */
  private noticeEcho = new Map<string, boolean>();
  /** When the daemon last wrote, per workspace and per repository (ms). */
  private writtenAt = new Map<string, number>();

  /**
   * A notice that the workspace's repository changed on GitHub (a Webhook): asks for an import — never with
   * anything the notice said. One per workspace per window (`hintWindow`) and HINT_BUDGET a minute in all start an
   * import at once; the rest are folded into a read no later than the window's end (the poll), and so is one that
   * comes while an import of the workspace runs (that import may have read before the change) or during a wait.
   * Returns whether it started one.
   */
  hint(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">): boolean {
    // a daemon that does not read by itself (sb-rescue's candidate) takes no notice
    if (!this.polling) return false;
    const now = this.clock();
    const echo = this.wroteRecently(ws, now);
    this.hints = this.hints.filter((t) => t > now - HINT_WINDOW_MS);
    const last = this.hinted.get(ws.id);
    // during a wait the notice asks nothing and spends no budget: it is read at the wait's end
    if ((last !== undefined && now - last < this.hintWindow(ws.id)) || this.hints.length >= HINT_BUDGET || this.running.has(ws.id) || this.waitUntil(ws) > now) {
      this.noticeEcho.set(ws.id, (this.noticed.has(ws.id) ? (this.noticeEcho.get(ws.id) ?? true) : true) && echo);
      this.noticed.set(ws.id, now);
      if ((this.nextPoll(ws.id) ?? Infinity) > now + this.hintWindow(ws.id)) this.pollLater(ws);
      return false;
    }
    this.hinted.set(ws.id, now);
    this.hints.push(now);
    withTrigger("notice", () => this.sync(ws, { echo })).catch(() => undefined);
    return true;
  }

  /**
   * How often notices may start an import of the workspace: a minute while the imports that read notices find changes,
   * twice as long each time one finds nothing new (up to POLL_MAX_MS) — notices that bring nothing (forged, repeated)
   * cannot keep GitHub read every minute. The echo of the daemon's own write (within a minute of it) does not widen it.
   */
  hintWindow(id: string): number {
    return this.hintEvery.get(id) ?? HINT_WINDOW_MS;
  }

  /**
   * The time (ms) a failed answer puts the host's calls off until. The gate's runner records a failure it saw itself; an
   * answer it saw succeed (GraphQL's 200 with a limit in its errors) is recorded here. Null = no wait.
   */
  private waitAfter(host: string, response: GithubResponse | undefined): number | null {
    if (!response) return null;
    return (this.gate.waiting(host) ?? (this.gate.failed(response, host), this.gate.waiting(host)))?.until ?? null;
  }

  /** The end of the host's wait for the workspace's repository (ms); 0 = none. */
  waitUntil(ws: Pick<BacklogWorkspace, "id">): number {
    return this.gate.waiting(this.db.getWorkspaceBacklogSource(ws.id)?.host ?? githubHost())?.until ?? 0;
  }

  /** The end of the foreground's share being held for the workspace's host (ms; background reads only); 0 = not held. */
  private holdUntil(ws: Pick<BacklogWorkspace, "id">): number {
    return (this.db.getWorkspaceBacklogSource(ws.id)?.host ?? githubHost()) === githubHost() ? (this.gate.backgroundHold() ?? 0) : 0;
  }

  /** When the workspace is read again by itself (ms); null = not planned. */
  nextPoll(id: string): number | null {
    return this.polls.get(id)?.at ?? null;
  }

  /** A notice folded meanwhile brings it to that notice's minute at the latest; a limit's time still comes first. */
  private pollLater(ws: Pick<BacklogWorkspace, "id">): void {
    if (!this.polling) return;
    const source = this.db.getWorkspaceBacklogSource(ws.id);
    // a backlog kept here only, or one whose GitHub sync is off, has nothing to read again
    if (!syncsGithub(source)) return;
    const now = this.clock();
    // a folded notice is not held back by the foreground's share: only by a wait
    const wait = Math.max(this.waitUntil(ws), this.noticed.has(ws.id) ? 0 : this.holdUntil(ws));
    // one never imported may be no GitHub checkout (the meta workspace), or its first import failed for a while: tried
    // again at the longest wait only
    const by = (this.noticed.get(ws.id) ?? Infinity) + this.hintWindow(ws.id);
    const at = Math.max(wait, Math.min(by, now + (source ? (this.every.get(ws.id) ?? POLL_MIN_MS) : POLL_MAX_MS)));
    clearTimeout(this.polls.get(ws.id)?.timer);
    const timer = setTimeout(() => {
      this.polls.delete(ws.id);
      // a workspace removed meanwhile, or whose checkout is gone, is not read again
      const cur = this.db.getWorkspace(ws.id);
      if (cur && existsSync(cur.path)) withTrigger("poll", () => void this.sync(cur, undefined, { poll: true, background: true }).catch(() => undefined));
    }, at - now);
    timer.unref?.();
    this.polls.set(ws.id, { at, timer });
  }

  /** Sends again at `at` (ms); one timer per repository, which does not keep the daemon up. */
  private later(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, source: BacklogSource, at: number): void {
    if (this.stopped) return;
    const key = repoName(source);
    clearTimeout(this.timers.get(key));
    const t = setTimeout(() => (this.timers.delete(key), this.send(ws)), Math.max(0, at - this.clock()));
    t.unref?.();
    this.timers.set(key, t);
  }

  /**
   * Brings the workspace up to date before a start decides on it: what is kept here is sent (never rejects), then
   * the repository is imported. Resolves once the import is stored; rejects with BacklogError during a limit or an
   * outage, or when GitHub cannot be read — a start then goes on with the stored data.
   */
  async settle(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">): Promise<SettleTimings> {
    return withTrigger("start", () => this.settleAs(ws));
  }

  private async settleAs(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">): Promise<SettleTimings> {
    const timings: SettleTimings = { queueMs: 0, sendMs: 0, importMs: 0 };
    await this.sendTimed(ws, timings);
    const began = performance.now();
    try {
      await this.sync(ws);
    } finally {
      timings.importMs = performance.now() - began;
    }
    return timings;
  }

  /** Asks for an import without waiting for it; its failure is kept for `read`. */
  request(ws: Pick<BacklogWorkspace, "id" | "path" | "projectVar">, readBack = false): void {
    this.sync(ws, undefined, { readBack }).catch(() => undefined);
  }

  /** Why the workspace's last import failed (or is held back); null = it did not. Cheap: reads no records. */
  importError(ws: Pick<BacklogWorkspace, "id">): string | null {
    const f = this.failures.get(ws.id);
    return f && !(f.until !== undefined && f.until <= this.clock()) ? f.message : null;
  }

  /** Whether an import is under way (one queued after a write too) and why the last failed; reads no records. */
  state(ws: Pick<BacklogWorkspace, "id">): Pick<StoredBacklog, "syncing" | "error" | "errorKind"> {
    const f = this.failures.get(ws.id);
    const failed = f && !(f.until !== undefined && f.until <= this.clock()) ? f : null;
    return { syncing: this.running.has(ws.id) || this.next.has(ws.id), error: failed?.message ?? null, errorKind: failed ? (failed.kind ?? "other") : null };
  }

  /** The stored backlog of the workspace and its sync state; never asks GitHub. `opts` goes to readStoredBacklog. */
  read(ws: Pick<BacklogWorkspace, "id" | "name" | "path">, opts: Parameters<typeof readStoredBacklog>[2] = {}): StoredBacklog {
    const state = this.state(ws);
    return { ...readStoredBacklog(this.db, ws, { ...opts, importFailed: state.error !== null, now: this.clock() }), ...state };
  }
}
