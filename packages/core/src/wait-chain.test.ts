import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskLane, type BacklogIssueData, type BacklogSource, type Job, type Task, type WaitRecord } from "@switchboard/protocol";
import { readStoredBacklog } from "./backlog-stored.ts";
import { Db } from "./db.ts";
import { CHAIN_MAX_HOPS, chainFactsOf, jobPlace, jobRun, pbiChains, pbiHoldOf, waitChains, type ChainFacts, type ChainOwner, type ChainPbi } from "./wait-chain.ts";

const wait = (kind: WaitRecord["kind"], key: string, since = 1000): WaitRecord => ({ kind, key, label: key, since, until: Number.MAX_SAFE_INTEGER });
/** Only what the lane and the way read: the status, the outcome and the waits. */
const task = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, title: `Task ${id}`, workspaceId: "ws", status: "done", outcome: "waits", reviewedAt: null, queuedAt: null, resumeAt: null, statusAt: 7000, waits: [], ...over }) as unknown as Task;
const job = (id: number, over: Partial<Job> = {}): Job => ({ id, kind: "local-ci", taskId: "A", pr: 7, status: "running", startedAt: 500, endedAt: null, ...over }) as unknown as Job;

function facts(tasks: Task[], o: { owners?: Record<string, Omit<ChainOwner, "pbi"> & { pbi?: number | null }>; pbis?: Record<number, ChainPbi>; jobs?: Job[]; verdicts?: Record<number, "none" | "normal" | "long">; running?: Array<{ name: string; taskId: string | null; startedAt: string }>; waiting?: Array<{ name: string; taskId: string | null; queuedAt: string }> } = {}): ChainFacts {
  return {
    taskOf: (id) => tasks.find((t) => t.id === id) ?? null,
    ownerOf: (_ws, kind, n) => { const w = o.owners?.[`${kind}#${n}`]; return w ? { pbi: null, ...w } : null; },
    pbiOf: (_ws, n) => o.pbis?.[n] ?? null,
    jobOf: (id) => o.jobs?.find((j) => j.id === id) ?? null,
    verdictOf: (j) => o.verdicts?.[j.id] ?? "none",
    heavy: () => ({ running: (o.running ?? []) as never, beside: [], waiting: (o.waiting ?? []) as never }),
  };
}

const onPr = (n: number) => wait("depends", `pr#${n}`);

