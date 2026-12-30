import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskLane, type BacklogIssueData, type BacklogSource, type Task, type TaskOverview } from "@switchboard/protocol";
import { QUEUE_KEY } from "./backlog-queue.ts";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, SCRIPT, fakeAdapter, startServer } from "./api-test-harness.ts";
import { StopReport } from "./stops.ts";
import type { summarizeTask } from "./task-summary.ts";

const SRC: BacklogSource = { service: "github", host: "github.com", repository: "acme/overview", project: { owner: "acme", number: 1 } };
const issue = (number: number, more: Partial<BacklogIssueData> = {}): BacklogIssueData => ({ number, title: `Issue ${number}`, url: "", state: "OPEN", stateReason: null, body: "", labels: ["type:task"], milestone: null, parent: null, subIssues: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", closedAt: null, ...more });
const PBI = ["## ユーザーストーリー", "利用者として、状況を読みたい。", "", "## 到達点 / 受け入れ条件", ...[1, 2, 3, 4, 5, 6].map((n) => `- [${n <= 2 ? "x" : " "}] ${n}. 条件 ${n}`)].join("\n");
const pull = (number: number, closes: number[]) => ({ number, state: "OPEN", isDraft: false, labels: [], closes, mergeCommit: null, updatedAt: "2026-12-02T00:00:00Z", files: null, closedAt: null, mergedAt: null, head: null });
const mkTask = (id: string, workspaceId: string | null, stage: Task["stage"], title = "t"): Task => {
  const at = Date.now();
  return { id, workspaceId, title, stage, runner: "claude", cwd: "/x", scope: ["/x"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};

let home: string;
let core: Awaited<ReturnType<typeof startServer>>;
let base: string;
const ghCalls: string[][] = [];
// the summary's answer by hand: what it does and how often it was asked
const summarize = { mode: "ok" as "ok" | "fail" | "hold", calls: 0, release: () => {} };
const overview = async (id: string) => (await fetch(`${base}/api/tasks/${id}/overview`)).json() as Promise<TaskOverview>;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "switchboard-test-"));
  // a gh that fails the test when anything asks it: the overview reads stored values only
  const gh = async (args: string[]) => { ghCalls.push(args); throw new Error(`gh was called: ${args.join(" ")}`); };
  core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, dryRunRestart: true, gh, summarize: (async (_input: unknown, opts: Parameters<typeof summarizeTask>[1]) => {
    summarize.calls++;
    if (summarize.mode === "fail") throw new Error("runner is down");
    if (summarize.mode === "hold") await new Promise<void>((r) => (summarize.release = r));
    // the summary turn reports its usage the way the real one does: the session it ran in rides with it
    opts.onUsage?.("codex", { t: "usage", source: "reported", model: "m", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.003 }, "sess-summary");
    return { now: "いま", next: "つぎ", done: ["済"], changes: [], runner: "codex", model: "m" };
  }) as never });
  base = `http://127.0.0.1:${core.server.port}`;
  const ws = core.db.upsertWorkspace({ path: join(home, "overview-ws"), name: "overview", kind: "repo" });
  core.db.setWorkspaceBacklogSource(ws.id, SRC);
  core.db.putBacklogSnapshot(SRC, {
    cursor: null, syncedAt: 4242,
    records: [
      { objectKind: "issue", externalId: "I_1", remote: issue(7131, { title: "PBI", body: PBI, labels: ["type:pbi"], subIssues: [7133, 7134, 7135] }), fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_3", remote: issue(7133, { title: "core" }), fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_4", remote: issue(7134, { title: "web", state: "CLOSED" }), fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_5", remote: issue(7135, { title: "summary" }), fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_7", remote: issue(7140, { title: "waiting PBI", body: PBI, labels: ["type:pbi"] }), fetchState: "fetched" },
      { objectKind: "comment", externalId: "C_1", remote: { issue: 7140, body: "<!-- pbi-complete:release waits=9001 -->", createdAt: "2026-12-03T00:00:00Z" } as never, fetchState: "fetched" },
      { objectKind: "project-item", externalId: "P_7", remote: { issue: 7140, owner: "acme", project: 1, fields: { Status: "Ready" } } as never, fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_8", remote: issue(7141, { title: "dated PBI", labels: ["type:pbi"] }), fetchState: "fetched" },
      { objectKind: "project-item", externalId: "P_8", remote: { issue: 7141, owner: "acme", project: 1, fields: { Status: "Ready" } } as never, fetchState: "fetched" },
      { objectKind: "comment", externalId: "C_2", remote: { issue: 7141, body: "<!-- pbi-complete:release after=2999-01-01T00:00:00Z -->", createdAt: "2026-12-03T00:00:00Z" } as never, fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_9", remote: issue(7142, { title: "yielding PBI", labels: ["type:pbi"] }), fetchState: "fetched" },
      { objectKind: "project-item", externalId: "P_9", remote: { issue: 7142, owner: "acme", project: 1, fields: { Status: "Ready" } } as never, fetchState: "fetched" },
      { objectKind: "comment", externalId: "C_3", remote: { issue: 7142, body: "<!-- pbi-complete:release overlap=7144 -->", createdAt: "2026-12-03T00:00:00Z" } as never, fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_10", remote: issue(7143, { title: "working PBI", labels: ["type:pbi"] }), fetchState: "fetched" },
      { objectKind: "issue", externalId: "I_11", remote: issue(7144, { title: "its Task", parent: 7143 }), fetchState: "fetched" },
      { objectKind: "pull-request", externalId: "PR_9", remote: pull(9001, [7133]) as never, fetchState: "fetched" },
    ],
  });
  core.db.insertTask(mkTask("tsk_stage", ws.id, { issue: 7131, action: "complete" }));
  core.db.insertTask(mkTask("tsk_held", ws.id, { issue: 7140, action: "complete" }));
  core.db.insertTask(mkTask("tsk_missing", ws.id, { issue: 9999, action: "complete" }));
  core.db.insertTask(mkTask("tsk_plain", null, null));
  core.db.insertTask(mkTask("tsk_cloud", null, null));
  core.db.sqlite.query("UPDATE tasks SET execution_mode = 'cloud' WHERE id = ?").run("tsk_cloud");
  const t0 = Date.now() - 1_000_000;
  core.db.appendEventAt("tsk_stage", { t: "message.delta", role: "user", text: "PBI #7131 を進めて" }, t0);
  core.db.appendEventAt("tsk_stage", { t: "tool.call", id: "c1", name: "Bash", summary: "ops-kit backlog view #7133" }, t0 + 10);
  core.db.appendEventAt("tsk_stage", { t: "session.end", status: "ok", summary: "done" }, t0 + 20);
  core.db.appendEventAt("tsk_missing", { t: "message.delta", role: "user", text: "9999 を進めて" }, t0);
  core.db.appendEventAt("tsk_plain", { t: "message.delta", role: "user", text: "ただの依頼" }, t0);
});

afterAll(async () => {
  await core.stop();
  rmSync(home, { recursive: true, force: true });
});

test("保存した PBI の工程の Task: ねらい・受け入れ条件 6 行・子 Task 3 件が入り、保存した時刻が出る", async () => {
  const o = await overview("tsk_stage");
  const b = o.what.backlog!;
  expect(b.aim).toBe("利用者として、状況を読みたい。");
  expect(b.criteria).toHaveLength(6);
  expect(b.criteria.filter((c) => c.checked)).toHaveLength(2);
  expect(b.children.map((c) => [c.number, c.title, c.closed, c.pulls, c.current])).toEqual([[7133, "core", false, [{ number: 9001, state: "OPEN" }], true], [7134, "web", true, [], false], [7135, "summary", false, [], false]]);
  expect(b.children[0]!.firstAt).not.toBeNull();
  expect(b.children[2]!.firstAt).toBeNull();
  expect(b.fetchedAt).toBe(4242);
  expect(o.what.backlogMissing).toBe(false);
});

test("保存値が無い: 最初の依頼に落ちて backlogMissing。Issue に紐づかない Task は Backlog を持たない。gh は呼ばれない", async () => {
  const missing = await overview("tsk_missing");
  expect(missing.what).toMatchObject({ backlog: null, backlogMissing: true, firstRequest: "9999 を進めて" });
  expect(await overview("tsk_plain")).toMatchObject({ what: { backlog: null, backlogMissing: false, firstRequest: "ただの依頼" } });
  expect(ghCalls).toEqual([]);
});

test("工程でない Task: 題の頭の番号が写しにあれば PBI の中身と about、無ければ最初の依頼で backlogMissing は false。指揮の start だけが plain", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId;
  core.db.insertTask(mkTask("tsk_about", ws, null, "#7131 全体像を見直す"));
  core.db.insertTask(mkTask("tsk_about_gone", ws, null, "#9999 調べる"));
  core.db.appendEventAt("tsk_about_gone", { t: "message.delta", role: "user", text: "9999 を調べて" }, Date.now());
  core.db.insertTask(mkTask("tsk_conductor", ws, null));
  core.db.setTaskProvenance("tsk_conductor", { v: 1, process: null, processReason: "conductor start", bundle: { skills: null, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null } as never);
  const about = (await overview("tsk_about")).what;
  expect(about.kind).toEqual({ kind: "about", issue: 7131 });
  expect(about.backlog!.aim).toBe("利用者として、状況を読みたい。");
  expect(about.backlog!.criteria).toHaveLength(6);
  expect(about.backlog!.children.map((c) => c.number)).toEqual([7133, 7134, 7135]);
  expect((await overview("tsk_about_gone")).what).toMatchObject({ kind: null, backlog: null, backlogMissing: false, firstRequest: "9999 を調べて" });
  expect((await overview("tsk_conductor")).what.kind).toEqual({ kind: "plain" });
  expect((await overview("tsk_stage")).what.kind).toEqual({ kind: "stage", issue: 7131, action: "complete" });
  expect((await overview("tsk_plain")).what.kind).toBeNull();
  expect(ghCalls).toEqual([]);
});

test("無い Task と Cloud の Task は 404", async () => {
  expect((await fetch(`${base}/api/tasks/nope/overview`)).status).toBe(404);
  expect((await fetch(`${base}/api/tasks/tsk_cloud/overview`)).status).toBe(404);
});

test("events 1,000 件（会話の 1 ページ 200 件より多い）の Task: 数が入れた記録と一致し、記録を足すと応答が変わる", async () => {
  core.db.insertTask({ ...mkTask("tsk_big", null, null), status: "running" });
  const t0 = Date.now() - 500_000;
  // 10 turns of 100 records: 1 user + 40 tool calls (every 4th result fails, so no run of 3) + 40 results + 18 said + the end
  let n = 0;
  for (let turn = 0; turn < 10; turn++) {
    core.db.appendEventAt("tsk_big", { t: "message.delta", role: "user", text: `依頼 ${turn}` }, t0 + n++);
    for (let i = 0; i < 40; i++) {
      core.db.appendEventAt("tsk_big", { t: "tool.call", id: `c${turn}-${i}`, name: "Bash", summary: `cmd ${i}` }, t0 + n++);
      core.db.appendEventAt("tsk_big", { t: "tool.result", id: `c${turn}-${i}`, ok: i % 4 !== 0, summary: "" }, t0 + n++);
    }
    for (let i = 0; i < 18; i++) core.db.appendEventAt("tsk_big", { t: "status", text: "s" }, t0 + n++);
    core.db.appendEventAt("tsk_big", { t: "session.end", status: "ok", summary: `結果 ${turn}` }, t0 + n++);
  }
  expect(core.db.listEvents("tsk_big")).toHaveLength(1000);
  const o = await overview("tsk_big");
  expect(o.counts).toMatchObject({ turns: 10, tools: 400, toolFailures: 100, stops: 0, denials: 0 });
  expect(o.turns).toHaveLength(10);
  expect(o.lastSeq).toBe(1000);
  expect(o.now).not.toBeNull();
  core.db.appendEvent("tsk_big", { t: "tool.call", id: "late", name: "Edit", summary: "edit a.ts" });
  core.db.appendEvent("tsk_big", { t: "error", message: "boom" });
  const after = await overview("tsk_big");
  expect(after.counts.tools).toBe(401);
  expect(after.counts.turns).toBe(11);
  expect(after.now).toMatchObject({ turn: 11, lastTool: { name: "Edit", summary: "edit a.ts" } });
  expect(after.notable.at(-1)!.text).toBe("エラー: boom");
  expect(after.lastSeq).toBe(1002);
});

test("要約: 作る前は summary が null で sinceSummary は全部の tool 数。POST で作ると最新の seq と一緒に載り、sinceSummary は 0", async () => {
  summarize.mode = "ok";
  expect(await overview("tsk_stage")).toMatchObject({ summary: null, sinceSummary: 1 });
  const res = await fetch(`${base}/api/tasks/tsk_stage/overview/summary`, { method: "POST" });
  expect(res.status).toBe(200);
  const o = (await res.json()) as TaskOverview;
  expect(o.summary).toMatchObject({ summary: { now: "いま", next: "つぎ" }, seq: o.lastSeq, by: { runner: "codex", model: "m" }, error: null });
  expect(o.sinceSummary).toBe(0);
  expect(core.db.sqlite.query("SELECT runner, model, session FROM ledger WHERE task_id = 'tsk_stage' AND runner = 'codex'").all()).toEqual([{ runner: "codex", model: "m", session: "sess-summary" }]);
  expect(o).not.toHaveProperty("unchanged");
  // nothing new since: nothing is made, and the answer says so
  const calls = summarize.calls;
  const again = (await (await fetch(`${base}/api/tasks/tsk_stage/overview/summary`, { method: "POST" })).json()) as TaskOverview & { unchanged?: boolean };
  expect(again.unchanged).toBe(true);
  expect(summarize.calls).toBe(calls);
  core.db.appendEventAt("tsk_stage", { t: "tool.call", id: "c2", name: "Bash", summary: "ls" }, Date.now());
  expect((await overview("tsk_stage")).sinceSummary).toBe(1);
});

test("要約の POST: 失敗は 502 で理由を返し前の要約は残る。走っている間は 409。Cloud と無い Task は 404", async () => {
  summarize.mode = "fail";
  core.db.appendEventAt("tsk_stage", { t: "message.delta", role: "assistant", text: "続き" }, Date.now());
  const failed = await fetch(`${base}/api/tasks/tsk_stage/overview/summary`, { method: "POST" });
  expect(failed.status).toBe(502);
  const body = (await failed.json()) as TaskOverview & { error: string };
  expect(body.error).toBe("runner is down");
  expect(body.summary).toMatchObject({ summary: { now: "いま" }, error: "runner is down" });

  summarize.mode = "hold";
  const calls = summarize.calls;
  const first = fetch(`${base}/api/tasks/tsk_stage/overview/summary`, { method: "POST" });
  for (let i = 0; i < 200 && summarize.calls === calls; i++) await Bun.sleep(5);
  expect((await fetch(`${base}/api/tasks/tsk_plain/overview/summary`, { method: "POST" })).status).toBe(409);
  summarize.release();
  expect((await first).status).toBe(200);
  summarize.mode = "ok";

  expect((await fetch(`${base}/api/tasks/tsk_cloud/overview/summary`, { method: "POST" })).status).toBe(404);
  expect((await fetch(`${base}/api/tasks/nope/overview/summary`, { method: "POST" })).status).toBe(404);
});

test("chains: PR を待つ Task の応答に、持ち主の Task と問いまでの道筋が載り、読んでも要約は呼ばれない", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId;
  core.db.insertTask(mkTask("tsk_waiter", ws, null));
  core.db.insertTask(mkTask("tsk_owner", ws, { issue: 7133, action: "direct" }));
  core.db.sqlite.query("UPDATE tasks SET status = 'waiting', outcome = 'needs_action' WHERE id = ?").run("tsk_owner");
  core.db.setTaskWaits("tsk_waiter", [{ kind: "depends", key: "pr#9001", label: "PR #9001", since: 1000, until: 2000 }, { kind: "person", key: "person", label: "利用者の対応", since: 1000, until: 2000 }]);
  const calls = summarize.calls, gh = ghCalls.length;
  for (let i = 0; i < 3; i++) await overview("tsk_waiter");
  const o = await overview("tsk_waiter");
  expect(o.chains).toEqual([{ from: "task", key: "pr#9001", steps: [
    { kind: "wait", wait: { kind: "depends", key: "pr#9001", label: "PR #9001", since: 1000 }, url: "https://github.com/acme/overview/pull/9001" },
    { kind: "task", taskId: "tsk_owner", title: "t", state: "needs", since: core.db.getTask("tsk_owner")!.statusAt },
    { kind: "ask", taskId: "tsk_owner", url: null },
  ] }]);
  expect(summarize.calls).toBe(calls);
  expect(ghCalls.length).toBe(gh);
  expect((await overview("tsk_plain")).chains).toEqual([]);
});

