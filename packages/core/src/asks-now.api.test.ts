// test-reads: packages/core/fixtures/ ops.config.json scripts/parallel-guard.ts ops-kit/processes/p0-pipeline.md
import { expect, test } from "bun:test";
import type { AgentEvent, Ask, StartOptions } from "@switchboard/protocol";
import { boot, fakeAdapter, fakeGh, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import type { CoreServer } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

// the screen's own function that picks the questions of the 「いま」 tab, read from the web app by a computed path: core's type check has no DOM library
const WEB_ASKS = "../../../apps/web/src/asks.ts";
const { nowAsks, taskAsks } = (await import(WEB_ASKS)) as { nowAsks: (list: Ask[], taskId: string) => Ask[]; taskAsks: (list: Ask[], taskId: string) => Ask[] };
const SCRIPT: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-n", cwd: "/tmp" }, { t: "session.end", status: "ok", summary: "done" }];
const GRANT = "PR #12 を判定の外でマージしてよい";

const post = (base: string, body: unknown) => fetch(`${base}/api/asks/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
const list = async (base: string) => ((await (await fetch(`${base}/api/asks`)).json()) as { asks: Ask[] }).asks;

// 「いま」 sends to the same mouth as the 判断待ち screen with the same `Ask.id`: the question's own id, picked from the one list
test("the same stop, answered with the id the 「いま」 tab picks and with the id the list shows, reaches the Task as the same reply and leaves the same stop record; a question that changed is 409 from both", async () => {
  const sends: string[] = [];
  const starts: StartOptions[] = [];
  const base = await boot(fakeGh().gh, fakeAdapter(SCRIPT, { sends, starts }));
  // what a Task got from the person after its first prompt: a send, or the prompt of a resumed run (the judge's own runs are not replies)
  const replies = () => [...sends, ...starts.filter((x) => /^PR #\d+ を/.test(x.prompt)).map((x) => x.prompt)];
  const make = async (title: string) => {
    const t = core!.tasks.create({ cwd: home!, title, prompt: "go", runner: "claude" });
    await waitFor(async () => core!.db.getTask(t.id)!.status === "done");
    const refuse = (grant: string) => {
      core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: t.id }, op: "gh pr merge", target: "PR #12", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() - 30_000 } });
      core!.db.updateTask(t.id, { outcome: "needs_action" });
    };
    refuse(GRANT);
    return { id: t.id, refuse };
  };
  const viaNow = await make("answered from 「いま」");
  const viaList = await make("answered from the list");

  const all = await list(base);
  const picked = nowAsks(all, viaNow.id);
  expect(picked).toHaveLength(1);
  // the conversation takes it too: it is the one question, drawn by two places
  expect(taskAsks(all, viaNow.id).map((a) => a.id)).toEqual(picked.map((a) => a.id));
  const listed = all.find((a) => a.task?.id === viaList.id && a.kind === "stop")!;
  expect(picked[0]).toMatchObject({ kind: "stop", answers: ["grant", "text"], grant: GRANT, needs: "person", state: "open" });
  expect(listed).toMatchObject({ kind: "stop", answers: ["grant", "text"], grant: GRANT, needs: "person", state: "open" });

  // the question changes under both after the screens read it: both answers are refused with the question now, and nothing reaches either Task
  await Bun.sleep(2);
  viaNow.refuse("PR #99 を判定の外でマージしてよい");
  viaList.refuse("PR #99 を判定の外でマージしてよい");
  const stale = [await post(base, { id: picked[0]!.id, answer: { kind: "grant", grant: GRANT } }), await post(base, { id: listed.id, answer: { kind: "grant", grant: GRANT } })];
  expect(stale.map((r) => r.status)).toEqual([409, 409]);
  await Bun.sleep(50);
  expect(replies()).toEqual([]);

  // the questions as they stand now: answered, one from each place
  const now = await list(base);
  const [a, b] = [nowAsks(now, viaNow.id)[0]!, now.find((x) => x.task?.id === viaList.id && x.kind === "stop")!];
  const answer = { kind: "grant", grant: "PR #99 を判定の外でマージしてよい" };
  expect((await post(base, { id: a.id, answer })).status).toBe(200);
  expect((await post(base, { id: b.id, answer })).status).toBe(200);
  await waitFor(async () => replies().length === 2);
  expect(replies()).toEqual([answer.grant, answer.grant]);

  // the stop's record: the same answer and the same actions, whichever place sent it (the time and the Task are the only differences)
  const record = (id: string) => {
    const stops = core!.db.listEvents(id).flatMap((e) => (e.ev.t === "stop.record" ? [e.ev.stop] : []));
    const { at: _at, work: _work, ...rest } = stops.at(-1)!;
    return { ...rest, actions: rest.actions.map(({ at: _t, ...x }: { at?: number }) => x), answer: rest.answer && { ...rest.answer, at: undefined } };
  };
  expect(record(viaNow.id)).toEqual(record(viaList.id));
});
