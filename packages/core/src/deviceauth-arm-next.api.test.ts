// 今すぐ実行 of backlog-next pressed on the screen arms every Task the firing starts (routes/schedules.ts).
import { expect, test } from "bun:test";
import type { CoreServer } from "./server.ts";
import { backlogNextSchedule, boot, closeTried, holdingClaude, overlapReadyGh, startedTasks, sweepAll, useBacklogDaemon } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

test("今すぐ実行 of backlog-next on the screen: every Task it starts is armed", async () => {
  const base = await boot(overlapReadyGh({ 304: "src/a.ts", 309: "src/b.ts", 310: "src/c.ts" }), holdingClaude().adapter);
  closeTried();
  expect((await sweepAll(base, { implement: 2, plan: 0 })).status).toBe(200);
  const id = await backlogNextSchedule(base);
  const run = await fetch(`${base}/api/schedules/${id}/run`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" } });
  expect(run.status).toBe(201);
  const started = startedTasks();
  expect(started.length).toBe(2);
  const statuses = await Promise.all(started.map(async (t) => (await fetch(`${base}/api/tasks/${t.id}/device-auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://login.example/device", code: "WXYZ-98765", command: "cloud login", expiresInSec: 60 }) })).status));
  expect(statuses).toEqual([200, 200]);
});