test("PBI の待ちで終了した一番新しい工程の Task: 状況の chains に from: pbi の道筋、詳細に pbiHold。ほかの Task には出ない", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId;
  const detail = async (id: string) => (await fetch(`${base}/api/tasks/${id}?limit=0`)).json() as Promise<{ pbiHold: { pbi: number; keys: string[] } | null }>;
  const gh = ghCalls.length;
  const o = await overview("tsk_held");
  expect(o.chains).toEqual([{ from: "pbi", key: "pr#9001", steps: [
    { kind: "wait", wait: { kind: "depends", key: "pr#9001", label: "pr#9001", since: Date.parse("2026-12-03T00:00:00Z") }, url: "https://github.com/acme/overview/pull/9001" },
    { kind: "task", taskId: "tsk_owner", title: "t", state: "needs", since: core.db.getTask("tsk_owner")!.statusAt },
    { kind: "ask", taskId: "tsk_owner", url: null },
  ] }]);
  expect(await detail("tsk_held")).toMatchObject({ pbiHold: { pbi: 7140, keys: ["pr#9001"] } });
  expect(Object.keys((await detail("tsk_held")).pbiHold!)).toEqual(["pbi", "keys"]);
  // a newer stage Task of the PBI takes the hold; a Task of a PBI that waits for nothing has none
  core.db.insertTask({ ...mkTask("tsk_held2", ws, { issue: 7140, action: "complete" }), createdAt: Date.now() + 10 });
  expect((await overview("tsk_held")).chains).toEqual([]);
  expect((await detail("tsk_held")).pbiHold).toBeNull();
  expect((await overview("tsk_held2")).chains).toHaveLength(1);
  expect((await detail("tsk_stage")).pbiHold).toBeNull();
  expect((await detail("tsk_plain")).pbiHold).toBeNull();
  expect(ghCalls.length).toBe(gh);
});

