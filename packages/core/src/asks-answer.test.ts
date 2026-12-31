// test-reads: packages/core/fixtures/
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Ask, AskAnswerResult, AskQuestion, AskChanged, AskList, Backlog, RunnerAdapter, RunnerSession, Task } from "@switchboard/protocol";
import { mergeGranted } from "../../../ops-kit/src/backlog-client.ts";
import { importing } from "../fixtures/github-import.ts";
import { REPORT_LANGUAGE_LINE, StopReport } from "./stops.ts";
import { answerStoredDecision, askStoredDecision, commentStoredIssue, editStoredIssue, screenAnswer } from "./backlog-edit.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { loadConfig } from "./config.ts";
import { readPolicies, writePolicies } from "./policies.ts";
import { startServer, type CoreServer } from "./server.ts";

/* POST /api/asks/answer, the Issue side: a fake runner and a fake gh, as asks.test.ts boots them. */

const pages = (await Bun.file(new URL("../fixtures/backlog-graphql.json", import.meta.url)).json()) as unknown[];
const decisions = (await Bun.file(new URL("../fixtures/backlog-decisions.json", import.meta.url)).json()) as { data: { repository: Record<string, { comments: { nodes: Array<{ body: string; createdAt: string }> } }> } };
const HEAD = "b".repeat(40);
/** The meta workspace is this checkout, whose origin is not the fake gh's acme/app: no origin to check (tasks.test.ts checks it). */
const FAKE_ORIGIN = () => null;
const ASKED = "a".repeat(40);

/**
 * The fixtures' gh. `place` replaces where Issue 306's question stopped; `pr` answers `gh pr view` (the PR the question names).
 * Every call is kept in `calls`.
 */
const B_LINE = "- B: ファイル — 影響: 移行が要らない";
type PrView = { state: string; head: string; comments: Array<{ body: string; createdAt: string }>; commits: Array<{ committedDate: string }> };
function fakeGh(opts: { grantB?: string; /** Words put at the end of choice B's own line (no ` — 許可: `). */ tailB?: string; /** Choice B's whole line, in place of the fixture's. */ lineB?: string; place?: string; pr?: PrView; prs?: Record<string, PrView>; tasks306?: string[]; /** Comments added to an Issue, by its alias (`i304`). */ comments?: Record<string, Array<{ body: string; createdAt: string }>> } = {}) {
  const calls: string[][] = [];
  const own = structuredClone(decisions);
  for (const [alias, nodes] of Object.entries(opts.comments ?? {})) own.data.repository[alias]!.comments.nodes.push(...nodes);
  if (opts.lineB) {
    const nodes = own.data.repository.i306!.comments.nodes;
    nodes[2] = { ...nodes[2]!, body: nodes[2]!.body.replace(B_LINE, `- ${opts.lineB}`) };
  }
  if (opts.tailB) {
    const nodes = own.data.repository.i306!.comments.nodes;
    nodes[2] = { ...nodes[2]!, body: nodes[2]!.body.replace(B_LINE, `${B_LINE} ${opts.tailB}`) };
  }
  // the question's second choice carries a grant sentence of the answer's own (` — 許可: <文>`)
  if (opts.grantB) {
    const nodes = own.data.repository.i306!.comments.nodes;
    nodes[2] = { ...nodes[2]!, body: nodes[2]!.body.replace(B_LINE, `${B_LINE} — 許可: ${opts.grantB}`) };
  }
  if (opts.place) {
    const nodes = own.data.repository.i306!.comments.nodes;
    nodes[2] = { ...nodes[2]!, body: nodes[2]!.body.replace("**止めた場所**: Task #307", `**止めた場所**: ${opts.place}`) };
  }
  // one open Task of Issue 306 per file named (what its 実装 would touch)
  if (opts.tasks306) own.data.repository.i306 = { ...own.data.repository.i306!, subIssues: { nodes: opts.tasks306.map((f, n) => ({ number: 3061 + n, state: "OPEN", labels: { nodes: [{ name: "type:task" }] }, body: `触る場所: \`${f}\``, comments: { nodes: [] } })) } } as never;
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === "repo") return { code: 0, stdout: "acme/app true\n", stderr: "" };
    if (args[0] === "variable") return { code: 0, stdout: "https://github.com/users/acme/projects/11\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "view") {
      const pr = opts.prs?.[args[2]!] ?? opts.pr;
      return pr ? { code: 0, stdout: JSON.stringify({ state: pr.state, headRefOid: pr.head, comments: pr.comments, commits: pr.commits }), stderr: "" } : { code: 1, stdout: "", stderr: "no pr" };
    }
    if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: JSON.stringify(own), stderr: "" };
    return { code: 0, stdout: JSON.stringify(args.includes("after=CURSOR1") ? pages[1] : pages[0]), stderr: "" };
  };
  return { gh, calls };
}

/** A runner whose Task runs until it is stopped. */
const holding: RunnerAdapter = {
  id: "claude",
  detect: async () => ({ available: true, version: "fake" }),
  start: () => ({ send() {}, respondPermission() {}, async abort() {}, async close() {}, exited: new Promise(() => {}) }),
};
/** No runner to start on: the stage Task is not created. */
const broken: RunnerAdapter = { ...holding, detect: async () => ({ available: false }) };

let core: CoreServer | null = null;
let home = "";
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(home, { recursive: true, force: true });
});

async function boot(gh: GhRunner, adapter: RunnerAdapter = holding, pulls: Array<Record<string, unknown>> = []): Promise<string> {
  home = mkdtempSync(join(tmpdir(), "sb-asks-answer-"));
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gitOrigin: FAKE_ORIGIN, gh: importing(gh, () => pulls), backlogAutoImport: true, judge: () => new Promise(() => undefined), rubricJudge: () => new Promise(() => undefined), summarize: () => new Promise(() => undefined) });
  const base = `http://127.0.0.1:${core.server.port}`;
  for (let n = 0; n < 400; n++) {
    const b = (await (await fetch(`${base}/api/backlog`)).json()) as Backlog;
    if (b.syncs.length && !b.syncs.some((s) => s.syncing)) break;
    await Bun.sleep(10);
  }
  return base;
}

const asks = async (base: string) => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks;
const decisionOf306 = async (base: string) => (await asks(base)).find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
/** What a card shows for a permission of one PR of the fake gh's repository. */
const shown = (head = "1".repeat(40)) => [{ repo: "acme/app", pr: 12, head }];
/** The screen's answer: the headers a browser adds on its own page (`page: false` = a bare call, as a Task's curl sends). */
const answer = async (base: string, id: string, a: unknown, page = true, more: object = {}) => {
  return fetch(`${base}/api/asks/answer`, { method: "POST", headers: page ? { origin: base, "sec-fetch-site": "same-origin" } : {}, body: JSON.stringify({ id, answer: a, seenHeads: shown(), ...more }) });
};
/** What waits to be sent to GitHub: per operation, its Issue's number, kind, field and what is sent. */
const queued = () =>
  core!.db.listPendingBacklogOperations().map((o) => {
    const issue = core!.db.getBacklogRecord({ ...o, objectKind: "issue", externalId: o.issue });
    return [((issue?.local ?? issue?.remote) as { number: number } | null)?.number, o.kind, o.field, o.payload];
  });
/** A merge verdict the app ran of the fixture PR (number 12): the head it judged, when it started, and what it asked the person. */
const gateAt = (head: string, at: string, ask: string[]) => {
  const j = core!.db.insertJob({ kind: "gate", taskId: "t_gate", pr: 12, runner: null, cwd: "/", startedAt: Date.parse(at), repo: "acme/app", head: null, as: null, kinds: [] });
  core!.db.setJobResult(j.id, { head, result: { gate: { verdict: "stop", head, ask, recheck: [], reasons: [], allowLarge: false, reviewSkipped: false, merged: false } } });
};
const stageTasks = (n: number) => core!.db.listTasks().filter((t) => t.stage?.issue === n);
const B = "B: ファイル — 影響: 移行が要らない";
const meta = () => core!.db.listWorkspaces().find((w) => w.kind === "meta")!;
const insertStage = (title: string, status: Task["status"], stage: Task["stage"], at = Date.now() - 60_000) =>
  core!.db.insertTask({ id: `tsk_${status}_${at}`, workspaceId: meta().id, title, stage, runner: "claude", cwd: meta().path, scope: [meta().path], status, runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at });

