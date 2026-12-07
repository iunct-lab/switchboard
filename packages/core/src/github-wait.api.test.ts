import { expect, test } from "bun:test";
import type { Backlog } from "@switchboard/protocol";
import type { CoreServer } from "./server.ts";
import { boot, fakeGh, useBacklogDaemon } from "./api-test-harness.ts";

// A limit a Task's `gh` met reaches the daemon through `POST /api/github/wait`, and the daemon's own calls hold for it.

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const post = (base: string, body: unknown) => fetch(`${base}/api/github/wait`, { method: "POST", body: JSON.stringify(body) });
const waitOf = async (base: string) => (await (await fetch(`${base}/api/github/wait`)).json()) as { until: number | null; reason?: string };

test("a limit a Task met holds the next import", async () => {
  const fake = fakeGh();
  const base = await boot(fake.gh);
  expect(await waitOf(base)).toEqual({ until: null });
  // the import the daemon made at start reached GitHub
  const before = fake.graphql();
  expect(before).toBeGreaterThan(0);

  const asked = Date.now();
  const two = (await post(base, { kind: "primary", until: asked + 7_200_000 }));
  expect(two.status).toBe(200);
  // two hours is cut to one
  const w = await waitOf(base);
  expect(w.reason).toBe("primary");
  expect(w.until!).toBeGreaterThanOrEqual(asked + 3_600_000);
  expect(w.until!).toBeLessThanOrEqual(Date.now() + 3_600_000);

  // the next import is asked for, and no GraphQL call reaches GitHub
  await fetch(`${base}/api/backlog?refresh=1`);
  expect(fake.graphql()).toBe(before);
  const stored = (await (await fetch(`${base}/api/backlog`)).json()) as Backlog;
  expect(stored.items.length).toBeGreaterThan(0);

  // a report only extends: a shorter time and a time already past leave it, and a bad kind is refused
  expect((await post(base, { kind: "transient", until: asked + 60_000 })).status).toBe(200);
  expect((await waitOf(base)).until).toBe(w.until);
  expect((await post(base, { kind: "primary", until: 1 })).status).toBe(200);
  expect((await waitOf(base)).until).toBe(w.until);
  expect((await post(base, { kind: "auth", until: null })).status).toBe(400);
  expect((await post(base, { until: null })).status).toBe(400);
  expect((await waitOf(base)).until).toBe(w.until);
});

test("a report with no time waits as the daemon's own backoff does", async () => {
  const base = await boot(fakeGh().gh);
  const at = Date.now();
  expect((await post(base, { kind: "secondary", until: null })).status).toBe(200);
  const w = await waitOf(base);
  expect(w.reason).toBe("secondary");
  expect(w.until!).toBeGreaterThanOrEqual(at + 60_000);
  expect(w.until!).toBeLessThanOrEqual(Date.now() + 60_000);
});
