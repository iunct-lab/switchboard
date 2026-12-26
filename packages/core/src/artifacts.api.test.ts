// test-reads: packages/core/fixtures/ scripts/parallel-guard.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter, StartOptions, Task } from "@switchboard/protocol";
import type { Artifact as ArtifactRow } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { viewKey } from "./artifacts.ts";
import { extValue } from "./attachments.ts";
import { Db } from "./db.ts";
import { NO_GH, NO_HISTORY, base, core, fakeAdapter, home, j, startServer, useCoreDaemon, waitFor } from "./api-test-harness.ts";

useCoreDaemon();

describe("artifact fence", () => {
  const send = (url: string, method: string, body?: unknown) => fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const fence = (o: object) => "できました。\n```switchboard-artifact\n" + JSON.stringify(o) + "\n```\n";
  const script = (h: string, reply: string): AgentEvent[] => [
    { t: "session.start", runner: "claude", runnerSessionId: "s-art", cwd: h },
    { t: "message.delta", role: "assistant", text: reply },
    { t: "session.end", status: "ok", summary: "done" },
  ];

  test("the agent's fence registers the file as the Task's artifact, the preamble says how, the same path again replaces the copy", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-fence-"));
    writeFileSync(join(h, "report.html"), "<h1>v1</h1>");
    const starts: StartOptions[] = [];
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script(h, fence({ path: "report.html", title: "週報" })), { starts })], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
    try {
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "fence", prompt: "作って", runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "done");
      expect(starts[0]!.preamble).toContain("```switchboard-artifact");
      const arts = await fetch(`${b}/api/tasks/${t.id}/artifacts`).then(j);
      expect(arts).toHaveLength(1);
      expect(arts[0]).toMatchObject({ title: "週報", kind: "file", entry: "report.html", mime: "text/html" });
      expect((await get(t.id)).events.map((e) => e.ev).filter((e) => e.t === "artifact.saved")).toEqual([{ t: "artifact.saved", id: arts[0].id, title: "週報" }]);
      expect(readFileSync(join(h, "artifacts", t.id, arts[0].id, "report.html"), "utf8")).toBe("<h1>v1</h1>");
      // a follow-up whose reply names the same path: one artifact, its copy the new content
      writeFileSync(join(h, "report.html"), "<h1>v2</h1>");
      await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "もう一度" });
      await waitFor(async () => (await get(t.id)).events.filter((e) => e.ev.t === "artifact.saved").length === 2);
      const again = await fetch(`${b}/api/tasks/${t.id}/artifacts`).then(j);
      expect(again).toHaveLength(1);
      expect(again[0].id).toBe(arts[0].id);
      expect(readFileSync(join(h, "artifacts", t.id, arts[0].id, "report.html"), "utf8")).toBe("<h1>v2</h1>");
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("a fence that ends the reply without a newline is read before what ends the reply: its row before the tool row, the stop before 完了", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-fence-"));
    writeFileSync(join(h, "a.html"), "<h1>a</h1>");
    writeFileSync(join(h, "b.html"), "<h1>b</h1>");
    const stop = { id: "wait-ci", op: "CI を待つ", target: "PR #1", reason: "depends", safety: "read-only", evidence: "CI が走っている", state: "waiting", actions: [{ attempt: 1, what: "待った", ok: null }] };
    const events: AgentEvent[] = [
      { t: "session.start", runner: "claude", runnerSessionId: "s-art", cwd: h },
      { t: "message.delta", role: "assistant", text: "1 つ目。\n```switchboard-artifact\n" + JSON.stringify({ path: "a.html", title: "A" }) + "\n```" },
      { t: "tool.call", id: "c1", name: "Bash", summary: "ls", input: { command: "ls" } },
      { t: "tool.result", id: "c1", ok: true, summary: "" },
      { t: "message.delta", role: "assistant", text: "2 つ目。\n```switchboard-artifact\n" + JSON.stringify({ path: "b.html", title: "B" }) + "\n```\n```switchboard-stop\n" + JSON.stringify(stop) + "\n```" },
      { t: "session.end", status: "ok", summary: "done" },
    ];
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(events)], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
    try {
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "fence", prompt: "作って", runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "done");
      const kinds = (await get(t.id)).events.map((e) => e.ev).filter((e) => e.t !== "status" && e.t !== "usage" && e.t !== "quota").map((e) => (e.t === "artifact.saved" ? `artifact:${e.title}` : e.t === "message.delta" ? `delta:${e.role}` : e.t));
      expect(kinds.slice(kinds.indexOf("session.start"))).toEqual(["session.start", "delta:assistant", "artifact:A", "tool.call", "tool.result", "delta:assistant", "artifact:B", "stop.record", "session.end"]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("a switchboard-stop fence that is not JSON is told as a status row and kept as stopUnread, which the overview shows", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-fence-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script(h, "止まります。\n```switchboard-stop\n{ not json\n```\n"))], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
    const overview = async (id: string) => (await fetch(`${b}/api/tasks/${id}/overview`).then(j)) as { stopUnread: { at: number; why: string } | null };
    try {
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "fence", prompt: "止まって", runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "done");
      const rows = (await get(t.id)).events.map((e) => e.ev).filter((e) => e.t === "status" || e.t === "stop.record");
      expect(rows).toContainEqual({ t: "status", text: "停止の報告を読めませんでした（JSON として読めません）" });
      expect(rows.some((e) => e.t === "stop.record")).toBe(false);
      expect(c.db.stopUnread(t.id)).toMatchObject({ why: "JSON として読めません" });
      expect((await overview(t.id)).stopUnread).toMatchObject({ why: "JSON として読めません" });
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("an artifact fence that is the reply's last line, right before an ask, is registered before the ask row", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-fence-"));
    writeFileSync(join(h, "d.html"), "<h1>d</h1>");
    const events: AgentEvent[] = [
      { t: "session.start", runner: "claude", runnerSessionId: "s-art", cwd: h },
      { t: "message.delta", role: "assistant", text: "書きます。\n```switchboard-artifact\n" + JSON.stringify({ path: "d.html", title: "D" }) + "\n```" },
      { t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", input: { command: "rm x" }, detail: "rm x" },
    ];
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(events)], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
    try {
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "fence", prompt: "作って", runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "waiting");
      const kinds = (await get(t.id)).events.map((e) => e.ev.t).filter((k) => k === "message.delta" || k === "artifact.saved" || k === "permission.ask");
      expect(kinds).toEqual(["message.delta", "artifact.saved", "permission.ask"]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("an artifact fence that is the reply's last line, right before session.end, is registered before 完了", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-fence-"));
    writeFileSync(join(h, "c.html"), "<h1>c</h1>");
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script(h, "できました。\n```switchboard-artifact\n" + JSON.stringify({ path: "c.html", title: "C" }) + "\n```"))], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
    try {
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "fence", prompt: "作って", runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "done");
      const kinds = (await get(t.id)).events.map((e) => e.ev.t).filter((k) => k === "artifact.saved" || k === "session.end");
      expect(kinds).toEqual(["artifact.saved", "session.end"]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("broken JSON and a path outside the scope register nothing and each leave one status line; a quoted example is not read at all", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-fence-"));
    const reply = "```switchboard-artifact\n{not json\n```\n" + "例:\n~~~text\n```switchboard-artifact\n" + JSON.stringify({ path: "quoted.html" }) + "\n```\n~~~\n" + fence({ path: "/etc/hostname", title: "外" });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script(h, reply))], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
    try {
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "fence", prompt: "作って", runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "done");
      expect(await fetch(`${b}/api/tasks/${t.id}/artifacts`).then(j)).toHaveLength(0);
      const refused = (await get(t.id)).events.map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "status" }> => e.t === "status" && e.text.startsWith("成果物を登録できませんでした"));
      expect(refused.map((r) => r.text)).toEqual([expect.stringContaining("フェンスが読めません: JSON として読めません"), expect.stringContaining("outside this task's scope")]);
      expect((await get(t.id)).events.some((e) => e.ev.t === "artifact.saved")).toBe(false);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  describe("a refused registration is told to the Task once, at its next turn", () => {
    const outside = (h: string) => fence({ path: join(h, "..", "outside-scope.html"), title: "外" });
    const quiet = (h: string): AgentEvent[] => script(h, "了解しました。");
    const boot = (h: string, events: AgentEvent[], o: { lingers?: boolean; sends?: string[]; starts?: StartOptions[] }) => startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(events, o)], { port: 0, selfdevChecks: false, gh: NO_GH });
    const count = (text: string | undefined) => (text ?? "").split("[Switchboard: 登録できなかった成果物]").length - 1;
    const run = async (c: Awaited<ReturnType<typeof startServer>>, h: string, prompt = "作って") => {
      const b = `http://127.0.0.1:${c.server.port}`;
      const get = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)) as { task: Task; events: Array<{ ev: AgentEvent }> };
      const t = await send(`${b}/api/tasks`, "POST", { cwd: h, title: "refused", prompt, runner: "claude" }).then(j);
      await waitFor(async () => (await get(t.id)).task.status === "done");
      return { b, t, get };
    };

    test("a live process gets the lines with the next reply, once; the status line stays and the Task is not stopped; a duplicate fence is one line; the echo keeps no section", async () => {
      const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const events = script(h, outside(h) + outside(h));
      const sends: string[] = [];
      const c = await boot(h, events, { lingers: true, sends });
      try {
        const { b, t, get } = await run(c, h);
        expect((await get(t.id)).events.filter((e) => e.ev.t === "status" && e.ev.text.startsWith("成果物を登録できませんでした"))).toHaveLength(2);
        expect(c.db.artifactRefusals(t.id)).toHaveLength(1);
        events.splice(0, events.length, ...quiet(h));
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "続けて" });
        await waitFor(async () => sends.length === 1);
        expect(count(sends[0])).toBe(1);
        expect(sends[0]!.match(/^- /gm)).toHaveLength(1);
        expect(sends[0]).toContain("outside-scope.html: ");
        expect(sends[0]).toContain(`作業フォルダ ${h}`);
        expect(sends[0]).toMatch(/一時フォルダ \S+（\$TMPDIR）/);
        expect(sends[0]!.endsWith("続けて")).toBe(true);
        expect(c.db.artifactRefusals(t.id)).toEqual([]);
        await waitFor(async () => (await get(t.id)).task.status === "done" && (await get(t.id)).events.filter((e) => e.ev.t === "message.delta" && e.ev.role === "user").length === 1);
        const echoed = (await get(t.id)).events.map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "message.delta" }> => e.t === "message.delta" && e.role === "user");
        expect(echoed.map((e) => e.text)).toEqual(["続けて"]);
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "もう一度" });
        await waitFor(async () => sends.length === 2);
        expect(count(sends[1])).toBe(0);
      } finally {
        await c.stop();
        rmSync(h, { recursive: true, force: true });
      }
    });

    test("a reply that restarts the process (--resume) carries the lines in the preamble, once", async () => {
      const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const events = script(h, outside(h));
      const starts: StartOptions[] = [];
      const c = await boot(h, events, { starts });
      try {
        const { b, t, get } = await run(c, h);
        events.splice(0, events.length, ...quiet(h));
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "続けて" });
        await waitFor(async () => starts.length === 2);
        expect(starts[1]!.resumeSessionId).toBeTruthy();
        expect(count(starts[1]!.preamble)).toBe(1);
        expect(c.db.artifactRefusals(t.id)).toEqual([]);
        await waitFor(async () => (await get(t.id)).task.status === "done");
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "もう一度" });
        await waitFor(async () => starts.length === 3);
        expect(count(starts[2]!.preamble)).toBe(0);
      } finally {
        await c.stop();
        rmSync(h, { recursive: true, force: true });
      }
    });

    test("a start the adapter refuses keeps the refusal for the next one", async () => {
      const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const events = script(h, outside(h));
      const starts: StartOptions[] = [];
      const inner = fakeAdapter(events, { starts });
      let refuse = false;
      const adapter: RunnerAdapter = { ...inner, start: (o, emit) => { if (refuse) throw new Error("spawn failed"); return inner.start(o, emit); } };
      const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, gh: NO_GH });
      try {
        const { b, t, get } = await run(c, h);
        events.splice(0, events.length, ...quiet(h));
        refuse = true;
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "続けて" });
        await waitFor(async () => (await get(t.id)).task.status === "error");
        expect(c.db.artifactRefusals(t.id)).toHaveLength(1);
        refuse = false;
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "もう一度" });
        await waitFor(async () => starts.length === 2);
        expect(count(starts[1]!.preamble)).toBe(1);
        expect(c.db.artifactRefusals(t.id)).toEqual([]);
      } finally {
        await c.stop();
        rmSync(h, { recursive: true, force: true });
      }
    });

    test("a slash command goes as written, live or on --resume, and the refusal waits for the next turn", async () => {
      const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const events = script(h, outside(h));
      const starts: StartOptions[] = [];
      const sends: string[] = [];
      const c = await boot(h, events, { starts });
      try {
        const { b, t, get } = await run(c, h);
        events.splice(0, events.length, ...quiet(h));
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "/compact" });
        await waitFor(async () => starts.length === 2);
        expect(starts[1]!.prompt).toBe("/compact");
        expect(starts[1]!.preamble).toBeUndefined();
        expect(c.db.artifactRefusals(t.id)).toHaveLength(1);
        await waitFor(async () => (await get(t.id)).task.status === "done");
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "続けて" });
        await waitFor(async () => starts.length === 3);
        expect(count(starts[2]!.preamble)).toBe(1);
      } finally {
        await c.stop();
        rmSync(h, { recursive: true, force: true });
      }
      const h2 = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const events2 = script(h2, outside(h2));
      const c2 = await boot(h2, events2, { lingers: true, sends });
      try {
        const { b, t } = await run(c2, h2);
        events2.splice(0, events2.length, ...quiet(h2));
        await send(`${b}/api/tasks/${t.id}/send`, "POST", { text: "/compact" });
        await waitFor(async () => sends.length === 1);
        expect(sends[0]).toBe("/compact");
        expect(c2.db.artifactRefusals(t.id)).toHaveLength(1);
      } finally {
        await c2.stop();
        rmSync(h2, { recursive: true, force: true });
      }
    });

    test("clearing drops only the refusals that were told; one refused meanwhile stays", async () => {
      const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const c = await boot(h, quiet(h), {});
      try {
        const { t } = await run(c, h);
        const a = { path: "/x/a.html", why: "範囲の外" };
        const later = { path: "/x/b.html", why: "範囲の外" };
        c.db.addArtifactRefusal(t.id, a);
        const told = c.db.artifactRefusals(t.id);
        c.db.addArtifactRefusal(t.id, later);
        c.db.clearArtifactRefusals(t.id, told);
        expect(c.db.artifactRefusals(t.id)).toEqual([later]);
        c.db.clearArtifactRefusals(t.id, [later]);
        expect(c.db.artifactRefusals(t.id)).toEqual([]);
      } finally {
        await c.stop();
        rmSync(h, { recursive: true, force: true });
      }
    });

    test("a forked Task's first start does not carry the parent's refusals", async () => {
      const h = mkdtempSync(join(tmpdir(), "switchboard-artifact-refusal-"));
      const events: AgentEvent[] = [...script(h, outside(h)).slice(0, 2), { t: "session.end", status: "ok", turn: "uuid-1" }];
      const starts: StartOptions[] = [];
      const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(events, { starts, forks: { min: "2.0.0" }, detect: () => ({ version: "2.1.5" }), hasSession: () => true })], { port: 0, selfdevChecks: false, gh: NO_GH });
      try {
        const { b, t, get } = await run(c, h);
        expect(c.db.artifactRefusals(t.id)).toHaveLength(1);
        const seq = c.db.listEvents(t.id).find((e) => e.ev.t === "session.end")!.seq;
        const child = (await send(`${b}/api/tasks/${t.id}/fork`, "POST", { seq }).then(j)) as Task;
        events.splice(0, events.length, ...quiet(h));
        await send(`${b}/api/tasks/${child.id}/send`, "POST", { text: "分岐から" });
        await waitFor(async () => starts.length === 2 && (await get(child.id)).task.status === "done");
        expect(starts[1]!.fork).toBeTruthy();
        expect(count(starts[1]!.preamble)).toBe(0);
        expect(c.db.artifactRefusals(t.id)).toHaveLength(1);
      } finally {
        await c.stop();
        rmSync(h, { recursive: true, force: true });
      }
    });
  });
});