describe("POST /api/asks/answer — the Issue side", () => {
  test("answer decision: the chosen line is written on the Issue, the label comes off, then one 実装 starts and the answer says it runs", async () => {
    const fake = fakeGh();
    const base = await boot(fake.gh);
    const ask = await decisionOf306(base);
    expect(ask).toMatchObject({ state: "open", answers: ["choice", "text", "hold"], place: { text: "Task #307", pr: null } });
    const r = await answer(base, ask.id, { kind: "choice", choice: B, note: "移行はしない" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as AskAnswerResult;
    expect(body.already).toBe(false);
    expect(body.ask).toMatchObject({ id: ask.id, state: "answered", answers: [], resume: { state: "running" } });
    expect(queued()).toEqual([[306, "comment", null, { body: `## 回答\n\n${B}\n\n移行はしない`, screen: true, heads: {} }], [306, "set", "label:needs-decision", false]]);
    expect(stageTasks(306).map((t) => t.title.split(":")[0])).toEqual(["#306 実装"]);
    expect(body.ask!.resume!.taskId).toBe(stageTasks(306)[0]!.id);
    // nothing was asked of GitHub to answer (the import alone reads it; there is no PR to check)
    expect(fake.calls.filter((a) => a[0] === "pr" || a[0] === "issue")).toEqual([]);
    // the list now has it answered, going on with that Task
    const after = (await asks(base)).find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
    expect(after).toMatchObject({ state: "answered", resume: { state: "running", taskId: stageTasks(306)[0]!.id } });
  });

  test("answer decision with a 推奨で進める question still open on the PBI: the answer is written, and its 実装 waits for that confirmation", async () => {
    const proceed = ["## 判断待ち", "", "**問い**: 読み口をどちらにするか", "**選択肢**:", "- A: 今のまま", "- B: 書き換える", "**推奨**: A — 戻せる", "**進め方**: 推奨で進める — 戻せる変更"].join("\n");
    const base = await boot(fakeGh({ comments: { i306: [{ body: proceed, createdAt: "2026-09-21T03:00:00Z" }] } }).gh);
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    expect(queued()[0]).toEqual([306, "comment", null, { body: `## 回答\n\n${B}`, screen: true, heads: {} }]);
    expect(body.ask!.resume).toMatchObject({ state: "queued", reason: "推奨の確定待ち: #306（問い #306）", taskId: null });
    expect(stageTasks(306)).toHaveLength(0);
  });

  test("answer on a closable PBI with a 推奨で進める question still open: the resume's 実装 waits for that confirmation too", async () => {
    const proceed = ["## 判断待ち", "", "**問い**: 読み口をどちらにするか", "**選択肢**:", "- A: 今のまま", "- B: 書き換える", "**推奨**: A — 戻せる", "**進め方**: 推奨で進める — 戻せる変更"].join("\n");
    const base = await boot(fakeGh({ comments: { i307: [{ body: proceed, createdAt: "2026-09-21T03:00:00Z" }] } }).gh);
    askStoredDecision(core!.db, core!.db.getWorkspaceBacklogSource(meta().id)!, 307, ["", "**問い**: 次はどうするか", "**選択肢**:", "- A: 続ける", "- B: 止める", "**推奨**: A — 戻せる"].join("\n"));
    const ask = (await asks(base)).find((a) => a.kind === "decision" && a.pbi?.number === 307 && a.state === "open" && !a.proceeding)!;
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: "A: 続ける" })).json()) as AskAnswerResult;
    expect(body.ask!.resume).toMatchObject({ state: "queued", reason: "推奨の確定待ち: #307（問い #307）", taskId: null });
    expect(stageTasks(307)).toHaveLength(0);
  });

  test("start fails: the answer is written, the resume says failed with the reason, and so does the list", async () => {
    const base = await boot(fakeGh().gh, broken);
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "text", text: "B で" })).json()) as AskAnswerResult;
    expect(queued()[0]).toEqual([306, "comment", null, { body: "## 回答\n\nB で", screen: true, heads: {} }]);
    expect(body.ask!.resume).toMatchObject({ state: "failed", reason: "ランナーが検出されていません", taskId: null });
    expect(stageTasks(306)).toHaveLength(0);
    const after = (await asks(base)).find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
    expect(after).toMatchObject({ state: "answered", resume: { state: "failed", reason: body.ask!.resume!.reason } });
  });

  test("twice at once: two answers to the same question write once and start once; the second says already", async () => {
    const base = await boot(fakeGh().gh);
    const ask = await decisionOf306(base);
    const [a, b] = await Promise.all([answer(base, ask.id, { kind: "choice", choice: B }), answer(base, ask.id, { kind: "choice", choice: B })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const bodies = [(await a.json()) as AskAnswerResult, (await b.json()) as AskAnswerResult];
    expect(bodies.map((x) => x.already).sort()).toEqual([false, true]);
    expect(queued().filter((o) => o[1] === "comment")).toHaveLength(1);
    expect(stageTasks(306)).toHaveLength(1);
  });

  test("resent: an answer whose reply was lost, sent again, gets the same result and writes nothing more", async () => {
    const base = await boot(fakeGh().gh);
    const ask = await decisionOf306(base);
    await answer(base, ask.id, { kind: "choice", choice: B }); // its reply lost
    const before = queued();
    const r = await answer(base, ask.id, { kind: "choice", choice: B });
    expect(r.status).toBe(200);
    expect((await r.json()) as AskAnswerResult).toMatchObject({ already: true, ask: { id: ask.id, state: "answered" } });
    expect(queued()).toEqual(before);
    expect(stageTasks(306)).toHaveLength(1);
  });

  test("a stage Task already active before the answer is not the Task the answer started: no started: record, the card stays answered and queued", async () => {
    const base = await boot(fakeGh().gh);
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "running", { issue: 306, action: "complete" });
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    expect(stageTasks(306)).toHaveLength(1); // the one inserted: the answer started nothing
    // the POST says it runs (that Task), but it is not recorded as the answer's own
    expect(body.ask!.resume).toMatchObject({ state: "running", taskId: t.id });
    expect(core!.db.askAnswer(`started:${meta().id}#306`)).toBeNull();
    const after = (await asks(base)).find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
    expect(after.state).toBe("answered");
    expect(after.resume?.state).toBe("queued");
  });

  test("with a firing: an answer and backlog-next's firing at once start one stage Task of the item", async () => {
    const base = await boot(fakeGh().gh);
    const ask = await decisionOf306(base);
    const s = await fetch(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ title: "バックログを進める", cron: "0 */3 * * *", workspaceId: meta().id, runner: "claude", prompt: "", action: "backlog-next" }) });
    const id = ((await s.json()) as { id: string }).id;
    await fetch(`${base}/api/workspaces/${meta().id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ sweep: { implement: 3, plan: 0 } }) });
    const [r] = await Promise.all([answer(base, ask.id, { kind: "choice", choice: B }), fetch(`${base}/api/schedules/${id}/run`, { method: "POST" })]);
    expect(r.status).toBe(200);
    // the firing (its reply awaited above) may pick Issue 306 once answered: it finds that start under way or running, never a second one
    expect(stageTasks(306)).toHaveLength(1);
  });

  test("changed: an answer to an older question of the item is 409 with what changed and the question now; nothing is written", async () => {
    const fake = fakeGh();
    const base = await boot(fake.gh);
    const now = await decisionOf306(base);
    const old = now.id.replace(/@.*$/, "@2026-09-21T01:00:00Z");
    const r = await answer(base, old, { kind: "text", text: "A で" });
    expect(r.status).toBe(409);
    const body = (await r.json()) as AskChanged;
    expect(body.changes).toEqual(["問いが新しくなりました"]);
    expect(body.current?.id).toBe(now.id);
    expect(queued()).toEqual([]);
    expect(stageTasks(306)).toHaveLength(0);
    // a choice that is not one of the question's
    const c = await answer(base, now.id, { kind: "choice", choice: "C: 別の案" });
    expect(c.status).toBe(409);
    expect(((await c.json()) as AskChanged).changes).toEqual(["選択肢が変わりました"]);
  });

  test("changed: the PR the question stopped at has another head than the app's verdict before it judged → 409 naming both; one gh read, nothing written", async () => {
    const asked = "2026-09-22T02:00:00Z";
    const fake = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: HEAD, comments: [], commits: [{ committedDate: "2026-09-23T00:00:00Z" }] } });
    const base = await boot(fake.gh);
    gateAt(ASKED, asked, ["security:gates"]);
    const ask = await decisionOf306(base);
    expect(ask.place).toEqual({ text: "PR #12（+40/-3）", pr: 12, reasons: [], diff: "+40/-3" });
    const r = await answer(base, ask.id, { kind: "choice", choice: B });
    expect(r.status).toBe(409);
    expect(((await r.json()) as AskChanged).changes).toEqual([`PR #12 の差分が変わりました（${ASKED.slice(0, 7)} → ${HEAD.slice(0, 7)}）`]);
    expect(fake.calls.filter((a) => a[0] === "pr")).toEqual([["pr", "view", "12", "-R", "acme/app", "--json", "state,headRefOid,commits"]]);
    expect(queued()).toEqual([]);
    // not a dead end: a text (asking to check again) is not the PR's approval and goes
    expect((await answer(base, ask.id, { kind: "text", text: "差分が変わったのでマージ判定をやり直して" })).status).toBe(200);
    expect(queued()[0]).toEqual([306, "comment", null, { body: `## 回答\n\n差分が変わったのでマージ判定をやり直して\n\n（この回答は問いの時点の PR へのものです。回答の時点で: PR #12 の差分が変わりました（${ASKED.slice(0, 7)} → ${HEAD.slice(0, 7)}））`, screen: true, heads: {} }]);
  });

  test("with no judgement of the head the question is not answered by a policy", async () => {
    const fake = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: HEAD, comments: [{ body: `[merge-ask] size ${HEAD}`, createdAt: "2026-09-22T02:00:00Z" }], commits: [] } });
    const base = await boot(fake.gh);
    // the stage Task's stop record gives the question its subject (what a policy matches)
    const t = insertStage("#306 計画", "done", { issue: 306, action: "plan" } as never, 1000);
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s306", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "decide", target: "storage", reason: "decision", evidence: "needs a decision", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: 1000 } } as never);
    const ask = await decisionOf306(base);
    expect(ask.place?.pr).toBe(12);
    const choice = ask.choices.find((c) => c.startsWith("B:"))!;
    const DAY = 86_400_000;
    writePolicies(core!.db, [{ id: "pol_t", scope: "repo", workspaceId: meta().id, pbi: null, askId: null, kind: ask.subject!.kind, op: ask.subject!.op, target: ask.subject!.target, when: [], answer: { kind: "choice", choice }, expiresAt: Date.now() + DAY, revokedAt: null, createdAt: Date.now() - 1000, updatedAt: Date.now() - 1000, from: ask.subject!, uses: [], useCount: 0, firstUsedAt: null }]);
    const s = (await (await fetch(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ title: "バックログを進める", cron: "0 */3 * * *", workspaceId: meta().id, runner: "claude", prompt: "", action: "backlog-next" }) })).json()) as { id: string };
    await fetch(`${base}/api/workspaces/${meta().id}`, { method: "PATCH", body: JSON.stringify({ sweep: { implement: 0, plan: 0 } }) });
    const fire = () => fetch(`${base}/api/schedules/${s.id}/run`, { method: "POST", body: "{}" });
    // no verdict of the app judged the head (a `[merge-ask]` comment is no judgement): what is asked is not known, so the policy does not answer
    await fire();
    expect(queued().filter((o) => String((o[3] as { body?: string })?.body ?? "").startsWith("## 回答"))).toEqual([]);
    expect(readPolicies(core!.db)[0]!.uses).toEqual([]);
    // nor is an answer to it saved as a policy: 409, nothing saved or sent
    const save = await answer(base, ask.id, { kind: "choice", choice }, true, { policy: { scope: "repo", target: ask.subject!.target, when: [], expiresAt: Date.now() + DAY } });
    expect([save.status, ((await save.json()) as { error: string }).error]).toEqual([409, "この PR の今の head を判定した記録が無いため、方針にできません"]);
    expect(readPolicies(core!.db)).toHaveLength(1);
    // a verdict of the head that asked nothing: the policy answers
    gateAt(HEAD, new Date(Date.now() - 60_000).toISOString(), []);
    await fire();
    expect(readPolicies(core!.db)[0]!.uses).toMatchObject([{ issue: 306 }]);
  });

  test("a grant of the PR the question stopped at is for the head the answer was checked against: the PR is read once, not again for the grant", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const fake = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: HEAD, comments: [], commits: [] } });
    const base = await boot(fake.gh);
    const ask = await decisionOf306(base);
    expect((await answer(base, ask.id, { kind: "text", text: GRANT }, true, { seenHeads: shown(HEAD) })).status).toBe(200);
    expect(queued()[0]).toEqual([306, "comment", null, { body: `## 回答\n\n${GRANT}`, screen: true, heads: { "acme/app#12": HEAD } }]);
    expect(fake.calls.filter((a) => a[0] === "pr")).toEqual([["pr", "view", "12", "-R", "acme/app", "--json", "state,headRefOid,commits"]]);
  });

  test("a grant of the PR the question stopped at, in words given after the PR moved, is for the head read by the answer's check (the head at the answer), and the PR is not read again", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    // moved since the question: words still go, and their grant is for the head read now (the head when the answer was taken)
    const moved = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: HEAD, comments: [{ body: `[merge-ask] security ${ASKED}`, createdAt: "2026-09-22T02:00:00Z" }], commits: [] } });
    const base = await boot(moved.gh);
    expect((await answer(base, (await decisionOf306(base)).id, { kind: "text", text: GRANT }, true, { seenHeads: shown(HEAD) })).status).toBe(200);
    expect((queued()[0]![3] as { heads: unknown }).heads).toEqual({ "acme/app#12": HEAD });
    expect(moved.calls.filter((a) => a[0] === "pr")).toHaveLength(1);
  });

  test("a reply without a head for the PR the question stopped at: the PR cannot be checked, so the answer is refused with the PR's number and nothing is written", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const none = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: null as never, comments: [{ body: `[merge-ask] large ${ASKED}`, createdAt: "2026-09-22T02:00:00Z" }], commits: [] } });
    const base = await boot(none.gh);
    const r = await answer(base, (await decisionOf306(base)).id, { kind: "text", text: GRANT });
    expect(r.status).toBe(424);
    expect(((await r.json()) as { error: string }).error).toBe("PR #12 を確かめられない: gh pr view 12: head がありません");
    expect(queued()).toEqual([]);
    expect(none.calls.filter((a) => a[0] === "pr")).toHaveLength(1);
    // the daemon goes on: the question is still there to answer
    expect((await decisionOf306(base)).state).toBe("open");
  });

  test("two routes answer one question once: while the asks route reads the question's PR, the Backlog answer box answers the same question — one ## 回答 is kept, and the later one is 409 and starts nothing", async () => {
    const fake = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: HEAD, comments: [], commits: [] } });
    // the read of the question's PR waits until the other route has answered
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reading!: () => void;
    const started = new Promise<void>((r) => (reading = r));
    const base = await boot(async (args, cwd) => {
      if (args[0] === "pr" && args[1] === "view" && args.at(-1)!.startsWith("state,")) {
        reading();
        await gate;
      }
      return fake.gh(args, cwd);
    });
    const ask = await decisionOf306(base);
    const first = answer(base, ask.id, { kind: "text", text: "A で" });
    await started;
    const second = await fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: meta().id, text: "B で", at: new Date(ask.at).toISOString() }) });
    expect(second.status).toBe(202);
    release();
    const late = await first;
    expect([late.status, ((await late.json()) as { error: string }).error]).toEqual([409, "問いが変わりました。読み直してから回答してください"]);
    expect(queued().filter((o) => o[1] === "comment")).toEqual([[306, "comment", null, { body: "## 回答\n\nB で", screen: true, heads: {} }]]);
    expect(queued().filter((o) => o[1] === "set")).toEqual([[306, "set", "label:needs-decision", false]]);
    expect(stageTasks(306)).toHaveLength(0);
  });

  test("the later answer is told the question now: its 409 has what changed and the question as it stands (none when nothing is open, the new one when another was asked since)", async () => {
    const run = async (newer: boolean) => {
      const fake = fakeGh({ place: "PR #12（+40/-3）", pr: { state: "OPEN", head: HEAD, comments: [], commits: [] } });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reading!: () => void;
      const started = new Promise<void>((r) => (reading = r));
      const base = await boot(async (args, cwd) => {
        if (args[0] === "pr" && args[1] === "view" && args.at(-1)!.startsWith("state,")) {
          reading();
          await gate;
        }
        return fake.gh(args, cwd);
      });
      const ask = await decisionOf306(base);
      const first = answer(base, ask.id, { kind: "text", text: "A で" });
      await started;
      const second = await fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: meta().id, text: "B で", at: new Date(ask.at).toISOString() }) });
      expect(second.status).toBe(202);
      if (newer) askStoredDecision(core!.db, core!.db.getWorkspaceBacklogSource(meta().id)!, 306, ["", "**問い**: 次はどうするか", "**選択肢**:", "- A: 続ける", "- B: 止める", "**推奨**: A — 戻せる"].join("\n"), Date.now() + 60_000);
      release();
      const late = await first;
      const body = (await late.json()) as AskChanged;
      return { status: late.status, body, ask };
    };
    const none = await run(false);
    expect(none.status).toBe(409);
    expect(none.body.changes.length).toBeGreaterThanOrEqual(1);
    expect(none.body).toEqual({ error: "問いが変わりました。読み直してから回答してください", changes: ["問いが変わりました。読み直してから回答してください"], current: null });
    await core?.stop();
    core = null;
    const next = await run(true);
    expect(next.status).toBe(409);
    expect(next.body.changes.length).toBeGreaterThanOrEqual(1);
    expect(next.body.current).not.toBeNull();
    expect(next.body.current!.id).not.toBe(next.ask.id);
    expect(next.body.current).toMatchObject({ kind: "decision", state: "open", pbi: { number: 306 } });
  });

  test("unchanged PR: the head its [merge-ask] named is still the head → written and going on", async () => {
    const fake = fakeGh({ place: "PR #12", pr: { state: "OPEN", head: ASKED, comments: [{ body: `[merge-ask] security ${ASKED}`, createdAt: "2026-09-22T02:00:00Z" }], commits: [] } });
    const base = await boot(fake.gh);
    const r = await answer(base, (await decisionOf306(base)).id, { kind: "choice", choice: B });
    expect(r.status).toBe(200);
    expect(stageTasks(306)).toHaveLength(1);
  });

  test("hold: only a ## 保留 is written — the label stays, nothing starts — and the question is held, still the person's", async () => {
    const base = await boot(fakeGh().gh);
    const ask = await decisionOf306(base);
    const r = await answer(base, ask.id, { kind: "hold", text: "CI を見てから" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as AskAnswerResult).ask).toMatchObject({ state: "held", resume: null });
    expect(queued()).toEqual([[306, "comment", null, { body: "## 保留\n\nCI を見てから" }]]);
    expect(stageTasks(306)).toHaveLength(0);
    const held = await decisionOf306(base);
    expect(held).toMatchObject({ id: ask.id, state: "held", needs: "person", answers: ["choice", "text", "hold"] });
    // the hold sent again (its reply lost): nothing more written
    expect(((await (await answer(base, ask.id, { kind: "hold", text: "CI を見てから" })).json()) as AskAnswerResult).already).toBe(true);
    expect(queued()).toHaveLength(1);
    // answered later by the same id: written and going on, not taken for a resend of the hold
    const later = await answer(base, ask.id, { kind: "choice", choice: B });
    expect((await later.json()) as AskAnswerResult).toMatchObject({ already: false, ask: { state: "answered", resume: { state: "running" } } });
    expect(queued().map((o) => o[1])).toEqual(["comment", "comment", "set"]);
    expect(stageTasks(306)).toHaveLength(1);
  });

  test("重なり overlap: an answer to a Ready PBI whose Task names a file an open PR changes is written but starts no 実装 — queued with the log's reason; one with another file starts", async () => {
    const base = await boot(fakeGh({ tasks306: ["src/a.ts"] }).gh, holding, [{ number: 900, files: ["src/a.ts"], headRefName: "sb/999-x" }]);
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    expect(queued()[0]).toEqual([306, "comment", null, { body: `## 回答\n\n${B}`, screen: true, heads: {} }]);
    expect(stageTasks(306)).toEqual([]);
    expect(body.ask!.resume).toMatchObject({ state: "queued", taskId: null });
    expect(body.ask!.resume!.reason!.startsWith("重なり: #306（")).toBe(true);
    expect(body.ask!.resume!.reason).toContain("PR #900: src/a.ts");
  });

  test("重なり overlap: the same answer with the open PR on another file starts the 実装", async () => {
    const base = await boot(fakeGh({ tasks306: ["src/a.ts"] }).gh, holding, [{ number: 900, files: ["src/b.ts"], headRefName: "sb/999-x" }]);
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    expect(body.ask!.resume).toMatchObject({ state: "running" });
    expect(stageTasks(306).map((t) => t.title.split(":")[0])).toEqual(["#306 実装"]);
  });

  test("an answer on the screen does not start a stage on a PBI another Task holds", async () => {
    const base = await boot(fakeGh().gh, holding);
    // a conversation Task (no stage) claims PBI 306 with the guard's comment, and is still at work
    const holder = insertStage("会話", "running", null);
    commentStoredIssue(core!.db, core!.db.getWorkspaceBacklogSource(meta().id)!, 306, "<!-- pbi-complete:claim t1 -->", Date.now(), holder.id);
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    // the answer is written, no stage starts, and the card says whose claim holds it
    expect(queued()[1]).toMatchObject([306, "comment", null, { body: `## 回答\n\n${B}` }]);
    expect(stageTasks(306)).toEqual([]);
    expect(body.ask!.resume).toMatchObject({ state: "queued", taskId: null, reason: `占有中（Task ${holder.id}）` });
  });

  test("重なり overlap: an answer while the PBI's 実装 already runs answers that Task, not the overlap refusal", async () => {
    const base = await boot(fakeGh({ tasks306: ["src/a.ts"] }).gh, holding, [{ number: 900, files: ["src/a.ts"], headRefName: "sb/999-x" }]);
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "running", { issue: 306, action: "complete" });
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    expect(stageTasks(306)).toHaveLength(1);
    expect(body.ask!.resume).toMatchObject({ state: "running", taskId: t.id });
  });

  test("blocked: a stop condition not met and the runner's refusal stay after the answer — written, nothing started, queued with both reasons", async () => {
    const base = await boot(fakeGh().gh);
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    const stop = (id: string, reason: "depends" | "permission", conditions: Array<{ key: string; value: string; met: boolean }>) =>
      core!.db.appendEvent(t.id, { t: "stop.record", stop: { id, work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: reason === "depends" ? "gh pr merge" : "git push", target: "#12", reason, evidence: reason === "depends" ? "CI が失敗" : "denied", safety: "before-effect", conditions, answer: null, actions: [], state: "waiting", at: Date.now() - 30_000 } });
    stop("s1", "depends", [{ key: "ci", value: "failure", met: false }]);
    stop("s2", "permission", []);
    const ask = await decisionOf306(base);
    const body = (await (await answer(base, ask.id, { kind: "text", text: "直してから進めて" })).json()) as AskAnswerResult;
    expect(queued()[0]).toEqual([306, "comment", null, { body: "## 回答\n\n直してから進めて", screen: true, heads: {} }]);
    expect(stageTasks(306)).toHaveLength(1); // the one inserted
    expect(body.ask!.resume).toMatchObject({ state: "queued", taskId: null });
    expect(body.ask!.resume!.reason).toContain("ci: failure");
    expect(body.ask!.resume!.reason).toContain("ランナー側の拒否");
  });

  // PR 12 as GitHub has it when a grant of it is recorded: the grant holds for this head
  const HEAD12 = "1".repeat(40);
  const PR12: PrView = { state: "OPEN", head: HEAD12, comments: [], commits: [] };

  test("merge grant on a stage Task's stop: the grant goes to that Task as one reply and is recorded for it — no new stage Task, nothing on the Issue", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const prompts: string[] = [];
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => (prompts.push(o.prompt), holding.start(o, () => {})) });
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR #12", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: GRANT, at: Date.now() - 30_000 } });
    core!.db.updateTask(t.id, { outcome: "needs_action" }); // the stop is written straight to the log, so the outcome its record would set is set by hand
    const ask = (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
    const r = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! })).json()) as AskAnswerResult;
    expect(r.ask).toMatchObject({ state: "answered", resume: { taskId: t.id } });
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    expect(prompts).toEqual([GRANT]);
    expect(stageTasks(306).map((x) => x.id)).toEqual([t.id]);
    expect(queued().filter((o) => o[0] === 306)).toEqual([]);
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "merge", 12, HEAD12)).toBe(true); // for the Issue's repository
    expect(core!.db.hasMergeGrant(t.id, "acme/other", "merge", 12, HEAD12)).toBe(false);
    // the grant is of the head the PR had: another head is not granted
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "merge", 12, "2".repeat(40))).toBe(false);
    // a resend of the same answer sends nothing more
    const again = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! })).json()) as AskAnswerResult;
    expect(again.already).toBe(true);
    await Bun.sleep(50);
    expect(prompts).toEqual([GRANT]);
    expect(grantRows(t.id).filter((g) => g.by === "owner")).toHaveLength(1);
  });

  test("merge grant on a stage Task's stop: the grant is not copied to a shadow running alongside that Task", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const prompts: string[] = [];
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => (prompts.push(o.prompt), holding.start(o, () => {})) });
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    core!.db.insertTask({ ...t, id: "tsk_shadow", stage: null, shadowOf: t.id });
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR #12", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: GRANT, at: Date.now() - 30_000 } });
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const ask = (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
    const r = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! })).json()) as AskAnswerResult;
    expect(r.ask).toMatchObject({ state: "answered", resume: { taskId: t.id } });
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    await Bun.sleep(100);
    expect(prompts).toEqual([GRANT]);
  });

  test("merge grant on a stage Task's stop: it goes to that Task even when its PBI overlaps an open PR, and over the Task's budget it is refused — resume failed, the stop still open", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const prompts: string[] = [];
    const base = await boot(fakeGh({ pr: PR12, tasks306: ["src/a.ts"] }).gh, { ...holding, start: (o) => (prompts.push(o.prompt), holding.start(o, () => {})) }, [{ number: 900, files: ["src/a.ts"], headRefName: "sb/999-x" }]);
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR #12", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: GRANT, at: Date.now() - 30_000 } });
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const ask = (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
    core!.db.updateTask(t.id, { budgetUsd: 0.01 });
    core!.db.insertLedger({ session: null, taskId: t.id, runner: "claude", model: "m", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 0, billing: "claude.ai", source: "reported", ts: Date.now() });
    const refused = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! })).json()) as AskAnswerResult;
    expect(refused.ask).toMatchObject({ state: "open", resume: { state: "failed", taskId: t.id } });
    expect(refused.ask!.resume!.reason).toContain("budget exceeded");
    expect(prompts).toEqual([]);
    // the budget raised, the same stop is answered again: sent to that Task, not held back by the overlap
    core!.db.updateTask(t.id, { budgetUsd: 100 });
    const r = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! })).json()) as AskAnswerResult;
    expect(r.ask).toMatchObject({ state: "answered", resume: { taskId: t.id } });
    expect(r.ask!.resume!.state).not.toBe("queued");
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    expect(prompts).toEqual([GRANT]);
    expect(stageTasks(306)).toHaveLength(1);
  });

  const startStage = async (base: string, n: number) => {
    const r = await fetch(`${base}/api/backlog/${n}/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: meta().id, action: "complete" }) });
    expect([n, r.status]).toEqual([n, 201]);
    return ((await r.json()) as { id: string }).id;
  };
  const grantRows = (taskId: string) => core!.db.sqlite.query("SELECT task_id, repo, kind, target, by, source FROM task_grants WHERE task_id = ? ORDER BY rowid").all(taskId) as Array<{ task_id: string; repo: string; kind: string; target: number; by: string; source: string }>;
  // the screen's answer as the routes keep it: to the question on the Issue (306 carries one, its Task none), with the head of the PR its grant names
  const screenAnswerOn = (n: number, text: string) => answerStoredDecision(core!.db, core!.db.getWorkspaceBacklogSource(meta().id)!, n, text, Date.now(), { ...(n === 306 ? { question: { at: "2026-09-22T03:00:00Z" } } : {}), screen: true, heads: { "acme/app#12": HEAD12 } });

  // an answer to an Issue's question that carries the ask sentence: the chosen option's sentence and the person's own input are
  // the parts read by letters (the answer's first lines are the app's); recorded for the first stage Task, for the head at the answer
  test("merge grant: a chosen option's ask sentence, and an input that is only the sentence, are recorded with the head at the answer; a sentence among other words is not", async () => {
    const GRANT_B = `${B} — 許可: PR #12 をマージしてよい`;
    const run = async (a: unknown, grant = false) => {
      const base = await boot(fakeGh({ pr: PR12, ...(grant ? { grantB: "PR #12 をマージしてよい" } : {}) }).gh);
      const ask = await decisionOf306(base);
      expect((await answer(base, ask.id, a)).status).toBe(200);
      const t = stageTasks(306)[0]!;
      for (let n = 0; n < 100 && !core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12) && n < 30; n++) await Bun.sleep(10);
      const granted = core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12);
      await core!.stop();
      core = null;
      return granted;
    };
    expect(await run({ kind: "choice", choice: GRANT_B }, true)).toBe(true);
    expect(await run({ kind: "text", text: "PR #12 をマージしてよい" })).toBe(true);
    expect(await run({ kind: "choice", choice: B, note: "条件\nPR #12 をマージしてよい" })).toBe(false);
    expect(await run({ kind: "text", text: "条件\nPR #12 をマージしてよい" })).toBe(false);
  });

  test("merge grant: an Issue's question shows the PR of its option's sentence, and an answer is kept only for the head shown", async () => {
    const GRANT_B = `${B} — 許可: PR #12 をマージしてよい`;
    const base = await boot(fakeGh({ pr: PR12, grantB: "PR #12 をマージしてよい" }).gh);
    const ask = await decisionOf306(base);
    expect(ask.grantHeads).toEqual([{ repo: "acme/app", pr: 12, head: ask.grantHeads[0]!.head }]);
    const press = (seenHeads: Ask["grantHeads"]) => answer(base, ask.id, { kind: "choice", choice: GRANT_B }, true, { seenHeads });
    const refused = await press(shown("2".repeat(40)));
    expect(refused.status).toBe(409);
    expect((await refused.json()) as AskChanged).toMatchObject({ error: "PR に新しい push がありました", current: { id: ask.id, grantHeads: shown() } });
    expect([queued(), stageTasks(306)]).toEqual([[], []]);
    expect((await press((await decisionOf306(base)).grantHeads)).status).toBe(200);
    const t = stageTasks(306)[0]!;
    for (let n = 0; n < 30 && !core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12); n++) await Bun.sleep(10);
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12)).toBe(true);
  });

  test("merge grant: a chosen option whose own line ends in the sentence for a merge outside the gate is recorded, as it always was", async () => {
    const OUTSIDE = "PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ pr: PR12, tailB: OUTSIDE }).gh);
    const ask = await decisionOf306(base);
    expect((await answer(base, ask.id, { kind: "choice", choice: `${B} ${OUTSIDE}` })).status).toBe(200);
    const t = stageTasks(306)[0]!;
    for (let n = 0; n < 30 && !core!.db.hasMergeGrant(t.id, "acme/app", "merge", 12, HEAD12); n++) await Bun.sleep(10);
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "merge", 12, HEAD12)).toBe(true);
  });

  test("merge grant: a chosen option whose own line is nothing but the ask sentence grants nothing: the Task wrote that line", async () => {
    const ASK = "PR #12 をマージしてよい";
    const base = await boot(fakeGh({ pr: PR12, lineB: ASK }).gh);
    const ask = await decisionOf306(base);
    expect((await answer(base, ask.id, { kind: "choice", choice: ASK })).status).toBe(200);
    const t = stageTasks(306)[0]!;
    await Bun.sleep(300);
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12)).toBe(false);
    expect(grantRows(t.id)).toEqual([]);
  });

  test("merge grant: a chosen option whose own line is a quoted line grants nothing, as it never did", async () => {
    const QUOTED = "> PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ pr: PR12, lineB: QUOTED }).gh);
    const ask = await decisionOf306(base);
    expect((await answer(base, ask.id, { kind: "choice", choice: QUOTED })).status).toBe(200);
    expect(stageTasks(306)).toHaveLength(1);
    await Bun.sleep(300);
    expect(grantRows(stageTasks(306)[0]!.id)).toEqual([]);
  });

  test("merge grant: a quoted chosen option gives nothing, but a memo sent with it that is only the ask sentence is recorded: the memo is the person's own message", async () => {
    const QUOTED = "> PR #12 をマージしてよい";
    const base = await boot(fakeGh({ pr: PR12, lineB: QUOTED }).gh);
    const ask = await decisionOf306(base);
    expect((await answer(base, ask.id, { kind: "choice", choice: QUOTED, note: "PR #12 をマージしてよい" })).status).toBe(200);
    const t = stageTasks(306)[0]!;
    for (let n = 0; n < 30 && !core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12); n++) await Bun.sleep(10);
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "answer", 12, HEAD12)).toBe(true);
  });

  test("merge grant: a quoted option's sentence after 許可 grants nothing either, for a merge outside the gate or for the ask", async () => {
    for (const sentence of ["PR #12 を判定の外でマージしてよい", "PR #12 をマージしてよい"]) {
      const QUOTED = `> 進める — 許可: ${sentence}`;
      const base = await boot(fakeGh({ pr: PR12, lineB: QUOTED }).gh);
      const ask = await decisionOf306(base);
      expect((await answer(base, ask.id, { kind: "choice", choice: QUOTED })).status).toBe(200);
      expect(stageTasks(306)).toHaveLength(1);
      await Bun.sleep(300);
      expect([sentence, grantRows(stageTasks(306)[0]!.id)]).toEqual([sentence, []]);
      await core!.stop();
      core = null;
    }
  });

  test("merge grant: an answer without a grant sentence leaves nothing behind, however many stage Tasks start on it", async () => {
    const base = await boot(fakeGh().gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    screenAnswerOn(306, "直してから進めて\n> PR #12 を判定の外でマージしてよい");
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      const id = await startStage(base, 306);
      ids.push(id);
      core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [id]);
    }
    expect(ids.map((id) => grantRows(id))).toEqual([[], [], []]);
    expect(core!.db.getSetting<unknown>("mergeGrantAnswers", null)).toBeNull(); // no list of used answers is kept beside the grants
  });

  test("merge grant: an answer to an Issue's question is the person's permission only when the request came in as the screen's — a bare call's or a Task's starts the work and grants nothing", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    const source = core!.db.getWorkspaceBacklogSource(meta().id)!;
    const post = (body: object, page: boolean) => fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { "content-type": "application/json", ...(page ? { origin: base, "sec-fetch-site": "same-origin" } : {}) }, body: JSON.stringify({ workspaceId: meta().id, ...body }) });
    const marks = () => core!.db.listBacklogOperations(source).filter((o) => o.kind === "comment").map((o) => { const p = o.payload as { screen?: boolean; by?: string }; return p.screen ? "screen" : (p.by ?? "none"); });
    // a Task's own call (no page headers), then one that looks like the page's but names the Task that sends it
    expect((await post({ text: GRANT }, false)).status).toBe(202);
    expect(screenAnswer(core!.db, source, 306)).toBeNull();
    const first = await startStage(base, 306);
    core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first]);
    expect(grantRows(first)).toEqual([]);
    expect(marks()).toEqual(["api"]);
  });

  test("merge grant: a stop answered with its grant by a bare call goes to that Task and is not the person's grant", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const prompts: string[] = [];
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => (prompts.push(o.prompt), holding.start(o, () => {})) });
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR #12", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: GRANT, at: Date.now() - 30_000 } });
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const ask = (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
    const r = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! }, false)).json()) as AskAnswerResult;
    expect(r.ask!.resume!.taskId).toBe(t.id);
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    expect(prompts.some((p) => p.includes(GRANT))).toBe(true);
    expect(stageTasks(306)).toHaveLength(1);
    expect(grantRows(t.id).filter((g) => g.by === "owner")).toEqual([]);
    expect(core!.db.hasMergeGrant(t.id, "acme/app", "merge", 12, HEAD12)).toBe(false);
  });

  test("merge grant: the answer route keeps who answered — the page's is the screen's answer, one that names a sending Task is that Task's", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    const source = core!.db.getWorkspaceBacklogSource(meta().id)!;
    const post = (n: number, body: object) => fetch(`${base}/api/backlog/${n}/answer`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: meta().id, ...body }) });
    expect((await post(306, { text: GRANT, from: "task_abc" })).status).toBe(202);
    expect(screenAnswer(core!.db, source, 306)).toBeNull();
    expect(core!.db.listBacklogOperations(source).filter((o) => o.kind === "comment").map((o) => (o.payload as { by?: string }).by)).toEqual(["task:task_abc"]);
    const first = await startStage(base, 306);
    core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first]);
    expect(grantRows(first)).toEqual([]);
  });

  test("merge grant: the page's answer on the answer route is the person's, and its grant goes to the stage Task started after it", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    const source = core!.db.getWorkspaceBacklogSource(meta().id)!;
    const r = await fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: meta().id, text: GRANT, seenHeads: [{ repo: "acme/app", pr: 12, head: HEAD12 }] }) });
    expect(r.status).toBe(202);
    expect(screenAnswer(core!.db, source, 306)?.text).toBe(GRANT);
    const first = await startStage(base, 306);
    expect(grantRows(first)).toEqual([{ task_id: first, repo: "acme/app", kind: "merge", target: 12, by: "owner", source: expect.stringMatching(/./) }]);
  });

  test("merge grant: an answer that gave its grant here is used for the release before this one too — its id is in the setting that release reads, in its form and within its bound, so a rollback does not give the grant again", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    // the setting as the release before left it: full to its bound
    const before = Array.from({ length: 200 }, (_, n) => `op_old_${n}`);
    core!.db.setSetting("mergeGrantAnswers", before);
    screenAnswerOn(306, GRANT);
    const first = await startStage(base, 306);
    const [row] = grantRows(first);
    expect(row).toMatchObject({ task_id: first, by: "owner" });
    // what that release does at the start of a stage: `used.includes(answer.id)` over this array decides whether the grant is given
    const used = core!.db.getSetting<string[]>("mergeGrantAnswers", []);
    expect(used.includes(row!.source)).toBe(true);
    expect(used).toEqual([...before.slice(1), row!.source]);
    // a second stage Task on the same answer: nothing more is granted, and the id is not written twice
    core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first]);
    const second = await startStage(base, 306);
    expect(grantRows(first)).toEqual([row!]);
    expect(grantRows(second)).toEqual([]);
    expect(core!.db.getSetting<string[]>("mergeGrantAnswers", [])).toEqual(used);
  });

  test("merge grant: an answer on a PBI's Task gives its grant once — to the first stage Task started after it, however many grants came since", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const base = await boot(fakeGh({ tasks306: ["src/a.ts"], pr: PR12 }).gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    // the person answers on the Issue of the PBI's Task (3061); the PBI's stage Task reads its Tasks' answers too
    screenAnswerOn(306, "進めて"); // the PBI's own question, so that its stage can start
    await Bun.sleep(5);
    screenAnswerOn(3061, `B — 許可: ${GRANT}`);
    const first = await startStage(base, 306);
    core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first]);
    const rows = grantRows(first);
    expect(rows).toEqual([{ task_id: first, repo: "acme/app", kind: "merge", target: 12, by: "owner", source: expect.stringMatching(/./) }]);
    // far more grants than any list of used answers would hold are recorded in between: the answer's own record still says it is spent
    for (let n = 0; n < 250; n++) core!.db.recordMergeGrant({ taskId: `tsk_other_${n}`, repo: "acme/app", kind: "merge", target: 1000 + n, by: "owner", source: `op_other_${n}` });
    const second = await startStage(base, 306);
    expect(second).not.toBe(first);
    core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [second]);
    const third = await startStage(base, 306);
    for (const id of [second, third]) expect([id, core!.db.hasMergeGrant(id, "acme/app", "merge", 12, HEAD12)]).toEqual([id, false]);
    expect(core!.db.hasMergeGrant(first, "acme/app", "merge", 12, HEAD12)).toBe(true);
    expect(grantRows(first).filter((r) => r.source === rows[0]!.source)).toEqual(rows);
    // and no other stage Task holds a row of the answer, with a head or without
    for (const id of [second, third]) expect([id, grantRows(id)]).toEqual([id, []]);
  });

  // the check as the kit makes it in front of `gh` (the function `ops-kit/bin/gh` calls), asked of this daemon for the Issue's repository
  const kit = (base: string, taskId: string, target: number, head = HEAD12) => mergeGranted({ BACKLOG_URL: `${base}/api/backlog`, OPS_KIT_TASK_ID: taskId }, "acme/app", "merge", target, fetch, head);

  test("merge grant: the kit's check answers for the first stage Task after a screen answer, at the answer's head only", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const MOVED = "2".repeat(40);
    const pr = { ...PR12 }; // this test moves the PR's head
    const base = await boot(fakeGh({ pr }).gh, { ...holding, start: (o) => holding.start(o, () => {}) });
    const source = core!.db.getWorkspaceBacklogSource(meta().id)!;
    const r = await fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: meta().id, text: GRANT, seenHeads: [{ repo: "acme/app", pr: 12, head: HEAD12 }] }) });
    expect(r.status).toBe(202);
    // the head the screen showed is the one kept with the answer
    expect(screenAnswer(core!.db, source, 306)?.heads).toEqual({ "acme/app#12": HEAD12 });
    // a commit is pushed between the answer and the start: the grant is of what the person saw
    pr.head = MOVED;
    const first = await startStage(base, 306);
    expect([await kit(base, first, 12), await kit(base, first, 12, MOVED), await kit(base, first, 13)]).toEqual([true, false, false]);
    // the same answer is still the newest when the next stage Task starts: that one is not granted, at either head
    core!.db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first]);
    const second = await startStage(base, 306);
    expect(second).not.toBe(first);
    expect([await kit(base, second, 12), await kit(base, second, 12, MOVED)]).toEqual([false, false]);
    expect(await kit(base, first, 12)).toBe(true);
  });

  test("merge grant: a grant answered on a stop answers the kit's check for that Task as the screen sent it, not as a bare call", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const prompts: string[] = [];
    const base = await boot(fakeGh({ pr: PR12 }).gh, { ...holding, start: (o) => (prompts.push(o.prompt), holding.start(o, () => {})) });
    // a stage Task stopped on a refused merge, and the person answering its stop with the grant: `page` = as the screen sends it
    const stopped = async (at: number, page: boolean) => {
      const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" }, at);
      core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: `s${at}`, work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR #12", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: GRANT, at: Date.now() - 30_000 } });
      core!.db.updateTask(t.id, { outcome: "needs_action" });
      const ask = (await asks(base)).find((a) => a.kind === "stop" && a.task?.id === t.id)!;
      const sent = prompts.length;
      const r = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! }, page)).json()) as AskAnswerResult;
      expect([page, r.ask?.resume?.taskId]).toEqual([page, t.id]);
      for (let n = 0; n < 200 && prompts.length === sent; n++) await Bun.sleep(10);
      expect(prompts.slice(sent).some((p) => p.includes(GRANT))).toBe(true); // the grant reached that Task either way
      return t.id;
    };
    const screen = await stopped(Date.now() - 60_000, true);
    expect([await kit(base, screen, 12), await kit(base, screen, 12, "2".repeat(40)), await kit(base, screen, 13)]).toEqual([true, false, false]);
    const bare = await stopped(Date.now() - 50_000, false);
    expect(await kit(base, bare, 12)).toBe(false);
    // the screen's grant is that Task's alone, and the bare call's is on the record as a call's
    expect(await kit(base, screen, 12)).toBe(true);
    expect([grantRows(screen), grantRows(bare)].map((rows) => rows.map((g) => [g.task_id, g.by]))).toEqual([[[screen, "owner"]], [[bare, "api"]]]);
  });

  test("permission stop grant reply: a stage Task's refused stop is answered by its grant as one reply to that Task — nothing on the Issue, no next stage Task", async () => {
    const GRANT = "git push を origin の sb/x にすることだけ許可します";
    const prompts: string[] = [];
    const base = await boot(fakeGh().gh, { ...holding, start: (o) => (prompts.push(o.prompt), holding.start(o, () => {})) });
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "git push", target: "sb/x", reason: "permission", evidence: "denied", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: GRANT, at: Date.now() - 30_000 } });
    core!.db.updateTask(t.id, { outcome: "needs_action" }); // the stop is written straight to the log, so the outcome its record would set is set by hand
    const ask = (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
    expect(ask).toMatchObject({ grant: GRANT, answers: ["grant", "text"], blockers: [] });
    const r = await answer(base, ask.id, { kind: "grant", grant: ask.grant! });
    expect(r.status).toBe(200);
    expect(queued().filter((o) => o[0] === 306)).toEqual([]);
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    expect(prompts).toEqual([GRANT]);
    // a resend of the grant keeps how it goes on: the stopped Task, read again
    const first = ((await r.json()) as AskAnswerResult).ask!.resume;
    expect(first?.taskId).toBe(t.id);
    const again = (await (await answer(base, ask.id, { kind: "grant", grant: ask.grant! })).json()) as AskAnswerResult;
    expect(again).toMatchObject({ already: true, ask: { resume: { taskId: t.id } } });
    expect(stageTasks(306).map((x) => x.id)).toEqual([t.id]);
    expect(((await (await fetch(`${base}/api/policies`)).json()) as { policies: unknown[] }).policies).toEqual([]);
  });

  test("grant changed: a stage Task's permission stop reported again with another grant is another question — its grant button sends the new grant once, and an answer to the id the stop had before is 409 with the question now", async () => {
    const [A, MID, B] = ["git push を origin の sb/x にすることだけ許可します", "git push を origin の sb/y にすることだけ許可します", "git push を origin の sb/z にすることだけ許可します"];
    const prompts: string[] = [];
    const turns = scripted([[end("止まった")], [end("止まった")], [end("止まった")]]);
    const base = await boot(fakeGh().gh, { ...turns, start: (o, emit) => (prompts.push(o.prompt), ((s) => ({ ...s, send: (text: string) => (prompts.push(text.replace(`${REPORT_LANGUAGE_LINE}\n\n`, "")), s.send(text)) }))(turns.start(o, emit))) });
    const t = insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
    // the same stop (id, op, target, reason) reported with `grant`; the outcome its record would set is set by hand
    const report = async (grant: string) => {
      for (let n = 0; n < 400 && core!.db.getTask(t.id)!.status !== "done"; n++) await Bun.sleep(10);
      await Bun.sleep(2);
      core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "git push", target: "sb/x", reason: "permission", evidence: "denied", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() } });
      core!.db.updateTask(t.id, { outcome: "needs_action" });
      return (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
    };
    // each answer carries the grant its question showed
    const grant = async (a: { id: string; grant: string | null }) => {
      const r = await answer(base, a.id, { kind: "grant", grant: a.grant! });
      return { status: r.status, body: (await r.json()) as AskAnswerResult & AskChanged };
    };
    const first = await report(A);
    expect(first).toMatchObject({ grant: A, state: "open", answers: ["grant", "text"] });
    expect(first.id).toMatch(/^stop:.+@\d+$/);
    expect(await grant(first)).toMatchObject({ status: 200, body: { already: false } });
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    expect(prompts).toEqual([A]);
    // reported again with another grant, twice: each is a question of its own, under the same id up to the time
    const mid = await report(MID);
    const now = await report(B);
    expect(now).toMatchObject({ grant: B, state: "open", answers: ["grant", "text"] });
    expect(new Set([first.id, mid.id, now.id]).size).toBe(3);
    expect(new Set([first.id, mid.id, now.id].map((id) => id.slice(0, id.lastIndexOf("@")))).size).toBe(1);
    // the id the stop had with the grant before (never answered): 409 with the question now, nothing sent
    expect(await grant(mid)).toMatchObject({ status: 409, body: { error: "問いが新しくなりました", current: { id: now.id, grant: B } } });
    // the id answered with the first grant: not its kept result while the stop asks again with another grant
    expect(await grant(first)).toMatchObject({ status: 409, body: { error: "問いが新しくなりました", current: { id: now.id, grant: B } } });
    expect(prompts).toEqual([A]);
    // the question now: not the first answer's result — the new grant goes to the Task
    expect(await grant(now)).toMatchObject({ status: 200, body: { already: false, ask: { resume: { taskId: t.id } } } });
    for (let n = 0; n < 200 && prompts.length < 2; n++) await Bun.sleep(10);
    expect(prompts).toEqual([A, B]);
    // a resend of that answer, and one of the first answer under its own id: the result kept, nothing more sent
    expect(await grant(now)).toMatchObject({ status: 200, body: { already: true } });
    expect(await grant(first)).toMatchObject({ status: 200, body: { already: true } });
    await Bun.sleep(50);
    expect(prompts).toEqual([A, B]);
    expect(queued().filter((o) => o[0] === 306)).toEqual([]);
    expect(stageTasks(306).map((x) => x.id)).toEqual([t.id]);
    expect(core!.db.askAnswer(mid.id)).toBeNull();
  });

  test("confirmation: ok checks the line and, the PBI not closable yet, starts nothing; a no without a reason is 400", async () => {
    const base = await boot(fakeGh().gh);
    const c = (await asks(base)).find((a) => a.kind === "confirmation" && a.pbi?.number === 308)!;
    expect(c.answers).toEqual(["confirm", "hold"]);
    expect((await answer(base, c.id, { kind: "confirm", ok: false })).status).toBe(400);
    const r = await answer(base, c.id, { kind: "confirm", ok: true });
    expect(r.status).toBe(200);
    expect(((await r.json()) as AskAnswerResult).ask).toMatchObject({ state: "answered", resume: null });
    expect(queued().map((o) => [o[0], o[1], o[2]])).toEqual([[308, "set", "body"], [308, "comment", null]]);
    expect(stageTasks(308)).toHaveLength(0);
  });

  test("confirmation: 違う waits to be fixed and goes on with the stage that fixes it, once; the line reworded and asked again can be answered anew", async () => {
    const base = await boot(fakeGh().gh);
    const c = (await asks(base)).find((a) => a.kind === "confirmation" && a.pbi?.number === 308)!;
    const r = await answer(base, c.id, { kind: "confirm", ok: false, text: "右端が切れる" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as AskAnswerResult;
    expect(body).toMatchObject({ already: false, ask: { state: "answered", resume: { state: "running" } } });
    expect(stageTasks(308).map((t) => t.stage?.action)).toEqual(["complete"]);
    expect(body.ask!.resume!.taskId).toBe(stageTasks(308)[0]!.id);
    const comments = () => queued().filter((o) => o[0] === 308 && o[1] === "comment");
    expect(comments()).toHaveLength(1);
    // the same question, sent again: still one comment, and the card says it waits to be fixed
    expect((await answer(base, c.id, { kind: "confirm", ok: false, text: "もう一度" })).status).toBe(200);
    expect(comments()).toHaveLength(1);
    expect(stageTasks(308)).toHaveLength(1);
    expect((await asks(base)).find((a) => a.id === c.id)).toMatchObject({ state: "answered", answers: [] });
    // past the day the first answer is kept for: the question is answered, so this is refused, not written again
    core!.db.pruneAskAnswers(Date.now() + 1000);
    expect((await answer(base, c.id, { kind: "confirm", ok: false, text: "三度目" })).status).toBe(409);
    expect(comments()).toHaveLength(1);
  });

  test("confirmation: the line reworded after 違う is the same question open again: its answer is not the first one's", async () => {
    const base = await boot(fakeGh().gh);
    const c = (await asks(base)).find((a) => a.kind === "confirmation" && a.pbi?.number === 308)!;
    expect((await answer(base, c.id, { kind: "confirm", ok: false, text: "右端が切れる" })).status).toBe(200);
    const ws = meta();
    const detail = (await (await fetch(`${base}/api/backlog/308?workspaceId=${ws.id}`)).json()) as { issue: { body: string } };
    const text = c.question!.replace(/^- \[ \] /, "");
    expect(detail.issue.body).toContain(text);
    editStoredIssue(core!.db, core!.db.getWorkspaceBacklogSource(ws.id)!, 308, { body: detail.issue.body.replace(text, `${text}（直した）`) });
    const open = await Bun.sleep(20).then(async () => (await asks(base)).find((a) => a.id === c.id));
    expect(open).toMatchObject({ state: "open" });
    const r = await answer(base, c.id, { kind: "confirm", ok: false, text: "まだ切れる" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as AskAnswerResult).already).toBe(false);
    expect(queued().filter((o) => o[0] === 308 && o[1] === "comment")).toHaveLength(2);
  });

  test("confirmation: one put off (あとで), answered 違う and then reworded is asked again held, and its next answer is written anew", async () => {
    const base = await boot(fakeGh().gh);
    const c = (await asks(base)).find((a) => a.kind === "confirmation" && a.pbi?.number === 308)!;
    expect((await answer(base, c.id, { kind: "hold" })).status).toBe(200);
    expect((await answer(base, c.id, { kind: "confirm", ok: false, text: "右端が切れる" })).status).toBe(200);
    const ws = meta();
    const detail = (await (await fetch(`${base}/api/backlog/308?workspaceId=${ws.id}`)).json()) as { issue: { body: string } };
    const text = c.question!.replace(/^- \[ \] /, "");
    editStoredIssue(core!.db, core!.db.getWorkspaceBacklogSource(ws.id)!, 308, { body: detail.issue.body.replace(text, `${text}（直した）`) });
    const again = await Bun.sleep(20).then(async () => (await asks(base)).find((a) => a.id === c.id));
    expect(again).toMatchObject({ state: "held" });
    const r = await answer(base, c.id, { kind: "confirm", ok: false, text: "まだ切れる" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as AskAnswerResult).already).toBe(false);
    expect(queued().filter((o) => o[0] === 308 && o[1] === "comment")).toHaveLength(2);
  });

  test("confirmation: 違う on a PBI another Task holds is written and starts nothing — queued with the claim's reason", async () => {
    const base = await boot(fakeGh().gh, holding);
    const holder = insertStage("会話", "running", null);
    commentStoredIssue(core!.db, core!.db.getWorkspaceBacklogSource(meta().id)!, 308, "<!-- pbi-complete:claim t1 -->", Date.now(), holder.id);
    const c = (await asks(base)).find((a) => a.kind === "confirmation" && a.pbi?.number === 308)!;
    const body = (await (await answer(base, c.id, { kind: "confirm", ok: false, text: "右端が切れる" })).json()) as AskAnswerResult;
    expect(queued().filter((o) => o[0] === 308 && o[1] === "comment" && String((o[3] as { body?: string })?.body).startsWith("## 回答"))).toHaveLength(1);
    expect(stageTasks(308)).toEqual([]);
    expect(body.ask!.resume).toMatchObject({ state: "queued", taskId: null, reason: `占有中（Task ${holder.id}）` });
  });

  test("kinds: an unknown id is 409, a malformed answer 400", async () => {
    const base = await boot(fakeGh().gh);
    expect((await answer(base, "nothing:here", { kind: "text", text: "x" })).status).toBe(409);
    expect((await answer(base, "x", { kind: "nope" })).status).toBe(400);
  });

  /** A stage Task of Issue `n` stopped for the person (`input`), with no process: a reply resumes it. */
  const stoppedStage = (n: number, over: { budgetUsd?: number } = {}) => {
    const t = insertStage(`#${n} 実装: PBI: 実装中の PBI`, "done", { issue: n, action: "complete" });
    if (over.budgetUsd !== undefined) core!.db.updateTask(t.id, { budgetUsd: over.budgetUsd });
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: n, taskId: t.id }, op: "ask", target: "", reason: "input", evidence: "どちらか", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", at: Date.now() - 1000 } });
    core!.db.updateTask(t.id, { outcome: "needs_action" }); // the stop is written straight to the log, so the outcome its record would set is set by hand
    return t;
  };
  const userTurnsOf = (id: string) => core!.db.listEvents(id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "user").map((e) => (e.ev as { text: string }).text);
  const stopOf = async (base: string, n: number) => (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === n)!;

  test("stage Task stop reply: a text is one reply to the Task, nothing on the Issue, no policy; the answer says it runs; a resend sends nothing more", async () => {
    const prompts: string[] = [];
    const base = await boot(fakeGh().gh, { ...holding, start: (o, emit) => (prompts.push(o.prompt), emit({ t: "message.delta", role: "user", text: o.prompt }), holding.start(o, emit)) });
    const t = stoppedStage(305);
    const stop = await stopOf(base, 305);
    expect(stop).toMatchObject({ answers: ["text"], policy: { scopes: [] }, task: { id: t.id } });
    const r = await answer(base, stop.id, { kind: "text", text: "A で進めて" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as AskAnswerResult;
    expect(body).toMatchObject({ already: false, ask: { state: "answered", resume: { state: "running", taskId: t.id } } });
    for (let n = 0; n < 200 && !prompts.length; n++) await Bun.sleep(10);
    expect(prompts).toEqual(["A で進めて"]);
    expect(queued().filter((o) => o[0] === 305)).toEqual([]);
    // the list reads the same Task: answered, going on
    expect(await stopOf(base, 305)).toMatchObject({ state: "answered", resume: { state: "running", taskId: t.id } });
    const again = (await (await answer(base, stop.id, { kind: "text", text: "A で進めて" })).json()) as AskAnswerResult;
    expect(again).toMatchObject({ already: true, ask: { state: "answered" } });
    await Bun.sleep(50);
    expect(prompts).toEqual(["A で進めて"]);
    expect(((await (await fetch(`${base}/api/policies`)).json()) as { policies: unknown[] }).policies).toEqual([]);
  });

  test("stage Task stop reply: over the Task's budget the reply is refused — resume failed, the stop still open and answerable again", async () => {
    const base = await boot(fakeGh().gh);
    const t = stoppedStage(305, { budgetUsd: 0.01 });
    core!.db.insertLedger({ session: null, taskId: t.id, runner: "claude", model: "m", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 0, billing: "claude.ai", source: "reported", ts: Date.now() });
    const stop = await stopOf(base, 305);
    const body = (await (await answer(base, stop.id, { kind: "text", text: "A で進めて" })).json()) as AskAnswerResult;
    expect(body.ask).toMatchObject({ state: "open", resume: { state: "failed", taskId: t.id } });
    expect(body.ask!.resume!.reason).toContain("budget exceeded");
    expect(userTurnsOf(t.id)).toEqual([]);
    expect(await stopOf(base, 305)).toMatchObject({ state: "open", resume: { state: "failed", taskId: t.id } });
    expect(((await (await answer(base, stop.id, { kind: "text", text: "A で進めて" })).json()) as AskAnswerResult).already).toBe(false);
  });
});

/* ---------- the Task side: a tool approval, a check, a stop of a Task with no Issue ---------- */

const ASK_WRITE: AgentEvent = { t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: "/tmp/x" }, detail: "write x" };
/** An operational check is the question tool's questions of the Task's last turn, not what the reply's text says. */
const CHECK_QS: AskQuestion[] = [{ header: null, question: "PR #12 をマージしてよいか", options: [{ label: "A: マージする (Recommended)", description: "CI が緑" }, { label: "B: 待つ", description: null }], multiSelect: false }];
const CONTINUE_QS: AskQuestion[] = [{ header: null, question: "続けるか", options: [{ label: "A: 続ける", description: null }], multiSelect: false }];
const OPEN_QS: AskQuestion[] = [{ header: null, question: "続けるか", options: [], multiSelect: false }];
const MERGE_LINE = "- PR #12 をマージしてよいか: A: マージする (Recommended)";
const MERGE_ANSWER = { kind: "questions", answers: [{ choices: ["A: マージする (Recommended)"] }] };
const checkTurn = (questions: AskQuestion[] = CHECK_QS): AgentEvent[] => [{ t: "question.ask", id: "q1", questions }, end("確認をお願いします")];
const end = (summary: string, status: "ok" | "error" = "ok"): AgentEvent => ({ t: "session.end", status, summary });
const LIMIT = "You've hit your session limit · resets 4:10am (Asia/Tokyo)";
const limitTurn = (): AgentEvent[] => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  return [{ t: "quota", runner: "claude", windows: { five_hour: { utilization: 1.06, resetsAt } }, status: "rejected", limitType: "five_hour" }, { t: "message.delta", role: "assistant", text: LIMIT }, end(LIMIT, "error")];
};

