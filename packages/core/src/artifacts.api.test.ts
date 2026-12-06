// test-reads: packages/core/fixtures/ scripts/parallel-guard.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter, StartOptions, Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, useCoreDaemon, waitFor } from "./api-test-harness.ts";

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
