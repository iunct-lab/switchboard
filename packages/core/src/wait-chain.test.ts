import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Task, WaitRecord } from "@switchboard/protocol";
import { CHAIN_MAX_HOPS, chainFactsOf, waitChains, type ChainFacts, type ChainOwner } from "./wait-chain.ts";

const wait = (kind: WaitRecord["kind"], key: string, since = 1000): WaitRecord => ({ kind, key, label: key, since, until: Number.MAX_SAFE_INTEGER });
/** Only what the lane and the way read: the status, the outcome and the waits. */
const task = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, title: `Task ${id}`, workspaceId: "ws", status: "done", outcome: "waits", reviewedAt: null, queuedAt: null, resumeAt: null, waits: [], ...over }) as unknown as Task;
const job = (id: number, over: Partial<Job> = {}): Job => ({ id, kind: "local-ci", taskId: "A", pr: 7, status: "running", startedAt: 500, ...over }) as unknown as Job;

function facts(tasks: Task[], o: { owners?: Record<string, ChainOwner>; jobs?: Job[]; running?: Array<{ name: string; taskId: string | null; startedAt: string }>; waiting?: Array<{ name: string; taskId: string | null; queuedAt: string }> } = {}): ChainFacts {
  return {
    taskOf: (id) => tasks.find((t) => t.id === id) ?? null,
    ownerOf: (_ws, kind, n) => o.owners?.[`${kind}#${n}`] ?? null,
    jobOf: (id) => o.jobs?.find((j) => j.id === id) ?? null,
    heavy: () => ({ running: (o.running ?? []) as never, waiting: (o.waiting ?? []) as never }),
  };
}

const onPr = (n: number) => wait("depends", `pr#${n}`);

test("相手の持ち主が要対応なら、待ち → Task → その Task の問いで終わる", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { status: "waiting" });
  const chains = waitChains(a, facts([a, b], { owners: { "pr#1": { taskId: "B", url: "https://x/pull/1", decision: null } } }));
  expect(chains).toEqual([{ key: "pr#1", steps: [
    { kind: "wait", wait: { kind: "depends", key: "pr#1", label: "pr#1", since: 1000 }, url: "https://x/pull/1" },
    { kind: "task", taskId: "B", title: "Task B", state: "needs" },
    { kind: "ask", taskId: "B", url: null },
  ] }]);
});

test("持ち主が動いている Task なら、その Task の段で終わる", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { status: "running", outcome: "unknown" });
  const [c] = waitChains(a, facts([a, b], { owners: { "pr#1": { taskId: "B", url: null, decision: null } } }));
  expect(c!.steps.map((s) => s.kind)).toEqual(["wait", "task"]);
  expect(c!.steps[1]).toMatchObject({ state: "active" });
});

test("持ち主が待機中なら、その Task の一番古い待ちを同じ規則で辿る", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { waits: [wait("depends", "issue#9", 3000), wait("date", "after:x", 2000), wait("person", "person", 1)] });
  const [c] = waitChains(a, facts([a, b], { owners: { "pr#1": { taskId: "B", url: null, decision: null } } }));
  expect(c!.steps.map((s) => s.kind)).toEqual(["wait", "task", "wait"]);
  expect(c!.steps[2]).toMatchObject({ wait: { key: "after:x" } });
});

test("持ち主の Task が無く、Issue が判断を求めていれば問いで終わり、でなければ分からないで止まる", () => {
  const a = task("A", { waits: [onPr(1), onPr(2), onPr(3)] });
  const owners = { "pr#1": { taskId: null, url: "https://x/pull/1", decision: { url: "https://x/issues/5" } }, "pr#2": { taskId: null, url: null, decision: null } };
  const [asked, none, missing] = waitChains(a, facts([a], { owners }));
  expect(asked!.steps.at(-1)).toEqual({ kind: "ask", taskId: null, url: "https://x/issues/5" });
  expect(none!.steps.at(-1)).toEqual({ kind: "end", why: "unknown" });
  expect(missing!.steps.at(-1)).toEqual({ kind: "end", why: "unknown" });
});

