/**
 * A backlog kept in Switchboard only: its edits are not sent anywhere — each operation an edit queued
 * is applied to the stored records at once, as if the service had answered it. The edit functions in backlog-edit.ts are the
 * same for every workspace; only where their operations go differs (BacklogSync.send).
 */
import type { BacklogCommentData, BacklogIssueData, BacklogObjectKind, BacklogProjectField, BacklogProjectItemData, BacklogSource, Workspace } from "@switchboard/protocol";
import { applyBacklogField, type BacklogOperation, type BacklogSnapshotEntry, type Db } from "./db.ts";
import { BacklogEditError, type BacklogCreatePayload } from "./backlog-edit.ts";
import { BacklogPullRequestData } from "@switchboard/protocol";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { landedTip } from "./landing.ts";
import { CONFIG_FILE, STORY_POINTS, configFileOf, defaultConfig, loadConfig, type OpsConfig } from "../../../ops-kit/src/config.ts";
import { STATUS_OPTIONS } from "../../../ops-kit/src/bootstrap.ts";
import { fieldChoice, fieldChoices, UsageError } from "../../../ops-kit/src/set.ts";
import { forgeOf, LOCAL_SERVICE, originOf } from "../../../ops-kit/src/forge.ts";

/**
 * Applies the workspace's queued operations, oldest first, in one transaction (a failure applies none): a `create` gets
 * the next number of the workspace (its highest + 1) and the record id `sb:<id>` (`local:` stays the mark of one not
 * made yet), with its Project item and its place in the parent's sub-issues; a `set` is written on the record (a parent
 * change moves it between the parents' sub-issues); a `comment` gets `sb:<seq, 12 digits>` — the order the parallel
 * guard decides who came first by. The Issue's `updatedAt` is now. The workspace then reads as synced now. Returns how
 * many were applied; what waits (appliesHere) stays as it is.
 */
