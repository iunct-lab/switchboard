// test-reads: packages/core/fixtures/
// The person's actions on the screen that start or answer a Task arm it (deviceauth.ts): the routes as the web UI calls them.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Ask, AskList, Backlog, RunnerAdapter, RunnerSession, Task } from "@switchboard/protocol";
import { importing } from "../fixtures/github-import.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { loadConfig } from "./config.ts";
import { StopReport } from "./stops.ts";
import { DeviceAuths } from "./deviceauth.ts";
import { answerTask } from "./server/asks.ts";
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

/** Stays attached after its turn until closed or aborted. */
const lingering: RunnerAdapter = {
  id: "claude",
  detect: async () => ({ available: true, version: "fake" }),
  start(opts, emit) {
    let exit!: (c: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    const script: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: `s-${Math.random()}`, cwd: opts.cwd }];
    script.push({ t: "session.end", status: "ok", summary: "ok" });
    queueMicrotask(() => script.forEach(emit));
    const session: RunnerSession = { send: () => undefined, respondPermission: () => undefined, abort: async () => exit(null), close: async () => exit(0), exited };
    return session;
  },
};

/** Asks for one permission and keeps its turn open until the person (or a rule) answers it. */
const asking: RunnerAdapter = {
  id: "claude",
  detect: async () => ({ available: true, version: "fake" }),
  start(opts, emit) {
    let exit!: (c: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    queueMicrotask(() => {
      emit({ t: "session.start", runner: "claude", runnerSessionId: `s-${Math.random()}`, cwd: opts.cwd });
      emit({ t: "permission.ask", id: "perm-1", kind: "exec", tool: "Bash", input: { command: "device-auth login" }, detail: "device-auth login" });
    });
    const session: RunnerSession = {
      send: () => undefined,
      respondPermission: (id, decision) => {
        emit({ t: "permission.resolved", id, decision, by: "user" });
        emit({ t: "session.end", status: "ok", summary: "ok" });
      },
      abort: async () => exit(null),
      close: async () => exit(0),
      exited,
    };
    return session;
  },
};

let core: CoreServer | null = null;
let home = "";
let base = "";
afterEach(async () => {
  await core?.stop();
  core = null;
  rmSync(home, { recursive: true, force: true });
});

async function boot(adapters: RunnerAdapter[] = [lingering]) {
  home = mkdtempSync(join(tmpdir(), "switchboard-test-deviceauth-arm-"));
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, adapters, { port: 0, selfdevChecks: false, dryRunRestart: true, gitOrigin: () => null, gh: importing(gh, () => []), backlogAutoImport: true, judge: () => new Promise(() => undefined), rubricJudge: () => new Promise(() => undefined), summarize: () => new Promise(() => undefined) });
  base = `http://127.0.0.1:${core.server.port}`;
  for (let n = 0; n < 400; n++) {
    const b = (await (await fetch(`${base}/api/backlog`)).json()) as Backlog;
    if (b.syncs.length && !b.syncs.some((s) => s.syncing)) break;
    await Bun.sleep(10);
  }
}

