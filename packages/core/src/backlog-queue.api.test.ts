// test-reads: packages/core/fixtures/ ops.config.json scripts/parallel-guard.ts ops-kit/processes/p0-pipeline.md
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, BacklogQueue, RunnerAdapter, Task } from "@switchboard/protocol";
import { MAX_RUNNERS } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { startServer, type CoreServer } from "./server.ts";
import { saveQueue } from "./backlog-queue.ts";
import { fmtTime } from "./ratelimit.ts";
import { resumeDepends } from "./depends-resume.ts";
import { createStoredIssue } from "./backlog-edit.ts";
import { sendGithubOperations } from "./backlog-send.ts";
import { fakeGithub } from "./backlog-fake-github.ts";
import { importing } from "../fixtures/github-import.ts";
import type { GhRunner } from "./backlog-gh.ts";
import type { Suggester } from "./routing.ts";
import { decisions, pages, FAKE_ORIGIN, STOPPED, backlogNextSchedule, boot, closeTried, endableClaude, fakeGh, getQueue, holdingClaude, metaId, metaName, moreReadyGh, overlapReadyGh, patch, putQueue, refreshed, releaseBody, runSchedule, scheduleLogAll, start, startedTasks, sweepAll, until, useBacklogDaemon, threeWorkspaces, waitsGh } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
/** The open PRs of the fake GitHub: `{ number, files, labels?, isDraft?, headRefName?, body? }`. */
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

test("backlog-next queue: with the queue enabled a firing starts no Ready PBI, logs 実装の枠: キューに任せる, and still moves the 計画 slot", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  closeTried();
  // the queue holds a PBI not yet split: its 計画 Task is the queue's to start, so the firing's 計画 slot leaves it and takes the request outside the queue
  // (the queue's Task takes one 計画 place of the workspace's two)
  expect((await sweepAll(base, { plan: 2 })).status).toBe(200);
  saveQueue(core!.db, { enabled: true, items: [{ workspaceId: metaId(), number: 303 }] });
  const id = await backlogNextSchedule(base);
  expect([201, 409]).toContain((await runSchedule(base, id)).status);
  await until(() => firedTitles().length > 0);
  await Bun.sleep(200);
  expect(firedTitles()).toEqual(["#302 PBI にする"]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining(`${metaName()}: 実装の枠: キューに任せる`));
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining(`${metaName()}: 計画の枠: キューに任せる: #303`));
  // disabled: the firing picks as before
  saveQueue(core!.db, { enabled: false });
  expect((await runSchedule(base, id)).status).toBe(201);
  expect(startedTasks().map((t) => t.title.split(":")[0])).toContain("#304 実装");
}, 30_000);

test("backlog-next queue: the queue enabled while a firing reads GitHub takes the 実装 slot from that firing", async () => {
  const claude = holdingClaude();
  const fake = fakeGh();
  let enableOnRead = false;
  const gh: GhRunner = async (args, cwd) => {
    if (enableOnRead) {
      enableOnRead = false;
      saveQueue(core!.db, { enabled: true });
    }
    return fake.gh(args, cwd);
  };
  const base = await boot(gh, claude.adapter);
  closeTried();
  const id = await backlogNextSchedule(base);
  enableOnRead = true;
  expect((await runSchedule(base, id)).status).toBe(201);
  expect(startedTasks().map((t) => t.title.split(":")[0])).not.toContain("#304 実装");
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining(`${metaName()}: 実装の枠: キューに任せる`));
});

test("backlog-next schedule: the firing's 計画 slot leaves a queued PBI to the queue, which keeps its order and starts its 計画 Task once; the request outside the queue is the firing's", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  closeTried();
  // two 計画 Tasks may run in the meta workspace. The queue's first is Ready 304, so its concurrency 1 holds the queued 分解前 PBI 303 behind it
  expect((await sweepAll(base, { implement: 0, plan: 2 })).status).toBe(200);
  saveQueue(core!.db, { enabled: true, concurrency: 1, items: queueOf(304, 303) });
  await until(() => startedTitles().includes("#304 実装"));
  const id = await backlogNextSchedule(base);
  expect((await runSchedule(base, id)).status).toBe(201);
  await until(() => firedTitles().length > 0);
  await Bun.sleep(200);
  // the firing skips 303, the queue's, and starts the request 302 beside it
  expect(firedTitles()).toEqual(["#302 PBI にする"]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining(`${metaName()}: 計画の枠: キューに任せる: #303`));
  // the queue's place is 304's, so 303 waits; a later firing does not start it either
  await runSchedule(base, id);
  await Bun.sleep(200);
  expect(firedTitles()).toEqual(["#302 PBI にする"]);
  // 304's Task ends: the queue starts 303, once
  await fetch(`${base}/api/tasks/${startedTasks().find((t) => t.title.startsWith("#304 実装"))!.id}/abort`, { method: "POST" });
  await until(() => startedTitles().includes("#303 Task に分解"));
  await Bun.sleep(200);
  expect(startedTasks().filter((t) => t.title.startsWith("#303 Task に分解"))).toHaveLength(1);
  expect(firedTitles()).toEqual(["#302 PBI にする"]);
}, 30_000);

const startedTitles = () => startedTasks().map((t) => t.title.split(":")[0]);
/** The Tasks a backlog-next firing started (the queue's Tasks carry no schedule). */
const firedTitles = () => startedTasks().filter((t) => t.scheduleId).map((t) => t.title.split(":")[0]);

const queueOf = (...numbers: number[]) => numbers.map((number) => ({ workspaceId: metaId(), number }));


test("startFromQueue: enabling starts the head with no schedule; its Task's end starts the next; nothing starts while disabled", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  expect(core!.db.listSchedules().filter((s) => s.action === "backlog-next")).toEqual([]);
  // Issue 307 can be closed, Issue 304 is Ready: the queue's order, not Priority, says which goes first
  expect((await putQueue(base, { items: queueOf(307, 304) })).status).toBe(200);
  await Bun.sleep(100);
  expect(startedTitles()).toEqual([]);
  await putQueue(base, { enabled: true });
  await until(() => startedTitles().length > 0);
  expect(startedTitles()).toEqual(["#307 閉じる"]);
  await until(async () => (await getQueue(base)).lastNote?.includes("#307 を close で開始") ?? false);
  // its Task ends (aborted: Issue 307 is then left until the Issue moves): the second starts
  const first = startedTasks()[0]!;
  await fetch(`${base}/api/tasks/${first.id}/abort`, { method: "POST" });
  await until(() => startedTitles().length > 1);
  expect(startedTitles().sort()).toEqual(["#304 実装", "#307 閉じる"]);
  // disabled: a Task's end starts nothing
  await putQueue(base, { enabled: false, items: queueOf(304, 305) });
  await fetch(`${base}/api/tasks/${startedTasks().find((t) => t.title.startsWith("#304"))!.id}/abort`, { method: "POST" });
  await Bun.sleep(300);
  expect(startedTitles().sort()).toEqual(["#304 実装", "#307 閉じる"]);
});