export function applyLocalOperations(db: Db, source: BacklogSource, now = Date.now()): number {
  const at = new Date(now).toISOString();
  return db.sqlite.transaction(() => {
    const ops = db.listPendingBacklogOperations(source);
    const record = (kind: BacklogObjectKind, externalId: string) => db.getBacklogRecord({ ...source, objectKind: kind, externalId });
    const valueOf = <T>(kind: BacklogObjectKind, externalId: string) => {
      const r = record(kind, externalId);
      return (r?.remote ?? r?.local ?? null) as T | null;
    };
    // a record no operation targets (a parent, a Project item a create makes) is written as an import would
    const store = (kind: BacklogObjectKind, externalId: string, remote: unknown) =>
      db.putBacklogSnapshot(source, { records: [{ objectKind: kind, externalId, remote, fetchState: "fetched" } as BacklogSnapshotEntry], cursor: null, syncedAt: now });
    const issues = () => db.listBacklogRecords(source, "issue").flatMap((r) => {
      const v = (r.remote ?? r.local) as BacklogIssueData | null;
      return v ? [{ id: r.externalId, value: v }] : [];
    });
    const byNumber = (n: number) => issues().find((i) => i.value.number === n);
    const moveSub = (n: number, from: number | null, to: number | null) => {
      const old = from === null ? undefined : byNumber(from);
      if (old) store("issue", old.id, { ...old.value, subIssues: old.value.subIssues.filter((x) => x !== n) });
      const next = to === null ? undefined : byNumber(to);
      if (next && !next.value.subIssues.includes(n)) store("issue", next.id, { ...next.value, subIssues: [...next.value.subIssues, n] });
    };
    // GitHub numbers Issues and pull requests alike: a number one of the PRs it had is not given
    const pulls = () => db.listBacklogRecords(source, "pull-request").flatMap((r) => ((r.remote as BacklogPullRequestData | null)?.number ? [(r.remote as BacklogPullRequestData).number] : []));
    let applied = 0;
    for (const listed of ops) {
      // an earlier create renamed what later ones name (Db.setBacklogOperationResult)
      const op = db.getBacklogOperation(listed.id)!;
      if (!appliesHere(op)) continue;
      applied++;
      if (op.kind === "create") {
        const p = op.payload as BacklogCreatePayload;
        const number = Math.max(0, ...issues().map((i) => i.value.number), ...pulls()) + 1;
        // the API refuses a parent that is not there (checkLocalParent); one gone meanwhile is not kept
        const parent = p.parent !== null && byNumber(p.parent) ? p.parent : null;
        const id = `sb:${op.id}`;
        const value: BacklogIssueData = { number, title: p.title, url: "", state: p.state, stateReason: null, body: p.body, labels: p.labels, milestone: p.milestone, parent, subIssues: [], createdAt: at, updatedAt: at, closedAt: p.state === "CLOSED" ? at : null, ...(p.change ? { change: { ...p.change, pr: p.change.pr ?? null, mergeCommit: null, mergedAt: null, reviewedHead: null, reportedAt: null } } : {}) };
        db.setBacklogOperationResult(op.id, { status: "done", remoteId: id, record: { externalId: id, remote: value } }, now);
        if (p.project) store("project-item", `sb:item:${op.id}`, { issue: number, owner: p.project.owner, project: p.project.number, fields: p.project.fields } satisfies BacklogProjectItemData);
        if (parent !== null) moveSub(number, null, parent);
        continue;
      }
      const id = op.target.startsWith("local:") ? (op.kind === "comment" ? `sb:${String(op.seq).padStart(12, "0")}` : `sb:${op.target.slice("local:".length)}`) : op.target;
      if (op.kind === "comment") db.setBacklogOperationResult(op.id, { status: "done", remoteId: id, record: { externalId: id, remote: valueOf<BacklogCommentData>("comment", op.target) } }, now);
      else {
        const cur = valueOf<Record<string, unknown>>(op.targetKind, op.target);
        // out of the Project: the item is no longer shown
        let next = op.field === "member" && op.payload === false ? null : cur && applyBacklogField(op.targetKind, cur, op.field!, op.payload);
        if (op.targetKind === "issue" && next) {
          const issue = next as BacklogIssueData;
          // its reason: applyBacklogField
          if (op.field === "state") next = { ...issue, closedAt: issue.state === "CLOSED" ? at : null };
          if (op.field === "parent") {
            // the relationship stays whole: a parent not there is dropped with its reason (as a send would be refused;
            // the API refuses it first, checkLocalParent), and the old one keeps it. Done, so it is not shown or tried again
            if (issue.parent !== null && (issue.parent === issue.number || !byNumber(issue.parent))) {
              db.setBacklogOperationResult(op.id, { status: "done", error: `#${issue.parent} は親にできないので確定しませんでした` }, now);
              continue;
            }
            moveSub(issue.number, (cur as unknown as BacklogIssueData).parent, issue.parent);
          }
        }
        db.setBacklogOperationResult(op.id, { status: "done", record: { externalId: id, remote: next } }, now);
      }
      // the Issue changed now: a stage that ran before it is not "unchanged" any more
      const issue = record("issue", db.getBacklogOperation(op.id)!.issue);
      if (issue?.remote) store("issue", issue.externalId, { ...(issue.remote as BacklogIssueData), updatedAt: at });
    }
    db.putBacklogSnapshot(source, { records: [], cursor: null, syncedAt: now });
    return applied;
  })();
}

/**
 * What is decided here at once: a create, a comment, an edit of an Issue made here (`sb:` / `local:`). An edit of an Issue
 * GitHub has — in a workspace whose GitHub sync is off — waits for the sync to be on, and is sent then with the
 * check of what it was made on; so does an operation sent or lost on the way (`sending` / `unknown`, …).
 */
const appliesHere = (op: BacklogOperation) =>
  // a report for the Issue on GitHub is nothing to decide here: it waits for the sync to be on
  op.kind !== "artifact" &&
  op.status === "pending" && !op.remoteId && (op.kind !== "set" || op.issue.startsWith("sb:") || op.issue.startsWith("local:")) &&
  // a create of turning the sync on (backlog-enable.ts) makes an Issue made here on GitHub: it waits for GitHub
  !(op.kind === "create" && "former" in (op.payload as object));

