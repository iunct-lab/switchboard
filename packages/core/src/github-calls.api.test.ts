// test-reads: packages/core/fixtures/ ops.config.json scripts/parallel-guard.ts ops-kit/processes/p0-pipeline.md
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Db } from "./db.ts";
import type { CoreServer } from "./server.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { boot, fakeGh, refreshed, useBacklogDaemon } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

test("the daemon measures each gh invocation once: an import through BacklogSync and a call through the other paths leave one github_calls row per invocation", async () => {
  let invocations = 0;
  const counted = (g: GhRunner): GhRunner => async (args, cwd) => (invocations++, g(args, cwd));
  const base = await boot(fakeGh().gh, undefined, {}, undefined, counted);
  await refreshed(base);
  expect(invocations).toBeGreaterThan(0);
  // stopping the daemon saves what is buffered
  const dir = home!;
  await core!.stop();
  core = undefined;
  const db = new Db(join(dir, "switchboard.db"));
  try {
    const row = db.sqlite.query("SELECT COUNT(*) AS n FROM github_calls").get() as { n: number };
    expect(row.n).toBe(invocations);
  } finally {
    db.close();
  }
});