test("A → B → A の待ちは、戻った Task の段の後に loop で止まる", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { waits: [onPr(2)] });
  const [c] = waitChains(a, facts([a, b], { owners: { "pr#1": { taskId: "B", url: null, decision: null }, "pr#2": { taskId: "A", url: null, decision: null } } }));
  expect(c!.steps.map((s) => (s.kind === "task" ? `task ${s.taskId}` : s.kind))).toEqual(["wait", "task B", "wait", "task A", "end"]);
  expect(c!.steps.at(-1)).toEqual({ kind: "end", why: "loop" });
});

test(`${CHAIN_MAX_HOPS} 段までの Task を辿り、次の段は depth で止まる`, () => {
  const ids = ["T0", "T1", "T2", "T3", "T4", "T5", "T6"];
  const tasks = ids.map((id, i) => task(id, { waits: [onPr(i + 1)] }));
  const owners = Object.fromEntries(ids.map((_, i) => [`pr#${i + 1}`, { taskId: ids[i + 1] ?? null, url: null, decision: null }]));
  const [c] = waitChains(tasks[0]!, facts(tasks, { owners }));
  expect(c!.steps.filter((s) => s.kind === "task")).toHaveLength(CHAIN_MAX_HOPS);
  expect(c!.steps.at(-1)).toEqual({ kind: "end", why: "depth" });
});

test("順番待ちの仕事 1 件と枠を使っている仕事 2 件から、job の段 1 つと holder の段 2 つが出る", () => {
  const a = task("A", { waits: [wait("job", "job#4")] });
  const c = task("C", { title: "別の Task" });
  const [chain] = waitChains(a, facts([a, c], {
    jobs: [job(4)],
    running: [{ name: "local-ci acme/app#9", taskId: "C", startedAt: "2026-12-05T00:00:00.000Z" }, { name: "typecheck", taskId: null, startedAt: "2026-12-05T00:01:00.000Z" }],
    waiting: [{ name: "local-ci acme/app#8", taskId: "Z", queuedAt: "2026-12-05T00:02:00.000Z" }, { name: "local-ci acme/app#7", taskId: "A", queuedAt: "2026-12-05T00:03:00.000Z" }],
  }));
  expect(chain!.steps).toEqual([
    { kind: "job", id: 4, jobKind: "local-ci", pr: 7, status: "running", position: 2, since: 500 },
    { kind: "holder", name: "local-ci acme/app#9", taskId: "C", title: "別の Task", since: Date.parse("2026-12-05T00:00:00.000Z") },
    { kind: "holder", name: "typecheck", taskId: null, title: null, since: Date.parse("2026-12-05T00:01:00.000Z") },
  ]);
});

test("枠を待っていない仕事は job の段（position なし）で終わり、記録の無い仕事は unknown で止まる。date と stop は待ちの段で終わる", () => {
  const a = task("A", { waits: [wait("job", "job#4"), wait("job", "job#5"), wait("date", "after:2026-12-06"), wait("stop", "s1:x"), wait("person", "person"), wait("resume", "resume")] });
  const chains = waitChains(a, facts([a], { jobs: [job(4)] }));
  expect(chains.map((c) => c.key)).toEqual(["job#4", "job#5", "after:2026-12-06", "s1:x"]);
  expect(chains[0]!.steps).toEqual([{ kind: "job", id: 4, jobKind: "local-ci", pr: 7, status: "running", position: null, since: 500 }]);
  expect(chains[1]!.steps.at(-1)).toEqual({ kind: "end", why: "unknown" });
  expect(chains[2]!.steps).toHaveLength(1);
  expect(chains[3]!.steps).toHaveLength(1);
});

