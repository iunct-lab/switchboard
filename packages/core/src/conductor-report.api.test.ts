// test-reads: packages/core/fixtures/
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogPullRequestData, type AgentEvent, type Artifact, type AskList, type BacklogIssueData, type StartOptions, type Workspace } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, S, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";
import { localBacklogSource } from "./backlog-gh.ts";
import { loadConfig } from "./config.ts";
import type { CoreServer } from "./server.ts";

const open: CoreServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Report = Extract<AgentEvent, { t: "conduct.report" }>;
/** A turn that says one thing and ends. */
const TURN: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "s1", cwd: "/x" }, { t: "message.delta", role: "assistant", text: "はい" }, { t: "session.end", status: "ok" }];
const CHECK_MS = 25;
const PBI = 20;
const TASK = 21;
const body = (criteria: string, result = "\n## 結果\n\n- 条件 1: 済み\n- 残したもの: #30（狭い幅）\n") => `## ユーザーストーリー\n\n話\n\n## 到達点 / 受け入れ条件\n\n${criteria}\n${result}`;
const DONE = "- [x] 1. 一覧に出る（検証: API テスト）";
const AFTER = `${DONE}\n- [ ] 2. 画面で読める（マージの後: 画面）`;

/** The daemon on a home, with a workspace whose backlog is the stored copy of a GitHub repository (`put` = what an import stores). */
async function boot(opts: { home?: string; modes?: string[]; checkMs?: number } = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "switchboard-conductor-report-"));
  if (!opts.home) dirs.push(home);
  const starts: StartOptions[] = [];
  const sends: string[] = [];
  const adapter = fakeAdapter(TURN, { starts, sends, modes: opts.modes ?? ["auto", "plan"], defaultMode: "auto" });
  const core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null, afterCheckMs: opts.checkMs ?? CHECK_MS });
  open.push(core);
  const { db } = core;
  const base = `http://127.0.0.1:${core.server.port}`;
  const path = join(home, "app");
  mkdirSync(path, { recursive: true });
  const ws = db.listWorkspaces().find((w) => w.path === path) ?? db.upsertWorkspace({ path, name: "app", kind: "repo" });
  if (!db.getWorkspaceBacklogSource(ws.id)) db.setWorkspaceBacklogSource(ws.id, S);
  const issue = (number: number, over: Partial<BacklogIssueData>): BacklogIssueData => ({ number, title: `Issue ${number}`, url: `https://github.com/acme/app/issues/${number}`, state: "OPEN", stateReason: null, body: "", labels: [], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", closedAt: null, ...over });
  const put = (...issues: BacklogIssueData[]) =>
    db.putBacklogSnapshot(S, { records: issues.map((remote) => ({ objectKind: "issue" as const, externalId: `I_${remote.number}`, remote, fetchState: "fetched" as const })), cursor: null, syncedAt: Date.now() });
  const status = (number: number, value: string) =>
    db.putBacklogSnapshot(S, { records: [{ objectKind: "project-item", externalId: `P_${number}`, remote: { issue: number, owner: S.project.owner, project: S.project.number, fields: { Status: value } }, fetchState: "fetched" }], cursor: null, syncedAt: Date.now() });
  const closed = (at = Date.now()) => ({ state: "CLOSED" as const, stateReason: "COMPLETED" as const, closedAt: new Date(at).toISOString() });
  const task = (number: number, over: Partial<BacklogIssueData> = {}) => issue(number, { title: `Task: core — 作る ${number}`, labels: ["type:task"], parent: PBI, ...over });
  const pbi = (over: Partial<BacklogIssueData> = {}) => issue(PBI, { title: "PBI: 一覧に出る", labels: ["type:pbi"], body: body(DONE), subIssues: [TASK], ...over });
  /** What the conversation's API gives of the reports. */
  const reports = async (): Promise<Report[]> => {
    const own = db.conductorTask();
    if (!own) return [];
    const { events } = (await j(await fetch(`${base}/api/tasks/${own.id}`))) as { events: Array<{ ev: AgentEvent }> };
    return events.flatMap((e) => (e.ev.t === "conduct.report" ? [e.ev] : []));
  };
  /** Several looks later. */
  const looks = (n = 3) => Bun.sleep(CHECK_MS * (n + 1));
  const looked = () => waitFor(async () => Object.keys(db.getSetting<Record<string, unknown>>("conductor.reportSince", {})).some((k) => k.endsWith("/acme/app")));
  const count = (table: "ledger" | "task_grants") => (db.sqlite.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  const asks = async () => ((await j(await fetch(`${base}/api/asks`))) as AskList).asks;
  return { home, core, db, base, ws, put, status, closed, task, pbi, issue, reports, looks, looked, count, asks, starts, sends };
}

/** A pull request of the stored copy that closes `task`. */
const pull = (db: CoreServer["db"], number: number, task: number, state: "MERGED" | "OPEN") => {
  const remote = BacklogPullRequestData.parse({ number, state, isDraft: false, labels: [], closes: [task], mergeCommit: null, updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null });
  db.putBacklogSnapshot(S, { records: [{ objectKind: "pull-request", externalId: `PR_${number}`, remote, fetchState: "fetched" }], cursor: null, syncedAt: Date.now() });
};

test("a PBI that closes is reported once in the conversation, from the records alone: no turn, no cost, no permission; looks, imports, a late closing time and a restart do not repeat it, another Task does", async () => {
  const d = await boot();
  d.put(d.pbi(), d.task(TASK));
  await d.looked();
  // the stage Task that worked on it, with an artifact, and a question left open beside it
  const stage = d.core.tasks.create({ cwd: d.home, workspaceId: d.ws.id, title: "PBI #20 を実装", prompt: "p", runner: "claude", stage: { action: "complete", issue: PBI } as never });
  await waitFor(async () => d.db.getTask(stage.id)!.status === "done");
  const artifact: Artifact = { id: "art_1", taskId: stage.id, title: "画面", kind: "file", source: "/x", entry: null, mime: "text/html", size: 1, removedAt: null, createdAt: 1, updatedAt: 1, appDays: 0, appRequestTaskId: null, pinnedAt: null };
  d.db.insertArtifact(artifact);
  d.db.insertArtifact({ ...artifact, id: "art_2", title: "消したもの", removedAt: 2 });
  const other = d.core.tasks.create({ cwd: d.home, title: "止まった Task", prompt: "p", runner: "claude" });
  await waitFor(async () => d.db.getTask(other.id)!.status === "done");
  d.core.tasks.recordStop(other.id, { id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちらにするか", state: "waiting", conditions: [], actions: [] }, "runner");
  await waitFor(async () => (await d.asks()).some((a) => a.id.includes(other.id) && a.state === "open"));
  pull(d.db, 40, TASK, "MERGED");
  pull(d.db, 41, TASK, "OPEN");
  // the Tasks that asked for the merge verdict: one with no stage, one removed since, and one of a pull request not merged
  for (const [taskId, pr] of [[other.id, 40], ["task_gone", 40], [stage.id, 41]] as const) d.db.insertJob({ kind: "gate", taskId, pr, runner: null, cwd: d.home, startedAt: 1, repo: S.repository.toLowerCase(), head: null, as: null, kinds: [] });
  const before = { ledger: d.count("ledger"), starts: d.starts.length, sends: d.sends.length };

  d.put(d.pbi(d.closed()), d.task(TASK, d.closed()));
  await waitFor(async () => (await d.reports()).length > 0);
  expect(await d.reports()).toMatchObject([{
    workspaceId: d.ws.id, workspaceName: "app", pbi: { number: PBI, title: "一覧に出る", url: `https://github.com/acme/app/issues/${PBI}` }, state: "closed",
    workedBy: [{ taskId: other.id, pull: 40, action: null }, { taskId: stage.id, pull: null, action: "complete" }],
    changed: [{ title: `core — 作る ${TASK}`, pulls: [40], changes: [] }],
    checked: { done: 1, total: 1, items: [{ text: "1. 一覧に出る", ok: true }] },
    look: [{ kind: "left", text: "#30（狭い幅）" }],
    artifacts: [{ id: "art_1", taskId: stage.id, title: "画面" }], hasResult: true,
  }]);

  await d.looks();
  // imported again, now with the time GitHub gave the same close when it was sent, after the report
  d.put(d.pbi(d.closed(Date.now() + 60_000)), d.task(TASK, d.closed(Date.now() + 60_000)));
  await d.looks();
  expect(await d.reports()).toHaveLength(1);
  expect({ ledger: d.count("ledger"), starts: d.starts.length, sends: d.sends.length }).toEqual(before);
  expect(d.count("task_grants")).toBe(0);
  expect((await d.asks()).find((a) => a.id.includes(other.id))?.state).toBe("open");
  expect(d.db.conductorTask()).toMatchObject({ status: "idle", runnerSessionId: null });

  await d.core.stop();
  const again = await boot({ home: d.home });
  await again.looks();
  expect(await again.reports()).toHaveLength(1);
  again.put(again.pbi({ ...again.closed(), subIssues: [TASK, 22] }), again.task(22, again.closed()));
  await waitFor(async () => (await again.reports()).length === 2);
  await again.looks();
  expect((await again.reports()).map((r) => r.tasks)).toEqual([[`I_${TASK}`], [`I_${TASK}`, "I_22"]]);
  expect(again.starts).toEqual([]);
}, 20_000);

test("a PBI being checked is reported when its Status says the result is written, and not again when it closes; the person's first message then starts the conversation", async () => {
  const d = await boot();
  await d.looked();
  d.put(d.pbi({ body: body(AFTER) }), d.task(TASK, d.closed()));
  d.status(PBI, "In progress");
  await d.looks();
  expect(await d.reports()).toEqual([]);
  d.status(PBI, "In review");
  await waitFor(async () => (await d.reports()).length > 0);
  expect(await d.reports()).toMatchObject([{ state: "checking", checked: { done: 1, total: 2 }, look: [{ kind: "after-merge", text: "2. 画面で読める" }, { kind: "left" }] }]);
  d.put(d.pbi({ ...d.closed(), body: body(AFTER.replace("[ ]", "[x]")) }));
  await d.looks();
  expect(await d.reports()).toHaveLength(1);

  const id = d.db.conductorTask()!.id;
  const r = await fetch(`${d.base}/api/conductor/send`, { method: "POST", headers: { "content-type": "application/json", origin: d.base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ text: "さっき終わったのは？" }) });
  expect(r.status).toBe(200);
  await waitFor(async () => d.db.getTask(id)?.status === "done");
  expect(d.db.conductorTask()!.id).toBe(id);
  expect(d.starts).toHaveLength(1);
  expect(JSON.stringify(d.starts[0])).toContain("#20 一覧に出る（確認中）");
}, 20_000);

test("not reported: one that ended before the first look, one dropped, one with a Task that stopped to ask (it is a question)", async () => {
  const d = await boot();
  d.put(d.pbi(d.closed()), d.task(TASK, d.closed()));
  await d.looked();
  d.put(
    d.issue(50, { title: "PBI: やらない", labels: ["type:pbi"], body: body(DONE), ...d.closed(), stateReason: "NOT_PLANNED" }),
    d.issue(60, { title: "PBI: 実装中", labels: ["type:pbi"], body: body(DONE), subIssues: [61] }),
    d.task(61, { parent: 60 }),
  );
  const t = d.core.tasks.create({ cwd: d.home, workspaceId: d.ws.id, title: "PBI #60 を実装", prompt: "p", runner: "claude", stage: { action: "complete", issue: 60 } as never });
  await waitFor(async () => d.db.getTask(t.id)!.status === "done");
  d.core.tasks.recordStop(t.id, { id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちらにするか", state: "waiting", conditions: [], actions: [] }, "runner");
  await waitFor(async () => (await d.asks()).some((a) => a.id.includes(`${d.ws.id}#60|`) && a.state === "open"));
  await d.looks();
  expect(await d.reports()).toEqual([]);
  expect(d.db.conductorTask()).toBeNull();
}, 20_000);

/** What an Issue made here goes through: stored under its first id, then under the one GitHub gives it (`setBacklogOperationResult`). */
const made = (d: Awaited<ReturnType<typeof boot>>, id: string, remote: BacklogIssueData) => {
  d.db.putBacklogSnapshot(S, { records: [{ objectKind: "issue", externalId: id, remote: { ...remote, url: "" }, fetchState: "fetched" }], cursor: null, syncedAt: Date.now() });
  return (given: BacklogIssueData) => {
    const [op] = d.db.applyBacklogEdit(S, { records: [], operations: [{ issue: id, targetKind: "issue", target: id, kind: "create", payload: {} }] });
    d.db.setBacklogOperationResult(op!, { status: "done", remoteId: `I_${given.number}`, record: { externalId: `I_${given.number}`, remote: given } });
  };
};
const keys = (d: Awaited<ReturnType<typeof boot>>) => Object.keys(d.db.getSetting<Record<string, unknown>>("conductor.reportSince", {}));

test("two checkouts of one repository: one report, of a PBI made here too, and also once the checkout it was reported from is removed", async () => {
  const d = await boot();
  const second = d.db.upsertWorkspace({ path: join(d.home, "app-2"), name: "app-2", kind: "repo" });
  for (const id of [d.ws.id, second.id]) d.db.setWorkspaceBacklogSource(id, { ...S, disabled: true });
  await d.looked();
  d.put(d.pbi(d.closed()), d.task(TASK, d.closed()));
  made(d, "sb:a", d.pbi({ number: 1, subIssues: [], ...d.closed() }));
  await waitFor(async () => (await d.reports()).length === 2);
  await d.looks();
  const from = (await d.reports()).map((r) => r.workspaceId);
  expect(from).toHaveLength(2);
  expect((await fetch(`${d.base}/api/workspaces/${from[0]}`, { method: "DELETE" })).status).toBeLessThan(300);
  await d.looks();
  expect(await d.reports()).toHaveLength(2);

  // the same numbers in another repository are other PBIs
  const moved = { ...S, repository: "acme/next" };
  const left = d.db.listWorkspaces().find((w) => [d.ws.id, second.id].includes(w.id))!;
  d.db.setWorkspaceBacklogSource(left.id, moved);
  await waitFor(async () => keys(d).some((k) => k.endsWith("/acme/next")));
  d.db.putBacklogSnapshot(moved, { records: [{ objectKind: "issue", externalId: "N_20", remote: d.pbi({ ...d.closed(), subIssues: [] }), fetchState: "fetched" }], cursor: null, syncedAt: Date.now() });
  await waitFor(async () => (await d.reports()).length === 3);
}, 20_000);

test("an Issue made here is the same one once GitHub has numbered it, whatever that says of its times: reported once, and not at all when it had ended before the first look", async () => {
  const d = await boot();
  const pbiOf = (number: number, over: Partial<BacklogIssueData> = {}) => d.pbi({ number, title: `PBI: ${number}`, subIssues: [], url: `https://github.com/acme/app/issues/${number}`, ...over });
  d.db.setWorkspaceBacklogSource(d.ws.id, { ...S, disabled: true });
  await d.looked();
  // as at a first look that found 30 closed
  const old = made(d, "sb:30", pbiOf(30, d.closed()));
  d.db.setSetting("conductor.reportSince", {});
  await waitFor(async () => keys(d).length > 0);
  const reported = made(d, "sb:31", pbiOf(31, d.closed()));
  const taskOf = made(d, "sb:32", d.task(32, d.closed()));
  d.put(d.pbi({ ...d.closed(), subIssues: [32] }));
  await waitFor(async () => (await d.reports()).length === 2);
  const between = made(d, "sb:33", pbiOf(33, d.closed()));
  const checked = made(d, "sb:34", pbiOf(34));
  const later = d.closed(Date.now() + 1_000);
  // all between two looks; an import may have stored GitHub's Issue before the create's own answer
  d.put(pbiOf(131, later));
  old(pbiOf(130, later)); reported(pbiOf(131, later)); taskOf(d.task(132, later)); between(pbiOf(133, later)); checked(pbiOf(134));
  d.put(d.pbi({ ...later, subIssues: [132] }), pbiOf(134, { body: body(AFTER), subIssues: [135] }), d.task(135, { parent: 134, ...d.closed(1_000) }));
  d.status(134, "In review");
  await waitFor(async () => (await d.reports()).length === 4);
  await d.looks();
  expect((await d.reports()).map((r) => `${r.pbi.number} ${r.state}`).sort()).toEqual(["133 closed", "134 checking", "20 closed", "31 closed"]);

  // the source is forgotten and read again (another Project variable): the same Issues
  d.db.setWorkspaceProjectVar(d.ws.id, "OTHER_PROJECT_URL");
  await d.looks();
  d.db.setWorkspaceBacklogSource(d.ws.id, S);
  await d.looks();
  expect(await d.reports()).toHaveLength(4);
}, 20_000);

test("a backlog kept here only that goes to GitHub: a PBI that ended just before the move is still reported, one that had ended before the first look is not", async () => {
  const d = await boot();
  const kept = localBacklogSource(d.ws.id);
  const put = (...ids: number[]) =>
    d.db.putBacklogSnapshot(kept, { records: ids.map((n) => ({ objectKind: "issue" as const, externalId: `sb:${n}`, remote: d.pbi({ number: n, url: "", subIssues: [], ...d.closed() }), fetchState: "fetched" as const })), cursor: null, syncedAt: Date.now() });
  put(1);
  d.db.setWorkspaceBacklogSource(d.ws.id, kept);
  await waitFor(async () => keys(d).some((k) => k.endsWith(`/${d.ws.id}`)));
  // from here to the next look nothing waits
  put(2);
  d.db.moveBacklogRecords(kept, S);
  for (const n of [1, 2]) {
    const [op] = d.db.applyBacklogEdit(S, { records: [], operations: [{ issue: `sb:${n}`, targetKind: "issue", target: `sb:${n}`, kind: "create", payload: {} }] });
    d.db.setBacklogOperationResult(op!, { status: "done", remoteId: `I_10${n}`, record: { externalId: `I_10${n}`, remote: d.pbi({ number: 100 + n, subIssues: [], ...d.closed(Date.now() - 1) }) } });
  }
  d.db.setWorkspaceBacklogSource(d.ws.id, S);
  await waitFor(async () => (await d.reports()).length > 0);
  await d.looks();
  expect((await d.reports()).map((r) => r.pbi.number)).toEqual([102]);
  expect(keys(d).some((k) => k.endsWith(`/${d.ws.id}`))).toBe(false);
}, 20_000);

test("a Task closed before GitHub numbered it does not make the report again once it has its number", async () => {
  const d = await boot();
  await d.looked();
  const task = made(d, "local:a", d.task(0, d.closed()));
  d.put(d.pbi({ ...d.closed(), subIssues: [] }));
  await waitFor(async () => (await d.reports()).length > 0);
  task(d.task(TASK, d.closed()));
  d.put(d.pbi(d.closed()));
  await d.looks();
  expect((await d.reports()).map((r) => r.tasks)).toEqual([["local:a"]]);
}, 20_000);

test("a repository whose last checkout was removed begins again when it comes back", async () => {
  const d = await boot();
  d.put(d.pbi(), d.task(TASK));
  await d.looked();
  expect((await fetch(`${d.base}/api/workspaces/${d.ws.id}`, { method: "DELETE" })).status).toBeLessThan(300);
  await waitFor(async () => !keys(d).some((k) => k.endsWith("/acme/app")));
  const back = d.db.upsertWorkspace({ path: join(d.home, "app"), name: "app", kind: "repo" });
  d.put(d.pbi(d.closed()), d.task(TASK, d.closed()));
  d.db.setWorkspaceBacklogSource(back.id, S);
  await d.looks();
  expect(await d.reports()).toEqual([]);
}, 20_000);

test("a backlog kept in the app is reported too, through its own API", async () => {
  const d = await boot();
  const path = join(d.home, "local");
  mkdirSync(path);
  const send = async (method: string, url: string, b: unknown) => {
    const r = await fetch(`${d.base}${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    expect(r.status).toBeLessThan(300);
    return j(r);
  };
  const ws = (await send("POST", "/api/workspaces", { path, backlog: "switchboard" })) as Workspace;
  await waitFor(async () => keys(d).some((k) => k.endsWith(`/${ws.id}`)));
  await send("POST", "/api/backlog", { workspaceId: ws.id, title: "PBI: 手元の PBI", body: body(DONE), labels: ["type:pbi"] });
  await send("POST", "/api/backlog", { workspaceId: ws.id, title: "Task: 手元の Task", body: "x", labels: ["type:task"], parent: 1 });
  for (const n of [2, 1]) await send("PATCH", `/api/backlog/${n}`, { workspaceId: ws.id, state: "CLOSED" });
  await waitFor(async () => (await d.reports()).length > 0);
  await d.looks();
  expect(await d.reports()).toMatchObject([{ workspaceId: ws.id, state: "closed", pbi: { number: 1, title: "手元の PBI" }, tasks: [expect.stringMatching(/^local:/)], changed: [{ title: "手元の Task", pulls: [], changes: [] }] }]);
}, 20_000);

test("a runner with no read-only mode: nothing is recorded, and the report is made once the conductor can be", async () => {
  const d = await boot({ modes: ["auto"] });
  await d.looked();
  d.put(d.pbi(d.closed()), d.task(TASK, d.closed()));
  await d.looks();
  expect(d.db.conductorTask()).toBeNull();
  await d.core.stop();
  // the look at the start makes it: the next one is an hour away
  const again = await boot({ home: d.home, checkMs: 3_600_000 });
  await waitFor(async () => (await again.reports()).length === 1);
}, 20_000);
