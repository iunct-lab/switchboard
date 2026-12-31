// test-reads: packages/core/fixtures/ ops.config.json scripts/parallel-guard.ts ops-kit/processes/p0-pipeline.md
import { expect, test } from "bun:test";
import { taskLane, type AgentEvent, type Ask, type TaskListItem, type TaskStopMark } from "@switchboard/protocol";
import { boot, fakeAdapter, fakeGh, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import type { CoreServer } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const DAY = 86_400_000;
// the screens' count function, read from the web app by a computed path: core's type check has no DOM library, which the web app's modules name
const WEB_ATTENTION = "../../../apps/web/src/attention.ts";
const { waitingCount } = (await import(WEB_ATTENTION)) as { waitingCount: (tasks: TaskListItem[], marks: Record<string, TaskStopMark> | null, asks: Ask[], now: number, hide: { stall: Ask | null; batches: [] }) => number };
const SHOWN = { stall: null, batches: [] as [] };
const SCRIPT: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-l", cwd: "/tmp" }, { t: "session.end", status: "ok", summary: "done" }];

// The three mouths the screens read: /api/tasks (each Task with its stop mark), /api/tasks/stops and /api/asks. A Task the
// lane says is 要対応 has a question to answer; one the lane folds under 待機中 has none open for the person.
test("a normal wait is 待機中 with no question, a wait past its limit or with every condition met is 要対応 with one question to answer; the counts agree", async () => {
  const base = await boot(fakeGh().gh, fakeAdapter(SCRIPT));
  const now = Date.now();
  const make = async (title: string, waitsUntil: number | null) => {
    const t = core!.tasks.create({ cwd: home!, title, prompt: "go", runner: "claude" });
    await waitFor(async () => core!.db.getTask(t.id)!.status === "done");
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: `${t.id}/s1`, work: { workspaceId: null, issue: null, taskId: t.id }, op: "merge", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: [{ key: "pr#5", value: "open", met: waitsUntil === null }], answer: null, actions: [], state: "waiting", at: now - 4 * DAY } });
    // a wait whose conditions all met has none stored: nothing is left to watch
    if (waitsUntil !== null) core!.db.setTaskWaits(t.id, [{ kind: "depends", key: "pr#5", label: "PR #5 のマージ", since: now - 4 * DAY, until: waitsUntil }]);
    core!.db.sqlite.query("UPDATE tasks SET outcome = 'waits' WHERE id = ?").run(t.id);
    return t.id;
  };
  const normal = await make("normal wait", now + 3 * DAY);
  const over = await make("wait over its limit", now - DAY);
  const met = await make("conditions all met", null);

  const tasks = (await (await fetch(`${base}/api/tasks`)).json()) as TaskListItem[];
  const stops = (await (await fetch(`${base}/api/tasks/stops`)).json()) as Record<string, TaskStopMark>;
  const asks = ((await (await fetch(`${base}/api/asks`)).json()) as { asks: Ask[] }).asks;
  const marks: Record<string, TaskStopMark> = {};
  for (const x of tasks) if (x.stop) marks[x.id] = x.stop;
  expect(Object.keys(marks).sort()).toEqual(Object.keys(stops).filter((id) => id === normal || id === over || id === met).sort());

  const at = Date.now();
  const lane = (id: string) => taskLane(tasks.find((x) => x.id === id)!, marks[id], at);
  // every question of the Task the person is asked to answer, whatever its kind
  const openFor = (id: string) => asks.filter((a) => (a.task?.id ?? a.source.taskId) === id && a.needs === "person" && a.state === "open" && !a.deferred);
  expect(lane(normal)).toBe("waits");
  expect(openFor(normal)).toEqual([]);
  expect(lane(over)).toBe("needs");
  expect(openFor(over)).toHaveLength(1);
  expect(openFor(over)[0]).toMatchObject({ id: expect.stringContaining(`waitover:${over}:`), choices: ["止める", "待ち続ける"] });
  // conditions all met and nothing resumed: 要対応 with the one question 続ける / 片づける, not a wait past its limit
  expect(lane(met)).toBe("needs");
  expect(openFor(met)).toHaveLength(1);
  expect(openFor(met)[0]).toMatchObject({ id: expect.stringContaining(`waitmet:${met}:`), kind: "wait", needs: "person", choices: ["続ける", "片づける"], answers: ["choice"] });

  // the one number Home and the 判断待ち screen share: the normal wait only — its own depends stop and the over and met ones' are their Tasks' rows
  expect(waitingCount(tasks, marks, asks, at, SHOWN)).toBe(1);
  // a question put off with あとで is a row of 待機中 of its own
  const later = { ...openFor(over)[0]!, id: "later", kind: "confirmation", needs: "person", deferred: "later", task: { id: "other", title: "other" }, source: { label: "", url: null, taskId: "other" } } as Ask;
  expect(waitingCount(tasks, marks, [...asks, later], at, SHOWN)).toBe(2);
});
