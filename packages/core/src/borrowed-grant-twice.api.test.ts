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
import { reduceStops, StopReport } from "./stops.ts";

// A borrowed grant pressed, the card's own question reported again at the same place, then the permission stop asks a
// second grant which is pressed too: is the card's own (never answered) question still asked?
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
const GB = "PR #13 を判定の外でマージしてよい";
const meta = () => core!.db.listWorkspaces().find((w) => w.kind === "meta")!;
const stage = () => {
  const at = Date.now() - 60_000;
  return core!.db.insertTask({ id: `tsk_done_${at}`, workspaceId: meta().id, title: "#306 実装: PBI", stage: { issue: 306, action: "complete" }, runner: "claude", cwd: meta().path, scope: [meta().path], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at });
};
const asks = async (base: string) => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks;
const stopsOf306 = async (base: string) => (await asks(base)).filter((a: Ask) => a.kind === "stop" && a.pbi?.number === 306);
const answer = (base: string, id: string, a: unknown) => fetch(`${base}/api/asks/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ id, answer: a }) });
const userTurns = (id: string) => core!.db.listEvents(id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "user");
const until = async (ok: () => boolean) => {
  for (let n = 0; n < 400 && !ok(); n++) await Bun.sleep(10);
};
const record = (t: Task, over: Record<string, unknown>) => {
  expect(core!.tasks.recordStop(t.id, StopReport.parse({ target: "PR", evidence: "e", actions: [], ...over }))).toMatchObject({ ok: true });
  core!.db.updateTask(t.id, { outcome: "needs_action" });
};
const inputState = (t: Task) => {
  const s = reduceStops(core!.db.listStopRecords([t.id])).find((x) => x.reason === "input")!;
  return { answered: s.answered, next: s.next };
};

describe("a second borrowed grant after the card's own question was reported again", () => {
  test("the card's own question is still the person's", async () => {
    const base = await boot();
    const t = stage();
    record(t, { id: "s1", op: "gh pr merge", reason: "permission", grant: GA });
    await Bun.sleep(5);
    record(t, { id: "s2", op: "gh pr merge", reason: "input" });
    const first = (await stopsOf306(base)).find((a) => a.grant === GA)!;
    expect((await answer(base, first.id, { kind: "grant", grant: GA })).status).toBe(200);
    await until(() => userTurns(t.id).length === 1);
    await Bun.sleep(5);
    // the Task asks its own question again under a new id, then is refused again with another grant
    record(t, { id: "s3", op: "gh pr merge", reason: "input" });
    expect(inputState(t)).toMatchObject({ next: "decide" });
    await Bun.sleep(5);
    record(t, { id: "s1", op: "gh pr merge", reason: "permission", grant: GB });
    const second = (await stopsOf306(base)).find((a) => a.grant === GB && a.state === "open")!;
    expect(second).toBeDefined();
    expect((await answer(base, second.id, { kind: "grant", grant: GB })).status).toBe(200);
    await until(() => userTurns(t.id).length === 2);
    core!.db.updateTask(t.id, { outcome: "needs_action" });
    // nobody answered the input question: it has to be asked still
    expect(inputState(t)).toMatchObject({ answered: false, next: "decide" });
    expect((await stopsOf306(base)).filter((a) => a.state === "open" && a.needs === "person").length).toBe(1);
  });
});
