// test-reads: none
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogIssueData } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { changeLinks, changesOf, shownChangeTasks } from "./backlog-stored.ts";
import { localBacklogSource } from "./backlog-gh.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const change = { head: "sb/3-x", base: "main", mergeCommit: null, mergedAt: null, reviewedHead: null, pr: null, reportedAt: null };
const issue = (number: number, extra: Partial<BacklogIssueData> = {}): BacklogIssueData => ({ number, title: `#${number}`, url: "", state: "OPEN", stateReason: null, body: "", labels: [], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z", closedAt: null, ...extra });

test("shownChangeTasks: only stored type:task Issues that are not changes; the change's own number only where changes are numbered apart", () => {
  const issues = new Map<number, BacklogIssueData>([[3, issue(3, { labels: ["type:task"] })], [4, issue(4, { labels: ["type:pbi"] })], [5, issue(5, { labels: ["type:task"], change })]]);
  const c = issue(3, { body: "Closes #4\nBacklog-Task: 5\nCloses #9", change });
  // apart: L3 on sb/3-x closes the service's Task 3 (the merge reads it so); PBI 4, change 5 and the missing 9 are no Tasks
  expect(shownChangeTasks(c, true, (n) => issues.get(n))).toEqual([3]);
  // numbered with the Issues: 3 is the change itself
  expect(shownChangeTasks(c, false, (n) => issues.get(n))).toEqual([]);
});

test("changeLinks: where changes are numbered apart, L3 on sb/3-x is on Task 3's page; open changes first", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "switchboard.change-links."));
  dirs.push(dir);
  const db = new Db(join(dir, "db.sqlite"));
  const ws = db.upsertWorkspace({ path: dir, name: "w", kind: "repo" });
  const source = { service: "github" as const, host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
  db.setWorkspaceBacklogSource(ws.id, source);
  db.putBacklogSnapshot(source, { records: [{ objectKind: "issue", externalId: "I_3", fetchState: "fetched", remote: issue(3, { labels: ["type:task"] }) }], cursor: null, syncedAt: Date.now() });
  db.putBacklogSnapshot(localBacklogSource(ws.id), {
    records: [
      { objectKind: "issue", externalId: "sb:c1", fetchState: "fetched", remote: issue(1, { state: "CLOSED", body: "Closes #3", change: { ...change, head: "x" } }) },
      { objectKind: "issue", externalId: "sb:c3", fetchState: "fetched", remote: issue(3, { change }) },
    ],
    cursor: null, syncedAt: Date.now(),
  });
  expect(changeLinks(db, ws).get(3)).toEqual([{ number: 3, state: "OPEN", merged: false }, { number: 1, state: "CLOSED", merged: false }]);
});

test("changesOf: with 200 closed changes the list keeps every open one and the newest 10 closed", () => {
  const closed = Array.from({ length: 200 }, (_, i) => issue(i + 1, { state: "CLOSED", updatedAt: `2026-10-22T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`, change }));
  const closedNaming = closed.map((c) => ({ ...c, body: "Backlog-Task: 7" }));
  const asked: number[] = [];
  const issueOf = (n: number) => (asked.push(n), n === 7 ? issue(7, { labels: ["type:task"] }) : null);
  const rows = changesOf("w", [...closedNaming, issue(201, { body: "Backlog-Task: 7", change })], false, issueOf);
  expect(rows.map((r) => r.number)).toEqual([201, 200, 199, 198, 197, 196, 195, 194, 193, 192, 191]);
  expect(rows.map((r) => r.tasks)).toEqual(Array.from({ length: 11 }, () => [7]));
  // the Tasks are read for the 11 rows kept, not for the 190 left out (each row asks for 7 and for its branch's 3)
  expect(asked.length).toBe(22);
});