const screenPost = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
const put = (id: string) => fetch(`${base}/api/tasks/${id}/device-auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://login.example/device", code: "WXYZ-98765", command: "cloud login", expiresInSec: 60 }) });
const asks = async () => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks;
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let n = 0; n < 400 && !(await ok()); n++) await Bun.sleep(10);
};
/** A Task no person's screen started (a bare call), so it holds no signal. */
const bareTask = async (prompt: string) => {
  const meta = core!.db.listWorkspaces().find((w) => w.kind === "meta")!;
  return (await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "bare", prompt, runner: "claude", workspaceId: meta.id }) })).json()) as Task;
};

describe("arm: what the person does on the screen arms the Task it starts or answers", () => {
  test("probe: a code before its URL is checked against the person's signal, and nothing is recorded", async () => {
    await boot();
    const t = await bareTask("login");
    await until(() => core!.db.getTask(t.id)!.status === "done");
    const probe = () => fetch(`${base}/api/tasks/${t.id}/device-auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ probe: true }) });
    expect((await probe()).status).toBe(409);
    // a probe adds no signal: the next one is refused as well
    expect((await probe()).status).toBe(409);
    expect((await screenPost(`/api/tasks/${t.id}/send`, { text: "続けてください" })).status).toBe(200);
    expect((await probe()).status).toBe(200);
    expect(await (await fetch(`${base}/api/tasks/${t.id}/device-auth`)).json()).toBeNull();
  });

  test("answering a decision card, which starts a stage Task", async () => {
    await boot();
    const ask = (await asks()).find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
    const r = await screenPost("/api/asks/answer", { id: ask.id, answer: { kind: "choice", choice: "B: ファイル — 影響: 移行が要らない" } });
    const body = (await r.json()) as { ask: Ask };
    expect(body.ask.resume?.state).toBe("running");
    expect((await put(body.ask.resume!.taskId!)).status).toBe(200);
  });

  test("answering a Task's stop card and saving the answer as a policy", async () => {
    await boot();
    const t = await bareTask("deploy");
    await until(() => core!.db.getTask(t.id)!.status === "done");
    core!.tasks.recordStop(t.id, StopReport.parse({ id: "login", op: "deploy", target: "svc", reason: "decision", safety: "before-effect", evidence: "the login code expired", state: "waiting", actions: [] }));
    const ask = (await asks()).find((a) => a.kind === "stop" && a.task?.id === t.id)!;
    expect(ask.policy.scopes).toContain("once");
    const r = await screenPost("/api/asks/answer", { id: ask.id, answer: { kind: "text", text: "続けてください" }, policy: { scope: "once", target: "svc", when: [], expiresAt: null } });
    expect([r.status, ((await r.json()) as { error?: string }).error]).toEqual([200, undefined]);
    expect((await put(t.id)).status).toBe(200);
  });

  test("a schedule's 今すぐ実行 pressed on the screen", async () => {
    await boot();
    const meta = core!.db.listWorkspaces().find((w) => w.kind === "meta")!;
    const schedule = (await (await screenPost("/api/schedules", { title: "s", cron: "@nightly", workspaceId: meta.id, runner: "claude", prompt: "deploy", enabled: false })).json()) as { id: string };
    const run = await screenPost(`/api/schedules/${schedule.id}/run`, {});
    expect(run.status).toBe(201);
    const task = (await run.json()) as Task;
    await until(() => core!.db.getTask(task.id)!.status === "done");
    expect((await put(task.id)).status).toBe(200);
  });

  test("a decision card answered on the screen and saved as a policy: the stage Task it starts", async () => {
    await boot();
    const meta = core!.db.listWorkspaces().find((w) => w.kind === "meta")!;
    // a stop recorded for the PBI gives its decision card a subject, so the answer can be saved as a policy
    core!.db.insertTask({ id: "tsk_stage306", workspaceId: meta.id, title: "#306 計画", stage: { issue: 306, action: "plan" } as never, runner: "claude", cwd: meta.path, scope: [meta.path], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: 1000, createdAt: 1000, updatedAt: 1000 });
    core!.db.appendEvent("tsk_stage306", { t: "stop.record", stop: { id: "s306", work: { workspaceId: meta.id, issue: 306, taskId: "tsk_stage306" }, op: "decide", target: "storage", reason: "decision", evidence: "needs a decision", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: 1000 } } as never);
    const ask = (await asks()).find((a) => a.kind === "decision" && a.pbi?.number === 306)!;
    expect(ask.policy.scopes).toContain("once");
    const choice = ask.choices.find((x) => x.startsWith("B:"))!;
    const r = await screenPost("/api/asks/answer", { id: ask.id, answer: { kind: "choice", choice }, policy: { scope: "once", target: "storage", when: [], expiresAt: null } });
    const body = (await r.json()) as { ask: Ask; error?: string };
    expect([r.status, body.error, body.ask.resume?.state]).toEqual([200, undefined, "running"]);
    expect((await put(body.ask.resume!.taskId!)).status).toBe(200);
  });
});

