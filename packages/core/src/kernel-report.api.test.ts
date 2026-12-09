// test-reads: none
import { expect, test } from "bun:test";
import { join } from "node:path";
import { j, base, core, home, useCoreDaemon } from "./api-test-harness.ts";

useCoreDaemon();

const DAY = 86_400_000;

/** A finished Task of the workspace with its provenance (the process candidate it was started with), created at `createdAt`. */
function insertDone(id: string, workspaceId: string, createdAt: number, process: string): void {
  core.db.insertTask({ id, workspaceId, title: id, runner: "claude", cwd: home, scope: [home], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: createdAt, createdAt, updatedAt: createdAt });
  core.db.setTaskProvenance(id, { v: 1, process: { id: process, version: 1 }, processReason: "direct button", bundle: { skills: "s".repeat(64), repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: 1, recordedAt: createdAt });
}

test("GET /api/kernel-report: the window and the workspace filter the strata, a workspace with no GitHub repository reads, and the same key is held for an hour", async () => {
  // two Switchboard-only workspaces (no backlog source): neither has a repository
  const mine = core.db.upsertWorkspace({ name: "local-a", path: join(home, "a"), kind: "repo" });
  const other = core.db.upsertWorkspace({ name: "local-b", path: join(home, "b"), kind: "repo" });
  const at = Date.now() - DAY;
  insertDone("kr-1", mine.id, at, "p1-direct");
  insertDone("kr-2", mine.id, at, "p1-direct");
  insertDone("kr-3", other.id, at, "p0-pipeline");
  const get = (query: string) => fetch(`${base}/api/kernel-report${query}`);

  const first = await get(`?days=7&workspace=${mine.id}`).then(j);
  expect(first).toMatchObject({ days: 7, workspaceId: mine.id, tasks: 2, strata: [{ process: "p1-direct", n: 2 }] });

  // without a workspace the window holds the Tasks of every workspace
  expect(await get("?days=7").then(j)).toMatchObject({ days: 7, workspaceId: null, tasks: 3 });

  // the same key is held: a Task added after the first read is not counted until the hour is over
  insertDone("kr-4", mine.id, at, "p1-direct");
  expect(await get(`?days=7&workspace=${mine.id}`).then(j)).toEqual(first);

  // a workspace that is not registered is refused; a window other than 7, 30 or 90 days reads as 30
  expect((await get("?workspace=ws_not_registered")).status).toBe(400);
  expect(await get("?days=5").then(j)).toMatchObject({ days: 30 });
});