test("相手の持ち主が要対応なら、待ち → Task → その Task の問いで終わる", () => {
  const a = task("A", { waits: [onPr(1)] });
  const b = task("B", { status: "waiting" });
  const chains = waitChains(a, facts([a, b], { owners: { "pr#1": { taskId: "B", url: "https://x/pull/1", decision: null } } }));
  expect(chains).toEqual([{ from: "task", key: "pr#1", steps: [
    { kind: "wait", wait: { kind: "depends", key: "pr#1", label: "pr#1", since: 1000 }, url: "https://x/pull/1" },
    { kind: "task", taskId: "B", title: "Task B", state: "needs", since: 7000 },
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
    verdicts: { 4: "long" },
    running: [{ name: "local-ci acme/app#9", taskId: "C", startedAt: "2026-12-05T00:00:00.000Z" }, { name: "typecheck", taskId: null, startedAt: "2026-12-05T00:01:00.000Z" }],
    waiting: [{ name: "local-ci acme/app#8", taskId: "Z", queuedAt: "2026-12-05T00:02:00.000Z" }, { name: "local-ci acme/app#7", taskId: "A", queuedAt: "2026-12-05T00:03:00.000Z" }],
  }));
  expect(chain!.steps).toEqual([
    { kind: "job", id: 4, jobKind: "local-ci", pr: 7, status: "running", position: 2, since: 500, endedAt: null, verdict: "long" },
    { kind: "holder", name: "local-ci acme/app#9", taskId: "C", title: "別の Task", since: Date.parse("2026-12-05T00:00:00.000Z") },
    { kind: "holder", name: "typecheck", taskId: null, title: null, since: Date.parse("2026-12-05T00:01:00.000Z") },
  ]);
});

test("枠を待っていない仕事は job の段（position なし）で終わり、記録の無い仕事は unknown で止まる。date と stop は待ちの段で終わる", () => {
  const a = task("A", { waits: [wait("job", "job#4"), wait("job", "job#5"), wait("date", "after:2026-12-06"), wait("stop", "s1:x"), wait("person", "person"), wait("resume", "resume")] });
  const chains = waitChains(a, facts([a], { jobs: [job(4)] }));
  expect(chains.map((c) => c.key)).toEqual(["job#4", "job#5", "after:2026-12-06", "s1:x"]);
  expect(chains[0]!.steps).toEqual([{ kind: "job", id: 4, jobKind: "local-ci", pr: 7, status: "running", position: null, since: 500, endedAt: null, verdict: "none" }]);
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
    ownerOf: () => ({ taskId: "B", url: null, decision: null, pbi: null }),
    pbiOf: () => null,
    jobOf: () => null,
    verdictOf: () => "none",
    heavy: () => ({ running: [], beside: [], waiting: [] }),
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

const pbi = (over: Partial<ChainPbi> = {}): ChainPbi => ({ number: 11, title: "PBI の題", url: "https://x/issues/11", status: "In review", unchecked: 2, decision: false, confirm: 0, ...over });
const ended = (id: string) => task(id, { outcome: "done" as never, reviewedAt: 1 as never });
const pbiStep = { kind: "pbi" as const, number: 11, title: "PBI の題", url: "https://x/issues/11", status: "In review", unchecked: 2 };

test("an ended owner whose PBI asks the person ends in pbi → ask (a decision or an own check)", () => {
  const a = task("A", { waits: [onPr(1)] });
  const owners = { "pr#1": { taskId: "B", url: null, decision: { url: "https://x/issues/11" }, pbi: 11 } };
  for (const asking of [{ decision: true }, { confirm: 1 }]) {
    const [c] = waitChains(a, facts([a, ended("B")], { owners, pbis: { 11: pbi(asking) } }));
    expect(c!.steps.slice(1)).toEqual([{ kind: "task", taskId: "B", title: "Task B", state: "ended", since: 7000 }, pbiStep, { kind: "ask", taskId: null, url: "https://x/issues/11" }]);
  }
});

test("an ended owner whose PBI asks nothing ends at the pbi step, with its Status and unchecked count", () => {
  const a = task("A", { waits: [onPr(1)] });
  const owners = { "pr#1": { taskId: "B", url: null, decision: null, pbi: 11 } };
  const [c] = waitChains(a, facts([a, ended("B")], { owners, pbis: { 11: pbi() } }));
  expect(c!.steps.map((s) => s.kind)).toEqual(["wait", "task", "pbi"]);
  expect(c!.steps.at(-1)).toEqual(pbiStep);
  const [none] = waitChains(a, facts([a, ended("B")], { owners, pbis: { 11: pbi({ status: null, unchecked: 0 }) } }));
  expect(none!.steps.at(-1)).toEqual({ ...pbiStep, status: null, unchecked: 0 });
});

test("an ended owner whose Task Issue asks for a decision ends in that question, after the PBI step when the PBI asks nothing", () => {
  const a = task("A", { waits: [onPr(1)] });
  const owners = { "pr#1": { taskId: "B", url: null, decision: { url: "https://x/issues/12" }, pbi: 11 } };
  const [c] = waitChains(a, facts([a, ended("B")], { owners, pbis: { 11: pbi() } }));
  expect(c!.steps.slice(2)).toEqual([pbiStep, { kind: "ask", taskId: null, url: "https://x/issues/12" }]);
  const [unstored] = waitChains(a, facts([a, ended("B")], { owners }));
  expect(unstored!.steps.slice(2)).toEqual([{ kind: "ask", taskId: null, url: "https://x/issues/12" }]);
});

test("an ended owner whose PBI is not stored still ends in unknown", () => {
  const a = task("A", { waits: [onPr(1)] });
  const [c] = waitChains(a, facts([a, ended("B")], { owners: { "pr#1": { taskId: "B", url: null, decision: null, pbi: 11 } } }));
  expect(c!.steps.at(-1)).toEqual({ kind: "end", why: "unknown" });
});

test("a wait for the PBI the Task itself runs shows the PBI, not another ended Task of it", () => {
  const a = task("A", { waits: [wait("depends", "issue#11")], stage: { issue: 11, action: "implement" } as never });
  const [c] = waitChains(a, facts([a, ended("B")], { owners: { "issue#11": { taskId: "B", url: null, decision: null, pbi: 11 } }, pbis: { 11: pbi() } }));
  expect(c!.steps).toEqual([{ kind: "wait", wait: { kind: "depends", key: "issue#11", label: "issue#11", since: 1000 }, url: "https://x/issues/11" }, pbiStep]);
  const [missing] = waitChains(a, facts([a]));
  expect(missing!.steps.map((s) => s.kind)).toEqual(["wait", "end"]);
  // a Task Issue resolves to its parent PBI: the wait does not link to the PBI's page as if it were that Issue
  const t = task("T", { waits: [wait("depends", "issue#12")], stage: { issue: 12, action: "implement" } as never });
  const [child] = waitChains(t, facts([t], { pbis: { 12: pbi() } }));
  expect(child!.steps).toEqual([{ kind: "wait", wait: { kind: "depends", key: "issue#12", label: "issue#12", since: 1000 }, url: null }, pbiStep]);
});

test("the stored PBI gives its Status, unchecked count and asks, and a Task number gives its parent PBI", () => {
  const body = "## 到達点 / 受け入れ条件\n- [x] 済み\n- [ ] 手で見る（利用者確認: 画面）\n- [ ] もう 1 件\n";
  const db = {
    getWorkspaceBacklogSource: () => ({ service: "github", host: "github.com", repository: "o/r" }),
    listBacklogRecords: (_s: unknown, kind: string) => kind === "issue"
      ? [record("issue", { number: 11, title: "親", url: "", parent: null, labels: ["type:pbi"], body }), record("issue", { number: 12, title: "子", url: "", parent: 11, labels: [], body: "" })]
      : kind === "project-item" ? [record("project-item", { issue: 11, fields: { Status: "In review" } })] : [],
  } as never;
  const expected = { number: 11, title: "親", url: "https://github.com/o/r/issues/11", status: "In review", unchecked: 2, decision: false, confirm: 1 };
  expect(chainFactsOf(db, "/nonexistent").pbiOf("ws", 11)).toEqual(expected);
  expect(chainFactsOf(db, "/nonexistent").pbiOf("ws", 12)).toEqual(expected);
  expect(chainFactsOf(db, "/nonexistent").pbiOf("ws", 99)).toBeNull();
});

/** A stored workspace where PBI 11 ran the Task `last`, with the comments of PBI 11 and the stored PRs; the PBI is open unless told. */
function pbiDb(o: { last: string; comments?: string[]; pbi?: Partial<BacklogIssueData> | null; pulls?: Array<{ number: number; state: string }> }) {
  const records = [
    { externalId: "PVTI_11", ...record("project-item", { issue: 11, owner: "o", project: 1, fields: { Status: "Ready" } }) },
    ...(o.pbi === null ? [] : [{ externalId: "I_11", ...record("issue", { number: 11, title: "PBI", url: "", state: "OPEN", labels: ["type:pbi"], body: "", parent: null, subIssues: [], ...o.pbi }) }]),
    ...(o.comments ?? []).map((body, i) => ({ externalId: `C_${i}`, ...record("comment", { issue: 11, body, createdAt: `2026-12-0${i + 1}T00:00:00Z` }) })),
    ...(o.pulls ?? []).map((p) => ({ externalId: `PR_${p.number}`, ...record("pull-request", { number: p.number, state: p.state, isDraft: false, labels: [], closes: [], mergedAt: null, closedAt: null, updatedAt: "2026-12-05T00:00:00Z" }) })),
  ];
  return {
    lastStageTask: () => ({ id: o.last }),
    getWorkspaceBacklogSource: () => ({ service: "github", host: "github.com", repository: "o/r", project: { owner: "o", number: 1 } }),
    listBacklogRecords: (_s: unknown, kind?: string) => (kind ? records.filter((r) => r.objectKind === kind) : records),
    listBacklogAnswerOperations: () => [],
    listPendingBacklogOperations: () => [],
    endedStageRanAt: () => false,
    backlogOperationTask: () => null,
  } as never;
}
const released = (waits: string) => `<!-- pbi-complete:release waits=${waits} -->`;
const stage = { issue: 11, action: "complete" } as never;

test("a PBI waiting for an open PR holds its newest ended stage Task: pr#N, and a way from the PBI's wait", () => {
  const t = ended("A") as Task;
  const a = { ...t, stage } as Task;
  const db = pbiDb({ last: "A", comments: [released("7335")], pulls: [{ number: 7335, state: "OPEN" }] });
  const hold = pbiHoldOf(db, a, {});
  expect(hold).toEqual({ pbi: 11, at: Date.parse("2026-12-01T00:00:00Z"), keys: ["pr#7335"] });
  const chains = pbiChains(a, hold!, facts([a], { owners: { "pr#7335": { taskId: null, url: "https://x/pull/7335", decision: null } } }));
  expect(chains).toEqual([{ from: "pbi", key: "pr#7335", steps: [
    { kind: "wait", wait: { kind: "depends", key: "pr#7335", label: "pr#7335", since: Date.parse("2026-12-01T00:00:00Z") }, url: "https://x/pull/7335" },
    { kind: "end", why: "unknown" },
  ] }]);
  expect(waitChains(a, facts([a]))).toEqual([]);
});

test("pbiHoldOf: no hold for a closed PBI, a closed PR, a newer stage Task, a Task that has not ended, a later mark or an unstored PBI", () => {
  const a = { ...ended("A"), stage } as Task;
  const open = [{ number: 7335, state: "OPEN" }];
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335")], pulls: open }), a, {})).not.toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335")], pulls: open, pbi: { state: "CLOSED" } }), a, {})).toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335")], pulls: [{ number: 7335, state: "MERGED" }] }), a, {})).toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "B", comments: [released("7335")], pulls: open }), a, {})).toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335")], pulls: open }), { ...a, status: "running", outcome: "unknown" } as Task, {})).toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335"), "<!-- pbi-complete:claim abc -->"], pulls: open }), a, {})).toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335")], pulls: open, pbi: null }), a, {})).toBeNull();
  expect(pbiHoldOf(pbiDb({ last: "A", comments: [released("7335")], pulls: open }), { ...a, stage: null } as Task, {})).toBeNull();
});