/** The parent an edit of a backlog kept here names must be one of its Issues, not the Issue itself: 422 otherwise, before anything is stored. */
export function checkLocalParent(db: Db, source: BacklogSource, parent: number | null | undefined, self?: number): void {
  if (parent === undefined || parent === null) return;
  const there = db.listBacklogRecords(source, "issue").some((r) => ((r.remote ?? r.local) as BacklogIssueData | null)?.number === parent);
  if (!there || parent === self) throw new BacklogEditError(`#${parent} は親にできません（${there ? "自分自身です" : "この workspace にありません"}）`, 422);
}

/** `fieldChoice` (the kit's, the one `ops-kit backlog set` uses) with its refusal as a 422. */
function choiceOf(cfg: OpsConfig, name: string, value: string | number | null): string | number | null {
  try {
    return fieldChoice(cfg, name, value);
  } catch (e) {
    if (e instanceof UsageError) throw new BacklogEditError(e.message, 422);
    throw e;
  }
}

/**
 * The settings the checkout `dir` is run with and what to call them in a message: one rule for every reader (the kit's
 * `configFileOf`) — the repository's own `ops.config.json` when it has one, else `saved` (the workspace's settings kept on
 * Switchboard's side), else the kit's template. A file as a whole: the two are never mixed key by key. Throws when the file cannot be read.
 */
function settingsOf(dir: string, saved: string): { cfg: OpsConfig; source: string } {
  const file = configFileOf(dir, saved);
  if (file === null) return { cfg: defaultConfig(), source: "既定の選択肢: ops-kit/template/ops.config.json" };
  return { cfg: loadConfig(file), source: file === join(dir, CONFIG_FILE) ? CONFIG_FILE : "Switchboard の側の設定（設定の Workspace の行）" };
}

/**
 * The fields of an edit of a backlog kept on GitHub, corrected to the choices of the workspace's `ops.config.json` (or
 * the kit's template) before anything is stored: the case of a choice is fixed, a value that is none is 422. A field
 * without choices (TEXT, DATE, …) and null (a value taken off) pass; the Project is not read. Throws BacklogEditError.
 * `saved`: the workspace's settings kept on Switchboard's side ("" = none), read when `dir` has no `ops.config.json` (`settingsOf`).
 */
export function checkFieldChoices(dir: string, fields: Record<string, string | number | null> | null | undefined, saved = ""): Record<string, string | number | null> | undefined {
  if (!fields || Object.keys(fields).length === 0) return fields ?? undefined;
  let cfg: OpsConfig;
  try {
    cfg = settingsOf(dir, saved).cfg;
  } catch {
    throw new BacklogEditError(`${CONFIG_FILE} を読めないので Project のフィールドの選択肢を確かめられません`, 422);
  }
  return Object.fromEntries(Object.entries(fields).map(([name, v]) => [name, choiceOf(cfg, name, v)]));
}

/**
 * The Project fields and the Milestone of an edit of a backlog kept here, checked against the workspace's
 * `ops.config.json` before anything is stored — there is no GitHub Project to resolve them when sent: Status takes the
 * kit's STATUS_OPTIONS, Priority / Phase / the `fields.kernel` marks the config's `fields`, Story Points one of the kit's STORY_POINTS (a
 * number; a numeric text, as `ops-kit backlog create --field` sends it, is read as one), the Milestone `milestone.pattern`.
 * null (a value taken off) passes. Without a config the kit's template (`defaultConfig`) gives the choices; with
 * one that cannot be read, any field or Milestone is refused. Throws BacklogEditError 422; returns the fields to store.
 */