test("startFromQueue: concurrency 2 starts two, and no third", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  await putQueue(base, { items: queueOf(307, 304, 305), concurrency: 2, enabled: true });
  await until(() => startedTitles().length >= 2);
  await Bun.sleep(300);
  expect(startedTitles().sort()).toEqual(["#304 実装", "#307 閉じる"]);
  await putQueue(base, { concurrency: 2 });
  await until(async () => (await getQueue(base)).lastNote === "同時に動かす数 2 に達している");
  expect((await getQueue(base)).lastNote).toBe("同時に動かす数 2 に達している");
});

test("startFromQueue: concurrency 5 starts five, one in each of five workspaces", async () => {
  const names = ["w1", "w2", "w3", "w4", "w5"];
  const { base, ids } = await threeWorkspaces(holdingClaude().adapter, undefined, fakeGh().gh, names);
  expect((await putQueue(base, { enabled: true, concurrency: 5, items: names.map((n) => ({ workspaceId: ids[n]!, number: 304 })) })).status).toBe(200);
  await until(() => startedTasks().length === 5);
  await until(async () => (await getQueue(base)).lastNote === "同時に動かす数 5 に達している");
  expect(startedTasks().map((t) => t.workspaceId).sort()).toEqual(names.map((n) => ids[n]!).sort());
  expect(startedTitles()).toEqual(names.map(() => "#304 実装"));
});

test("startFromQueue: a head waiting for a PR still open is left and named as backlog-next names it; the second starts", async () => {
  const claude = holdingClaude();
  const fake = waitsGh({ i304: [[releaseBody("後回し", [778]), STOPPED]] }, { w778: { __typename: "PullRequest", state: "OPEN" } });
  const base = await boot(fake.gh, claude.adapter);
  await putQueue(base, { items: queueOf(304, 307), enabled: true });
  await until(() => startedTitles().length > 0);
  expect(startedTitles()).toEqual(["#307 閉じる"]);
  await until(async () => (await getQueue(base)).lastNote?.includes("#307 を close で開始") ?? false);
  const note = (await getQueue(base)).lastNote!;
  expect(note).toContain(`${metaName()}: 前提: #304（PR #778 マージ待ち）`);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining(`キュー: ${metaName()}: 前提: #304（PR #778 マージ待ち） (enabled)`));
});

test("startFromQueue: an empty queue says so and starts nothing", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  await putQueue(base, { enabled: true });
  await until(async () => (await getQueue(base)).lastNote !== null);
  expect((await getQueue(base)).lastNote).toBe("キューが空");
  expect(startedTasks()).toEqual([]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("キュー: キューが空 (enabled)"));
});

test("startFromQueue: a resumable flow PBI outside the queue does not hold the queue's flow PBI, and the note names it", async () => {
  // Issue 307 (in progress, closable) and Issue 304 (Ready) carry flow-improvement; only 304 is queued
  const inner = fakeGh().gh;
  const gh: GhRunner = async (args, cwd) => {
    const r = await inner(args, cwd);
    if (!r.stdout.includes('"subIssuesSummary"')) return r;
    const page = JSON.parse(r.stdout) as { data?: { repository?: { issues?: { nodes: { number: number; labels: { nodes: { name: string }[] } }[] } } } };
    for (const node of page.data?.repository?.issues?.nodes ?? []) if (node.number === 304 || node.number === 307) node.labels.nodes.push({ name: "flow-improvement" });
    return { ...r, stdout: JSON.stringify(page) };
  };
  const base = await boot(gh, holdingClaude().adapter);
  await putQueue(base, { items: queueOf(304), enabled: true });
  await until(() => startedTitles().includes("#304 実装"));
  expect(startedTitles()).toEqual(["#304 実装"]);
  expect((await getQueue(base)).lastNote ?? "").toContain(`${metaName()}: キューに無い実装中: #307（再開されない。`);
});

test("startFromQueue: a queued PBI not yet split is split by the queue, and once it is Ready its 実装 goes on with no schedule", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  expect(core!.db.listSchedules().filter((s) => s.action === "backlog-next")).toEqual([]);
  await putQueue(base, { items: queueOf(303), enabled: true });
  await until(() => startedTitles().length > 0);
  expect(startedTitles()).toEqual(["#303 Task に分解"]);
  // the Task writes Ready (through the app, as the Task's own `ops-kit backlog set` does), then ends: the queue's end starts the PBI's 実装
  expect((await patch(base, 303, { fields: { Status: "Ready" } })).status).toBe(202);
  await fetch(`${base}/api/tasks/${startedTasks()[0]!.id}/abort`, { method: "POST" });
  await until(() => startedTitles().length > 1);
  expect(startedTitles().sort()).toEqual(["#303 Task に分解", "#303 実装"]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining(`キュー: ${metaName()} #303 を complete で開始`));
}, 30_000);

test("startFromQueue: a 計画 Task holds the concurrency's place, so the queue's next PBI waits for it", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  await putQueue(base, { items: queueOf(303, 304), enabled: true });
  await until(() => startedTitles().length > 0);
  await Bun.sleep(300);
  expect(startedTitles()).toEqual(["#303 Task に分解"]);
  // a firing with the place taken says so (the queue's concurrency 1)
  expect((await putQueue(base, { concurrency: 1 })).status).toBe(200);
  await until(async () => (await getQueue(base)).lastNote === "同時に動かす数 1 に達している");
  await Bun.sleep(100);
  expect(startedTitles()).toEqual(["#303 Task に分解"]);
}, 30_000);

test("startFromQueue: a 計画 Task that ended with no change is not started again by later firings: nothing happened since its start", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  await putQueue(base, { items: queueOf(303), enabled: true });
  await until(() => startedTitles().length > 0);
  await fetch(`${base}/api/tasks/${startedTasks()[0]!.id}/abort`, { method: "POST" });
  await until(async () => (await scheduleLogAll(base)).some((l) => l.includes("(task-end)")));
  // each saved queue is a firing of its own; the gate holds the PBI each time
  for (let i = 1; i <= 3; i++) {
    expect((await putQueue(base, { concurrency: 1 })).status).toBe(200);
    await until(async () => (await scheduleLogAll(base)).filter((l) => l.includes("(saved)")).length >= i);
  }
  expect(startedTitles()).toEqual(["#303 Task に分解"]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("前回の開始から出来事が増えていない: #303"));
  expect((await getQueue(base)).lastNote ?? "").toContain("前回の開始から出来事が増えていない: #303");
}, 30_000);

test("startFromQueue: the queue's start and a backlog-next firing at once start one Task per PBI", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  closeTried();
  await putQueue(base, { items: queueOf(304) });
  const id = await backlogNextSchedule(base);
  await Promise.all([runSchedule(base, id), putQueue(base, { enabled: true })]);
  await until(() => startedTitles().includes("#304 実装"));
  await Bun.sleep(300);
  expect(startedTitles().filter((t) => t === "#304 実装")).toHaveLength(1);
});

test("startFromQueue: with concurrency 2, a queued PBI whose Task names the path of the PBI started before it is not started in the same run; the one with another path is", async () => {
  const base = await boot(overlapReadyGh({ 304: "src/a.ts", 309: "src/a.ts", 310: "src/c.ts" }), holdingClaude().adapter);
  closeTried();
  await putQueue(base, { items: queueOf(304, 309, 310), concurrency: 2, enabled: true });
  await until(() => startedTitles().length >= 2);
  await Bun.sleep(300);
  expect(startedTitles().sort()).toEqual(["#304 実装", "#310 実装"]);
  expect((await getQueue(base)).lastNote ?? "").toContain("重なり: #309（Task #3041: src/a.ts）");
});