describe("permission: a screen allow of the Task's permission request arms it; other answers do not", () => {
  /** The approval card of the Task's permission request, once the Task is waiting on it. */
  const permissionAsk = async (taskId: string) => {
    const id = `approval:${taskId}:perm-1`;
    await until(async () => (await asks()).some((a) => a.id === id));
    return id;
  };

  test("allowing the permission request on the Task's screen", async () => {
    await boot([asking]);
    const t = await bareTask("login");
    await permissionAsk(t.id);
    const r = await screenPost(`/api/tasks/${t.id}/permission`, { id: "perm-1", decision: "allow" });
    expect(r.status).toBe(200);
    expect((await put(t.id)).status).toBe(200);
  });

  test("allowing the approval card on the screen", async () => {
    await boot([asking]);
    const t = await bareTask("login");
    const id = await permissionAsk(t.id);
    const r = await screenPost("/api/asks/answer", { id, answer: { kind: "allow" } });
    expect(r.status).toBe(200);
    expect((await put(t.id)).status).toBe(200);
  });

  test("a bare call's allow (no screen headers) does not arm", async () => {
    await boot([asking]);
    const t = await bareTask("login");
    await permissionAsk(t.id);
    const r = await fetch(`${base}/api/tasks/${t.id}/permission`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "perm-1", decision: "allow" }) });
    expect(r.status).toBe(200);
    const p = await put(t.id);
    expect([p.status, ((await p.json()) as { error?: string }).error]).toEqual([409, "not armed"]);
  });

  test("a screen deny does not arm", async () => {
    await boot([asking]);
    const t = await bareTask("login");
    await permissionAsk(t.id);
    const r = await screenPost(`/api/tasks/${t.id}/permission`, { id: "perm-1", decision: "deny" });
    expect(r.status).toBe(200);
    const p = await put(t.id);
    expect([p.status, ((await p.json()) as { error?: string }).error]).toEqual([409, "not armed"]);
  });

  test("an approval answered by a saved policy (the `by` path, which no route gives an approval) does not arm; the same answer from the screen does", async () => {
    // called directly: a route never passes `by` for an approval, so the Task's stub only has to refuse the reply after the signal check
    const taskId = "tsk_policy";
    const ask = { id: `approval:${taskId}:perm-1`, kind: "approval", task: { id: taskId }, answers: ["allow", "deny"], choices: [] } as unknown as Ask;
    const armedAfter = async (by: unknown, via: "screen" | "api") => {
      const deviceAuths = new DeviceAuths(() => undefined);
      const sc = { deviceAuths, tasks: { respondPermission: () => { throw new Error("stub: no runner"); } }, db: { listStopRecords: () => [] } };
      await answerTask(sc as never, ask.id, ask, { kind: "allow" }, by as never, via);
      return deviceAuths.armed(taskId);
    };
    expect(await armedAfter({ scope: "once" }, "screen")).toBe(false);
    expect(await armedAfter(null, "screen")).toBe(true);
  });
});

describe("from: a reply another Task sends carries the sender's signal", () => {
  test("the receiver can show a code only after a reply of a sender that holds the person's signal", async () => {
    await boot();
    const desk = await bareTask("desk");
    const t = await bareTask("login");
    const done = (id: string) => until(() => core!.db.getTask(id)!.status === "done");
    const relay = async () => {
      await done(t.id);
      return (await fetch(`${base}/api/tasks/${t.id}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "ログインしてください", from: desk.id }) })).status;
    };
    await done(desk.id);
    expect(await relay()).toBe(200);
    expect((await put(t.id)).status).toBe(409);
    expect((await screenPost(`/api/tasks/${desk.id}/send`, { text: "お願いします" })).status).toBe(200);
    expect(await relay()).toBe(200);
    expect((await put(t.id)).status).toBe(200);
  });

  test("armFrom copies the time left: it is not extended, a longer signal of the receiver is not cut short, and no signal gives none", () => {
    const auths = new DeviceAuths(() => undefined);
    auths.arm("desk", 0);
    auths.armFrom("desk", "t", 200_000);
    expect([auths.armed("t", 299_999), auths.armed("t", 300_000)]).toEqual([true, false]);
    auths.arm("longer", 100_000);
    auths.armFrom("desk", "longer", 200_000);
    expect(auths.armed("longer", 399_999)).toBe(true);
    auths.armFrom("desk", "late", 300_000);
    auths.armFrom("nobody", "none", 0);
    expect([auths.armed("late", 300_000), auths.armed("none", 0)]).toEqual([false, false]);
  });
});
