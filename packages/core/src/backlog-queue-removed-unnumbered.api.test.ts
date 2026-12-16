import { expect, test } from "bun:test";
import type { GhRunner } from "./backlog-gh.ts";
import { boot, fakeGh, getQueue, holdingClaude, metaId, patch, putQueue, until, useBacklogDaemon } from "./api-test-harness.ts";
import type { CoreServer } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

test("a row the person took out before GitHub numbered it is not put back by taking on-hold off", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const ok = fakeGh();
  const gh: GhRunner = async (args, cwd) => {
    if (args[0] === "api" && args.includes("POST") && args.some((a) => a.endsWith("/issues"))) {
      await gate;
      const now = new Date().toISOString();
      return { code: 0, stdout: JSON.stringify({ node_id: "I_311", number: 311, title: "t", html_url: "u", body: "本文", state: "open", created_at: now, updated_at: now, closed_at: null }), stderr: "" };
    }
    return ok.gh(args, cwd);
  };
  const base = await boot(gh, holdingClaude().adapter);
  const sw = await fetch(`${base}/api/workspaces/${metaId()}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ queueCreated: true }) });
  expect(sw.status).toBe(200);
  const r = await fetch(`${base}/api/backlog`, { method: "POST", body: JSON.stringify({ workspaceId: metaId(), title: "t", body: "本文", labels: ["type:request"] }) });
  const { localId } = (await r.json()) as { localId: string };
  expect((await getQueue(base)).items).toMatchObject([{ number: null, localId, auto: true }]);
  // the person takes it out while GitHub has not numbered it
  await putQueue(base, { items: [] });
  expect((await getQueue(base)).ended[0]).toMatchObject({ reason: "removed" });
  release();
  await until(async () => ((await (await fetch(`${base}/api/backlog/${localId}?workspaceId=${metaId()}`)).json()) as { issue?: { number?: number } }).issue?.number === 311);
  expect((await patch(base, 311, { labels: { add: ["on-hold"], remove: [] } })).status).toBe(202);
  expect((await patch(base, 311, { labels: { add: [], remove: ["on-hold"] } })).status).toBe(202);
  expect((await getQueue(base)).items).toEqual([]);
}, 30_000);

test("a row taken out stays out when on-hold is taken off by localId before GitHub numbers it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const ok = fakeGh();
  const gh: GhRunner = async (args, cwd) => {
    if (args[0] === "api" && args.includes("POST") && args.some((a) => a.endsWith("/issues"))) {
      await gate;
      const now = new Date().toISOString();
      return { code: 0, stdout: JSON.stringify({ node_id: "I_311", number: 311, title: "t", html_url: "u", body: "本文", state: "open", created_at: now, updated_at: now, closed_at: null }), stderr: "" };
    }
    return ok.gh(args, cwd);
  };
  const base = await boot(gh, holdingClaude().adapter);
  const sw = await fetch(`${base}/api/workspaces/${metaId()}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ queueCreated: true }) });
  expect(sw.status).toBe(200);
  const r = await fetch(`${base}/api/backlog`, { method: "POST", body: JSON.stringify({ workspaceId: metaId(), title: "t", body: "本文", labels: ["type:request"] }) });
  const { localId } = (await r.json()) as { localId: string };
  await putQueue(base, { items: [] });
  const edit = (labels: { add: string[]; remove: string[] }) => fetch(`${base}/api/backlog/${localId}?workspaceId=${metaId()}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: metaId(), labels }) });
  expect((await edit({ add: ["on-hold"], remove: [] })).status).toBe(202);
  expect((await edit({ add: [], remove: ["on-hold"] })).status).toBe(202);
  const items = (await getQueue(base)).items;
  release();
  expect(items).toEqual([]);
}, 30_000);