test("期日だけを待つ PBI の工程の Task: 詳細の pbiHold に期日の鍵、状況の chains に期日の道筋", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId;
  core.db.insertTask(mkTask("tsk_dated", ws, { issue: 7141, action: "complete" }));
  const key = "after:2999-01-01T00:00:00Z";
  const detail = await (await fetch(`${base}/api/tasks/tsk_dated?limit=0`)).json() as { pbiHold: unknown };
  expect(detail.pbiHold).toEqual({ pbi: 7141, keys: [key] });
  expect((await overview("tsk_dated")).chains).toEqual([{ from: "pbi", key, steps: [
    { kind: "wait", wait: { kind: "date", key, label: key, since: Date.parse("2026-12-03T00:00:00Z") }, url: null },
  ] }]);
});

test("重なりで譲った PBI の工程の Task: 相手の PBI の工程の Task が動いている間だけ pbiHold が出る", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId;
  core.db.insertTask(mkTask("tsk_yielded", ws, { issue: 7142, action: "complete" }));
  core.db.insertTask(mkTask("tsk_working", ws, { issue: 7143, action: "complete" }));
  const hold = async () => ((await (await fetch(`${base}/api/tasks/tsk_yielded?limit=0`)).json()) as { pbiHold: unknown }).pbiHold;
  expect(await hold()).toBeNull();
  core.db.sqlite.query("UPDATE tasks SET status = 'running' WHERE id = ?").run("tsk_working");
  expect(await hold()).toEqual({ pbi: 7142, keys: ["issue#7144"] });
  core.db.sqlite.query("UPDATE tasks SET status = 'done' WHERE id = ?").run("tsk_working");
});

