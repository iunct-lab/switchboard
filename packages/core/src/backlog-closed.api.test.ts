// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { BacklogSource, ClosedBacklog } from "@switchboard/protocol";
import type { CoreServer } from "./server.ts";
import { boot, fakeGh, metaId, useBacklogDaemon } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 11 } };

test("GET /api/backlog/closed: the stored rows while gh fails, a workspace without GitHub, one workspace, and 404", async () => {
  const fake = fakeGh({ code: 1, stderr: "HTTP 502: Bad Gateway" });
  const base = await boot(fake.gh);
  const meta = metaId();
  core!.db.putBacklogSnapshot(SOURCE, {
    records: [{ objectKind: "issue", externalId: "I_1", fetchState: "fetched", remote: { number: 1, title: "stored before the outage", url: "https://github.com/acme/app/issues/1", state: "CLOSED", stateReason: "COMPLETED", body: "", labels: ["type:pbi"], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: "2026-10-02T00:00:00Z" } }],
    cursor: null, syncedAt: 5000,
  });
  core!.db.setWorkspaceBacklogSource(meta, SOURCE);

  const local = (await (await fetch(`${base}/api/workspaces`, { method: "POST", body: JSON.stringify({ path: mkdtempSync(join(home!, "local-")), name: "local", backlog: "switchboard" }) })).json()) as { id: string };
  const made = await fetch(`${base}/api/backlog`, { method: "POST", body: JSON.stringify({ workspaceId: local.id, title: "kept here only", labels: ["type:request"] }) });
  const { number } = (await made.json()) as { number: number };
  expect((await fetch(`${base}/api/backlog/${number}`, { method: "PATCH", body: JSON.stringify({ workspaceId: local.id, state: "CLOSED" }) })).status).toBe(202);

  const read = async (query = "") => {
    const r = await fetch(`${base}/api/backlog/closed${query}`);
    expect(r.status).toBe(200);
    return ((await r.json()) as ClosedBacklog).items.map((i) => [i.workspaceId, i.title]);
  };
  const calls = fake.calls.length;
  // the newest closed first, across workspaces
  expect(await read()).toEqual([[local.id, "kept here only"], [meta, "stored before the outage"]]);
  expect(await read(`?workspaceId=${meta}`)).toEqual([[meta, "stored before the outage"]]);
  expect(await read(`?workspaceId=${local.id}`)).toEqual([[local.id, "kept here only"]]);
  // GitHub is not asked for this list
  expect(fake.calls.length).toBe(calls);
  expect((await fetch(`${base}/api/backlog/closed?workspaceId=none`)).status).toBe(404);
});