/**
 * A runner that plays one turn per start / send from `turns`, pausing on a permission.ask until it is answered (then the
 * rest of that turn); the process lingers after its turn. `allows` = the permission ids it was answered on.
 */
function scripted(turns: Array<AgentEvent[] | (() => AgentEvent[])>, allows: string[] = []): RunnerAdapter {
  let n = 0;
  const next = () => {
    const t = turns[n++] ?? [];
    return typeof t === "function" ? t() : t;
  };
  return {
    id: "claude",
    detect: async () => ({ available: true, version: "fake" }),
    start(_opts, emit) {
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      let waiting: { id: string; rest: AgentEvent[] } | null = null;
      const play = (evs: AgentEvent[]) => {
        for (let k = 0; k < evs.length; k++) {
          const ev = evs[k]!;
          emit(ev);
          if (ev.t === "permission.ask") return void (waiting = { id: ev.id, rest: evs.slice(k + 1) });
        }
      };
      queueMicrotask(() => play(next()));
      return {
        send: (text: string) => {
          emit({ t: "message.delta", role: "user", text });
          queueMicrotask(() => play(next()));
        },
        respondPermission: (pid: string, decision: "allow" | "deny") => {
          if (waiting?.id !== pid) throw new Error("unexpected permission id");
          const rest = waiting.rest;
          waiting = null;
          allows.push(pid);
          emit({ t: "permission.resolved", id: pid, decision, by: "user" });
          queueMicrotask(() => play(rest));
        },
        abort: async () => exit(null),
        close: async () => exit(0),
        exited,
      } satisfies RunnerSession;
    },
  };
}