test("startFromQueue: two workspaces with the same name: one's start keeps the other's overlap line in lastNote", async () => {
  // Issue 309's Task names a file an open PR changes; Issue 304's names another
  openPulls = [{ number: 900, files: ["src/a.ts"], headRefName: "sb/999-x" }];
  const { base, ids } = await threeWorkspaces(holdingClaude().adapter, undefined, overlapReadyGh({ 304: "src/b.ts", 309: "src/a.ts", 310: "src/c.ts" }));
  closeTried(...Object.values(ids));
  // the names are not unique: both workspaces are called twin
  for (const ws of [ids.lib!, ids.app!]) core!.db["sqlite"].query("UPDATE workspaces SET name = 'twin' WHERE id = ?").run(ws);
  // one workspace has only the overlapped PBI queued and starts nothing; the other starts its PBI and reads its backlog again
  expect((await putQueue(base, { items: [{ workspaceId: ids.lib!, number: 309 }, { workspaceId: ids.app!, number: 304 }], concurrency: 2, enabled: true })).status).toBe(200);
  const queueLog = async () => (await scheduleLogAll(base)).filter((l) => l.includes("キュー:"));
  await until(async () => (await queueLog()).some((l) => l.includes("開始")));
  expect(startedTasks().map((t) => t.workspaceId)).toEqual([ids.app!]);
  // the run that started the PBI says the other workspace's overlap line too (a later run says it again, so the line is read from this run's notes: one timestamp)
  const log = await queueLog();
  const at = log.find((l) => l.includes("開始"))!.slice(0, 24);
  expect(log.filter((l) => l.startsWith(at))).toContainEqual(expect.stringContaining("キュー: twin: 重なり: #309（PR #900: src/a.ts）"));
});

test("startFromQueue: a flow PBI that became in progress after the first read counts against the limit after a start", async () => {
  // Issue 307 (in progress, not queued) and Issue 309 (Ready, queued) carry flow-improvement; the limit is 1
  const inner = moreReadyGh(309, 310);
  const gh: GhRunner = async (args, cwd) => {
    const r = await inner(args, cwd);
    if (!r.stdout.includes('"subIssuesSummary"')) return r;
    const page = JSON.parse(r.stdout) as { data?: { repository?: { issues?: { nodes: { number: number; labels: { nodes: { name: string }[] } }[] } } } };
    for (const node of page.data?.repository?.issues?.nodes ?? []) if (node.number === 307 || node.number === 309) node.labels.nodes.push({ name: "flow-improvement" });
    return { ...r, stdout: JSON.stringify(page) };
  };
  let first = true;
  // while the queue starts Issue 304, a stage Task of Issue 307 starts elsewhere (a button): the first read did not count it
  const routing: Suggester = { suggest: async () => {
    if (first) {
      first = false;
      const now = Date.now();
      core!.db.insertTask({ id: "task_307", workspaceId: metaId(), title: "#307 閉じる: PBI: Task が全部閉じた実装中の PBI", runner: "claude", cwd: home!, scope: [home!], status: "running", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: 307, action: "close" }, statusAt: now, createdAt: now, updatedAt: now });
    }
    return { runner: "claude", reason: "r", ruleId: "llm", model: null, available: true, alternatives: [], llm: null };
  } };
  const base = await boot(gh, holdingClaude().adapter, {}, () => routing);
  await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ routing: { llm: { enabled: true } } }) });
  expect((await putQueue(base, { items: queueOf(304, 309, 310), concurrency: 3, enabled: true })).status).toBe(200);
  await until(() => startedTitles().includes("#310 実装"));
  await Bun.sleep(300);
  // 309 is held by the limit once 307 runs; 310 (no label) goes on
  expect(startedTitles().filter((t) => t?.startsWith("#309"))).toEqual([]);
  expect(startedTitles()).toContain("#304 実装");
});

test("startFromQueue, developSelf off: a queued PBI of the meta workspace is not started, and the note says why", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  expect((await fetch(`${base}/api/settings`, { method: "PATCH", body: JSON.stringify({ developSelf: false }) })).status).toBe(200);
  await putQueue(base, { items: queueOf(304), enabled: true });
  await until(async () => (await getQueue(base)).lastNote?.includes("開発しない設定") ?? false);
  await Bun.sleep(100);
  expect(startedTitles()).toEqual([]);
  expect((await getQueue(base)).lastNote ?? "").toContain("開発しない設定なので読まない: #304");
});

test("startFromQueue: at boot an enabled queue goes on", async () => {
  const claude = holdingClaude();
  const base = await boot(fakeGh().gh, claude.adapter);
  // stored as a PUT stores it, without the PUT's start: only the boot starts it
  saveQueue(core!.db, { items: queueOf(304), enabled: true });
  await Bun.sleep(100);
  expect(startedTitles()).toEqual([]);
  void base;
  await core!.stop();
  const cfg = loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home!, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, [claude.adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gitOrigin: FAKE_ORIGIN, gh: importing(fakeGh().gh, () => openPulls), backlogAutoImport: true });
  await until(() => startedTitles().length > 0);
  expect(startedTitles()).toEqual(["#304 実装"]);
});

/** boot, with daemon options the default boot leaves out (a judge, a job command). */
async function bootWith(adapter: RunnerAdapter, opts: Partial<Parameters<typeof startServer>[2]>) {
  home = mkdtempSync(join(tmpdir(), "sb-backlog-"));
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gitOrigin: FAKE_ORIGIN, gh: importing(fakeGh().gh, () => openPulls), backlogAutoImport: true, ...opts });
  const base = `http://127.0.0.1:${core.server.port}`;
  await refreshed(base, false);
  return base;
}

test("startFromQueue: a stage Task whose turn ended on a job it asked the daemon for keeps its place until the job ends, and the job's end runs the queue", async () => {
  const claude = endableClaude();
  const gate = join(tmpdir(), `sb-job-gate-${process.pid}-${Date.now()}`);
  const base = await bootWith(claude.adapter, { jobCommand: () => ({ argv: ["sh", "-c", `while [ ! -e '${gate}' ]; do sleep 0.05; done`], tail: "" }) });
  core!.db.setSetting("settings", { judge: { enabled: false } });
  await putQueue(base, { items: queueOf(304, 307), enabled: true });
  await claude.started(1);
  const task = startedTasks()[0]!;
  expect(task.title.startsWith("#304 実装")).toBe(true);
  // the Task asks the daemon for local CI (ops-kit job request) and ends its turn on it: its work is not over
  const r = await fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify({ kind: "local-ci", taskId: task.id, pr: 900, cwd: task.cwd }) });
  expect(r.status).toBe(202);
  const job = (await r.json()) as { id: number };
  claude.end(0);
  await until(async () => (await scheduleLogAll(base)).some((l) => l.includes("(task-end)")));
  expect(core!.db.getTask(task.id)!.status).toBe("done");
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("キュー: 同時に動かす数 1 に達している (task-end)"));
  await Bun.sleep(200);
  expect(startedTitles()).toEqual(["#304 実装"]);
  // the job ends: its end runs the queue; Issue 304 is not started again on top of it, the next goes
  writeFileSync(gate, "");
  try {
    await until(() => startedTitles().length > 1, 10_000);
  } finally {
    rmSync(gate, { force: true });
  }
  expect(core!.db.getJob(job.id)!.status).toBe("pass");
  expect(startedTitles().sort()).toEqual(["#304 実装", "#307 閉じる"]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("(job-end)"));
}, 30_000);

