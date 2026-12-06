import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogIssueData, BacklogSource } from "@switchboard/protocol";
import { asksFromBacklog } from "./asks.ts";
import { rejectLine, rejectionsOf } from "./asks-rejected.ts";
import { answerStoredConfirmation } from "./backlog-edit.ts";
import { readStoredBacklog } from "./backlog-stored.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rejected-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
const TEXT = "画面で見える（利用者確認: 画面）";
const BODY = `## 到達点 / 受け入れ条件\n- [ ] ${TEXT}\n`;

const confirmationStates = (labels: string[]) => {
  const records: BacklogSnapshotEntry[] = [
    { objectKind: "issue", externalId: "I_7", fetchState: "fetched", remote: { number: 7, title: "#7", url: "https://github.com/acme/app/issues/7", state: "OPEN", stateReason: null, body: BODY, labels, milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null } as BacklogIssueData },
    { objectKind: "project-item", externalId: "PVTI_7", fetchState: "fetched", remote: { issue: 7, owner: "acme", project: 1, fields: { Status: "In progress" } } },
  ];
  const ws = db.upsertWorkspace({ name: "app", path: "/nonexistent/app", kind: "repo" });
  db.putBacklogSnapshot(SOURCE, { records, cursor: null, syncedAt: 5000 });
  db.setWorkspaceBacklogSource(ws.id, SOURCE);
  expect(answerStoredConfirmation(db, SOURCE, 7, { n: 1, text: TEXT, after: null, ok: false, reason: "崩れる" } as never)).toBe(true);
  const items = readStoredBacklog(db, ws).items;
  return asksFromBacklog(items, Date.now()).filter((a) => a.kind === "confirmation").map((a) => a.state);
};

test("control: an in-progress PBI's 違う waits", () => {
  expect(confirmationStates(["type:pbi"])).toEqual(["answered"]);
});

test("a PBI labelled needs-decision: its 違う still waits (AC1)", () => {
  expect(confirmationStates(["type:pbi", "needs-decision"])).toEqual(["answered"]);
});

test("a reason that holds the separator is still read against the line (AC1)", () => {
  const body = rejectLine(1, TEXT, "前の「見出し」は違います: という文が残る");
  expect(rejectionsOf([{ body, createdAt: "2026-12-06T00:00:00Z" }], [{ n: 1, text: TEXT }]).length).toBe(1);
});
