import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AskList, BacklogSource, RunnerAdapter, StartOptions, Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// A Task whose merge verdict (a gate job's record) stopped to ask has a question with the merge grant; it is answered only while the PR's head,
// read at the answer, is the head the verdict judged (and the head the app stored when the question was made).
const SRC: BacklogSource = { service: "github", host: "github.com", repository: "acme/gate", project: { owner: "acme", number: 1 } };
const HEAD = "1".repeat(40);
const PR = 7335;
const SENTENCE = `PR #${PR} をマージしてよい`;
const START: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-g", cwd: "/tmp" };
const END: AgentEvent = { t: "session.end", status: "ok", summary: "許可を求めて止まった" };
const pull = { number: PR, state: "OPEN", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-12-02T00:00:00Z", files: null, closedAt: null, mergedAt: null, head: HEAD, headCommittedAt: "2026-12-02T00:00:00Z" };

let home: string;
let core: Awaited<ReturnType<typeof startServer>>;
let base: string;
let wsId: string;
let remote = HEAD;
const ghCalls: string[][] = [];
const prompts: string[] = [];

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
const asks = async () => ((await fetch(`${base}/api/asks`).then(j)) as AskList).asks;
const rows = (id: string) => core.db.sqlite.query("SELECT kind, target, head, by FROM task_grants WHERE task_id = ?").all(id);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "switchboard-gate-ask-"));
  const adapter: RunnerAdapter = { ...fakeAdapter([START, END]), start: (o: StartOptions, emit) => (prompts.push(o.prompt), fakeAdapter([START, END]).start(o, emit)) };
  const gh = async (args: string[]) => { ghCalls.push(args); throw new Error(`gh was called: ${args.join(" ")}`); };
  core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh, remoteHead: async () => remote, judge: () => new Promise(() => undefined) } as never);
  base = `http://127.0.0.1:${core.server.port}`;
  const path = join(home, "gate-ws");
  mkdirSync(path);
  const ws = core.db.upsertWorkspace({ path, name: "gate", kind: "repo" });
  wsId = ws.id;
  core.db.setWorkspaceBacklogSource(ws.id, SRC);
  core.db.putBacklogSnapshot(SRC, { cursor: null, syncedAt: Date.now(), records: [{ objectKind: "pull-request", externalId: "PR_1", remote: pull as never, fetchState: "fetched" }] });
});
afterAll(async () => {
  await core.stop();
  rmSync(home, { recursive: true, force: true });
});

/** A Task that needs the person whose newest merge verdict stopped to ask, in the form of job 8699 of 2026-12-06. */
async function asking(title: string): Promise<Task> {
  const t = core.tasks.create({ cwd: join(home, "gate-ws"), title, prompt: "進めて", runner: "claude" });
  await waitFor(async () => core.db.getTask(t.id)!.status === "done");
  core.db.updateTask(t.id, { outcome: "needs_action" });
  core.db.sqlite.query("UPDATE tasks SET workspace_id = ? WHERE id = ?").run(wsId, t.id);
  const job = core.db.insertJob({ kind: "gate", taskId: t.id, pr: PR, runner: null, cwd: home, startedAt: Date.now() - 20_000, repo: "acme/gate", head: null, as: null, kinds: [] });
  core.db.setJobResult(job.id, { head: HEAD, result: { gate: { head: HEAD, verdict: "stop", ask: ["security:host"], recheck: [], required: [], reasons: ["[聞く] セキュリティ（security:host）: aws/host/archive.sh"], allowLarge: false, reviewSkipped: false, merged: false } } as never });
  core.db.finishJob(job.id, { status: "fail", exitCode: 1, summary: "stop", endedAt: Date.now() - 10_000 });
  return core.db.getTask(t.id)!;
}

test("pressing the merge choice records the person's grant once with the head, and sends one reply; the Task has no 返事待ち line", async () => {
  remote = HEAD;
  const t = await asking("押す");
  const mine = (await asks()).filter((a) => a.task?.id === t.id && a.needs === "person" && a.state === "open");
  expect(mine.map((a) => a.id.split("@")[0])).toEqual([`gate:${t.id}`]);
  const card = mine[0]!;
  expect(card).toMatchObject({ choices: [`マージしてよい — 許可: ${SENTENCE}`], grants: [SENTENCE], source: { label: "マージ判定の記録" } });
  const before = prompts.length;
  expect(rows(t.id)).toEqual([]);
  expect(card.grantHeads).toEqual([{ repo: "acme/gate", pr: PR, head: HEAD }]);
  expect((await post("/api/asks/answer", { id: card.id, answer: { kind: "choice", choice: card.choices[0] }, seenHeads: card.grantHeads })).status).toBe(200);
  await waitFor(async () => prompts.length === before + 1);
  expect(prompts.at(-1)).toContain(SENTENCE);
  expect(rows(t.id)).toEqual([{ kind: "answer", target: PR, head: HEAD, by: "owner" }]);
});

test("(G2) a head that moved on GitHub before the answer: 409, nothing sent, no grant recorded", async () => {
  remote = HEAD;
  const t = await asking("動く");
  const card = (await asks()).find((a) => a.task?.id === t.id && a.id.startsWith("gate:"))!;
  expect(card).toBeDefined();
  remote = "2".repeat(40);
  const before = prompts.length;
  const r = await post("/api/asks/answer", { id: card.id, answer: { kind: "choice", choice: card.choices[0] } });
  expect(r.status).toBe(409);
  expect(prompts.length).toBe(before);
  expect(rows(t.id)).toEqual([]);
  expect(core.db.sqlite.query("SELECT COUNT(*) AS n FROM merge_grants WHERE task_id = ?").get(t.id)).toEqual({ n: 0 });
  // and a head moved in the app's stored read: no question is made at all
  remote = HEAD;
  core.db.putBacklogSnapshot(SRC, { cursor: null, syncedAt: Date.now(), records: [{ objectKind: "pull-request", externalId: "PR_1", remote: { ...pull, head: "3".repeat(40) } as never, fetchState: "fetched" }] });
  expect((await asks()).some((a) => a.task?.id === t.id && a.id.startsWith("gate:"))).toBe(false);
  expect((await asks()).some((a) => a.task?.id === t.id && a.id.startsWith("reply:"))).toBe(true);
  expect(ghCalls.filter((a) => a[0] === "pr")).toEqual([]);
});