test("startFromQueue: a stage Task that stopped on its job# is resumed by the job's end before the queue looks, and keeps its place", async () => {
  const claude = endableClaude();
  const gate = join(tmpdir(), `sb-job-gate-${process.pid}-${Date.now()}`);
  const base = await bootWith(claude.adapter, { jobCommand: () => ({ argv: ["sh", "-c", `while [ ! -e '${gate}' ]; do sleep 0.05; done`], tail: "" }) });
  core!.db.setSetting("settings", { judge: { enabled: false } });
  await putQueue(base, { items: queueOf(304, 307), enabled: true });
  await claude.started(1);
  const task = startedTasks()[0]!;
  claude.emit(0, { t: "session.start", runnerSessionId: "sess-304" } as AgentEvent);
  const job = (await (await fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify({ kind: "local-ci", taskId: task.id, pr: 900, cwd: task.cwd }) })).json()) as { id: number };
  // as `ops-kit job request` asks: a depends stop on job#<id>, then the turn ends
  expect(core!.tasks.recordStop(task.id, { id: `job-${job.id}`, op: "ops-kit job request local-ci", target: "PR #900", reason: "depends", safety: "read-only", evidence: `job#${job.id}`, state: "waiting", conditions: [{ key: `job#${job.id}`, value: "done", met: false }], actions: [] }).ok).toBe(true);
  claude.end(0);
  await until(async () => (await scheduleLogAll(base)).some((l) => l.includes("(task-end)")));
  writeFileSync(gate, "");
  try {
    await until(async () => (await scheduleLogAll(base)).some((l) => l.includes("(job-end)")), 10_000);
  } finally {
    rmSync(gate, { force: true });
  }
  // the job's end resumed the Task first: the queue found its place taken, and Issue 304 runs once
  expect(core!.db.getTask(task.id)!.status).toBe("running");
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("キュー: 同時に動かす数 1 に達している (job-end)"));
  await Bun.sleep(200);
  expect(startedTitles()).toEqual(["#304 実装"]);
}, 30_000);

test("startFromQueue: a stage Task waiting for a date of its own is started over by neither the queue nor the button, holds no place and is no stall; its wait's end resumes that one Task", async () => {
  const claude = endableClaude();
  // as on 2026-12-09: the Task gave the PBI's claim up before it waited (a release whose wait is met, written after the
  // Task began), so the queue takes 304 for one to go on with
  const fake = waitsGh({ i304: [[releaseBody("後回し", [778]), "2099-01-01T00:00:00Z"]] }, { w778: { __typename: "PullRequest", state: "MERGED" } });
  const base = await bootWith(claude.adapter, { gh: importing(fake.gh, () => openPulls) });
  core!.db.setSetting("settings", { judge: { enabled: false } });
  expect((await start(base, 304, { action: "complete" })).status).toBe(201);
  await claude.started(1);
  const task = startedTasks()[0]!;
  claude.emit(0, { t: "session.start", runnerSessionId: "sess-304" } as AgentEvent);
  const stopAt = (value: string) => core!.tasks.recordStop(task.id, { id: "after-1", op: "parallel-guard overlap", target: "PR #12", reason: "depends", safety: "read-only", evidence: "wait for a date", state: "waiting", conditions: [{ key: "after", value, met: false }], actions: [] });
  const later = new Date(Date.now() + 3_600_000).toISOString();
  expect(stopAt(later).ok).toBe(true);
  // as a runner that waits for a date does: the turn ends with the stop written
  claude.end(0);
  await until(() => core!.db.getTask(task.id)!.status === "done");
  // the button for 304 answers with that Task and starts nothing
  const button = await start(base, 304, { action: "complete" });
  expect(button.status).toBe(409);
  expect(await button.json()).toMatchObject({ taskId: task.id, error: expect.stringContaining("待っています") });
  expect(startedTasks().filter((t) => t.title.startsWith("#304 "))).toHaveLength(1);
  // the queue's firing names that Task too, starts nothing on 304, and gives the place (concurrency 1) to the next PBI
  await putQueue(base, { items: queueOf(304, 307), enabled: true });
  await until(async () => ((await getQueue(base)).lastNote ?? "").includes(`#304 は工程 Task ${task.id} が待っている（after ${later}）`));
  await claude.started(2);
  expect(startedTitles().sort()).toEqual(["#304 実装", "#307 閉じる"]);
  // 307's Task ends: the firing after it finds only the waiting Task, which is not a stall
  claude.end(1);
  await until(async () => (await scheduleLogAll(base)).some((l) => l.includes("(task-end)")));
  await until(async () => ((await getQueue(base)).lastNote ?? "").includes(`#304 は工程 Task ${task.id} が待っている`));
  expect((await getQueue(base)).stall).toBeNull();
  expect(startedTasks().filter((t) => t.title.startsWith("#304 "))).toHaveLength(1);
  await putQueue(base, { enabled: false });
  // the date passes: the app sends that Task its turn, and the Task goes on with it
  expect(stopAt(new Date(Date.now() - 1000).toISOString()).ok).toBe(true);
  await resumeDepends({ db: core!.db, tasks: core!.tasks, workspaceId: metaId(), now: Date.now() });
  await until(() => core!.db.listStopRecords([task.id]).some((r) => r.id === `${task.id}/after-1` && r.state === "resolved"));
  expect(startedTasks().filter((t) => t.title.startsWith("#304 "))).toHaveLength(1);
  claude.end(0); // the resumed turn ends
  await until(() => core!.db.getTask(task.id)!.status === "done");
  // nothing waits on it any more: the button starts the Issue's next stage Task
  expect((await start(base, 304, { action: "complete" })).status).toBe(201);
  expect(startedTasks().filter((t) => t.title.startsWith("#304 "))).toHaveLength(2);
}, 30_000);