describe("POST /api/asks/answer — questions the work went on from with their recommendation", () => {
  const ASKED_AT = "2026-09-25T00:00:00Z";
  const B = "B: ファイル — 影響: 読み口はそのまま";
  const GO = ["## 判断待ち", "", "**問い**: 保存先をどちらにするか", "**選択肢**:", "- A: DB — 影響: 読み口を書き換える", `- ${B}`, "**推奨**: A — 今の読み口のまま", "**進め方**: 推奨で進める — 戻せる変更", "#30400 を先にするか、#30401 を先にするか"].join("\n"); // on a PBI's own Issue: the kind a PBI can carry (its place is checked); 30400 and 30401 are the Tasks the fixtures make up for 304 (its subIssuesSummary)
  const GO_305 = GO.replace(/#3040/g, "#3050");
  const going = () => fakeGh({ comments: { i304: [{ body: GO, createdAt: ASKED_AT }], i305: [{ body: GO_305, createdAt: ASKED_AT }] } });
  const proceeding = async (base: string) => (await asks(base)).filter((a) => a.proceeding);
  const comments = () => queued().filter((o) => o[1] === "comment");
  const NAMED = ` — 問い ${new Date(ASKED_AT).toISOString()}`;

  test("proceed-all: one answer confirms every such question of the Workspace on its own Issue, leaves a waiting decision alone, starts nothing; sent again it confirms none", async () => {
    const base = await boot(going().gh);
    const open = await proceeding(base);
    // 304 and 305 are Ready: the queue holds their 実装 for these questions, so they are the person's
    expect(open.map((a) => [a.pbi?.number, a.state, a.needs, a.answers]).sort()).toEqual([[304, "open", "person", ["confirm", "choice", "text"]], [305, "open", "person", ["confirm", "choice", "text"]]]);
    // a call that is not the page's (a Task's token or curl) cannot confirm in the person's name, at once or one by one
    const askIds = open.map((a) => a.id);
    for (const id of [`proceed-all:${meta().id}`, open[0]!.id]) {
      const bare = await answer(base, id, { kind: "confirm", ok: true }, false, { askIds });
      expect(bare.status).toBe(403);
      expect(((await bare.json()) as { reason: string }).reason).toBe("human");
    }
    expect(comments()).toEqual([]);
    // only a confirmation is taken by this id
    expect((await answer(base, `proceed-all:${meta().id}`, { kind: "allow" })).status).toBe(400);
    expect((await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: false, text: "違う" })).status).toBe(400);
    // without the questions the screen showed nothing is confirmed: the set is never read anew for the person
    expect((await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: true })).status).toBe(400);
    expect((await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: true }, true, { askIds: [] })).status).toBe(400);
    expect(comments()).toEqual([]);
    const r = await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: true }, true, { askIds });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { confirmed: string[] }).confirmed.sort()).toEqual(open.map((a) => a.id).sort());
    // one ## 回答 per Issue, not marked as the person's words to a stage Task, and no label operation (there is none to take off)
    expect(queued().sort((x, y) => Number(x[0]) - Number(y[0]))).toEqual([304, 305].map((n) => [n, "comment", null, { body: `## 回答\n\n**確定**: 推奨のまま A（まとめて）${NAMED}` }]));
    expect(core!.db.listTasks().filter((t) => t.stage)).toEqual([]);
    expect((await decisionOf306(base)).state).toBe("open");
    expect((await proceeding(base)).map((a) => a.state)).toEqual(["answered", "answered"]);
    const again = await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: true }, true, { askIds });
    expect(((await again.json()) as { confirmed: string[] }).confirmed).toEqual([]);
    expect(comments()).toHaveLength(2);
    // another Workspace's id confirms nothing
    expect(((await (await answer(base, "proceed-all:ws_none", { kind: "confirm", ok: true }, true, { askIds })).json()) as { confirmed: string[] }).confirmed).toEqual([]);
  });

  test("a question the queue holds a PBI's 実装 for is the person's until it is confirmed, and names that PBI", async () => {
    const base = await boot(going().gh);
    const ask = (await proceeding(base)).find((a) => a.pbi?.number === 304)!;
    expect(ask).toMatchObject({ needs: "person", state: "open", reason: "実装の判断（推奨の確定待ち）" });
    expect(ask.next).toContain("#304 の実装がこの問いの確定を待っている");
    expect((await answer(base, ask.id, { kind: "confirm", ok: true }, true)).status).toBe(200);
    const after = await proceeding(base);
    expect(after.map((a) => [a.pbi?.number, a.state, a.needs]).sort()).toEqual([[304, "answered", "auto"], [305, "open", "person"]]);
  });

  test("proceed-all confirms only the questions the screen showed: one of the Workspace that was not on it stays open and gets no ## 回答", async () => {
    const base = await boot(going().gh);
    const open = await proceeding(base);
    const [seen, unseen] = [open.find((a) => a.pbi?.number === 304)!, open.find((a) => a.pbi?.number === 305)!];
    // the screen was drawn with one question; the other came up before the press (or the id sent is not one of this list)
    const r = await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: true }, true, { askIds: [seen.id, "proceed:ws_none#1@0"] });
    expect(((await r.json()) as { confirmed: string[] }).confirmed).toEqual([seen.id]);
    expect(queued().map((q) => q[0])).toEqual([304]);
    expect((await proceeding(base)).map((a) => [a.pbi?.number, a.state]).sort()).toEqual([[304, "answered"], [305, "open"]]);
    expect(unseen.id).not.toBe(seen.id);
  });

  test("overturn: another choice writes ## 回答 with the 覆す line and starts one stage Task with it; sent again it starts no more", async () => {
    const base = await boot(going().gh);
    const ask = (await proceeding(base)).find((a) => a.pbi?.number === 304)!;
    const r = await answer(base, ask.id, { kind: "choice", choice: B });
    expect(r.status).toBe(200);
    const body = (await r.json()) as AskAnswerResult;
    expect(body).toMatchObject({ already: false, ask: { id: ask.id, state: "answered", resume: { state: "running" } } });
    expect(comments()).toEqual([[304, "comment", null, { body: `## 回答\n\n**覆す**: 推奨 A → B${NAMED}\n\n${B}`, screen: true, heads: {} }]]);
    expect(stageTasks(304)).toHaveLength(1);
    expect(body.ask!.resume!.taskId).toBe(stageTasks(304)[0]!.id);
    const again = (await (await answer(base, ask.id, { kind: "choice", choice: B })).json()) as AskAnswerResult;
    expect(again.already).toBe(true);
    expect(comments()).toHaveLength(1);
    expect(stageTasks(304)).toHaveLength(1);
    // words of the person's own overturn it too
    const other = (await proceeding(base)).find((a) => a.pbi?.number === 305)!;
    await answer(base, other.id, { kind: "text", text: "C の読みで" });
    expect(comments()[1]).toEqual([305, "comment", null, { body: `## 回答\n\n**覆す**: 推奨 A → 自由文${NAMED}\n\nC の読みで`, screen: true, heads: {} }]);
  });

  test("an answer to an Issue's question given on the screen keeps the head of the PR its grant names, read when it was answered — an overturned one's", async () => {
    const GRANT = "PR #12 を判定の外でマージしてよい";
    const HEAD = "1".repeat(40);
    const fake = fakeGh({ pr: { state: "OPEN", head: HEAD, comments: [], commits: [] }, comments: { i305: [{ body: GO_305, createdAt: ASKED_AT }] } });
    const base = await boot(fake.gh);
    const kept = (n: number) => comments().filter((o) => o[0] === n).map((o) => (o[3] as { screen?: boolean; heads?: unknown }));
    // a question the work went on from, overturned on the screen with words that carry the grant
    await answer(base, (await proceeding(base)).find((a) => a.pbi?.number === 305)!.id, { kind: "text", text: GRANT });
    expect(kept(305)).toMatchObject([{ screen: true, heads: { "acme/app#12": HEAD } }]);
  });

  test("the recommended choice confirms: ## 回答 with the 確定 line, and no stage Task", async () => {
    const base = await boot(going().gh);
    const ask = (await proceeding(base)).find((a) => a.pbi?.number === 304)!;
    const body = (await (await answer(base, ask.id, { kind: "choice", choice: "A: DB — 影響: 読み口を書き換える" })).json()) as AskAnswerResult;
    expect(body).toMatchObject({ already: false, ask: { state: "answered", resume: null } });
    expect(comments()).toEqual([[304, "comment", null, { body: `## 回答\n\n**確定**: 推奨のまま A${NAMED}` }]]);
    expect(stageTasks(304)).toHaveLength(0);
    // it cannot be put on hold: nothing waits on it
    const other = (await proceeding(base)).find((a) => a.pbi?.number === 305)!;
    expect((await answer(base, other.id, { kind: "hold" })).status).toBe(409);
  });
});