test("始まりの Task に戻らない輪（A → B → C → B）も、通った Task の覚えで loop で止まる", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { waits: [onPr(2)] });
  const c = task("C", { waits: [onPr(3)] });
  const owners = { "pr#1": { taskId: "B", url: null, decision: null }, "pr#2": { taskId: "C", url: null, decision: null }, "pr#3": { taskId: "B", url: null, decision: null } };
  const [chain] = waitChains(a, facts([a, b, c], { owners }));
  expect(chain!.steps.filter((s) => s.kind === "task").map((s) => (s as { taskId: string }).taskId)).toEqual(["B", "C", "B"]);
  expect(chain!.steps.at(-1)).toEqual({ kind: "end", why: "loop" });
});

// the slots' line, an unreadable slot state, an owner past its limit, and a backlog with no web URL
const homes: string[] = [];
afterAll(() => homes.forEach((h) => rmSync(h, { recursive: true, force: true })));

const rwait = (kind: string, key: string, until = Date.now() + 1e9) => ({ kind, key, label: key, since: 1000, until });
const rtask = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, workspaceId: "ws", status: "done", outcome: "waits", reviewedAt: null, queuedAt: null, resumeAt: null, waits: [], ...over }) as never;

function heavyHome(files: Record<string, unknown>, config?: string): string {
  const home = mkdtempSync(join(tmpdir(), "switchboard.chain-review-"));
  homes.push(home);
  const dir = join(home, ".local", "state", "ops-kit", "heavy");
  mkdirSync(dir, { recursive: true });
  for (const [name, v] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(v));
  if (config !== undefined) {
    mkdirSync(join(home, ".config", "ops-kit"), { recursive: true });
    writeFileSync(join(home, ".config", "ops-kit", "heavy.json"), config);
  }
  return home;
}
const run = (name: string, taskId: string, at: string, more: Record<string, unknown> = {}) => ({ pid: process.pid, token: name, name, cwd: "/x", taskId, queuedAt: at, startedAt: at, ...more });
const jobDb = (kind: string) => ({ getTask: () => null, getJob: () => ({ id: 4, kind, taskId: "A", pr: 7, status: "running", startedAt: 1 }) }) as never;

test("a review job waiting only for memory takes no slot: no place in line, no holders", () => {
  const home = heavyHome({
    "slot-0.json": run("local-ci a/b#1", "B", "2026-12-05T00:00:00.000Z"),
    "wait-1-me.json": run("review claude", "A", "2026-12-05T00:01:00.000Z", { reason: "memory", memoryOnly: true }),
  });
  const [c] = waitChains(rtask("A", { waits: [rwait("job", "job#4")] }), chainFactsOf(jobDb("review"), home));
  expect(c!.steps.filter((s) => s.kind === "holder")).toEqual([]);
});

test("a memory-only waiter is not ahead in the line for a slot", () => {
  const home = heavyHome({
    "slot-0.json": run("local-ci a/b#1", "B", "2026-12-05T00:00:00.000Z"),
    "wait-1-tc.json": run("typecheck", "C", "2026-12-05T00:01:00.000Z", { reason: "memory", memoryOnly: true }),
    "wait-2-me.json": run("local-ci a/b#7", "A", "2026-12-05T00:02:00.000Z", { reason: "slot" }),
  });
  const [c] = waitChains(rtask("A", { waits: [rwait("job", "job#4")] }), chainFactsOf(jobDb("local-ci"), home));
  expect(c!.steps[0]).toMatchObject({ kind: "job", position: 1 });
});

test("a heavy.json that cannot be parsed does not take the whole overview down", () => {
  const home = heavyHome({}, "{ broken");
  expect(() => waitChains(rtask("A", { waits: [rwait("job", "job#4")] }), chainFactsOf(jobDb("local-ci"), home))).not.toThrow();
});

test("an owner whose wait is past its limit needs the person (as the lists show it): the way ends in ask", () => {
  const b = rtask("B", { waits: [rwait("date", "after:x", 1)] });
  const [c] = waitChains(rtask("A", { waits: [rwait("depends", "pr#1")] }), {
    taskOf: () => b,
    ownerOf: () => ({ taskId: "B", url: null, decision: null }),
    jobOf: () => null,
    heavy: () => ({ running: [], waiting: [] }),
  });
  expect(c!.steps.at(-1)).toEqual({ kind: "ask", taskId: "B", url: null });
});