test("startFromQueue: a stage Task's place stays taken while its last reply is judged, and the judgement runs the queue again", async () => {
  const claude = endableClaude();
  let judged: (r: { result: "needs_action"; reason: string; runner: "claude"; model: string }) => void = () => {};
  const base = await bootWith(claude.adapter, { judge: () => new Promise((r) => (judged = r)), rubricJudge: () => new Promise(() => undefined), titleSuggester: () => new Promise(() => undefined) });
  await putQueue(base, { items: queueOf(304, 307), enabled: true });
  await claude.started(1);
  const task = startedTasks()[0]!;
  // the turn ends asking the person; its outcome is known only once the judge answers
  claude.emit(0, { t: "session.end", status: "ok", summary: "確認: PR をマージしてよいですか" });
  await until(async () => (await scheduleLogAll(base)).some((l) => l.includes("(task-end)")));
  expect(core!.db.getTask(task.id)).toMatchObject({ status: "done", outcome: "unknown", judgingAt: expect.any(Number) });
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("キュー: 同時に動かす数 1 に達している (task-end)"));
  await Bun.sleep(200);
  expect(startedTitles()).toEqual(["#304 実装"]);
  judged({ result: "needs_action", reason: "マージの確認", runner: "claude", model: "m" });
  await until(() => startedTitles().length > 1);
  expect(core!.db.getTask(task.id)).toMatchObject({ outcome: "needs_action", judgingAt: null });
  expect(startedTitles().sort()).toEqual(["#304 実装", "#307 閉じる"]);
  expect(await scheduleLogAll(base)).toContainEqual(expect.stringContaining("(judged)"));
}, 30_000);

test("PUT queue: items and add together is 400 and the stored queue stays", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  saveQueue(core!.db, { items: queueOf(304) });
  const before = await getQueue(base);
  const res = await putQueue(base, { items: queueOf(307), add: queueOf(308) });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("items and add cannot be sent together");
  expect(await getQueue(base)).toEqual(before);
  expect((await putQueue(base, { add: queueOf(308) })).status).toBe(200);
  expect((await getQueue(base)).items).toEqual(queueOf(304, 308));
});

test("PUT queue: concurrency 5 is saved and read back; 0 and the run slots' upper end + 1 are 400; a saved 2 reads back as 2", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  expect((await putQueue(base, { concurrency: 5 })).status).toBe(200);
  expect((await getQueue(base)).concurrency).toBe(5);
  for (const concurrency of [0, MAX_RUNNERS.max + 1]) expect((await putQueue(base, { concurrency })).status).toBe(400);
  expect((await getQueue(base)).concurrency).toBe(5);
  saveQueue(core!.db, { concurrency: 2 });
  expect((await getQueue(base)).concurrency).toBe(2);
});

test("PUT queue place: the named PBI goes first or last, a PBI whose stage Task runs keeps its place, a row added before the place stays, and another workspace's same number is another row", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  expect((await putQueue(base, { items: queueOf(303, 304, 305), enabled: true, concurrency: 1 })).status).toBe(200);
  await until(() => startedTitles().includes("#303 Task に分解"));
  // a row another write adds after the read; the place sent next keeps it
  expect((await putQueue(base, { add: queueOf(306) })).status).toBe(200);
  const placed = await putQueue(base, { place: { entries: queueOf(305), at: "first" } });
  expect(placed.status).toBe(200);
  expect(((await placed.json()) as BacklogQueue).items).toEqual(queueOf(303, 305, 304, 306));
  // 303's Task runs: named last, it stays in its place and the others fill around it
  expect((await putQueue(base, { place: { entries: queueOf(303), at: "last" } })).status).toBe(200);
  expect((await getQueue(base)).items).toEqual(queueOf(303, 305, 304, 306));
  // the same number in another workspace is another row: it is added first, and the meta workspace's 305 stays in the queue
  const other = { workspaceId: "other-ws", number: 305 };
  const withOther = (await (await putQueue(base, { place: { entries: [other], at: "first" } })).json()) as BacklogQueue;
  expect(withOther.items).toEqual([...queueOf(303), other, ...queueOf(305, 304, 306)]);
  expect(withOther.ended).toEqual([]);
  // place with items or add, an empty list, or another value is 400 and the stored queue stays
  const before = await getQueue(base);
  expect((await putQueue(base, { items: queueOf(304), place: { entries: queueOf(305), at: "first" } })).status).toBe(400);
  expect((await putQueue(base, { add: queueOf(304), place: { entries: queueOf(305), at: "first" } })).status).toBe(400);
  expect((await putQueue(base, { place: { entries: [], at: "first" } })).status).toBe(400);
  expect((await putQueue(base, { place: { entries: queueOf(305), at: "middle" } })).status).toBe(400);
  expect(await getQueue(base)).toEqual(before);
}, 30_000);

test("backlog queue: a read that finds nothing new still starts a PBI the usage limit held, once the window has reset", async () => {
  const gh = waitsGh({ i307: [["a note written here", "2026-09-30T00:00:00Z"]] }).gh;
  const base = await boot(gh, holdingClaude().adapter);
  closeTried();
  const db = core!.db;
  // a comment written in the app: its operation is dated to the millisecond, so the stored copy keeps that time and a read with nothing new is unchanged
  const source = db.getWorkspaceBacklogSource(metaId())!;
  const comment = db.listBacklogRecords(source, "comment").find((r) => (r.remote as { body: string }).body === "a note written here")!;
  const at = Date.parse((comment.remote as { createdAt: string }).createdAt) - 400;
  db["sqlite"]
    .query(`INSERT INTO backlog_operations (id, service, host, repository, issue, target_kind, target, kind, field, payload, base, status, retry_at, created_at, updated_at)
            VALUES ('op_written', ?, ?, ?, 'I_307', 'comment', ?, 'comment', NULL, '{}', NULL, 'done', NULL, ?, ?)`)
    .run(source.service, source.host, source.repository, comment.externalId, at, at);
  await refreshed(base);

  // the runner is at its limit; its window resets in a few seconds
  const resetsAt = Math.floor(Date.now() / 1000) + 3;
  db.upsertQuota("claude", "five_hour", 1, resetsAt);
  saveQueue(db, { items: [{ workspaceId: metaId(), number: 304 }] });
  await putQueue(base, { enabled: true });
  await until(async () => (await getQueue(base)).lastNote?.includes("使用量") ?? false);
  expect(startedTasks()).toEqual([]);
  await Bun.sleep(resetsAt * 1000 - Date.now() + 200);

  // nothing changed on GitHub: the next read still lets the queue go on
  await refreshed(base);
  await until(() => startedTasks().length > 0, 3000);
  expect(startedTasks().map((t) => t.title.split(":")[0])).toEqual(["#304 実装"]);
}, 30_000);

/**
 * The fixtures' gh, with PBIs made from request 302 once `made.numbers` names them: each a copy of 303 whose `## 元要望`
 * names 302, as a 計画 Task writes them on GitHub.
 */
/** An Issue GitHub holds for the import, made by the app (its POST) or by GitHub itself (a test pushes it into `made`). */
type Made = { number: number; node_id: string; title: string; body: string; labels?: string[] };

/**
 * GitHub for the Issues the app makes and the import reads: a POST of an Issue is answered as GitHub answers a created
 * Issue (the next number, its node id), and every Issue in `made` is a node of the repository's pages with that id.
 */