test("holding: 要対応の工程の Task の応答に、その PBI が止めている PBI がキューの記録から載る。ほかの Task とキューが無効な間は null", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId!;
  core.db.insertTask({ ...mkTask("tsk_holder", ws, { issue: 7150, action: "complete" }), outcome: "needs_action" });
  core.db.insertTask(mkTask("tsk_holder_done", ws, { issue: 7150, action: "complete" }));
  const queue = { enabled: true, concurrency: 1, items: [{ workspaceId: ws, number: 7151 }], limits: {}, ended: [], lastNote: null, lastNoteAt: null, stall: null, holders: [{ workspaceId: ws, ref: "PR #12", pbi: 7150, held: [7151], working: null }], holdersAt: 6000 };
  core.db.setSetting(QUEUE_KEY, queue);
  expect((await overview("tsk_holder")).holding).toEqual({ pbis: [7151], refs: ["PR #12"], at: 6000 });
  expect((await overview("tsk_holder_done")).holding).toBeNull();
  expect((await overview("tsk_plain")).holding).toBeNull();
  // a Task whose record says 待機中, and only the stop's mark (the job it waited for failed) makes 要対応
  const at = Date.now();
  core.db.insertTask({ ...mkTask("tsk_holder_wait", ws, { issue: 7150, action: "complete" }), outcome: "waits" });
  const job = core.db.insertJob({ kind: "review", taskId: "tsk_holder_wait", pr: 4, runner: "codex", cwd: "/x", startedAt: at - 1000, repo: "acme/x", head: null, as: null, kinds: [] });
  const key = `job#${job.id}`;
  expect(core.tasks.recordStop("tsk_holder_wait", StopReport.parse({ id: "s1", op: "wait", target: "job", reason: "depends", evidence: key, state: "waiting", conditions: [{ key, value: "done", met: false }] }), "runner")).toMatchObject({ ok: true });
  core.db.setTaskWaits("tsk_holder_wait", [{ kind: "depends", key, label: key, since: at - 1000, until: at + 3_600_000 }]);
  expect(taskLane(core.db.getTask("tsk_holder_wait")!, undefined, at)).toBe("waits");
  expect((await overview("tsk_holder_wait")).holding).toBeNull();
  core.db.finishJob(job.id, { status: "fail", exitCode: 1, summary: "failed", endedAt: at });
  expect(taskLane(core.db.getTask("tsk_holder_wait")!, undefined, at)).toBe("waits");
  expect((await overview("tsk_holder_wait")).holding).toEqual({ pbis: [7151], refs: ["PR #12"], at: 6000 });
  core.db.setSetting(QUEUE_KEY, { ...queue, enabled: false });
  expect((await overview("tsk_holder")).holding).toBeNull();
});