export function checkLocalFields(dir: string, input: { fields?: Record<string, string | number | null> | null; milestone?: string | null }, saved = ""): Record<string, string | number | null> | undefined {
  const fields = input.fields ?? undefined;
  const named = Object.keys(fields ?? {}).length > 0 || (input.milestone !== undefined && input.milestone !== null);
  if (!named) return fields;
  let cfg: OpsConfig;
  let source: string;
  try {
    ({ cfg, source } = settingsOf(dir, saved));
  } catch {
    throw new BacklogEditError(`${CONFIG_FILE} を読めないので Project のフィールドと Milestone は付けられません`, 422);
  }
  const choices = fieldChoices(cfg);
  const out: Record<string, string | number | null> = {};
  for (const [name, raw] of Object.entries(fields ?? {})) {
    // own names only: `toString` / `constructor` are no fields either
    if (!Object.hasOwn(choices, name) || !choices[name]) throw new BacklogEditError(`${name} というフィールドはありません（${Object.keys(choices).filter((k) => choices[k]).join(" / ")}。${source}）`, 422);
    out[name] = choiceOf(cfg, name, raw);
  }
  const m = input.milestone;
  if (m !== undefined && m !== null && !(cfg.milestone && new RegExp(cfg.milestone.pattern).test(m)))
    throw new BacklogEditError(`Milestone は ${m} にできません（${cfg.milestone ? `${cfg.milestone.pattern} に合うもの` : "milestone.pattern がありません"}。${source}）`, 422);
  return fields ? out : fields;
}

/**
 * The fields a backlog kept here can set, as the Project's definitions are for one on GitHub: the choices of
 * `checkLocalFields` (a single select each; Story Points a number). A `ops.config.json` that cannot be read gives none.
 */
export function localProjectFields(dir: string, saved = ""): BacklogProjectField[] {
  let cfg: OpsConfig;
  try {
    cfg = settingsOf(dir, saved).cfg;
  } catch {
    return [];
  }
  const select = (name: string, options: readonly (string | number)[] | undefined): BacklogProjectField[] => (options ? [{ name, dataType: "SINGLE_SELECT", options: options.map(String) }] : []);
  return [
    ...select("Status", STATUS_OPTIONS), ...select("Priority", cfg.fields.priority), ...select("Phase", cfg.fields.phase),
    ...Object.entries(cfg.fields.kernel ?? {}).flatMap(([name, options]) => select(name, options)),
    { name: "Story Points", dataType: "NUMBER", options: [] },
  ];
}

/** A branch's tip in a checkout: 40 hex, or null when there is no such branch (or no git there). Read, never kept. */
export function branchTip(dir: string, branch: string): string | null {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`], { encoding: "utf8" });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * Checks a new local change before anything is stored: `source` is where the workspace's changes are kept
 * (`changeSourceOf`: never a service's records, 422), both branches there in the workspace's checkout (422), no other open
 * change of the same branch (409; its number is in the error's `open`). Throws BacklogEditError.
 */
export function checkLocalChange(db: Db, source: BacklogSource, dir: string, change: { head: string; base: string }): void {
  if (source.service !== "switchboard") throw new BacklogEditError("変更は連携の無い保存元にだけ作れます", 422);
  for (const b of [change.head, change.base]) if (!branchTip(dir, b)) throw new BacklogEditError(`枝 ${b} がありません`, 422);
  if (change.head === change.base) throw new BacklogEditError("head と base が同じ枝です", 422);
  const open = db.listBacklogRecords(source, "issue").map((r) => (r.remote ?? r.local) as BacklogIssueData | null).find((v) => v?.state === "OPEN" && v.change?.head === change.head);
  if (open) throw new BacklogEditError(`枝 ${change.head} の開いた変更 #${open.number} があります`, 409);
}

/**
 * Whether a checkout's changes are kept here: the kit's `forgeOf` names the app (no remote and no `forge`, or a
 * `forge` naming it). A `forge` that cannot be read is not (its stage Task then says so where it reads it).
 */
export function localForgeOf(dir: string, saved = ""): boolean {
  try {
    return forgeOf(dir, saved) === LOCAL_SERVICE;
  } catch {
    return false;
  }
}