test("jobRun: a local-ci run named for another PR is not this job's run (the same Task's run of PR 5 is no run of PR 4's job)", () => {
  // the audit case: PR 4's local-ci runs off the host (no slot entry), PR 5's holds a slot under its PR's name
  const pr5 = { pid: process.pid, name: "local-ci owner/repo#5", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:03:00.000Z", startedAt: "2026-12-05T00:03:00.000Z" };
  const facts = { heavy: () => ({ running: [pr5] as never, beside: [] as never, waiting: [] as never }) };
  expect(jobRun(job(4, { kind: "local-ci", pr: 4 }), facts)).toBeNull();
  expect(jobRun(job(5, { kind: "local-ci", pr: 5 }), facts)).toBe(pr5);
  // the same for a waiter: PR 5's queued run does not make PR 4's job wait for a slot
  const queued = { name: "local-ci owner/repo#5", taskId: "A", queuedAt: "2026-12-05T00:03:00.000Z" };
  expect(jobPlace(job(4, { kind: "local-ci", pr: 4 }), { heavy: () => ({ running: [], beside: [], waiting: [queued] as never }) })).toBeNull();
});

test("a way's job step carries the job's end and its verdict (none unless the job runs and has a run)", () => {
  const a = task("A", { waits: [wait("job", "job#4")] });
  const ended = job(4, { status: "pass", startedAt: 500, endedAt: 900 });
  expect(waitChains(a, facts([a], { jobs: [ended] }))[0]!.steps).toEqual([{ kind: "job", id: 4, jobKind: "local-ci", pr: 7, status: "pass", position: null, since: 500, endedAt: 900, verdict: "none" }]);
});

test("jobPlace: 枠待ちの 2 番目の仕事は 2。memoryOnly の待ちは順番に数えず、その仕事は null", () => {
  const queued = (name: string, taskId: string, queuedAt: string, memoryOnly = false) => ({ name, taskId, queuedAt, memoryOnly });
  const withWaiting = (waiting: unknown[]) => ({ heavy: () => ({ running: [], beside: [], waiting: waiting as never }) });
  const second = withWaiting([queued("local-ci acme/app#8", "Z", "2026-12-05T00:02:00.000Z"), queued("local-ci acme/app#7", "A", "2026-12-05T00:03:00.000Z")]);
  expect(jobPlace(job(4), second)).toBe(2);
  // a memory-only waiter queued earlier does not count ahead: the job is first in the line for a slot
  const memory = withWaiting([queued("review acme/app#8", "A", "2026-12-05T00:01:00.000Z", true), queued("local-ci acme/app#7", "A", "2026-12-05T00:03:00.000Z")]);
  expect(jobPlace(job(4, { kind: "local-ci" }), memory)).toBe(1);
  // the job's own memory-only waiter gets no place
  expect(jobPlace(job(4, { kind: "review" }), withWaiting([queued("review acme/app#7", "A", "2026-12-05T00:03:00.000Z", true)]))).toBeNull();
});

test("jobPlace: 終わった仕事と枠の状態が読めない仕事は null", () => {
  const waiting = [{ name: "local-ci acme/app#7", taskId: "A", queuedAt: "2026-12-05T00:03:00.000Z", memoryOnly: false }];
  expect(jobPlace(job(4, { status: "pass" }), { heavy: () => ({ running: [], beside: [], waiting: waiting as never }) })).toBeNull();
  expect(jobPlace(job(4), { heavy: () => null })).toBeNull();
  expect(jobPlace(job(4), { heavy: () => ({ running: [], beside: [], waiting: waiting as never }) })).toBe(1);
});

test("jobRun: a running job's run is found in the slots or beside them, by jobPlace's match; other Tasks, finished jobs and an unreadable state give null", () => {
  const holding = { pid: process.pid, name: "local-ci acme/app#7", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:03:00.000Z", startedAt: "2026-12-05T00:03:00.000Z" };
  const beside = { pid: process.pid, name: "review acme/app#8", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:04:00.000Z", startedAt: "2026-12-05T00:04:00.000Z" };
  const state = (running: unknown[], besideRuns: unknown[] = []) => ({ heavy: () => ({ running: running as never, beside: besideRuns as never, waiting: [] }) });
  expect(jobRun(job(4, { kind: "local-ci" }), state([holding]))).toBe(holding);
  expect(jobRun(job(4, { kind: "review" }), state([holding], [beside]))).toBe(beside);
  // a run of another Task, or of another kind, is not this job's
  expect(jobRun(job(4, { kind: "local-ci", taskId: "B" }), state([holding], [beside]))).toBeNull();
  expect(jobRun(job(4, { kind: "gate" }), state([holding], [beside]))).toBeNull();
  // a finished job has no run, and neither has a job when the slots' state cannot be read
  expect(jobRun(job(4, { kind: "local-ci", status: "pass" }), state([holding]))).toBeNull();
  expect(jobRun(job(4, { kind: "local-ci" }), { heavy: () => null })).toBeNull();
});

test("jobRun: a job waiting for a slot does not take the run of its Task's other job of the same kind", () => {
  const holding = { pid: 1, name: "local-ci acme/app#7", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:00:00.000Z", startedAt: "2026-12-05T00:00:00.000Z" };
  const waiting = { pid: 2, name: "local-ci acme/app#8", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:40:00.000Z", reason: "slot" };
  const facts = { heavy: () => ({ running: [holding] as never, beside: [] as never, waiting: [waiting] as never }) };
  expect(jobRun(job(2, { kind: "local-ci", pr: 8 }), facts)).toBeNull();
});

test("jobRun: the newer of two reviews of one Task does not take the older review's run; a review's runner tells them apart", () => {
  const old = { pid: 1, name: "review codex", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:00:00.000Z", startedAt: "2026-12-05T00:00:00.000Z" };
  const fresh = { pid: 2, name: "review claude", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:40:00.000Z", startedAt: "2026-12-05T00:40:00.000Z" };
  const facts = { heavy: () => ({ running: [] as never, beside: [old, fresh] as never, waiting: [] as never }) };
  expect(jobRun(job(2, { kind: "review", runner: "claude" }), facts)).toBe(fresh);
  expect(jobRun(job(2, { kind: "review", runner: "codex" }), facts)).toBe(old);
  // a review with no runner named cannot tell the two apart: no run
  expect(jobRun(job(2, { kind: "review" }), facts)).toBeNull();
  // a review whose only same-kind run is still queued has no run
  const queued = { pid: 3, name: "review claude", taskId: "A", cwd: "/x", queuedAt: "2026-12-05T00:41:00.000Z", reason: "slot" };
  const onlyWaiting = { heavy: () => ({ running: [] as never, beside: [] as never, waiting: [queued] as never }) };
  expect(jobRun(job(2, { kind: "review", runner: "claude" }), onlyWaiting)).toBeNull();
});

const SRC: BacklogSource = { service: "github", host: "github.com", repository: "o/r", project: { owner: "o", number: 1 } };
const PBI = 11;
/** The PBI and the other side of its wait, as one case's records hold them. */
type Case = {
  waits?: string; after?: string; labels?: string[]; status?: string; active?: number[]; subIssues?: number[];
  pulls?: Array<{ number: number; isDraft?: boolean; labels?: string[] }>;
  issues?: Array<{ number: number; state?: string; labels?: string[]; parent?: number; comments?: string[] }>;
};
const dir = mkdtempSync(join(tmpdir(), "switchboard-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let cases = 0;
/** A real database holding one stored workspace, read by both the backlog and the Task's screen. */
function both(c: Case) {
  const db = new Db(join(dir, `${++cases}.db`));
  const ws = db.upsertWorkspace({ path: join(dir, `ws${cases}`), name: "ws", kind: "repo" });
  db.setWorkspaceBacklogSource(ws.id, SRC);
  const at = "2026-12-01T00:00:00Z";
  const issue = (number: number, more: Record<string, unknown>) => ({ objectKind: "issue" as const, externalId: `I_${number}`, fetchState: "fetched" as const, remote: { number, title: `Issue ${number}`, url: "", state: "OPEN", stateReason: null, body: "", labels: [], milestone: null, parent: null, subIssues: [], createdAt: at, updatedAt: at, closedAt: null, ...more } as never });
  const mark = `<!-- pbi-complete:release${c.waits ? ` ${c.waits}` : ""}${c.after ? ` after=${c.after}` : ""} -->`;
  db.putBacklogSnapshot(SRC, {
    cursor: null, syncedAt: 1,
    records: [
      issue(PBI, { labels: ["type:pbi", ...(c.labels ?? [])], subIssues: c.subIssues ?? [] }),
      { objectKind: "comment" as const, externalId: "C_wait", fetchState: "fetched" as const, remote: { issue: PBI, body: mark, createdAt: at } as never },
      { objectKind: "project-item" as const, externalId: "P_11", fetchState: "fetched" as const, remote: { issue: PBI, owner: "o", project: 1, fields: { Status: c.status ?? "Ready" } } as never },
      ...(c.issues ?? []).flatMap((i) => [
        issue(i.number, { state: i.state ?? "OPEN", labels: i.labels ?? [], parent: i.parent ?? null }),
        ...(i.comments ?? []).map((body, k) => ({ objectKind: "comment" as const, externalId: `C_${i.number}_${k}`, fetchState: "fetched" as const, remote: { issue: i.number, body, createdAt: at } as never })),
      ]),
      ...(c.pulls ?? []).map((p) => ({ objectKind: "pull-request" as const, externalId: `PR_${p.number}`, fetchState: "fetched" as const, remote: { number: p.number, state: "OPEN", isDraft: p.isDraft ?? false, labels: p.labels ?? [], closes: [], mergeCommit: null, updatedAt: at, files: null, closedAt: null, mergedAt: null, head: null } as never })),
    ],
  });
  const t = { ...ended("tsk_stage"), workspaceId: ws.id, stage } as Task;
  db.insertTask({ ...t, title: "t", runner: "codex", executionMode: "local", cwd: ws.path, scope: [ws.path], origin: "switchboard", sourceCloudTaskId: null, permissionMode: "auto", outcome: "unknown", reviewedAt: null, archivedAt: null, runnerSessionId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, effort: null, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, workspaceReason: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, cloudSession: null, createdAt: 1, updatedAt: 7000 } as never);
  const work = { active: (n: number) => !!c.active?.includes(n), parked: () => false };
  return (now: number) => {
    const item = readStoredBacklog(db, ws, { ...work, now }).items.find((i) => i.number === PBI)!;
    const backlog = item.waits.filter((w) => w.state !== "met").map((w) => `${w.kind}#${w.number}`);
    if (item.waitsUntil && !item.waitsUntil.met) backlog.push(`after:${item.waitsUntil.at}`);
    return { backlog, screen: pbiHoldOf(db, t, work, now)?.keys ?? [] };
  };
}
const NOW = Date.parse("2026-12-05T00:00:00Z");
/** A PBI that yielded to the Task 21 of PBI 20 on an overlap. */
const overlap = (active: number[], claim?: string): Case => ({ waits: "overlap=21", active, issues: [{ number: 20, labels: ["type:pbi"], comments: claim ? [claim] : [] }, { number: 21, parent: 20 }] });

test.each<[string, Case, string[]]>([
  ["an open PR", { waits: "waits=30", pulls: [{ number: 30 }] }, ["pr#30"]],
  ["a Draft PR", { waits: "waits=30", pulls: [{ number: 30, isDraft: true }] }, []],
  ["a PR that asks for a decision", { waits: "waits=30", pulls: [{ number: 30, labels: ["needs-decision"] }] }, []],
  ["a closed Issue", { waits: "waits=40", issues: [{ number: 40, state: "CLOSED" }] }, []],
  ["an overlap whose other PBI is at work", overlap([20]), ["issue#21"]],
  ["an overlap whose other PBI no session works on", overlap([]), []],
  ["an overlap whose other PBI a claim holds", overlap([], "<!-- pbi-complete:claim abc -->"), ["issue#21"]],
  ["a PBI that asks for a decision", { waits: "waits=30", labels: ["needs-decision"], pulls: [{ number: 30 }] }, []],
])("the backlog's waits and the Task screen's keys are the same: %s", (_name, c, keys) => {
  expect(both(c)(NOW)).toEqual({ backlog: keys, screen: keys });
});

test("a Task's open question holds an in-progress PBI's waits on both screens, not a Ready one's; a PBI before Ready shows none", () => {
  const asking: Case = { waits: "waits=30", pulls: [{ number: 30 }], subIssues: [12], issues: [{ number: 12, parent: PBI, labels: ["needs-decision"] }] };
  expect(both({ ...asking, status: "In progress" })(NOW)).toEqual({ backlog: [], screen: [] });
  expect(both({ ...asking, status: "Ready" })(NOW)).toEqual({ backlog: ["pr#30"], screen: ["pr#30"] });
  expect(both({ ...asking, status: "Backlog" })(NOW)).toEqual({ backlog: [], screen: [] });
});

test("a date the PBI waits for is a key until it comes, and its way is the wait alone", () => {
  const date = "2026-12-05T09:00:00+09:00";
  const read = both({ after: date });
  expect(read(Date.parse(date) - 1)).toEqual({ backlog: [`after:${date}`], screen: [`after:${date}`] });
  expect(read(Date.parse(date))).toEqual({ backlog: [], screen: [] });
  const a = { ...ended("A"), stage } as Task;
  expect(pbiChains(a, { at: 1000, keys: [`after:${date}`] }, facts([a]))).toEqual([{ from: "pbi", key: `after:${date}`, steps: [
    { kind: "wait", wait: { kind: "date", key: `after:${date}`, label: `after:${date}`, since: 1000 }, url: null },
  ] }]);
});

test("pbiHoldOf: the newest stage Task holds in every lane but the running one, a wait its stop mark makes 要対応 included", () => {
  const db = pbiDb({ last: "A", comments: [released("7335")], pulls: [{ number: 7335, state: "OPEN" }] });
  const a = { ...ended("A"), reviewedAt: null, stage } as Task;
  const keys = (over: object) => pbiHoldOf(db, { ...a, ...over } as Task, {})?.keys;
  expect(keys({ outcome: "needs_action" })).toEqual(["pr#7335"]);
  // 待機中 by the record alone; with its stop's conditions all met the lists show it as 要対応
  const waiting = { ...a, outcome: "waits", waits: [] } as Task;
  expect(taskLane(waiting)).toBe("waits");
  expect(taskLane(waiting, { state: "waiting", conditions: [{ key: "pr#29", met: true }] } as never, NOW)).toBe("needs");
  expect(keys({ outcome: "waits", waits: [] })).toEqual(["pr#7335"]);
  expect(keys({ status: "running", outcome: "unknown" })).toBeUndefined();
  expect(keys({ outcome: "waits", queuedAt: 1 })).toBeUndefined();
});