const work = (name: string) => {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A Task row for the artifact tests (no runner is started for it). */
const mk = (id: string, cwd: string, workspaceId: string | null = null): Task => {
  const at = Date.now();
  return { id, workspaceId, title: id, stage: null, runner: "claude", cwd, scope: [cwd], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};

describe("pinned reports", () => {
  const send = (method: string, path: string) => fetch(`${base}${path}`, { method });
  const addTo = (task: string, source: string) => fetch(`${base}/api/tasks/${task}/artifacts`, { method: "POST", body: JSON.stringify({ source }) }).then(j) as Promise<ArtifactRow>;
  /** The pinned list, narrowed to the Tasks this file made (the daemon is shared by the file's tests). */
  const pinnedOf = async (task: string, q = "") => ((await j(await fetch(`${base}/api/reports/pinned${q}`))) as ArtifactRow[]).filter((r) => r.taskId === task);

  test("pin and unpin: a pinned HTML report is listed in the order it was pinned and leaves on unpin; a pin keeps its first time", async () => {
    const cwd = work("pin-a");
    core.db.insertTask(mk("tsk_pin_a", cwd));
    writeFileSync(join(cwd, "a.html"), "<p>a</p>");
    writeFileSync(join(cwd, "b.html"), "<p>b</p>");
    const a = await addTo("tsk_pin_a", join(cwd, "a.html"));
    const b = await addTo("tsk_pin_a", join(cwd, "b.html"));
    expect(a.pinnedAt).toBeNull();
    const pa = await j(await send("POST", `/api/artifacts/${a.id}/pin`));
    const firstAt = pa.pinnedAt as number;
    expect(pa.id).toBe(a.id);
    expect(typeof firstAt).toBe("number");
    await Bun.sleep(5);
    await send("POST", `/api/artifacts/${b.id}/pin`);
    expect((await pinnedOf("tsk_pin_a")).map((r) => r.id)).toEqual([a.id, b.id]);
    // pinned again: the first time stays
    expect((await j(await send("POST", `/api/artifacts/${a.id}/pin`))).pinnedAt).toBe(firstAt);
    expect((await send("DELETE", `/api/artifacts/${a.id}/pin`)).status).toBe(200);
    expect((await pinnedOf("tsk_pin_a")).map((r) => r.id)).toEqual([b.id]);
    expect(core.db.getArtifact(a.id)!.pinnedAt).toBeNull();
  });

  test("only an HTML report can be pinned: a text file, a URL are 400; a removed or unknown one is 404", async () => {
    const cwd = work("pin-bad");
    core.db.insertTask(mk("tsk_pin_bad", cwd));
    writeFileSync(join(cwd, "n.txt"), "plain");
    writeFileSync(join(cwd, "h.html"), "<p>h</p>");
    const txt = await addTo("tsk_pin_bad", join(cwd, "n.txt"));
    const url = await addTo("tsk_pin_bad", "https://example.com/report");
    const html = await addTo("tsk_pin_bad", join(cwd, "h.html"));
    expect((await send("POST", `/api/artifacts/${txt.id}/pin`)).status).toBe(400);
    expect((await send("POST", `/api/artifacts/${url.id}/pin`)).status).toBe(400);
    expect((await send("POST", `/api/artifacts/${html.id}/pin`)).status).toBe(200);
    expect((await send("DELETE", `/api/artifacts/${html.id}`)).status).toBe(200);
    expect((await send("POST", `/api/artifacts/${html.id}/pin`)).status).toBe(404);
    expect((await send("POST", "/api/artifacts/art_nope/pin")).status).toBe(404);
    expect((await send("DELETE", "/api/artifacts/art_nope/pin")).status).toBe(404);
  });

  test("a pinned report stays through a re-registration of its path, a removal and its undo, 100 more reports, and a database opened anew", async () => {
    const cwd = work("pin-keep");
    core.db.insertTask(mk("tsk_pin_keep", cwd));
    writeFileSync(join(cwd, "k.html"), "<h1>v1</h1>");
    const a = await addTo("tsk_pin_keep", join(cwd, "k.html"));
    await send("POST", `/api/artifacts/${a.id}/pin`);
    const pinnedAt = core.db.getArtifact(a.id)!.pinnedAt;
    // the same path registered again: the same id, the new content, still pinned
    writeFileSync(join(cwd, "k.html"), "<h1>v2</h1>");
    const again = await addTo("tsk_pin_keep", join(cwd, "k.html"));
    expect(again.id).toBe(a.id);
    expect(again.pinnedAt).toBe(pinnedAt);
    expect(readFileSync(join(home, "artifacts", "tsk_pin_keep", a.id, "k.html"), "utf8")).toBe("<h1>v2</h1>");
    // removed and undone: still pinned
    await send("DELETE", `/api/artifacts/${a.id}`);
    expect(await pinnedOf("tsk_pin_keep")).toEqual([]);
    expect((await send("POST", `/api/artifacts/${a.id}/restore`)).status).toBe(200);
    expect((await pinnedOf("tsk_pin_keep")).map((r) => r.id)).toEqual([a.id]);
    // 100 more reports after it: it is still in the band
    for (let i = 0; i < 100; i++) core.db.insertArtifact({ id: `art_pin_many_${i}`, taskId: "tsk_pin_keep", title: `m${i}`, kind: "file", source: `/x/m${i}.html`, entry: `m${i}.html`, mime: "text/html", size: 1, removedAt: null, createdAt: 1, updatedAt: 10_000 + i, appDays: 0, appRequestTaskId: null, pinnedAt: null });
    expect((await pinnedOf("tsk_pin_keep")).map((r) => r.id)).toEqual([a.id]);
    // the database opened anew reads it too
    const db = new Db(join(home, "switchboard.db"));
    try {
      expect(db.listPinnedReports().filter((r) => r.taskId === "tsk_pin_keep").map((r) => r.id)).toEqual([a.id]);
    } finally {
      db.close();
    }
  });

  test("the pinned list is every workspace's pins: the band does not follow the header's Workspace", async () => {
    const c1 = work("pin-ws1");
    const c2 = work("pin-ws2");
    core.db.insertTask(mk("tsk_pin_w1", c1, "ws_pin_1"));
    core.db.insertTask(mk("tsk_pin_w2", c2, "ws_pin_2"));
    writeFileSync(join(c1, "w.html"), "<p>1</p>");
    writeFileSync(join(c2, "w.html"), "<p>2</p>");
    const x = await addTo("tsk_pin_w1", join(c1, "w.html"));
    const y = await addTo("tsk_pin_w2", join(c2, "w.html"));
    await send("POST", `/api/artifacts/${x.id}/pin`);
    await send("POST", `/api/artifacts/${y.id}/pin`);
    const t = Date.now();
    core.db.setArtifactPinned(x.id, t);
    core.db.setArtifactPinned(y.id, t);
    const ids = async (q: string) => ((await j(await fetch(`${base}/api/reports/pinned${q}`))) as ArtifactRow[]).filter((r) => r.taskId === "tsk_pin_w1" || r.taskId === "tsk_pin_w2").map((r) => r.id);
    // Both pins get the same pinned_at, so the list orders them by id, which is random: compare sorted.
    expect((await ids("")).sort()).toEqual([x.id, y.id].sort());
  });

  test("the reports list and the list of every artifact keep one workspace when asked, and a row pinned under a scope is in the band whatever the scope", async () => {
    const c1 = work("list-ws1");
    const c2 = work("list-ws2");
    core.db.insertTask(mk("tsk_list_w1", c1, "ws_list_1"));
    core.db.insertTask(mk("tsk_list_w2", c2, "ws_list_2"));
    writeFileSync(join(c1, "w.html"), "<p>1</p>");
    writeFileSync(join(c2, "w.html"), "<p>2</p>");
    const x = await addTo("tsk_list_w1", join(c1, "w.html"));
    const y = await addTo("tsk_list_w2", join(c2, "w.html"));
    const mine = (rows: ArtifactRow[]) => rows.filter((r) => r.taskId === "tsk_list_w1" || r.taskId === "tsk_list_w2").map((r) => r.id).sort();
    for (const path of ["/api/reports", "/api/artifacts"]) {
      const ids = async (q: string) => mine((await j(await fetch(`${base}${path}?limit=100${q}`))) as ArtifactRow[]);
      expect(await ids("&workspaceId=ws_list_1")).toEqual([x.id]);
      expect(await ids("&workspaceId=ws_list_2")).toEqual([y.id]);
      expect(await ids("")).toEqual([x.id, y.id].sort());
    }
    // every row the scoped list shows can be pinned, and the band (which reads every workspace) then takes it
    for (const r of (await j(await fetch(`${base}/api/reports?limit=100&workspaceId=ws_list_1`))) as ArtifactRow[]) await send("POST", `/api/artifacts/${r.id}/pin`);
    expect(mine((await j(await fetch(`${base}/api/reports/pinned`))) as ArtifactRow[])).toEqual([x.id]);
  });
});


describe("a folder report as one zip", () => {
  const post = (path: string, body?: unknown) => fetch(`${base}${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
  const zipPath = (key: string) => `/artifacts/${key}/?download=zip`;
  /** The entries of a zip body, extracted to a fresh directory (the names are UTF-8). */
  function entriesOf(bytes: Uint8Array): string[] {
    const dir = mkdtempSync(join(tmpdir(), "switchboard-zip-entries."));
    try {
      const zip = join(dir, "r.zip");
      writeFileSync(zip, bytes);
      const ex = join(dir, "x");
      const r = Bun.spawnSync(["unzip", "-q", zip, "-d", ex], { env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
      return Array.from(new Bun.Glob("**/*").scanSync({ cwd: ex, onlyFiles: true })).sort();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("zip: the folder's copy downloads as one zip of its files, as an attachment named by the title; a symlink in the copy is not in it", async () => {
    const cwd = work("zip-a");
    core.db.insertTask(mk("tsk_zip_a", cwd));
    mkdirSync(join(cwd, "rep", "sub"), { recursive: true });
    writeFileSync(join(cwd, "rep", "index.html"), "<h1>週報</h1>");
    writeFileSync(join(cwd, "rep", "sub", "データ.txt"), "日本語の中身".repeat(50));
    writeFileSync(join(cwd, "rep", "empty.txt"), "");
    const a: ArtifactRow = await j(await post("/api/tasks/tsk_zip_a/artifacts", { source: join(cwd, "rep"), title: "週報/一月\\会議" }));
    expect(a.kind).toBe("dir");
    // a link inside the copy to a file outside it: the zip must not carry what it points at
    const outside = join(cwd, "secret.txt");
    writeFileSync(outside, "outside the report");
    symlinkSync(outside, join(home, "artifacts", "tsk_zip_a", a.id, "leak.txt"));
    const { url } = (await j(await post(`/api/artifacts/${a.id}/view`))) as { url: string };
    const res = await fetch(`${base}${zipPath(url.split("/")[2]!)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toStartWith("attachment; ");
    expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''" + extValue("週報_一月_会議.zip"));
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(entriesOf(bytes)).toEqual(["empty.txt", "index.html", "sub/データ.txt"]);
  });

  test("zip: a file report, a forged key, an expired key and a removed report answer as they do without the query", async () => {
    const cwd = work("zip-b");
    core.db.insertTask(mk("tsk_zip_b", cwd));
    writeFileSync(join(cwd, "one.html"), "<p>one</p>");
    const f: ArtifactRow = await j(await post("/api/tasks/tsk_zip_b/artifacts", { source: join(cwd, "one.html") }));
    const { url } = (await j(await post(`/api/artifacts/${f.id}/view`))) as { url: string };
    const key = url.split("/")[2]!;
    const file = await fetch(`${base}${url}?download=zip`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).not.toBe("application/zip");
    expect(file.headers.get("content-disposition")).toBe("inline");
    expect(await file.text()).toBe("<p>one</p>");

    const dir = await j(await post("/api/tasks/tsk_zip_b/artifacts", { source: cwd, title: "dir-b" })) as ArtifactRow;
    expect(dir.kind).toBe("dir");
    const forged = await fetch(`${base}${zipPath(key.slice(0, -1) + (key.endsWith("a") ? "b" : "a"))}`);
    expect(forged.status).toBe(403);
    const expired = viewKey(dir.id, Date.now() - 1000);
    expect((await fetch(`${base}${zipPath(expired)}`)).status).toBe(410);

    const { url: dirUrl } = (await j(await post(`/api/artifacts/${dir.id}/view`))) as { url: string };
    expect((await fetch(`${base}${dirUrl}?download=zip`)).status).toBe(200);
    expect((await fetch(`${base}/api/artifacts/${dir.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await fetch(`${base}${dirUrl}?download=zip`)).status).toBe(404);
  });
});