/**
 * Where a workspace's changes are kept, for the stage prompts (`buildStartPrompt`'s `localForge` and `push`). `push` = the
 * setting is on and the checkout has an origin: the change's branch goes to the origin, the app keeps the change's record.
 * `local` = the changes are kept in the app (the setting, or no remote with the backlog kept here). It is never the
 * prompt's `local` (the Issues are in the app): that one stays `ws.backlog === "switchboard"`.
 */
export function changesInApp(ws: Pick<Workspace, "id" | "path" | "localChanges" | "backlog">, saved = ""): { local: boolean; push: boolean } {
  const push = ws.localChanges && originOf(ws.path) !== null;
  return { local: push || (ws.backlog === "switchboard" && localForgeOf(ws.path, saved)), push };
}

/**
 * What the 「変更」 section says of a workspace that keeps its changes in the app (`localChanges`, with an origin): the commits its
 * local main has and origin's main does not. origin's main is the value this machine last knew (`refs/remotes/origin/main`: a push
 * and a fetch move it; nothing asks origin on a read). `diverged`: origin's main is not an ancestor of the local main, so a send
 * is refused. origin null = origin's main is not known here, and every local commit counts. Null = the setting is off, no origin, or no main.
 */
export function unsentOf(ws: Pick<Workspace, "path" | "localChanges">): { base: "main"; commits: number; local: string; origin: string | null; diverged: boolean } | null {
  if (!ws.localChanges || originOf(ws.path) === null) return null;
  const local = landedTip(ws.path, "main")?.sha ?? null;
  if (!local) return null;
  const origin = spawnSync("git", ["-C", ws.path, "rev-parse", "--verify", "-q", "refs/remotes/origin/main^{commit}"], { encoding: "utf8" });
  const originSha = origin.status === 0 && /^[0-9a-f]{40}$/.test(origin.stdout.trim()) ? origin.stdout.trim() : null;
  if (!originSha) return { base: "main", commits: countOf(ws.path, ["rev-list", "--count", local]), local, origin: null, diverged: false };
  const diverged = spawnSync("git", ["-C", ws.path, "merge-base", "--is-ancestor", originSha, local]).status !== 0;
  return { base: "main", commits: countOf(ws.path, ["rev-list", "--count", `${originSha}..${local}`]), local, origin: originSha, diverged };
}

const countOf = (dir: string, args: string[]): number => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return r.status === 0 ? Number(r.stdout.trim()) || 0 : 0;
};

/** The numbers of a backlog's open local changes (`change` set, OPEN) among its stored Issues. */
export function openChangeNumbers(db: Db, source: BacklogSource): number[] {
  return db.listBacklogRecords(source, "issue").map((r) => (r.remote ?? r.local) as BacklogIssueData | null).flatMap((v) => (v?.state === "OPEN" && v.change ? [v.number] : []));
}

/**
 * The numbers of a backlog's merged local changes that are not reported yet (`reportedAt` empty) and are still on the
 * checkout's base (`landedTip`): merges made while GitHub could not be used, whose Tasks close only once GitHub's main has
 * them. A merge whose landing was dropped (`forge-resync.ts --drop-landing`) is not on the base and never will be reported.
 */
export function unreportedChangeNumbers(db: Db, source: BacklogSource, dir: string): number[] {
  return db.listBacklogRecords(source, "issue").map((r) => (r.remote ?? r.local) as BacklogIssueData | null).flatMap((v) => {
    if (!v?.change?.mergeCommit || v.change.reportedAt) return [];
    const tip = landedTip(dir, v.change.base)?.sha;
    return tip && spawnSync("git", ["-C", dir, "merge-base", "--is-ancestor", v.change.mergeCommit, tip]).status === 0 ? [v.number] : [];
  });
}

/** The numbers of a backlog's open PRs, read from its fetched pull-request records. */
export function openPullNumbers(db: Db, source: BacklogSource): number[] {
  return db.listBacklogRecords(source, "pull-request").flatMap((r) => {
    const v = r.fetchState === "fetched" && r.remote ? BacklogPullRequestData.safeParse(r.remote) : null;
    return v?.success && v.data.state === "OPEN" ? [v.data.number] : [];
  });
}
