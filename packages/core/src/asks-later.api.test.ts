// test-reads: packages/core/fixtures/ ops.config.json scripts/parallel-guard.ts ops-kit/processes/p0-pipeline.md
import { expect, test } from "bun:test";
import type { AgentEvent, Ask } from "@switchboard/protocol";
import { boot, fakeAdapter, fakeGh, metaId, pages, queued, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import type { CoreServer } from "./server.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { LATER_KEY } from "./asks-deferred.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const asksOf = async (base: string) => ((await (await fetch(`${base}/api/asks`)).json()) as { asks: Ask[] }).asks;
const answer = (base: string, id: string, a: object) => fetch(`${base}/api/asks/answer`, { method: "POST", body: JSON.stringify({ id, answer: a }) });

// Issue 308 (In review, all Tasks done) carries user-check lines 2 and 4 in the fixtures.
test("あとで: a confirmation put off is held and marked later with the Issue untouched; taking it back and checking it work as before; an approval cannot be put off", async () => {
  const fake = fakeGh();
  const body = (pages[0] as { data: { repository: { issues: { nodes: Array<{ number: number; body: string }> } } } }).data.repository.issues.nodes.find((n) => n.number === 308)!.body;
  const gh: GhRunner = async (args, cwd) => (args[0] === "issue" && args[1] === "view" ? (fake.calls.push(args), { code: 0, stdout: JSON.stringify({ body }), stderr: "" }) : fake.gh(args, cwd));
  const base = await boot(gh);
  const id = `confirm:${metaId()}#308:2`;
  const find = async () => (await asksOf(base)).find((a) => a.id === id);
  const first = await find();
  expect(first).toMatchObject({ state: "open", deferred: null, needs: "person" });
  expect(first!.answers).toEqual(["confirm", "hold"]);
  const written = fake.calls.filter((a) => a[0] === "issue").length;

  const held = await answer(base, id, { kind: "hold" });
  expect(held.status).toBe(200);
  expect(await held.json()).toMatchObject({ ask: { id, state: "held", deferred: "later" }, already: false });
  expect(await find()).toMatchObject({ id, state: "held", deferred: "later", needs: "person" });
  expect(Object.keys(core!.db.getSetting<Record<string, number>>(LATER_KEY, {}))).toEqual([id]);
  // nothing written to the Issue: no queued operation and no gh call on an Issue
  expect(queued()).toEqual([]);
  expect(fake.calls.filter((a) => a[0] === "issue")).toHaveLength(written);

  const released = await answer(base, id, { kind: "hold", release: true });
  expect(await released.json()).toMatchObject({ ask: { state: "open", deferred: null } });
  expect(await find()).toMatchObject({ state: "open", deferred: null });
  expect(core!.db.getSetting<Record<string, number>>(LATER_KEY, {})).toEqual({});

  // put off again, then checked off from the later state: the same answer as an open one
  await answer(base, id, { kind: "hold" });
  const ok = await answer(base, id, { kind: "confirm", ok: true });
  expect(ok.status).toBe(200);
  expect(queued().map((o) => o[2])).toEqual(["body", null]);
});

test("an approval's hold is refused with 409 and the setting does not change", async () => {
  const events: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "s1", cwd: "/tmp" }, { t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", detail: "ls" }];
  const base = await boot(fakeGh().gh, fakeAdapter(events));
  const t = core!.tasks.create({ cwd: home!, title: "承認", prompt: "go", runner: "claude" });
  await waitFor(async () => core!.db.getTask(t.id)!.status === "waiting");
  const approval = (await asksOf(base)).find((a) => a.kind === "approval")!;
  expect(approval.answers).toEqual(["allow", "deny"]);
  expect((await answer(base, approval.id, { kind: "hold" })).status).toBe(409);
  expect(core!.db.getSetting<Record<string, number>>(LATER_KEY, {})).toEqual({});
  expect((await asksOf(base)).find((a) => a.id === approval.id)).toMatchObject({ state: "open", deferred: null });
});