test("a backlog kept only in the app has no web URL: no https://local link is made up", () => {
  const db = {
    getWorkspaceBacklogSource: () => ({ service: "switchboard", host: "local", repository: "ws", project: { owner: "switchboard", number: 0 } }),
    listBacklogRecords: (_s: unknown, kind: string) => (kind === "issue" ? [{ objectKind: "issue", fetchState: "fetched", remote: null, local: { number: 3, url: "", parent: null, labels: ["needs-decision"] } }] : []),
    sqlite: { query: () => ({ get: () => null }) },
  } as never;
  const [c] = waitChains(rtask("A", { waits: [rwait("depends", "issue#3")] }), chainFactsOf(db, heavyHome({})));
  expect(JSON.stringify(c)).not.toContain("https://local/");
});

test("the Task that waits is not shown as its own holder: no loop, the way ends as for no owner", () => {
  const a = task("A", { waits: [onPr(1)] });
  const [c] = waitChains(a, facts([a], { owners: { "pr#1": { taskId: "A", url: null, decision: null } } }));
  expect(c!.steps.map((s) => s.kind)).toEqual(["wait", "end"]);
  expect(c!.steps.at(-1)).toEqual({ kind: "end", why: "unknown" });
});

// an Issue that asks with no web page, and an older Task that holds the PR behind the newer one that waits
const fwait = (key: string) => ({ kind: "depends", key, label: key, since: 1000, until: Number.MAX_SAFE_INTEGER });
const record = (objectKind: string, value: unknown) => ({ objectKind, fetchState: "fetched", remote: null, local: value });

test("a needs-decision Issue of a backlog kept only in the app, with no Task, still ends in ask (without a URL)", () => {
  const db = {
    getWorkspaceBacklogSource: () => ({ service: "switchboard", host: "local", repository: "ws" }),
    listBacklogRecords: (_s: unknown, kind: string) => (kind === "issue" ? [record("issue", { number: 3, url: "", parent: null, labels: ["needs-decision"] })] : []),
    sqlite: { query: () => ({ get: () => null }) },
  } as never;
  const [c] = waitChains(rtask("A", { waits: [fwait("issue#3")] }), chainFactsOf(db, "/nonexistent"));
  expect(c!.steps.at(-1)).toMatchObject({ kind: "ask" });
});

test("the waiting PBI Task is newer than the Task working on the child: the way still reaches that Task", () => {
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE tasks (id TEXT, workspace_id TEXT, archived_at INTEGER, stage_issue INTEGER, created_at INTEGER)");
  sqlite.run("INSERT INTO tasks VALUES ('B', 'ws', NULL, 11, 1), ('A', 'ws', NULL, 10, 2)");
  const a = rtask("A", { waits: [fwait("pr#1")] });
  const b = rtask("B", { outcome: "needs_action" });
  const db = {
    getTask: (id: string) => (id === "A" ? a : b),
    getWorkspaceBacklogSource: () => ({ service: "github", host: "github.com", repository: "o/r" }),
    listBacklogRecords: (_s: unknown, kind: string) => (kind === "issue" ? [record("issue", { number: 11, url: "", parent: 10, labels: [] })] : [record("pull-request", { number: 1, closes: [11] })]),
    sqlite,
  } as never;
  const [c] = waitChains(a, chainFactsOf(db, "/nonexistent"));
  expect(c!.steps.at(-1)).toEqual({ kind: "ask", taskId: "B", url: null });
});

test("an ended owner does not hide the Issue that asks the person: the way ends in ask", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { outcome: "done" as never, reviewedAt: 1 as never });
  const [c] = waitChains(a, facts([a, b], { owners: { "pr#1": { taskId: "B", url: null, decision: { url: "https://x/issues/11" } } } }));
  expect(c!.steps.at(-1)).toEqual({ kind: "ask", taskId: null, url: "https://x/issues/11" });
});
