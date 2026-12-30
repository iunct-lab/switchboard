import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, BacklogSource, Task } from "@switchboard/protocol";
import { Db } from "./db.ts";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "switchboard-report-worked-by-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "Acme/App", project: { owner: "acme", number: 1 } };

test("report worked-by migration: a report without the field gets the Tasks its pull requests' jobs and the PBI's stages name, also when its workspace is gone or points elsewhere; a second run changes nothing, and a report an older daemon wrote since is filled", () => {
  const path = join(dir, "db.sqlite");
  const d = new Db(path);
  const ws = d.upsertWorkspace({ path: "/work/app", name: "app", kind: "repo" });
  d.setWorkspaceBacklogSource(ws.id, SOURCE);
  const mk = (id: string, over: Partial<Task> = {}) => d.insertTask({ id, workspaceId: ws.id, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1, ...over });
  mk("t_conductor", { origin: "conductor" });
  mk("t_maker");
  mk("t_before");
  mk("t_stage", { stage: { issue: 7, action: "complete" } });
  const job = (taskId: string, pr: number, repo = "acme/app") => d.insertJob({ kind: "gate", taskId, pr, runner: null, cwd: "/work/app", startedAt: 1, repo, head: null, as: null, kinds: [] });
  job("t_maker", 40);
  job("t_gone", 40);
  job("t_before", 40, "acme/before");
  job("t_stage", 40, "acme/other");
  const report = (number: number, url: string, pulls: number[], workspaceId = ws.id) => ({
    t: "conduct.report", workspaceId, workspaceName: "app", pbi: { id: `I_${number}`, number, title: "話", url }, state: "closed", endedAt: 1, tasks: ["I_8"],
    changed: [{ title: "作る", pulls, changes: [] }], checked: { done: 0, total: 0, items: [] }, look: [], artifacts: [], hasResult: false,
  }) as unknown as AgentEvent;
  d.appendEvent("t_conductor", report(7, "https://github.com/acme/app/issues/7", [40]));
  // no Task on record, one of a repository the workspace no longer points at, one of a removed workspace, one without an address
  d.appendEvent("t_conductor", report(9, "https://github.com/acme/app/issues/9", []));
  d.appendEvent("t_conductor", report(10, "https://github.com/acme/before/issues/10", [40]));
  d.appendEvent("t_conductor", report(11, "https://github.com/acme/app/issues/11", [40], "ws_removed"));
  d.appendEvent("t_conductor", report(12, "", [40]));
  d.close();
  const once = new Db(path);
  const reports = once.conductReports("t_conductor");
  const maker = { taskId: "t_maker", pull: 40, action: null };
  expect(reports.map((r) => r.workedBy)).toEqual([[maker, { taskId: "t_stage", pull: null, action: "complete" }], [], [{ taskId: "t_before", pull: 40, action: null }], [maker], [maker]]);
  expect(reports[0]!.tasks).toEqual(["I_8"]);
  const stored = () => new Database(path, { readonly: true }).query("SELECT json FROM events ORDER BY seq").all() as Array<{ json: string }>;
  const first = stored();
  once.close();
  const second = new Db(path);
  expect(stored()).toEqual(first);
  // gone back to an older release: it opens this same file and records a report without the field
  second.appendEvent("t_conductor", report(13, "https://github.com/acme/app/issues/13", [40]));
  second.close();
  const back = new Db(path);
  expect(back.conductReports("t_conductor").at(-1)!.workedBy).toEqual([maker]);
  back.close();
  expect(stored().slice(0, first.length)).toEqual(first);
});
