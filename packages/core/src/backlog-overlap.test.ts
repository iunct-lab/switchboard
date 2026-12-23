import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogIssueData, BacklogSource } from "@switchboard/protocol";
import { ownerPbiOf } from "./backlog-overlap.ts";
import { commentStoredIssue } from "./backlog-edit.ts";
import { readStoredBacklog, readStoredRecords } from "./backlog-stored.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { chainFactsOf } from "./wait-chain.ts";
import { ownerOf } from "./wait-owner.ts";
import { readOthers, storedMaterial } from "../../../scripts/parallel-guard.ts";

const issue = (number: number, parent: number | null): BacklogIssueData => ({ number, title: `Task ${number}`, url: "", state: "OPEN", stateReason: null, body: "", labels: ["type:task"], milestone: null, parent, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", closedAt: null });
const pull = (number: number, closes: number[]) => ({ number, isDraft: false, labels: [], closes, updatedAt: "2026-10-01T00:00:00Z", files: ["src/a.ts"], state: "OPEN" });

test("a hit names the PBI that owns it", () => {
  const issues = new Map([issue(21, 2), issue(22, null), issue(31, 3)].map((i) => [i.number, i]));
  // 22 has no parent and 40 is not stored: the first closed Issue that gives a parent decides
  const pulls = [pull(90, [22, 40, 31, 21]), pull(91, []), pull(92, [22])];
  expect(ownerPbiOf("PR #90", pulls, issues)).toBe(3);
  expect(ownerPbiOf("Task #21", pulls, issues)).toBe(2);
  expect(ownerPbiOf("PR #91", pulls, issues)).toBeNull();
  expect(ownerPbiOf("PR #92", pulls, issues)).toBeNull();
  expect(ownerPbiOf("Task #22", pulls, issues)).toBeNull();
  expect(ownerPbiOf("PR #99", pulls, issues)).toBeNull();
});

test("a PR's owner is one PBI in every reading: the overlap's hit, the wait, the owning Task and the Task's way of waits", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-owner."));
  const db = new Db(join(dir, "switchboard.db"));
  try {
    const source: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
    const ws = db.upsertWorkspace({ name: "app", path: join(dir, "app"), kind: "repo" });
    const at = new Date().toISOString();
    const entry = (n: number, labels: string[], over: Partial<BacklogIssueData> = {}): BacklogSnapshotEntry => ({ objectKind: "issue", externalId: `I_${n}`, fetchState: "fetched", remote: { ...issue(n, null), labels, createdAt: at, updatedAt: at, ...over } });
    const pr = (n: number, closes: number[], headRefName: string): BacklogSnapshotEntry => ({ objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched", remote: { number: n, state: "OPEN", isDraft: false, labels: [], closes, mergeCommit: null, updatedAt: at, files: ["src/a.ts"], closedAt: null, mergedAt: null, head: null, headRefName, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null } });
    db.putBacklogSnapshot(source, { records: [
      entry(2, ["type:pbi"]), entry(4, ["type:pbi"]), entry(5, ["type:pbi"], { subIssues: [50] }), entry(50, ["type:task"], { parent: 5 }),
      entry(3, ["type:pbi"], { subIssues: [30] }), entry(30, ["type:task"], { parent: 3, body: "触る場所: `src/a.ts`" }),
      { objectKind: "project-item", externalId: "PVTI_3", remote: { issue: 3, owner: "acme", project: 1, fields: { Status: "Ready" } }, fetchState: "fetched" },
      { objectKind: "comment", externalId: "C_1", remote: { issue: 3, body: "<!-- pbi-complete:release waits=70,71,72 -->\n/pbi-complete 終了: 後回し", createdAt: at }, fetchState: "fetched" },
      // a bundle's branch names its PBI, a PR closes a PBI itself, and one closes a Task
      pr(70, [], "sb/bundle-2-x"), pr(71, [4], "x"), pr(72, [50], "sb/50-x"),
    ], cursor: null, syncedAt: Date.now() });
    db.setWorkspaceBacklogSource(ws.id, source);
    const expected = { 70: 2, 71: 4, 72: 5 };
    const row = readStoredBacklog(db, ws).items.find((i) => i.number === 3)!;
    expect(Object.fromEntries(row.overlap!.hits.map((h) => [h.ref.slice(4), h.pbi]))).toEqual(expected);
    expect(Object.fromEntries(row.waits.map((w) => [w.number, w.pbi?.number]))).toEqual(expected);
    const facts = chainFactsOf(db);
    for (const [n, pbi] of Object.entries(expected)) {
      expect(ownerOf(db, ws.id, `pr#${n}`)?.pbi.number).toBe(pbi);
      expect(facts.ownerOf(ws.id, "pr", Number(n), "tk_x")?.pbi).toBe(pbi);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("reply: a PBI waiting for the person's reply holds nothing for the other PBIs", () => {
  const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
  // the stage Task's status and outcome: needs = ended asking the person; running = still at work; waits = waits for a job the Task asked for
  const STAGES = { needs: ["done", "needs_action"], running: ["running", "unknown"], waits: ["done", "waits"] } as const;
  const at = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
  const dirs: string[] = [];
  let db: Db;
  afterEach(() => {
    db?.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const issueEntry = (n: number, labels: string[], over: Partial<BacklogIssueData> = {}): BacklogSnapshotEntry => ({ objectKind: "issue", externalId: `I_${n}`, fetchState: "fetched", remote: { number: n, title: `#${n}`, url: `https://github.com/acme/app/issues/${n}`, state: "OPEN", stateReason: null, body: "", labels, milestone: null, parent: null, subIssues: [], createdAt: at(10), updatedAt: at(10), closedAt: null, ...over } });
  const item = (n: number, Status: string): BacklogSnapshotEntry => ({ objectKind: "project-item", externalId: `PVTI_${n}`, remote: { issue: n, owner: "acme", project: 1, fields: { Status } }, fetchState: "fetched" });
  const comment = (n: number, id: string, body: string, createdAt: string): BacklogSnapshotEntry => ({ objectKind: "comment", externalId: id, remote: { issue: n, body, createdAt }, fetchState: "fetched" });
  const pr = (n: number, files: string[], closes: number[]): BacklogSnapshotEntry => ({ objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched", remote: { number: n, state: "OPEN", isDraft: false, labels: [], closes, mergeCommit: null, updatedAt: at(1), files, closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null } });

  /**
   * A fresh store: PBI 2 is In progress with PR 90 open on its Task 20 (src/a.ts) and its Task 21 names src/a.ts; PBI 3 is
   * Ready and its Task 30 names src/a.ts too. `stage`: PBI 2's last stage Task (STAGES), none when null.
   */
  const world = (stage: keyof typeof STAGES | null, extra: BacklogSnapshotEntry[] = []) => {
    db?.close();
    const d = mkdtempSync(join(tmpdir(), "switchboard-reply.")); dirs.push(d);
    db = new Db(join(d, "switchboard.db"));
    const ws = db.upsertWorkspace({ name: "app", path: join(d, "app"), kind: "repo" });
    db.putBacklogSnapshot(SOURCE, { records: [
      issueEntry(2, ["type:pbi"], { subIssues: [20, 21] }), item(2, "In progress"),
      issueEntry(20, ["type:task"], { parent: 2, body: "触る場所: `src/a.ts`" }), item(20, "In progress"),
      issueEntry(21, ["type:task"], { parent: 2, body: "触る場所: `src/a.ts`" }),
      issueEntry(3, ["type:pbi"], { subIssues: [30] }), item(3, "Ready"),
      issueEntry(30, ["type:task"], { parent: 3, body: "触る場所: `src/a.ts`" }),
      pr(90, ["src/a.ts"], [20]),
      ...extra,
    ], cursor: null, syncedAt: Date.now() });
    db.setWorkspaceBacklogSource(ws.id, SOURCE);
    if (stage) {
      const [status, outcome] = STAGES[stage];
      const ended = Date.now() - 3600_000;
      db.insertTask({ id: "t_2", workspaceId: ws.id, title: "t", runner: "claude", cwd: "/work/app", scope: ["/work/app"], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome, reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: 2, action: "complete" }, statusAt: ended, createdAt: ended - 1000, updatedAt: ended });
    }
    return ws;
  };
  /** The overlap hits of PBI 3 (the refs), as the app's own judgement reads them. */
  const hitsOf = (ws: ReturnType<typeof world>, opts: Parameters<typeof readStoredBacklog>[2] = {}) =>
    readStoredBacklog(db, ws, opts).items.find((i) => i.number === 3)!.overlap?.hits.map((h) => h.ref) ?? [];

  test("reply: a PBI whose stage Task ended asking the person holds nothing for the other PBI, in the app and in the guard alike", async () => {
    const ws = world("needs");
    const read = readStoredBacklog(db, ws);
    expect(read.replyWaiting).toEqual([2]);
    expect(hitsOf(ws)).toEqual([]);
    // the guard in the other PBI's Task reads the same stored records and the same replyWaiting: the PR and the Task of PBI 2 are not other work
    const material = storedMaterial({ ...readStoredRecords(db, ws)!, replyWaiting: read.replyWaiting, turns: read.turns, unheld: read.unheld }, 30);
    expect((await readOthers(30, material)).others.map((o) => o.ref)).toEqual([]);
  });

  test("reply: a PBI whose stage Task runs, that asked for a job, or that the daemon works on (active) still holds its PR for the other PBI", () => {
    const running = world("running");
    expect(hitsOf(running)).toEqual(["PR #90"]);
    expect(readStoredBacklog(db, running).replyWaiting).toEqual([]);
    expect(hitsOf(world("waits"))).toEqual(["PR #90"]);
    // a wait the stage Task left (a release that waits for PR 95) counts while it is open, and once it closed too: the queue resumes PBI 2 then
    const waitsFor95 = (state: "OPEN" | "MERGED") => { const e = pr(95, ["other.ts"], []); return [{ ...e, remote: { ...(e.remote as object), state, mergeCommit: state === "MERGED" ? "abc" : null, mergedAt: state === "MERGED" ? at(0.2) : null } } as BacklogSnapshotEntry, comment(2, "c_rel", "<!-- pbi-complete:release waits=95 -->", new Date(Date.now() - 3600_500).toISOString())]; };
    for (const state of ["OPEN", "MERGED"] as const) {
      const waited = world("needs", waitsFor95(state));
      expect(readStoredBacklog(db, waited).replyWaiting).toEqual([]);
      expect(hitsOf(waited)).toEqual(["PR #90"]);
    }
    // a planned resume of the stage Task (a usage limit's) counts too, however its Task ended
    expect(hitsOf(world("needs"), { parked: (n) => n === 2 })).toEqual(["PR #90"]);
    // the daemon works on PBI 2: its open Task 21 is other work too, as the guard in its Task reads it
    expect(hitsOf(world("needs"), { active: (n) => n === 2 })).toEqual(["PR #90", "Task #21"]);
  });

  test("reply: the places of a PBI waiting for a reply are read again once it is answered, with the same since", () => {
    const released = at(3);
    const ws = world("needs", [comment(2, "c_rel", "<!-- pbi-complete:release overlap=90 -->", released)]);
    // while the reply is waited for, its place is not kept
    expect(readStoredBacklog(db, ws).turns).toEqual([]);
    // the answer is the app's own record (a ## 回答 written through the app: a comment imported from GitHub is not an answer), after the stage Task ended
    commentStoredIssue(db, SOURCE, 2, "## 回答\n\nはい", Date.now());
    expect(readStoredBacklog(db, ws).replyWaiting).toEqual([]);
    expect(readStoredBacklog(db, ws).turns).toMatchObject([{ pbi: 2, since: released, task: 21, paths: ["src/a.ts"] }]);
  });

  test("resumes: a Task of PBI 3 that claimed before is not held by PBI 2's open PR once PBI 2 resumes; one with no claim still is", () => {
    // PBI 2 resumed: not at work, not waiting for a reply, its PR 90 is open. PBI 3's Task 30 is In progress and at work
    const active3 = { active: (n: number) => n === 3 };
    const claimed = world(null, [item(30, "In progress"), comment(30, "c_claim", "<!-- parallel-guard:task-claim tok -->\n着手（parallel-guard）", at(1))]);
    expect(readStoredBacklog(db, claimed).replyWaiting).toEqual([]);
    expect(hitsOf(claimed, active3)).toEqual([]);
    // the other side: PBI 2's open Task 21 waits for PBI 3's claimed Task (PR 90 is its own, and is not counted)
    expect(readStoredBacklog(db, claimed, active3).items.find((i) => i.number === 2)!.overlap?.hits.map((h) => h.ref)).toEqual(["Task #30"]);
    // PBI 2's stage Task runs again (its answer came): its Tasks with no claim of their own do not hold the claimed Task either, as the guard in the Task judges
    const both = { active: (n: number) => n === 2 || n === 3 };
    expect(hitsOf(claimed, both)).toEqual([]);
    expect(readStoredBacklog(db, claimed, both).items.find((i) => i.number === 2)!.overlap?.hits.map((h) => h.ref)).toEqual(["Task #30"]);
    // a Task of PBI 2 that claimed too still holds it (the claim order is the guard's to read)
    const twoClaims = world(null, [item(30, "In progress"), comment(30, "c_claim", "<!-- parallel-guard:task-claim tok -->\n着手（parallel-guard）", at(1)), item(21, "In progress"), comment(21, "c_claim21", "<!-- parallel-guard:task-claim tok2 -->\n着手（parallel-guard）", at(2))]);
    expect(hitsOf(twoClaims, both)).toEqual(["Task #21"]);
    // without the claim comment, PBI 3's Task is held by PBI 2's PR as before
    const bare = world(null, [item(30, "In progress")]);
    expect(hitsOf(bare, active3)).toEqual(["PR #90"]);
  });
});
