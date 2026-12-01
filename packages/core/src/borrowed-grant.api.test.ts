// test-reads: packages/core/fixtures/
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ask, AskList, Backlog, RunnerAdapter, Task } from "@switchboard/protocol";
import { importing } from "../fixtures/github-import.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { loadConfig } from "./config.ts";
import { startServer, type CoreServer } from "./server.ts";
import { StopReport } from "./stops.ts";

const pages = (await Bun.file(new URL("../fixtures/backlog-graphql.json", import.meta.url)).json()) as unknown[];
const decisions = await Bun.file(new URL("../fixtures/backlog-decisions.json", import.meta.url)).json();

const gh: GhRunner = async (args) => {
  if (args[0] === "repo") return { code: 0, stdout: "acme/app true\n", stderr: "" };
  if (args[0] === "variable") return { code: 0, stdout: "https://github.com/users/acme/projects/11\n", stderr: "" };
  if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: "1".repeat(40), comments: [], commits: [] }), stderr: "" };
  if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: JSON.stringify(decisions), stderr: "" };
  return { code: 0, stdout: JSON.stringify(args.includes("after=CURSOR1") ? pages[1] : pages[0]), stderr: "" };
};

const holding: RunnerAdapter = {
  id: "claude",
  detect: async () => ({ available: true, version: "fake" }),
  start: () => ({ send() {}, respondPermission() {}, async abort() {}, async close() {}, exited: new Promise(() => {}) }),
};
const echoing: RunnerAdapter = {
  ...holding,
  start: (o, emit) => {
    const take = (text: string) => emit({ t: "message.delta", role: "user", text });
    queueMicrotask(() => take(o.prompt));
    return { ...holding.start(o, () => {}), send: take };
  },
};

let core: CoreServer | null = null;
let home = "";
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(home, { recursive: true, force: true });
});

async function boot(): Promise<string> {
  home = mkdtempSync(join(tmpdir(), "sb-review-"));
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, [echoing], { port: 0, selfdevChecks: false, dryRunRestart: true, gitOrigin: () => null, gh: importing(gh, () => []), backlogAutoImport: true, judge: () => new Promise(() => undefined), rubricJudge: () => new Promise(() => undefined) });
  const base = `http://127.0.0.1:${core.server.port}`;
  for (let n = 0; n < 400; n++) {
    const b = (await (await fetch(`${base}/api/backlog`)).json()) as Backlog;
    if (b.syncs.length && !b.syncs.some((s) => s.syncing)) break;
    await Bun.sleep(10);
  }
  return base;
}

const GA = "PR #12 を判定の外でマージしてよい";
const meta = () => core!.db.listWorkspaces().find((w) => w.kind === "meta")!;
const stage = () => {
  const at = Date.now() - 60_000;
  return core!.db.insertTask({ id: `tsk_done_${at}`, workspaceId: meta().id, title: "#306 実装: PBI", stage: { issue: 306, action: "complete" }, runner: "claude", cwd: meta().path, scope: [meta().path], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at });
};
const put = (t: Task, id: string, reason: "permission" | "input", op: string, grant: string | null, at: number) => {
  core!.db.appendEvent(t.id, { t: "stop.record", stop: { id: `${t.id}/${id}`, work: { workspaceId: meta().id, issue: 306, taskId: t.id }, op, target: "PR", reason, evidence: "e", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at } });
  core!.db.updateTask(t.id, { outcome: "needs_action" });
};
const asks = async (base: string) => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks;
const stopOf306 = async (base: string) => (await asks(base)).find((a: Ask) => a.kind === "stop" && a.pbi?.number === 306)!;
const answer = (base: string, id: string, a: unknown, seenGrant?: string | null) => fetch(`${base}/api/asks/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ id, answer: a, ...(seenGrant !== undefined ? { seenGrant } : {}) }) });
const userTurns = (id: string) => core!.db.listEvents(id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "user");
const until = async (ok: () => boolean) => {
  for (let n = 0; n < 400 && !ok(); n++) await Bun.sleep(10);
};

describe("after a borrowed grant is pressed", () => {
  test("the card's own question, still open, takes the person's words", async () => {
    const base = await boot();
    const t = stage();
    put(t, "s1", "permission", "gh pr merge", GA, Date.now() - 30_000);
    put(t, "s2", "input", "bun test", null, Date.now() - 10_000);
    const card = await stopOf306(base);
    expect(card.grant).toBe(GA);
    expect((await answer(base, card.id, { kind: "grant", grant: GA })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const left = await stopOf306(base);
    expect(left).toMatchObject({ state: "open", needs: "person", grant: null, answers: ["text"] });
    const r = await answer(base, left.id, { kind: "text", text: "入力はこれです" }, left.grant ?? null);
    const body = (await r.json()) as { already?: boolean };
    await Bun.sleep(100);
    expect(body.already).toBe(false);
    expect(userTurns(t.id).length).toBe(2);
  });

  test("the card's own question at the same place, reported under a new id, is still asked", async () => {
    const base = await boot();
    const t = stage();
    put(t, "s1", "permission", "gh pr merge", GA, Date.now() - 30_000);
    put(t, "s2", "input", "gh pr merge", null, Date.now() - 10_000);
    const card = await stopOf306(base);
    expect(card.grant).toBe(GA);
    expect((await answer(base, card.id, { kind: "grant", grant: GA })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    expect(await stopOf306(base)).toMatchObject({ state: "open", needs: "person" });
    const report = StopReport.parse({ id: "s3", op: "gh pr merge", target: "PR", reason: "input", evidence: "e", actions: [] });
    expect(core!.tasks.recordStop(t.id, report)).toMatchObject({ ok: true });
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    const open = (await asks(base)).filter((a) => a.kind === "stop" && a.pbi?.number === 306 && a.state === "open" && a.needs === "person");
    expect(open.length).toBe(1);
  });

  test("the borrowed grant is gone (its permission stop reported again without one): the old grant is told the question is new", async () => {
    const base = await boot();
    const t = stage();
    const at = Date.now() - 30_000;
    put(t, "s1", "permission", "gh pr merge", GA, at);
    put(t, "s2", "input", "bun test", null, Date.now() - 10_000);
    const card = await stopOf306(base);
    expect(card.grant).toBe(GA);
    put(t, "s1", "permission", "gh pr merge", null, Date.now());
    const r = await answer(base, card.id, { kind: "grant", grant: GA });
    const body = (await r.json()) as { error: string };
    expect(r.status).toBe(409);
    expect(body.error).toBe("問いが新しくなりました");
  });
});
