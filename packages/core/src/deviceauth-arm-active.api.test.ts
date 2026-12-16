// test-reads: packages/core/fixtures/
// A stage Task that was already running before the answer: the answer neither starts it nor sends it anything, so it is not armed.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Ask, AskList, Backlog, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { importing } from "../fixtures/github-import.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { loadConfig } from "./config.ts";
import { startServer, type CoreServer } from "./server.ts";

const pages = (await Bun.file(new URL("../fixtures/backlog-graphql.json", import.meta.url)).json()) as unknown[];
const decisions = await Bun.file(new URL("../fixtures/backlog-decisions.json", import.meta.url)).json();

const gh: GhRunner = async (args) => {
  if (args[0] === "repo") return { code: 0, stdout: "acme/app true\n", stderr: "" };
  if (args[0] === "variable") return { code: 0, stdout: "https://github.com/users/acme/projects/11\n", stderr: "" };
  if (args[0] === "pr") return { code: 1, stdout: "", stderr: "no pr" };
  if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: JSON.stringify(decisions), stderr: "" };
  return { code: 0, stdout: JSON.stringify(args.includes("after=CURSOR1") ? pages[1] : pages[0]), stderr: "" };
};

/** A turn whose prompt says "hang" never ends; any other ends at once and stays attached. */
const lingering: RunnerAdapter = {
  id: "claude",
  detect: async () => ({ available: true, version: "fake" }),
  start(opts, emit) {
    let exit!: (c: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    const script: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: `s-${Math.random()}`, cwd: opts.cwd }];
    if (!String(opts.prompt).includes("hang")) script.push({ t: "session.end", status: "ok", summary: "ok" });
    queueMicrotask(() => script.forEach(emit));
    const session: RunnerSession = { send: () => undefined, respondPermission: () => undefined, abort: async () => exit(null), close: async () => exit(0), exited };
    return session;
  },
};

let core: CoreServer | null = null;
let home = "";
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(home, { recursive: true, force: true });
});

for (const withPolicy of [false, true]) {
  test(`a stage Task already running before the answer is not armed (saved as a policy: ${withPolicy})`, async () => {
    home = mkdtempSync(join(tmpdir(), "switchboard-test-deviceauth-active-"));
    const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
    core = await startServer(cfg, [lingering], { port: 0, selfdevChecks: false, dryRunRestart: true, gitOrigin: () => null, gh: importing(gh, () => []), backlogAutoImport: true, judge: () => new Promise(() => undefined), rubricJudge: () => new Promise(() => undefined), summarize: () => new Promise(() => undefined) });
    const base = `http://127.0.0.1:${core.server.port}`;
    for (let n = 0; n < 400; n++) {
      const b = (await (await fetch(`${base}/api/backlog`)).json()) as Backlog;
      if (b.syncs.length && !b.syncs.some((s) => s.syncing)) break;
      await Bun.sleep(10);
    }
    const screenPost = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
    const meta = core.db.listWorkspaces().find((w) => w.kind === "meta")!;
    // an ended stage Task of the PBI with its stop record: the card's subject, so the answer can be saved as a policy
    core.db.insertTask({ id: "tsk_prior", workspaceId: meta.id, title: "#306 plan", stage: { issue: 306, action: "plan" } as never, runner: "claude", cwd: meta.path, scope: [meta.path], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: 1000, createdAt: 1000, updatedAt: 1000 });
    core.db.appendEvent("tsk_prior", { t: "stop.record", stop: { id: "s306", work: { workspaceId: meta.id, issue: 306, taskId: "tsk_prior" }, op: "decide", target: "storage", reason: "decision", evidence: "needs a decision", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: 1000 } } as never);
    // started by no person's screen (a bare call stands for the app's own start), still at work when the card is answered
    const running = (await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "running", prompt: "hang", runner: "claude", workspaceId: meta.id }) })).json()) as { id: string };
    for (let n = 0; n < 400 && core.db.getTask(running.id)!.status !== "running"; n++) await Bun.sleep(10);
    core.db.sqlite.query("UPDATE tasks SET stage_issue = 306, stage_action = 'plan' WHERE id = ?").run(running.id);
    // the question stop the running Task itself recorded before it went on
    core.db.appendEvent(running.id, { t: "stop.record", stop: { id: "s307", work: { workspaceId: meta.id, issue: 306, taskId: running.id }, op: "decide", target: "storage", reason: "decision", evidence: "needs a decision", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: 2000 } } as never);
    core.db.sqlite.query(`UPDATE events SET ts = 1 WHERE task_id = ? AND substr(json, 1, 19) = '{"t":"stop.record",'`).run(running.id);
    const put = () =>fetch(`${base}/api/tasks/${running.id}/device-auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://login.example/device", code: "WXYZ-98765", command: "cloud login", expiresInSec: 60 }) });
    const before = await put();
    expect([before.status, await before.json()]).toEqual([409, { error: "not armed" }]);
    const ask = ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks.find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
    const choice = ask.choices.find((x) => x.startsWith("B:"))!;
    const r = await screenPost("/api/asks/answer", { id: ask.id, answer: { kind: "choice", choice }, ...(withPolicy ? { policy: { scope: "once", target: "storage", when: [], expiresAt: null } } : {}) });
    const body = (await r.json()) as { ask: Ask; error?: string };
    expect([r.status, body.error, body.ask.resume?.state, body.ask.resume?.taskId]).toEqual([200, undefined, "running", running.id]);
    const after = await put();
    expect([after.status, core.db.getTask(running.id)!.status]).toEqual([409, "running"]);
  });
}