test("jobs: 開いた停止の条件 job#N の仕事の今の状態が仕事の記録から載る。条件の無い Task と記録に無い仕事は載らない", async () => {
  const ws = core.db.getTask("tsk_stage")!.workspaceId;
  core.db.insertTask(mkTask("tsk_jobwait", ws, null));
  const job = core.db.insertJob({ kind: "review", taskId: "tsk_jobwait", pr: 4, runner: "codex", cwd: "/x", startedAt: 1000, repo: "acme/overview", head: null, as: null, kinds: [] });
  core.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "ok", endedAt: 5000 });
  // the stop's own sentence says the job is still running: the state is the jobs table's
  const stop = StopReport.parse({ id: "s1", op: "wait", target: "job", reason: "depends", evidence: `job#${job.id} で進行中`, state: "waiting", conditions: [{ key: `job#${job.id}`, value: "done", met: false }, { key: "job#99999", value: "done", met: false }] });
  expect(core.tasks.recordStop("tsk_jobwait", stop, "runner")).toMatchObject({ ok: true });
  expect((await overview("tsk_jobwait")).jobs).toEqual([{ id: job.id, kind: "review", pr: 4, status: "pass", startedAt: 1000, endedAt: 5000, position: null, verdict: "none" }]);
  expect((await overview("tsk_plain")).jobs).toEqual([]);
  // a stop that ran out of retries is still a question on 「いま」: its job is shown too
  core.db.insertTask(mkTask("tsk_jobexhausted", ws, null));
  const spent = StopReport.parse({ id: "s2", op: "wait", target: "job", reason: "depends", evidence: "retries spent", state: "exhausted", conditions: [{ key: `job#${job.id}`, value: "done", met: false }] });
  expect(core.tasks.recordStop("tsk_jobexhausted", spent, "runner")).toMatchObject({ ok: true });
  expect((await overview("tsk_jobexhausted")).jobs).toEqual([{ id: job.id, kind: "review", pr: 4, status: "pass", startedAt: 1000, endedAt: 5000, position: null, verdict: "none" }]);
});