describe("POST /api/asks/answer — task side", () => {
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (let n = 0; n < 400 && !(await ok()); n++) await Bun.sleep(10);
  };
  const newTask = async (base: string, title: string, over: object = {}) => {
    const t = (await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title, prompt: "go", runner: "claude", workspaceId: meta().id, ...over }) })).json()) as Task;
    return t.id;
  };
  const status = (id: string) => core!.db.getTask(id)!.status;
  const userTurns = (id: string) => core!.db.listEvents(id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "user").map((e) => (e.ev as { text: string }).text);
  /** A Task that ended with the operational check, marked 要対応. */
  const checkTask = async (base: string, over: object = {}) => {
    const id = await newTask(base, "check me", over);
    await until(() => status(id) !== "running");
    await fetch(`${base}/api/tasks/${id}/outcome`, { method: "POST", body: JSON.stringify({ outcome: "needs_action" }) });
    return id;
  };
  const askOf = async (base: string, pred: (a: Ask) => boolean) => (await asks(base)).find(pred)!;
  const PR = (head: string) => ({ state: "OPEN", head, comments: [{ body: `[merge-ask] security ${ASKED}`, createdAt: new Date(Date.now() - 60_000).toISOString() }], commits: [] });

  test("task side: allow — the runner gets the allow once though two arrive at once, and the Task runs on", async () => {
    const allows: string[] = [];
    const base = await boot(fakeGh().gh, scripted([[ASK_WRITE, { t: "message.delta", role: "assistant", text: "writing" }]], allows));
    const id = await newTask(base, "approve me");
    await until(() => status(id) === "waiting");
    const ask = await askOf(base, (a) => a.kind === "approval" && a.task?.id === id);
    expect(ask.answers).toEqual(["allow", "deny"]);
    const [a, b] = await Promise.all([answer(base, ask.id, { kind: "allow" }), answer(base, ask.id, { kind: "allow" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const bodies = [(await a.json()) as AskAnswerResult, (await b.json()) as AskAnswerResult];
    expect(bodies.map((x) => x.already).sort()).toEqual([false, true]);
    expect(allows).toEqual(["perm1"]);
    expect(bodies.find((x) => !x.already)!.ask).toMatchObject({ state: "answered", resume: { state: "running", taskId: id } });
    expect(status(id)).toBe("running");
  });

  test("task side: check — the recommended option is the Task's next user turn; the answer is answered", async () => {
    const base = await boot(fakeGh({ pr: PR(ASKED) }).gh, scripted([checkTurn(), [{ t: "message.delta", role: "assistant", text: "merging" }]]));
    const id = await checkTask(base);
    const ask = await askOf(base, (a) => a.kind === "check" && a.task?.id === id);
    expect(ask).toMatchObject({ answers: ["questions"], place: null, recommendation: null });
    const r = await answer(base, ask.id, MERGE_ANSWER);
    expect(r.status).toBe(200);
    expect(((await r.json()) as AskAnswerResult).ask).toMatchObject({ state: "answered", changedAt: expect.any(Number) });
    await until(() => userTurns(id).includes(MERGE_LINE));
    expect(userTurns(id)).toEqual([MERGE_LINE]);
  });

  test("task side: usage limit — the reply's turn stops at the limit; asked again, the answer says it waits for the limit to lift", async () => {
    const base = await boot(fakeGh().gh, scripted([checkTurn(CONTINUE_QS), limitTurn]));
    const id = await checkTask(base, { workspaceId: undefined });
    const ask = await askOf(base, (a) => a.kind === "check" && a.task?.id === id);
    expect((await answer(base, ask.id, { kind: "questions", answers: [{ choices: ["A: 続ける"] }] })).status).toBe(200);
    await until(() => core!.db.getTask(id)!.resumeAt !== null);
    const again = (await (await answer(base, ask.id, { kind: "questions", answers: [{ choices: ["A: 続ける"] }] })).json()) as AskAnswerResult;
    expect(again.already).toBe(true);
    expect(again.ask!.resume).toMatchObject({ state: "queued", taskId: id });
    expect(again.ask!.resume!.reason).toStartWith("使用上限の解除待ち");
  });

  test("task side: 待ちの問いの再送 — a wait question's resend is answered already, with no resume of the Task", async () => {
    const base = await boot(fakeGh().gh, scripted([[end("done")]]));
    const id = await newTask(base, "stopped on a PR");
    await until(() => status(id) === "done");
    core!.db.appendEvent(id, { t: "stop.record", stop: { id: `${id}/s1`, work: { workspaceId: meta().id, issue: null, taskId: id }, op: "merge", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: [{ key: "pr#5", value: "open", met: false }], answer: null, actions: [], state: "waiting", at: Date.now() - 4 * 86_400_000 } });
    const since = Date.now() - 4 * 86_400_000;
    core!.db.setTaskWaits(id, [{ kind: "depends", key: "pr#5", label: "PR #5", since, until: since + 3 * 86_400_000 }]);
    core!.db.sqlite.query("UPDATE tasks SET outcome = 'waits' WHERE id = ?").run(id);
    let ask: Ask | undefined;
    await until(async () => (ask = (await asks(base)).find((a) => a.kind === "wait" && a.task?.id === id)) !== undefined);
    const first = (await (await answer(base, ask!.id, { kind: "choice", choice: "止める" })).json()) as AskAnswerResult;
    expect(first).toMatchObject({ already: false, ask: { state: "answered" } });
    // the Task is queued for a limit's lift meanwhile: the wait's answer does not carry that as its own resume
    core!.db.sqlite.query("UPDATE tasks SET resume_at = ? WHERE id = ?").run(Date.now() + 3_600_000, id);
    const again = (await (await answer(base, ask!.id, { kind: "choice", choice: "止める" })).json()) as AskAnswerResult;
    expect(again.already).toBe(true);
    expect(again.ask?.resume ?? null).toBeNull();
  });

  test("task side: send fails — over its budget the reply is not sent: resume failed with the reason, the question still open", async () => {
    const base = await boot(fakeGh().gh, scripted([checkTurn(CONTINUE_QS)]));
    const id = await checkTask(base, { budgetUsd: 0.01 });
    core!.db.insertLedger({ session: null, taskId: id, runner: "claude", model: "m", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 0, billing: "claude.ai", source: "reported", ts: Date.now() });
    const ask = await askOf(base, (a) => a.kind === "check" && a.task?.id === id);
    const body = (await (await answer(base, ask.id, { kind: "questions", answers: [{ choices: ["A: 続ける"] }] })).json()) as AskAnswerResult;
    expect(body.ask).toMatchObject({ state: "open", resume: { state: "failed", taskId: id } });
    expect(body.ask!.resume!.reason).toContain("budget exceeded");
    expect(userTurns(id)).toEqual([]);
    // the list says so too, the question still open
    expect(await askOf(base, (a) => a.id === ask.id)).toMatchObject({ state: "open", resume: { state: "failed" } });
    // not remembered as answered: the person can answer again once the budget is raised
    expect(((await (await answer(base, ask.id, { kind: "questions", answers: [{ choices: ["A: 続ける"] }] })).json()) as AskAnswerResult).already).toBe(false);
  });

  test("task side: stale approval — answered on the Task's screen first, the answer here is 409 and the runner hears once", async () => {
    const allows: string[] = [];
    const base = await boot(fakeGh().gh, scripted([[ASK_WRITE, { t: "message.delta", role: "assistant", text: "writing" }]], allows));
    const id = await newTask(base, "approve me");
    await until(() => status(id) === "waiting");
    const ask = await askOf(base, (a) => a.kind === "approval" && a.task?.id === id);
    await fetch(`${base}/api/tasks/${id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) });
    expect((await answer(base, ask.id, { kind: "deny" })).status).toBe(409);
    expect(allows).toEqual(["perm1"]);
  });

  test("task side: a check with a stop condition not met is still answered — an old stop does not take the options away", async () => {
    const base = await boot(fakeGh().gh, scripted([checkTurn(CONTINUE_QS), []]));
    const id = await checkTask(base, { workspaceId: undefined });
    // a stop that waits on the person (decision): a depends stop would make the Task wait on something else, with no check (personWait)
    core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: id }, op: "gh pr merge", target: "#12", reason: "decision", evidence: "CI", safety: "before-effect", conditions: [{ key: "ci", value: "failure", met: false }], answer: null, actions: [], state: "waiting", at: Date.now() } });
    const ask = await askOf(base, (a) => a.kind === "check" && a.task?.id === id);
    expect(ask).toMatchObject({ answers: ["questions"], blockers: [] });
    expect((await answer(base, ask.id, { kind: "questions", answers: [{ choices: ["A: 続ける"] }] })).status).toBe(200);
    await until(() => userTurns(id).length === 1);
    expect(userTurns(id)).toEqual(["- 続けるか: A: 続ける"]);
  });

  test("task side: runner refusal — a Task stopped only by the runner's refusal takes no answer; POST is 409 and nothing is sent", async () => {
    const base = await boot(fakeGh().gh, scripted([[end("止まった")]]));
    const id = await newTask(base, "refused", { workspaceId: undefined });
    await until(() => status(id) !== "running");
    core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: id }, op: "git push", target: "origin", reason: "permission", evidence: "denied", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", at: Date.now() } });
    const ask = await askOf(base, (a) => a.kind === "stop" && a.task?.id === id);
    expect(ask.answers).toEqual([]);
    const r = await answer(base, ask.id, { kind: "text", text: "続けて" });
    expect(r.status).toBe(409);
    expect(((await r.json()) as AskChanged).changes[0]).toContain("ランナー側の拒否");
    expect(userTurns(id)).toEqual([]);
  });

  test("task side: a stage Task's permission stop with its tool approval waiting is not the runner's refusal in GET /api/asks", async () => {
    const base = await boot(fakeGh().gh, scripted([[ASK_WRITE]]));
    const id = await newTask(base, "#305 実装: PBI: 実装中の PBI");
    await until(() => status(id) === "waiting");
    core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 305, taskId: id }, op: "Write", target: "/tmp/x", reason: "permission", evidence: "approval", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", at: Date.now() } });
    const items = (await asks(base)).filter((a) => a.pbi?.number === 305);
    expect(items.flatMap((a) => a.blockers).filter((b) => b.kind === "runner")).toEqual([]);
  });

  test("task side: grant changed — a Task's permission stop reported again with another grant is another question, and its grant button sends the new grant to the Task", async () => {
    const [A, B] = ["git push を origin の sb/x にすることだけ許可します", "git push を origin の sb/y にすることだけ許可します"];
    const base = await boot(fakeGh().gh, scripted([[end("止まった")], [end("止まった")], [end("止まった")]]));
    const id = await newTask(base, "refused", { workspaceId: undefined });
    const report = async (grant: string) => {
      await until(() => status(id) !== "running");
      await Bun.sleep(2);
      core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: id }, op: "git push", target: "origin", reason: "permission", evidence: "denied", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() } });
      core!.db.updateTask(id, { outcome: "needs_action" });
      return askOf(base, (a) => a.kind === "stop" && a.task?.id === id);
    };
    const first = await report(A);
    expect(first).toMatchObject({ grant: A, state: "open" });
    expect((await (await answer(base, first.id, { kind: "grant", grant: first.grant! })).json()) as AskAnswerResult).toMatchObject({ already: false });
    await until(() => userTurns(id).length === 1);
    const now = await report(B);
    expect(now).toMatchObject({ grant: B, state: "open" });
    expect(now.id).not.toBe(first.id);
    expect((await (await answer(base, now.id, { kind: "grant", grant: now.grant! })).json()) as AskAnswerResult).toMatchObject({ already: false });
    await until(() => userTurns(id).length === 2);
    expect(userTurns(id)).toEqual([A, B]);
    // a resend sends nothing more
    expect((await (await answer(base, now.id, { kind: "grant", grant: now.grant! })).json()) as AskAnswerResult).toMatchObject({ already: true });
    await Bun.sleep(50);
    expect(userTurns(id)).toEqual([A, B]);
  });
});

describe("GET /api/asks — mockups", () => {
  test("mockups: the Task a ## 判断待ち names with **画面イメージ** gives its HTML artifacts, not a removed one nor a text one", async () => {
    const base = await boot(fakeGh({ place: "Task #307\n**画面イメージ**: tsk_mock" }).gh);
    const at = Date.now() - 60_000;
    core!.db.insertTask({ id: "tsk_mock", workspaceId: meta().id, title: "mockups", stage: null, runner: "claude", cwd: home, scope: [home], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at });
    const add = async (name: string, body: string, title: string) => {
      await Bun.write(join(home, name), body);
      const r = await fetch(`${base}/api/tasks/tsk_mock/artifacts`, { method: "POST", body: JSON.stringify({ source: join(home, name), title }) });
      expect(r.status).toBe(201);
      return (await r.json()) as { id: string };
    };
    const a = await add("a.html", "<p>A</p>", "画面イメージ A: 上");
    const b = await add("b.html", "<p>B</p>", "画面イメージ B: 下");
    await add("notes.txt", "text", "メモ");
    expect((await fetch(`${base}/api/artifacts/${b.id}`, { method: "DELETE" })).status).toBe(200);
    const d = await decisionOf306(base);
    expect(d.mockups.map((m) => [m.id, m.title, m.mime])).toEqual([[a.id, "画面イメージ A: 上", "text/html"]]);
  });
});

// An answer to a Task's stop is for the stop the person saw: the grant on the screen is sent with the answer and has to be
// the stop's grant when the answer comes in and again right before it is handed over, and the reply marks only the
// stops it answers. The daemon, `answerTask`, `grantRecorder` and `tasks.send` are the real ones; gh and the runner are fakes.
describe("POST /api/asks/answer — the stop the person saw", () => {
  const [GA, GB] = ["PR #12 を判定の外でマージしてよい", "PR #13 を判定の外でマージしてよい"];
  const HEAD12 = "1".repeat(40);
  const PR12: PrView = { state: "OPEN", head: HEAD12, comments: [], commits: [] };
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (let n = 0; n < 400 && !(await ok()); n++) await Bun.sleep(10);
  };
  const userTurns = (id: string) => core!.db.listEvents(id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "user").map((e) => (e.ev as { text: string }).text);
  const grantCount = (taskId: string) => (core!.db.sqlite.query("SELECT count(*) AS n FROM task_grants WHERE task_id = ?").get(taskId) as { n: number }).n;
  /** A permission stop of the stage Task `t` of Issue 306, written straight to its log (the outcome its record would set is set by hand). */
  const refuse = (t: Task, id: string, grant: string | null, at = Date.now()) => {
    core!.db.appendEvent(t.id, { t: "stop.record", stop: { id, work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at } });
    core!.db.updateTask(t.id, { outcome: "needs_action" });
  };
  const stopOf306 = async (base: string) => (await asks(base)).find((a) => a.kind === "stop" && a.pbi?.number === 306)!;
  const stage = () => insertStage("#306 実装: PBI: 判断待ちの PBI", "done", { issue: 306, action: "complete" });
  const post = (base: string, path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  /** A runner that echoes each text it is given (its start's prompt too) as the user's turn and stays in that turn; `got` runs first, when the text arrives. */
  const echoing = (got: (text: string) => void = () => {}): RunnerAdapter => ({
    ...holding,
    start: (o, emit) => {
      const take = (text: string) => (got(text), emit({ t: "message.delta", role: "user", text }));
      queueMicrotask(() => take(o.prompt));
      return { ...holding.start(o, () => {}), send: take };
    },
  });

  test("another Task's reply leaves the stop open: a send with `from` marks no stop answered, the person's reply does", async () => {
    const base = await boot(fakeGh().gh, echoing());
    const t = stage();
    refuse(t, "s1", GA, Date.now() - 30_000);
    expect(await stopOf306(base)).toMatchObject({ state: "open", needs: "person" });
    expect((await post(base, `/api/tasks/${t.id}/send`, { text: "続けてください", from: "tsk_other" })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    expect(await stopOf306(base)).toMatchObject({ state: "open", needs: "person", grant: GA });
    expect((await post(base, `/api/tasks/${t.id}/send`, { text: "続けてください" })).status).toBe(200);
    await until(() => userTurns(t.id).length === 2);
    expect(await stopOf306(base)).toMatchObject({ state: "answered" });
  });

  test("grant seen differs: a stop whose grant changed under the same id is 409 with the question now — nothing reaches the Task and no grant is recorded", async () => {
    const base = await boot(fakeGh({ pr: PR12 }).gh, echoing());
    const t = stage();
    const at = Date.now() - 30_000;
    refuse(t, "s1", GA, at);
    const seen = await stopOf306(base);
    expect(seen).toMatchObject({ grant: GA, answers: ["grant", "text"] });
    // reported again with another grant within the same millisecond: the id (the time the content took its form) is the same
    refuse(t, "s1", GB, at);
    expect((await stopOf306(base)).id).toBe(seen.id);
    const r = await answer(base, seen.id, { kind: "grant", grant: GA });
    expect(r.status).toBe(409);
    expect((await r.json()) as AskChanged).toMatchObject({ error: "問いが新しくなりました", current: { id: seen.id, grant: GB } });
    // an answer in words to the question that showed the first grant is not an answer to the second either
    expect((await answer(base, seen.id, { kind: "grant", grant: "PR #99 を判定の外でマージしてよい" })).status).toBe(409);
    await Bun.sleep(50);
    expect(userTurns(t.id)).toEqual([]);
    expect(grantCount(t.id)).toBe(0);
    // the grant the stop shows now is taken, with the PRs the card shows for it
    const card = await stopOf306(base);
    expect((await answer(base, seen.id, { kind: "grant", grant: GB }, true, { seenHeads: card.grantHeads.map((h) => ({ ...h, head: "1".repeat(40) })) })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    expect(userTurns(t.id)).toEqual([GB]);
  });

  test("grant seen differs: a grant folded into the Task's check that changed since the screen read it is 409 — the check's id does not move with the stop", async () => {
    const base = await boot(fakeGh().gh, scripted([checkTurn(CONTINUE_QS), []]));
    const id = ((await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "check me", prompt: "go", runner: "claude" }) })).json()) as Task).id;
    await until(() => core!.db.getTask(id)!.status !== "running");
    const refused = (grant: string) => {
      core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: id }, op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() } });
      core!.db.updateTask(id, { outcome: "needs_action" });
    };
    const check = async () => (await asks(base)).find((a) => a.kind === "check" && a.task?.id === id)!;
    refused(GA);
    const seen = await check();
    expect(seen).toMatchObject({ grant: GA, answers: ["grant", "questions"] });
    await Bun.sleep(2);
    refused(GB);
    const r = await answer(base, seen.id, { kind: "grant", grant: GA });
    expect(r.status).toBe(409);
    expect((await r.json()) as AskChanged).toMatchObject({ error: "問いが新しくなりました", current: { id: seen.id, grant: GB } });
    await Bun.sleep(50);
    expect(userTurns(id)).toEqual([]);
    expect(grantCount(id)).toBe(0);
    expect((await answer(base, seen.id, { kind: "grant", grant: GB })).status).toBe(200);
    await until(() => userTurns(id).length === 1);
    expect(userTurns(id)).toEqual([GB]);
  });

  test("words and the grant text: an answer in words names no grant — it answers the check as it stands, and a `seenGrant` an old tab still sends is ignored", async () => {
    const base = await boot(fakeGh({ pr: PR12 }).gh, scripted([checkTurn(CONTINUE_QS), []]));
    const id = ((await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "check me", prompt: "go", runner: "claude" }) })).json()) as Task).id;
    await until(() => core!.db.getTask(id)!.status !== "running");
    const refused = (grant: string) => {
      core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: id }, op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() } });
      core!.db.updateTask(id, { outcome: "needs_action" });
    };
    const check = async () => (await asks(base)).find((a) => a.kind === "check" && a.task?.id === id)!;
    const words = { kind: "questions", answers: [{ choices: ["A: 続ける"] }] };
    refused(GA);
    const seen = await check();
    expect(seen).toMatchObject({ grant: GA, answers: ["grant", "questions"] });
    await Bun.sleep(2);
    refused(GB);
    // the screen showed A; the stop shows B now (the check's id did not move): the words answer the check as it stands, and the
    // field an old tab still sends is dropped by the schema, not refused
    const r = await answer(base, seen.id, words, true, { seenGrant: GA });
    expect(r.status).toBe(200);
    await until(() => userTurns(id).length === 1);
    expect(userTurns(id)).toEqual(["- 続けるか: A: 続ける"]);
  });

  test("grant changed while sending: the stop reported with another grant while the PR's head is read is 409 — nothing is sent and no grant is recorded", async () => {
    const fake = fakeGh({ pr: PR12 });
    let t!: Task;
    let reads = 0;
    // the read of the head a grant is recorded with: the Task reports its stop again with another grant meanwhile
    const gh: GhRunner = async (args, cwd) => {
      if (args[0] === "pr" && args[1] === "view" && args.includes("headRefOid") && !args.includes("state,headRefOid,comments,commits")) {
        reads++;
        refuse(t, "s1", GB);
      }
      return fake.gh(args, cwd);
    };
    const base = await boot(gh, echoing());
    t = stage();
    refuse(t, "s1", GA, Date.now() - 30_000);
    const seen = await stopOf306(base);
    const r = await answer(base, seen.id, { kind: "grant", grant: GA });
    expect(reads).toBe(1);
    expect(r.status).toBe(409);
    const body = (await r.json()) as AskChanged;
    expect(body).toMatchObject({ error: "問いが新しくなりました", current: { grant: GB } });
    expect(body.current!.id).not.toBe(seen.id);
    await Bun.sleep(50);
    expect(userTurns(t.id)).toEqual([]);
    expect(grantCount(t.id)).toBe(0);
  });

  test("grant changed before hand-over: the stop reported with another grant while the previous process closes is 409 — nothing is handed over, no grant is recorded, and the planned resume stays", async () => {
    const base = await boot(fakeGh({ pr: PR12 }).gh, echoing());
    const t = stage();
    refuse(t, "s1", GA, Date.now() - 30_000);
    const resumeAt = Date.now() + 3_600_000;
    core!.db.updateTask(t.id, { resumeAt, resumeReason: "limit" });
    const seen = await stopOf306(base);
    // the previous process is still closing: `send` waits for it after every check `answerTask` made before, and the Task reports its stop again meanwhile
    let closed!: () => void;
    (core!.tasks as unknown as { closing: Map<string, Promise<void>> }).closing.set(t.id, new Promise<void>((r) => (closed = r)));
    const reply = answer(base, seen.id, { kind: "grant", grant: GA });
    await Bun.sleep(100);
    refuse(t, "s1", GB);
    closed();
    const r = await reply;
    expect(r.status).toBe(409);
    const body = (await r.json()) as AskChanged;
    expect(body).toMatchObject({ error: "問いが新しくなりました", current: { grant: GB } });
    await Bun.sleep(50);
    expect(userTurns(t.id)).toEqual([]);
    expect(grantCount(t.id)).toBe(0);
    expect(core!.db.getTask(t.id)).toMatchObject({ resumeAt, resumeReason: "limit" });
  });

  test("reported again takes no answer: a stop that came while another grant was answered, reported again, keeps no copy of that answer and stays the person's open question", async () => {
    let t!: Task;
    // the Task stops at the same place with another grant while the reply is sent, and reports that stop again afterwards
    const base = await boot(fakeGh({ pr: PR12 }).gh, echoing(() => refuse(t, `${t.id}/s2`, GB)));
    t = stage();
    refuse(t, `${t.id}/s1`, GA, Date.now() - 30_000);
    const seen = await stopOf306(base);
    expect((await answer(base, seen.id, { kind: "grant", grant: GA })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    const report = StopReport.parse({ id: "s2", op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", grant: GB, actions: [{ attempt: 1, what: "もう一度試した", ok: false }] });
    expect(core!.tasks.recordStop(t.id, report)).toMatchObject({ ok: true });
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const mine = core!.db.listStopRecords([t.id]).filter((s) => s.id === `${t.id}/s2`);
    expect(mine.length).toBeGreaterThan(1);
    expect(mine.at(-1)!.answer ?? null).toBeNull();
    expect(await stopOf306(base)).toMatchObject({ state: "open", needs: "person", grant: GB, answers: ["grant", "text"] });
  });

  test("words mark the stops that were there: a stop with no grant that came while the reply was sent stays the person's open question", async () => {
    let t!: Task;
    const base = await boot(fakeGh({ pr: PR12 }).gh, echoing(() => refuse(t, "s2", null)));
    t = stage();
    refuse(t, "s1", GA, Date.now() - 30_000);
    const seen = await stopOf306(base);
    expect((await answer(base, seen.id, { kind: "text", text: "確かめてから続けて" })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const latest = new Map(core!.db.listStopRecords([t.id]).map((s) => [s.id.split("/").at(-1), s]));
    expect(latest.get("s1")!.answer?.ref).toMatch(/^seq:/);
    expect(latest.get("s2")!.answer ?? null).toBeNull();
    expect(await stopOf306(base)).toMatchObject({ state: "open", needs: "person", grant: null });
  });

  test("grant gone: a stop shown with a grant that is reported again without one takes no grant — 409 with the question now, nothing is sent", async () => {
    const base = await boot(fakeGh({ pr: PR12 }).gh, echoing());
    const t = stage();
    const at = Date.now() - 30_000;
    const decide = (grant: string | null) => {
      core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "gh pr merge", target: "PR", reason: "input", evidence: "ask", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at } });
      core!.db.updateTask(t.id, { outcome: "needs_action" });
    };
    decide(GA);
    const seen = await stopOf306(base);
    expect(seen).toMatchObject({ grant: GA, answers: ["grant", "text"] });
    // the same stop (same id: the same millisecond) now has no grant, so the question takes words only
    decide(null);
    expect(await stopOf306(base)).toMatchObject({ id: seen.id, grant: null, answers: ["text"] });
    const r = await answer(base, seen.id, { kind: "grant", grant: GA });
    expect(r.status).toBe(409);
    const body = (await r.json()) as AskChanged;
    expect(body.error).toBe("問いが新しくなりました");
    expect(body.current).toMatchObject({ id: seen.id, grant: null });
    await Bun.sleep(50);
    expect(userTurns(t.id)).toEqual([]);
    expect(grantCount(t.id)).toBe(0);
  });

  describe("folded card through", () => {
    const refusedOf = (id: string, grant: string) => {
      core!.db.appendEvent(id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: meta().id, issue: null, taskId: id }, op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() } });
      core!.db.updateTask(id, { outcome: "needs_action" });
    };
    const checkOf = async (base: string) => {
      const id = ((await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "check me", prompt: "go", runner: "claude", workspaceId: meta().id }) })).json()) as Task).id;
      await until(() => core!.db.getTask(id)!.status !== "running");
      return id;
    };
    const stops = async (base: string, id: string) => (await asks(base)).filter((a) => a.kind === "stop" && a.task?.id === id);

    test("(a) the grant pressed on the check answers the folded stop: one reply, one recorded grant, the stop answered", async () => {
      const base = await boot(fakeGh({ pr: PR12 }).gh, scripted([checkTurn(CONTINUE_QS), []]));
      const id = await checkOf(base);
      refusedOf(id, GA);
      const card = (await asks(base)).find((a) => a.kind === "check" && a.task?.id === id)!;
      expect(card).toMatchObject({ grant: GA, answers: ["grant", "questions"] });
      expect((await answer(base, card.id, { kind: "grant", grant: GA })).status).toBe(200);
      await until(() => userTurns(id).length === 1);
      expect(userTurns(id)).toEqual([GA]);
      expect(grantCount(id)).toBe(1);
      core!.db.updateTask(id, { outcome: "needs_action" });
      expect((await stops(base, id)).map((a) => a.state)).toEqual(["answered"]);
    });

    test("(b) a card that borrows another stop's grant: pressing it answers the grant's stop only, the card's own question stays open without a grant", async () => {
      const base = await boot(fakeGh({ pr: PR12 }).gh, echoing());
      const t = stage();
      refuse(t, "s1", GA, Date.now() - 30_000);
      core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s2", work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op: "bun test", target: "", reason: "input", evidence: "ask", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", grant: null, at: Date.now() - 10_000 } });
      const card = (await asks(base)).find((a) => a.kind === "stop" && a.task?.id === t.id && a.grant === GA)!;
      expect(card).toBeDefined();
      expect((await answer(base, card.id, { kind: "grant", grant: GA })).status).toBe(200);
      await until(() => userTurns(t.id).length === 1);
      core!.db.updateTask(t.id, { outcome: "needs_action" });
      const latest = new Map(core!.db.listStopRecords([t.id]).map((s) => [s.id.split("/").at(-1), s]));
      expect(latest.get("s1")!.answer?.ref).toMatch(/^seq:/);
      expect(latest.get("s2")!.answer ?? null).toBeNull();
      expect(await stopOf306(base)).toMatchObject({ state: "open", needs: "person", grant: null });
    });

    test("(c) an answer in words to the check reach the Task once and the folded stop is answered", async () => {
      const base = await boot(fakeGh({ pr: PR12 }).gh, scripted([checkTurn(CONTINUE_QS), []]));
      const id = await checkOf(base);
      refusedOf(id, GA);
      const card = (await asks(base)).find((a) => a.kind === "check" && a.task?.id === id)!;
      expect((await answer(base, card.id, { kind: "questions", answers: [{ choices: ["A: 続ける"] }] })).status).toBe(200);
      await until(() => userTurns(id).length === 1);
      expect(userTurns(id)).toEqual(["- 続けるか: A: 続ける"]);
      core!.db.updateTask(id, { outcome: "needs_action" });
      expect((await stops(base, id)).map((a) => a.state)).toEqual(["answered"]);
    });
  });

  for (const how of ["grant", "text"] as const) {
    test(`answer marks its own stop (${how}): a stop with another grant that came while the reply was sent stays the person's open question`, async () => {
      let t!: Task;
      // the runner takes the reply, and the Task stops again at the same place with another grant before the reply is marked
      const base = await boot(fakeGh({ pr: PR12 }).gh, echoing(() => refuse(t, "s2", GB)));
      t = stage();
      refuse(t, "s1", GA, Date.now() - 30_000);
      const seen = await stopOf306(base);
      const r = await answer(base, seen.id, how === "grant" ? { kind: "grant", grant: GA } : { kind: "text", text: "確かめてから続けて" });
      expect(r.status).toBe(200);
      await until(() => userTurns(t.id).length === 1);
      core!.db.updateTask(t.id, { outcome: "needs_action" });
      // the answered stop has the reply as its answer; the new one has none
      const latest = new Map(core!.db.listStopRecords([t.id]).map((s) => [s.id.split("/").at(-1), s]));
      expect(latest.get("s1")!.answer?.ref).toMatch(/^seq:/);
      expect(latest.get("s2")!.answer ?? null).toBeNull();
      const now = await stopOf306(base);
      expect(now).toMatchObject({ state: "open", needs: "person", grant: GB, answers: ["grant", "text"] });
      expect(now.id).not.toBe(seen.id);
    });
  }
});

describe("an answer on a request that already has PBIs (stage derived)", () => {
  const QUESTION = ["", "**問い**: 足りない分をどうするか", "**選択肢**:", "- A: 今のまま", "- B: PBI を足す", "**推奨**: A — 戻せる"];
  const source = () => core!.db.getWorkspaceBacklogSource(meta().id)!;
  /** A runner that keeps the prompts its Tasks were started with and never ends. */
  const recording = () => {
    const prompts: string[] = [];
    const adapter: RunnerAdapter = { ...holding, start: (o, emit) => (prompts.push(o.prompt), holding.start(o, emit)) };
    return { adapter, prompts };
  };
  /** The automatic `to-pbi` that made the PBIs, over before the question. */
  const madePbis = () => insertStage("#301 PBI にする: 要望", "done", { issue: 301, action: "to-pbi", auto: true });
  const of301 = async (base: string) => (await asks(base)).find((a) => a.pbi?.number === 301 && a.state === "open" && a.kind !== "stop")!;
  const startedSince = (before: Task) => stageTasks(301).filter((t) => t.id !== before.id);
  const item301 = async (base: string) => ((await (await fetch(`${base}/api/backlog`)).json()) as Backlog).items.find((i) => i.number === 301)!;

  test("starts one to-pbi whose prompt has the answer and says the PBIs are there; the answer names it", async () => {
    const run = recording();
    const base = await boot(fakeGh().gh, run.adapter);
    const before = madePbis();
    askStoredDecision(core!.db, source(), 301, QUESTION.join("\n"));
    const body = (await (await answer(base, (await of301(base)).id, { kind: "choice", choice: "B: PBI を足す" })).json()) as AskAnswerResult;
    const started = startedSince(before);
    expect(started.map((t) => t.stage?.action)).toEqual(["to-pbi"]);
    expect(body.ask!.resume).toMatchObject({ state: "running", taskId: started[0]!.id });
    for (let n = 0; !run.prompts.length && n < 200; n++) await Bun.sleep(5);
    expect(run.prompts[0]).toContain("B: PBI を足す");
    expect(run.prompts[0]).toContain("#301 には既に派生 PBI があります。PBI を作り直さず");
  });

  test("an answer that overturns the recommendation starts it; one that confirms the recommendation starts nothing", async () => {
    for (const [reply, count] of [[{ kind: "choice", choice: "B: PBI を足す" }, 1], [{ kind: "choice", choice: "A: 今のまま" }, 0]] as const) {
      await core?.stop();
      const base = await boot(fakeGh().gh);
      const before = madePbis();
      commentStoredIssue(core!.db, source(), 301, ["## 判断待ち", ...QUESTION, "**進め方**: 推奨で進める — 戻せる変更"].join("\n"));
      const r = await answer(base, (await of301(base)).id, reply);
      expect(r.status).toBe(200);
      expect(startedSince(before)).toHaveLength(count);
    }
  });

  test("an answer that did not come from the person's screen starts nothing", async () => {
    const base = await boot(fakeGh().gh);
    const before = madePbis();
    askStoredDecision(core!.db, source(), 301, QUESTION.join("\n"));
    const body = (await (await answer(base, (await of301(base)).id, { kind: "text", text: "B で" }, false)).json()) as AskAnswerResult;
    expect(body.ask).toMatchObject({ state: "answered", resume: null });
    expect(startedSince(before)).toHaveLength(0);
  });

  test("start fails: the reason comes back and the request stays listed with the answer left to carry out", async () => {
    const base = await boot(fakeGh().gh, broken);
    const before = madePbis();
    askStoredDecision(core!.db, source(), 301, QUESTION.join("\n"));
    const body = (await (await answer(base, (await of301(base)).id, { kind: "text", text: "B で" })).json()) as AskAnswerResult;
    expect(body.ask!.resume).toMatchObject({ state: "failed", reason: "ランナーが検出されていません", taskId: null });
    expect(startedSince(before)).toHaveLength(0);
    expect(await item301(base)).toMatchObject({ stage: "derived", pbis: { answerLeft: true } });
  });

  test("start fails on an answer the person saved as a policy: it is left to carry out too", async () => {
    const base = await boot(fakeGh().gh, broken);
    const before = madePbis();
    // a stop on the request gives the question a subject a policy can name
    core!.db.appendEvent(before.id, { t: "stop.record", stop: { id: "s301", work: { workspaceId: meta().id, issue: 301, taskId: before.id }, op: "decide", target: "storage", reason: "decision", evidence: "needs a decision", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: before.updatedAt } });
    askStoredDecision(core!.db, source(), 301, QUESTION.join("\n"));
    const ask = await of301(base);
    const r = await answer(base, ask.id, { kind: "choice", choice: "B: PBI を足す" }, true, { policy: { scope: "once", target: ask.subject!.target, when: [], expiresAt: null } });
    const body = (await r.json()) as AskAnswerResult;
    expect(body.policy).toBeDefined();
    expect(body.ask!.resume).toMatchObject({ state: "failed", taskId: null });
    expect(await item301(base)).toMatchObject({ stage: "derived", pbis: { answerLeft: true } });
  });

  test("the request closed while it was being answered: failed, with why no work goes on", async () => {
    let closing = false;
    const fake = fakeGh({ place: "PR #12", pr: { state: "OPEN", head: HEAD, comments: [], commits: [] } });
    const gh: GhRunner = async (args, cwd) => {
      // the request is closed between the read of the question and the start of the next stage
      if (closing && args[0] === "pr") editStoredIssue(core!.db, source(), 301, { state: "CLOSED" });
      return fake.gh(args, cwd);
    };
    const base = await boot(gh);
    const before = madePbis();
    askStoredDecision(core!.db, source(), 301, [...QUESTION, "**止めた場所**: PR #12"].join("\n"));
    const ask = await of301(base);
    expect(ask.place?.pr).toBe(12);
    closing = true;
    const body = (await (await answer(base, ask.id, { kind: "text", text: "B で" })).json()) as AskAnswerResult;
    expect(body.ask!.resume).toMatchObject({ state: "failed", reason: "#301 がバックログに見つからない（閉じたか、種類のラベルが無い）ので、続きの工程は始まりません", taskId: null });
    expect(startedSince(before)).toHaveLength(0);
  });
});

describe("withdrawn questions", () => {
  const source = () => core!.db.getWorkspaceBacklogSource(meta().id)!;
  const QUESTION = ["## 判断待ち", "", "**問い**: 読み口をどちらにするか", "**選択肢**:", "- A: 今のまま", "- B: 書き換える", "**推奨**: A — 戻せる", "**進め方**: 推奨で進める — 戻せる変更"].join("\n");
  const answersKept = () => queued().filter((o) => o[1] === "comment" && (o[3] as { body: string }).body.startsWith("## 回答"));
  const second = () => Math.floor(Date.now() / 1000) * 1000 - 60_000;
  /** Two questions asked in one second on the PBI 304 (no label), as the app writes them. */
  async function twoAsked() {
    const fake = fakeGh();
    const base = await boot(fake.gh);
    const t = second();
    commentStoredIssue(core!.db, source(), 304, QUESTION, t + 100);
    commentStoredIssue(core!.db, source(), 304, QUESTION, t + 700);
    const proceeding = (await asks(base)).filter((a) => a.proceeding && a.issue?.number === 304).sort((a, b) => a.at - b.at);
    expect(proceeding.map((a) => [a.state, a.at])).toEqual([["open", t + 100], ["open", t + 700]]);
    const withdraw = (at: number) => commentStoredIssue(core!.db, source(), 304, `## 判断待ちの取り下げ\n計画を直した — 問い ${new Date(at).toISOString()}`);
    return { base, t, first: proceeding[0]!, other: proceeding[1]!, withdraw };
  }

  test("an answer to a withdrawn question, read before it was withdrawn, is refused on every route and writes and starts nothing", async () => {
    const { base, t, first, other, withdraw } = await twoAsked();
    withdraw(t + 100);
    for (const a of [{ kind: "confirm", ok: true }, { kind: "choice", choice: "B: 書き換える" }, { kind: "text", text: "B で" }]) {
      const r = await answer(base, first.id, a);
      expect([r.status, ((await r.json()) as AskChanged).error]).toEqual([409, "この問いは取り下げられました"]);
    }
    const all = await answer(base, `proceed-all:${meta().id}`, { kind: "confirm", ok: true }, true, { askIds: [first.id] });
    expect((await all.json()) as object).toEqual({ confirmed: [] });
    // the Backlog screen's box and the kit's call name the question by its time
    expect(() => answerStoredDecision(core!.db, source(), 304, "B で", Date.now(), { question: { at: new Date(t + 100).toISOString() } })).toThrow("この問いは取り下げられました");
    expect(answersKept()).toEqual([]);
    expect(stageTasks(304)).toHaveLength(0);
    const now = await asks(base);
    const gone = now.find((a) => a.id === first.id)!;
    expect(gone).toMatchObject({ state: "resolved", needs: "auto", reason: "取り下げた: 計画を直した", answers: [] });
    expect(gone.proceeding).toBeUndefined();
    // the other one of the same second takes its answer, the one that names the same second only
    expect(now.find((a) => a.id === other.id)).toMatchObject({ state: "open", proceeding: true });
    expect((await answer(base, other.id, { kind: "confirm", ok: true })).status).toBe(200);
    expect(answersKept()).toHaveLength(1);
  });

  test.each([true, false])("a withdrawn question that waited by its label is refused as withdrawn too (label taken off: %p)", async (off) => {
    const base = await boot(fakeGh().gh);
    const at = second() + 100;
    askStoredDecision(core!.db, source(), 304, "**問い**: 公開するか\n**進め方**: 止めて待つ — 公開", at);
    const read = (await asks(base)).find((a) => a.id.startsWith("decision:") && a.issue?.number === 304)!;
    expect(read.state).toBe("open");
    commentStoredIssue(core!.db, source(), 304, `## 判断待ちの取り下げ\n要らない — 問い ${new Date(at).toISOString()}`);
    if (off) editStoredIssue(core!.db, source(), 304, { labels: { add: [], remove: ["needs-decision"] } });
    // the Backlog screen's box names the question by its time
    const box = fetch(`${base}/api/backlog/304/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: meta().id, text: "公開する", at: new Date(at).toISOString() }) });
    for (const r of [await answer(base, read.id, { kind: "text", text: "公開する" }), await box]) expect([r.status, ((await r.json()) as AskChanged).error]).toEqual([409, "この問いは取り下げられました"]);
    expect(answersKept()).toEqual([]);
    expect(stageTasks(304)).toHaveLength(0);
  });

  test("withdrawn questions no longer keep their PBI from 実装", async () => {
    const { base, t, withdraw } = await twoAsked();
    const unconfirmed = async () => ((await (await fetch(`${base}/api/backlog`)).json()) as Backlog).items.find((i) => i.number === 304)!.unconfirmed;
    expect(await unconfirmed()).toEqual([304]);
    withdraw(t + 100);
    expect(await unconfirmed()).toEqual([304]);
    withdraw(t + 700);
    expect(await unconfirmed()).toEqual([]);
  });
});
