import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogIssueData, BacklogSource } from "@switchboard/protocol";
import { closedBacklogOf } from "./backlog-closed.ts";
import { editStoredIssue } from "./backlog-edit.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-closed-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };

const issue = (n: number, labels: string[], over: Partial<BacklogIssueData> = {}): BacklogSnapshotEntry => ({
  objectKind: "issue", externalId: `I_${n}`, fetchState: "fetched",
  remote: { number: n, title: `title ${n}`, url: `https://github.com/acme/app/issues/${n}`, state: "OPEN", stateReason: null, body: "", labels, milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null, ...over },
});
const closed = (at: string, stateReason: BacklogIssueData["stateReason"] = "COMPLETED") => ({ state: "CLOSED" as const, stateReason, closedAt: at });
const item = (n: number, fields: Record<string, string | number>, project = 1): BacklogSnapshotEntry => ({ objectKind: "project-item", externalId: `PVTI_${project}_${n}`, remote: { issue: n, owner: "acme", project, fields }, fetchState: "fetched" });

test("only closed requests and PBIs, newest closed first, with their Project fields and the mark of one not done", () => {
  const ws = db.upsertWorkspace({ name: "app", path: "/Users/dev/app", kind: "repo" });
  db.putBacklogSnapshot(SOURCE, {
    records: [
      issue(1, ["type:pbi"]),
      issue(2, ["type:pbi"], closed("2026-10-05T00:00:00Z")),
      issue(3, ["type:request"], closed("2026-10-07T00:00:00Z", "DUPLICATE")),
      issue(4, ["type:task"], closed("2026-10-08T00:00:00Z")),
      issue(5, ["type:pbi"], closed("2026-10-06T00:00:00Z", "NOT_PLANNED")),
      item(2, { Priority: "P1", "Story Points": 3 }),
      // another Project's values are not this workspace's
      item(3, { Priority: "P0" }, 9),
    ],
    cursor: null, syncedAt: 5000,
  });
  db.setWorkspaceBacklogSource(ws.id, SOURCE);
  expect(closedBacklogOf(db, [ws])).toEqual([
    { workspaceId: ws.id, workspaceName: "app", number: 3, type: "request", title: "title 3", dropped: true, priority: null, storyPoints: null, createdAt: "2026-10-01T00:00:00Z", closedAt: "2026-10-07T00:00:00Z" },
    expect.objectContaining({ number: 5, type: "pbi", dropped: true }),
    expect.objectContaining({ number: 2, type: "pbi", dropped: false, priority: "P1", storyPoints: 3 }),
  ]);
  // a close and a field edit not sent yet are in the list as made, closed when the person closed it
  const now = Date.parse("2026-10-09T00:00:00Z");
  editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED", fields: { Priority: "P2" } }, now);
  // so is taking one out of the Project: its fields go
  editStoredIssue(db, SOURCE, 2, { project: false }, now);
  const rows = closedBacklogOf(db, [ws]);
  expect(rows.map((r) => r.number)).toEqual([1, 3, 5, 2]);
  expect(rows[0]).toMatchObject({ dropped: true, priority: "P2", closedAt: "2026-10-09T00:00:00.000Z" });
  expect(rows[3]).toMatchObject({ priority: null, storyPoints: null });
  // reopened and closed again before the first close is sent: the last close's time, which a failed send does not move
  editStoredIssue(db, SOURCE, 1, { state: "OPEN" }, Date.parse("2026-10-10T00:00:00Z"));
  editStoredIssue(db, SOURCE, 1, { state: "CLOSED" }, Date.parse("2026-10-11T00:00:00Z"));
  const close = db.listPendingBacklogOperations(SOURCE).find((o) => o.field === "state")!;
  db.setBacklogOperationResult(close.id, { status: "pending", attempt: 1, error: "HTTP 502" }, Date.parse("2026-10-12T00:00:00Z"));
  expect(closedBacklogOf(db, [ws])[0]).toMatchObject({ number: 1, closedAt: "2026-10-11T00:00:00.000Z" });
});