test("jobs: a running job past twice its kind's median is verdict long, read from the heavy history under the home folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-overview-home-"));
  const home = process.env.HOME;
  process.env.HOME = dir;
  // Bun's homedir() does not follow a change of HOME within the process, so the route's home (homedir()) is the temp folder by a spy
  const homeSpy = spyOn(os, "homedir").mockReturnValue(dir);
  try {
    const state = join(dir, ".local", "state", "ops-kit", "heavy");
    mkdirSync(state, { recursive: true });
    const at = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    // three finished `review codex` runs of one minute each: the median is one minute, so past two minutes a run is long
    const entry = (i: number) => JSON.stringify({ name: "review codex", taskId: null, queuedAt: iso(at - 86_400_000 + i), startedAt: iso(at - 86_400_000 + i), endedAt: iso(at - 86_400_000 + i + 60_000), exitCode: 0 });
    writeFileSync(join(state, "history.jsonl"), `${[0, 1, 2].map(entry).join("\n")}\n`);
    const ws = core.db.getTask("tsk_stage")!.workspaceId;
    core.db.insertTask(mkTask("tsk_jobrun", ws, null));
    const job = core.db.insertJob({ kind: "review", taskId: "tsk_jobrun", pr: 4, runner: "codex", cwd: "/x", startedAt: at - 5 * 60_000, repo: "acme/overview", head: null, as: null, kinds: [] });
    // its run holds a slot, started five minutes ago by a live process (this test), for the same Task
    writeFileSync(join(state, "slot-0.json"), JSON.stringify({ pid: process.pid, name: "review codex", cwd: "/x", taskId: "tsk_jobrun", queuedAt: iso(at - 5 * 60_000), startedAt: iso(at - 5 * 60_000), token: "jobrun" }));
    const stop = StopReport.parse({ id: "s3", op: "wait", target: "job", reason: "depends", evidence: `job#${job.id} で進行中`, state: "waiting", conditions: [{ key: `job#${job.id}`, value: "done", met: false }] });
    expect(core.tasks.recordStop("tsk_jobrun", stop, "runner")).toMatchObject({ ok: true });
    expect((await overview("tsk_jobrun")).jobs).toMatchObject([{ id: job.id, status: "running", verdict: "long" }]);
  } finally {
    homeSpy.mockRestore();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
});