const madeGh = (made: Made[]): GhRunner => {
  const ok = fakeGh();
  return async (args, cwd) => {
    if (args[0] === "api" && args.includes("POST") && args.some((a) => a.endsWith("/issues"))) {
      const number = 311 + made.length;
      const title = args.find((a) => a.startsWith("title="))!.slice("title=".length);
      const body = args.find((a) => a.startsWith("body="))!.slice("body=".length);
      // the node id the import reads back is `I_<number>` (github-import.ts), so the answer and the import name the Issue alike
      const labels = args.filter((a) => a.startsWith("labels[]=")).map((a) => a.slice("labels[]=".length));
      made.push({ number, node_id: `I_${number}`, title, body, labels });
      const now = new Date().toISOString();
      return { code: 0, stdout: JSON.stringify({ node_id: `I_${number}`, number, title, html_url: "u", body, state: "open", created_at: now, updated_at: now, closed_at: null }), stderr: "" };
    }
    if (args[0] !== "api" || args.includes("after=CURSOR1")) return ok.gh(args, cwd);
    const page = structuredClone(pages[0]) as { data: { repository: { issues: { nodes: Array<Record<string, unknown>> } } } };
    const comments = structuredClone(decisions) as { data: { repository: Record<string, unknown> } };
    const nodes = page.data.repository.issues.nodes;
    const template = (pages as Array<{ data: { repository: { issues: { nodes: Array<Record<string, unknown>> } } } }>).flatMap((p) => p.data.repository.issues.nodes).find((x) => x.number === 303)!;
    for (const m of made) {
      const now = new Date().toISOString();
      nodes.push({ ...structuredClone(template), id: m.node_id, number: m.number, title: m.title, body: m.body, ...(m.labels ? { labels: { nodes: m.labels.map((name) => ({ name })) } } : {}), createdAt: now, updatedAt: now });
      comments.data.repository[`i${m.number}`] = { comments: { nodes: [] } };
    }
    if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: JSON.stringify(comments), stderr: "" };
    return { code: 0, stdout: JSON.stringify(page), stderr: "" };
  };
};

/** A PBI or request the app makes through `POST /api/backlog` (as a Task's `ops-kit backlog create` does). */
const createHere = (base: string, body: string, labels: string[] = ["type:pbi"]) =>
  fetch(`${base}/api/backlog`, { method: "POST", body: JSON.stringify({ workspaceId: metaId(), title: "302 から生まれた PBI", body, labels }) });

/** The switch of the workspace that the app's creations go to the end of the queue by (`queueCreated`). */
const switchQueueCreated = (base: string, on: boolean) => fetch(`${base}/api/workspaces/${metaId()}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ queueCreated: on }) });

test("backlog queue: a request whose 計画 Task made PBIs gives its place to them once the Task has ended; until then it stays", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  closeTried();
  // the request goes to 計画 (PBIs made): the automatic choice starts no request direct
  await putQueue(base, { items: queueOf(302, 304), enabled: true, concurrency: 3 });
  await until(() => startedTasks().some((t) => t.stage?.issue === 302));
  const task = startedTasks().find((t) => t.stage?.issue === 302)!;
  expect(task.stage!.action).toBe("to-pbi");
  // the Task makes PBIs 311 and 312 through the app while it runs; the import takes them in
  expect((await createHere(base, "## 元要望\n\n#302\n")).status).toBe(202);
  expect((await createHere(base, "## 元要望\n\n#302\n")).status).toBe(202);
  await until(() => made.length === 2);
  await refreshed(base);
  await Bun.sleep(200);
  expect((await getQueue(base)).items).toEqual(queueOf(302, 304));
  // the Task ends: its end runs the queue, which replaces 302 with its PBIs in its place
  await fetch(`${base}/api/tasks/${task.id}/abort`, { method: "POST" });
  await until(async () => (await getQueue(base)).ended.some((e) => e.number === 302));
  const q = await getQueue(base);
  expect(q.items.slice(0, 2)).toEqual(queueOf(311, 312));
  expect(q.items).toContainEqual({ workspaceId: metaId(), number: 304 });
  expect(q.ended[0]).toMatchObject({ workspaceId: metaId(), number: 302, reason: "derived" });
}, 30_000);

test("backlog queue: a PBI taken out of the queue is not put back when its request gives its place to the PBIs made", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  closeTried();
  // 312 is queued, then taken out before the request's Task ends
  await putQueue(base, { items: queueOf(302, 304, 312) });
  await putQueue(base, { items: queueOf(302, 304) });
  await putQueue(base, { items: queueOf(302, 304), enabled: true, concurrency: 3 });
  await until(() => startedTasks().some((t) => t.stage?.issue === 302));
  const task = startedTasks().find((t) => t.stage?.issue === 302)!;
  expect((await createHere(base, "## 元要望\n\n#302\n")).status).toBe(202);
  expect((await createHere(base, "## 元要望\n\n#302\n")).status).toBe(202);
  await until(() => made.length === 2);
  await refreshed(base);
  await fetch(`${base}/api/tasks/${task.id}/abort`, { method: "POST" });
  await until(async () => (await getQueue(base)).ended.some((e) => e.number === 302));
  const q = await getQueue(base);
  expect(q.items).toEqual([...queueOf(311), ...queueOf(304)]);
  expect(q.ended.find((e) => e.number === 312)).toMatchObject({ reason: "removed" });
  await until(async () => ((await getQueue(base)).lastNote ?? "").includes("キューから外してある #312 は入れない"));
}, 30_000);

test("queueCreated: a switch off leaves the queue as it is when the app makes a PBI", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  await putQueue(base, { items: queueOf(304) });
  expect((await createHere(base, "本文")).status).toBe(202);
  await until(() => made.length === 1);
  await refreshed(base);
  expect((await getQueue(base)).items).toEqual(queueOf(304));
}, 30_000);

test("queueCreated: a PBI the app makes with the switch on goes to the end, with its localId, and keeps its row once GitHub numbers it", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  await putQueue(base, { items: queueOf(304) });
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  const r = await createHere(base, "本文");
  expect(r.status).toBe(202);
  const { localId } = (await r.json()) as { localId: string };
  // before GitHub numbers it: the row waits at the end with its localId
  expect((await getQueue(base)).items.at(-1)).toMatchObject({ workspaceId: metaId(), localId, auto: true });
  await until(() => made.length === 1);
  await refreshed(base);
  const items = (await getQueue(base)).items;
  expect(items).toEqual([...queueOf(304), { workspaceId: metaId(), number: 311, localId, auto: true }]);
}, 30_000);

test("queueCreated: a Task and an on-hold PBI the app makes are not put in", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  await putQueue(base, { items: queueOf(304) });
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await createHere(base, "本文", ["type:pbi", "type:task"])).status).toBe(202);
  expect((await createHere(base, "本文", ["type:pbi", "on-hold"])).status).toBe(202);
  await Bun.sleep(200);
  expect((await getQueue(base)).items).toEqual(queueOf(304));
}, 30_000);

test("queueCreated: an Issue GitHub made and the import took in is not put in, and no Task starts for it", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await putQueue(base, { enabled: true, concurrency: 3 })).status).toBe(200);
  made.push({ number: 320, node_id: "I_ext320", title: "GitHub で作った PBI", body: "本文" });
  await refreshed(base);
  await Bun.sleep(200);
  expect((await getQueue(base)).items).toEqual([]);
  expect(startedTasks()).toEqual([]);
}, 30_000);

test("queueCreated: a PBI the app makes that names a request in the queue is not put in; the request's place takes it once its Task ends, once", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  closeTried();
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  await putQueue(base, { items: queueOf(302, 304), enabled: true, concurrency: 3 });
  await until(() => startedTasks().some((t) => t.stage?.issue === 302));
  const task = startedTasks().find((t) => t.stage?.issue === 302)!;
  expect((await createHere(base, "## 元要望\n\n#302\n")).status).toBe(202);
  await until(() => made.length === 1);
  await refreshed(base);
  await Bun.sleep(200);
  expect((await getQueue(base)).items).toEqual(queueOf(302, 304));
  await fetch(`${base}/api/tasks/${task.id}/abort`, { method: "POST" });
  await until(async () => (await getQueue(base)).ended.some((e) => e.number === 302));
  const q = await getQueue(base);
  expect(q.items.filter((e) => e.number === 311)).toHaveLength(1);
  expect(q.items.slice(0, 2)).toEqual(queueOf(311, 304));
}, 30_000);

test("queueCreated: a PBI GitHub made that names a request in the queue does not take its place (only the app's PBIs do)", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  closeTried();
  await putQueue(base, { items: queueOf(302, 304), enabled: true, concurrency: 3 });
  await until(() => startedTasks().some((t) => t.stage?.issue === 302));
  const task = startedTasks().find((t) => t.stage?.issue === 302)!;
  made.push({ number: 320, node_id: "I_ext320", title: "GitHub で作った PBI", body: "## 元要望\n\n#302\n" });
  await refreshed(base);
  await fetch(`${base}/api/tasks/${task.id}/abort`, { method: "POST" });
  await Bun.sleep(300);
  const q = await getQueue(base);
  expect(q.items.some((e) => e.number === 320)).toBe(false);
  expect(q.ended.some((e) => e.number === 302 && e.reason === "derived")).toBe(false);
}, 30_000);

test("queueCreated: a row the app appended and the person took out is not put back by a later import or firing", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await createHere(base, "本文")).status).toBe(202);
  // the row is at the end before the person takes it out
  expect((await getQueue(base)).items).toHaveLength(1);
  await putQueue(base, { items: [] });
  await until(() => made.length === 1);
  // the import of the Issue and a queue firing do not put the taken-out row back
  await refreshed(base);
  await putQueue(base, { enabled: true, concurrency: 3 });
  await Bun.sleep(300);
  expect((await getQueue(base)).items).toEqual([]);
}, 30_000);

test("startFromQueue: a workspace at its implement limit is skipped; the next workspace's PBI starts, and the note names the wait", async () => {
  const { base, ids } = await threeWorkspaces(holdingClaude().adapter, undefined, moreReadyGh(305, 306));
  // lib (A) has 304 and 305 queued with its limit 1; app (B) has 306. The queue's order is A1, A2, B1
  expect((await putQueue(base, { enabled: true, concurrency: 3, items: [{ workspaceId: ids.lib!, number: 304 }, { workspaceId: ids.lib!, number: 305 }, { workspaceId: ids.app!, number: 306 }], limits: { [ids.lib!]: 1 } })).status).toBe(200);
  await until(() => startedTitles().length >= 2);
  await Bun.sleep(300);
  expect(startedTitles().sort()).toEqual(["#304 実装", "#306 実装"]);
  expect(startedTasks().find((t) => t.title.startsWith("#304"))!.workspaceId).toBe(ids.lib!);
  expect(startedTasks().find((t) => t.title.startsWith("#306"))!.workspaceId).toBe(ids.app!);
  await until(async () => ((await getQueue(base)).lastNote ?? "").includes("lib: workspace の上限 1 に達している: #305 は待つ"));
  // the limit counts the workspace's implement Tasks: the first one's end lets the next of its PBIs start
  await fetch(`${base}/api/tasks/${startedTasks().find((t) => t.title.startsWith("#304"))!.id}/abort`, { method: "POST" });
  await until(() => startedTitles().includes("#305 実装"));
  expect(startedTasks().find((t) => t.title.startsWith("#305"))!.workspaceId).toBe(ids.lib!);
});

test("startFromQueue: a workspace with limit 0 starts nothing and is not a stall; another workspace's PBI added later starts", async () => {
  const { base, ids } = await threeWorkspaces(holdingClaude().adapter, undefined, moreReadyGh(305));
  expect((await putQueue(base, { enabled: true, concurrency: 3, items: [{ workspaceId: ids.lib!, number: 304 }], limits: { [ids.lib!]: 0 } })).status).toBe(200);
  await until(async () => ((await getQueue(base)).lastNote ?? "").includes("lib: workspace の上限 0: キューから始めない: #304"));
  await Bun.sleep(200);
  expect(startedTasks()).toEqual([]);
  expect((await getQueue(base)).stall).toBeNull();
  expect((await putQueue(base, { add: [{ workspaceId: ids.app!, number: 305 }] })).status).toBe(200);
  await until(() => startedTitles().includes("#305 実装"));
  expect(startedTasks().map((t) => t.workspaceId)).toEqual([ids.app!]);
  expect((await getQueue(base)).stall).toBeNull();
});

test("localId: an Issue made here waits in the queue for its number, then takes it in its own row (same place, one row, auto kept)", async () => {
  const base = await boot(fakeGh().gh, holdingClaude().adapter);
  const ws = metaId();
  const source = core!.db.getWorkspaceBacklogSource(ws)!;
  const { localId } = createStoredIssue(core!.db, source, { title: "番号待ちの要望", body: "", labels: [], milestone: null, parent: null, fields: null });
  const waiting = { workspaceId: ws, number: null, localId, auto: true as const };
  expect((await putQueue(base, { items: [...queueOf(303), waiting, ...queueOf(304)] })).status).toBe(200);
  expect((await getQueue(base)).items).toEqual([{ workspaceId: ws, number: 303 }, waiting, { workspaceId: ws, number: 304 }]);
  // GitHub numbers the Issue when its create is sent
  const g = fakeGithub(() => Date.now());
  await sendGithubOperations(g.gh, core!.db, home!, source, () => Date.now());
  const made = [...g.issues.values()].find((i) => i.title === "番号待ちの要望")!;
  expect(made.number).toBeGreaterThan(0);
  expect((await getQueue(base)).items).toEqual([{ workspaceId: ws, number: 303 }, { workspaceId: ws, number: made.number, localId, auto: true }, { workspaceId: ws, number: 304 }]);
  // a move sends the row by its number only; the stored row keeps its auto
  expect((await putQueue(base, { place: { entries: [{ workspaceId: ws, number: made.number }], at: "first" } })).status).toBe(200);
  expect((await getQueue(base)).items[0]).toEqual({ workspaceId: ws, number: made.number, localId, auto: true });
}, 30_000);

test("queueCreated: the create's answer says where the Issue went, or why it did not go in", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  closeTried();
  const answer = async (r: Response) => (await r.json()) as { queue: unknown };
  // the switch is off: nothing goes in and the answer says why
  expect((await answer(await createHere(base, "本文"))).queue).toEqual({ entered: null, why: "switch-off" });
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await answer(await createHere(base, "本文"))).queue).toEqual({ entered: "end" });
  expect((await answer(await createHere(base, "本文", ["type:pbi", "on-hold"]))).queue).toEqual({ entered: null, why: "on-hold" });
  expect((await answer(await createHere(base, "本文", ["type:pbi", "type:task"]))).queue).toEqual({ entered: null, why: "task" });
  expect((await answer(await createHere(base, "本文", ["bug"]))).queue).toEqual({ entered: null, why: "kind" });
  // a PBI that names a request in the queue takes the request's place, and the Task at work on the request is named
  await putQueue(base, { items: queueOf(302), enabled: true, concurrency: 3 });
  await until(() => startedTasks().some((t) => t.stage?.issue === 302));
  const task = startedTasks().find((t) => t.stage?.issue === 302)!;
  const body = (await (await createHere(base, "## 元要望\n\n#302\n")).json()) as { queue: unknown; origin: unknown };
  expect(body.queue).toEqual({ entered: "request", request: 302 });
  expect(body.origin).toEqual({ request: 302, pbis: [], tasks: [task.id] });
}, 30_000);

test("queueCreated: a PBI made for a request that already has PBIs names them in the answer", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await createHere(base, "## 元要望\n\n#302\n")).status).toBe(202);
  await until(() => made.length === 1);
  await refreshed(base);
  const body = (await (await createHere(base, "## 元要望\n\n#302\n")).json()) as { origin: unknown };
  expect(body.origin).toEqual({ request: 302, pbis: [311], tasks: [] });
}, 30_000);

test("queueCreated: an edit that takes on-hold off an Issue the app made puts it at the end once, and a row the person took out is not put back", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  await putQueue(base, { items: queueOf(304) });
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await createHere(base, "本文", ["type:request", "on-hold"])).status).toBe(202);
  await until(() => made.length === 1);
  // GitHub numbers it; no import before the edit (an import would store the app's Issue twice in the fake)
  await Bun.sleep(300);
  expect((await getQueue(base)).items).toEqual(queueOf(304));
  // taking on-hold off puts it at the end, as a create would
  expect((await patch(base, 311, { labels: { add: [], remove: ["on-hold"] } })).status).toBe(202);
  expect((await getQueue(base)).items).toEqual([...queueOf(304), { workspaceId: metaId(), number: 311, auto: true }]);
  // a row already queued stays where it is, once
  expect((await patch(base, 311, { labels: { add: ["on-hold"], remove: [] } })).status).toBe(202);
  expect((await patch(base, 311, { labels: { add: [], remove: ["on-hold"] } })).status).toBe(202);
  expect((await getQueue(base)).items).toEqual([...queueOf(304), { workspaceId: metaId(), number: 311, auto: true }]);
  // the person takes the row out; on-hold on and off again does not put it back
  await putQueue(base, { items: queueOf(304) });
  expect((await patch(base, 311, { labels: { add: ["on-hold"], remove: [] } })).status).toBe(202);
  expect((await patch(base, 311, { labels: { add: [], remove: ["on-hold"] } })).status).toBe(202);
  expect((await getQueue(base)).items).toEqual(queueOf(304));
}, 30_000);

test("queueCreated: taking on-hold off a Task the app made, or an Issue GitHub made, does not put it in", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  // a Task the app made stays out whatever the edit takes off
  expect((await createHere(base, "本文", ["type:pbi", "type:task", "on-hold"])).status).toBe(202);
  await until(() => made.length === 1);
  await Bun.sleep(300);
  expect((await patch(base, 311, { labels: { add: [], remove: ["on-hold"] } })).status).toBe(202);
  expect((await getQueue(base)).items).toEqual([]);
  // an Issue GitHub made, a PBI with on-hold taken off, is not put in (the import took it in, not the app)
  made.push({ number: 320, node_id: "I_ext320", title: "GitHub で作った PBI", body: "本文" });
  await refreshed(base);
  expect((await patch(base, 320, { labels: { add: ["type:pbi"], remove: ["on-hold"] } })).status).toBe(202);
  expect((await getQueue(base)).items).toEqual([]);
}, 30_000);

test("queueCreated: an import that finds on-hold gone from an Issue the app made does not put it in", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  expect((await switchQueueCreated(base, true)).status).toBe(200);
  expect((await createHere(base, "本文", ["type:request", "on-hold"])).status).toBe(202);
  await until(() => made.length === 1);
  // the label is taken off on GitHub, not through the app: the import reads it gone
  made[0]!.labels = ["type:request"];
  await refreshed(base);
  const stored = (await (await fetch(`${base}/api/backlog/311?workspaceId=${metaId()}`)).json()) as { issue: { labels: string[] } };
  expect(stored.issue.labels).not.toContain("on-hold");
  expect((await getQueue(base)).items).toEqual([]);
}, 30_000);

/** Claude (the decided runner) and codex, both holding; the queue has PBI 304 alone. */
async function queuedWithTwo(autoStart: { usageLimit: number; fallback?: string[] }) {
  const claude = holdingClaude();
  const codex = holdingClaude();
  const base = await boot(fakeGh().gh, [claude.adapter, { ...codex.adapter, id: "codex" }]);
  closeTried();
  core!.db.setSetting("settings", { autoStart });
  saveQueue(core!.db, { items: queueOf(304) });
  return base;
}

test("one usage limit: below it, with no runner to give way to, the queue starts on the decided runner", async () => {
  const base = await queuedWithTwo({ usageLimit: 0.99 });
  core!.db.upsertQuota("claude", "five_hour", 0.95, Math.floor(Date.now() / 1000) + 3600);
  await putQueue(base, { enabled: true });
  await until(() => startedTasks().length > 0);
  expect(startedTasks().map((t) => [t.title.split(":")[0], t.runner, t.resumeReason])).toEqual([["#304 実装", "claude", null]]);
});

test("one usage limit: at it, the queue starts on the fallback order's next runner", async () => {
  const base = await queuedWithTwo({ usageLimit: 0.8, fallback: ["codex"] });
  const later = Math.floor(Date.now() / 1000) + 3600;
  core!.db.upsertQuota("claude", "five_hour", 0.85, later);
  core!.db.upsertQuota("codex", "five_hour", 0.1, later);
  await putQueue(base, { enabled: true });
  await until(() => startedTasks().length > 0);
  expect(startedTasks().map((t) => [t.title.split(":")[0], t.runner, t.resumeReason])).toEqual([["#304 実装", "codex", null]]);
});

test("one usage limit: at it with no runner to give way to, the queue starts nothing and says when it is back, and starts after that", async () => {
  const base = await queuedWithTwo({ usageLimit: 0.99 });
  const later = Math.floor(Date.now() / 1000) + 3600;
  core!.db.upsertQuota("claude", "five_hour", 0.99, later);
  await putQueue(base, { enabled: true });
  await until(async () => (await getQueue(base)).lastNote !== null);
  expect((await getQueue(base)).lastNote).toBe(`claude の使用量 five_hour が 99%（上限 99%）: ${fmtTime(later * 1000, Date.now())} に戻るまで始めない`);
  expect(startedTasks()).toEqual([]);
  core!.db.upsertQuota("claude", "five_hour", 0.99, Math.floor(Date.now() / 1000) - 60);
  await putQueue(base, { enabled: true });
  await until(() => startedTasks().length > 0);
  expect(startedTasks().map((t) => [t.title.split(":")[0], t.runner])).toEqual([["#304 実装", "claude"]]);
});
