// test-reads: packages/core/fixtures/ scripts/parallel-guard.ts
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerDetection, StartOptions, Task } from "@switchboard/protocol";
import { choiceFor, choicePatch, choicePatches, Settings, TaskSummary } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { claudeBedrockModel } from "@switchboard/adapter-claude";
import { codexBedrockModel } from "@switchboard/adapter-codex";
import { NO_GH, NO_HISTORY, SCRIPT, choiceSettings, fakeAdapter, j, startServer, useCoreDaemon, waitFor } from "./api-test-harness.ts";

useCoreDaemon();

describe("core daemon", () => {
  test("runner choice: a settings row saved before the runner defaults starts a Task by itself on the runner, model and effort it had", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-runner-choice-saved-"));
    const claudeStarts: StartOptions[] = [];
    const ok: AgentEvent[] = [{ t: "message.delta", role: "assistant", text: "直しました" }, { t: "session.end", status: "ok", summary: "直しました" }];
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(ok, { starts: claudeStarts, models: ["claude-opus-5-5", "claude-sonnet-5-5"], efforts: ["low", "high"] }), fakeAdapter(ok, { id: "codex", models: ["gpt-6-luna"], efforts: ["low", "high"] })], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    try {
      // a row with only the auto-start choices saved: a common choice and a kind of its own
      c.db.setSetting("settings", choiceSettings({ autoStart: { runner: "codex", model: "gpt-6-luna", effort: "" }, "kind:request": { runner: "claude", model: "claude-opus-5-5", effort: "high" }, completeTask: { model: "claude-sonnet-5-5" } }, { autoStart: { ...Settings.parse({}).autoStart, fallbackAt: 1 } }));
      const t = await fetch(`${b}/api/feedback`, { method: "POST", body: JSON.stringify({ text: "要望" }) }).then(j);
      await waitFor(async () => claudeStarts.some((s) => s.persistSession !== false));
      expect(t.runner).toBe("claude");
      expect(claudeStarts.find((s) => s.persistSession !== false)).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
    } finally {
      await c.stop();
    }
  });

  test("runner choice: a settings row saved in the old fields is moved when the daemon opens it, and every job starts on the runner, model and effort it had", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-runner-choice-moved-"));
    const pre = new Db(join(h, "switchboard.db"));
    // the row as it was saved before the choices had one table: every job's runner / model / effort in its own old field
    pre.setSetting("settings", {
      autoStart: { runner: "codex", model: "", effort: "", completeTaskModel: "", byKind: { fix: { runner: "claude", model: "claude-opus-5-5", effort: "high" } } },
      judge: { enabled: true, runner: "codex", model: "m-judge", effort: "low" },
      titles: { auto: true, runner: "claude", model: "claude-title", effort: "high" },
      judgeAndChoice: { judgeFallbackRunner: "claude", judgeFallbackModel: "claude-haiku-4-5", judgeFallbackEffort: "" },
      defaultModel: { codex: "m-def", claude: "claude-sonnet-5-5" },
      defaultEffort: { codex: "low" },
      reviewModel: { codex: "m-review" },
    });
    pre.close();
    const claudeStarts: StartOptions[] = [];
    const codexStarts: StartOptions[] = [];
    const ok: AgentEvent[] = [{ t: "message.delta", role: "assistant", text: "直しました" }, { t: "session.end", status: "ok", summary: "直しました" }];
    const asked = (starts: StartOptions[], what: "judge" | "title") => starts.filter((s) => s.persistSession === false && s.prompt.startsWith(what === "title" ? "あなたはエージェントのタスクに短いタイトル" : "あなたはエージェントのタスクが"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(ok, { starts: claudeStarts, models: ["claude-opus-5-5", "claude-sonnet-5-5"], efforts: ["low", "high"] }), fakeAdapter(ok, { id: "codex", starts: codexStarts, models: ["m-def", "m-judge"], efforts: ["low", "high"] })], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    try {
      const s = await fetch(`${b}/api/settings`).then(j);
      // the screen's rows read as they did
      expect(choiceFor(s, "autoStart")).toEqual({ runner: "codex", model: "", effort: "" });
      expect(choiceFor(s, "kind:fix")).toEqual({ runner: "claude", model: "claude-opus-5-5", effort: "high" });
      expect(choiceFor(s, "judge")).toEqual({ runner: "codex", model: "m-judge", effort: "low" });
      expect(choiceFor(s, "default:codex")).toEqual({ runner: "codex", model: "m-def", effort: "low" });
      expect(choiceFor(s, "review:codex")).toEqual({ runner: "codex", model: "m-review", effort: "" });
      // a kind of its own starts on its own runner, model and effort; one without follows the common row, its empty model and effort the runner's default
      await fetch(`${b}/api/feedback`, { method: "POST", body: JSON.stringify({ text: "直して", mode: "fix" }) }).then(j);
      await fetch(`${b}/api/feedback`, { method: "POST", body: JSON.stringify({ text: "登録して", mode: "request" }) }).then(j);
      await waitFor(async () => claudeStarts.some((x) => x.persistSession !== false) && codexStarts.some((x) => x.persistSession !== false));
      expect(claudeStarts.find((x) => x.persistSession !== false)).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
      expect(codexStarts.find((x) => x.persistSession !== false)).toMatchObject({ model: "m-def", effort: "low" });
      // the judge and the title of a finished Task
      claudeStarts.length = 0;
      codexStarts.length = 0;
      await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, runner: "claude", prompt: "README の誤字を直して" }) }).then(j);
      await waitFor(async () => asked(claudeStarts, "title").length > 0 && asked(codexStarts, "judge").length > 0);
      expect(asked(codexStarts, "judge")[0]).toMatchObject({ model: "m-judge", effort: "low" });
      expect(asked(claudeStarts, "title")[0]).toMatchObject({ model: "claude-title", effort: "high" });
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("runner choice: an auto-started Task with an empty model takes the runner's default model; the judge's turn, the title's turn and the fallback get their model and effort, the empty ones from the runner's default", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-runner-choice-"));
    const claudeStarts: StartOptions[] = [];
    const codexStarts: StartOptions[] = [];
    const ok: AgentEvent[] = [{ t: "message.delta", role: "assistant", text: "直しました" }, { t: "session.end", status: "ok", summary: "直しました" }];
    const failing: AgentEvent[] = [{ t: "error", message: "limit" }, { t: "session.end", status: "error" }];
    // the judge and the title are asked through the same adapters as the Tasks: told apart by the prompt, and by persistSession false
    const asked = (starts: StartOptions[], what: "judge" | "title") => starts.filter((s) => s.persistSession === false && s.prompt.startsWith(what === "title" ? "あなたはエージェントのタスクに短いタイトル" : "あなたはエージェントのタスクが"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(ok, { starts: claudeStarts, efforts: ["low", "high"] }), fakeAdapter(failing, { id: "codex", starts: codexStarts, models: ["m-a", "m-b"], efforts: ["low", "high"] })], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      // an auto-started Task (feedback) on codex with no model of its own: the runner's saved default, and a new default moves it
      expect((await patch({ ...choicePatches({ "autoStart": { runner: "codex" }, "default:codex": { model: "m-a" } }) })).status).toBe(200);
      const first = await fetch(`${b}/api/feedback`, { method: "POST", body: JSON.stringify({ text: "要望 1" }) }).then(j);
      await waitFor(async () => codexStarts.some((s) => s.persistSession !== false));
      expect(first.runner).toBe("codex");
      expect(codexStarts.find((s) => s.persistSession !== false)!.model).toBe("m-a");
      expect((await patch(choicePatch("default:codex", { model: "m-b" }))).status).toBe(200);
      codexStarts.length = 0;
      await fetch(`${b}/api/feedback`, { method: "POST", body: JSON.stringify({ text: "要望 2" }) }).then(j);
      await waitFor(async () => codexStarts.some((s) => s.persistSession !== false));
      expect(codexStarts.find((s) => s.persistSession !== false)!.model).toBe("m-b");

      // the judge: its model empty = codex's default; the effort saved is sent; titles: their own model and effort; both fall to the judge's fallback
      expect((await patch({ ...choicePatches({ "judge": { model: "", effort: "low" }, "titles": { model: "t-model", effort: "high" }, "judgeFallback": { effort: "low" } }) })).status).toBe(200);
      expect((await patch(choicePatch("judge", { effort: "nope" }))).status).toBe(400);
      expect((await patch(choicePatch("titles", { effort: "nope" }))).status).toBe(400);
      codexStarts.length = 0;
      const t = await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, runner: "claude", prompt: "README の誤字を直して" }) }).then(j);
      await waitFor(async () => asked(claudeStarts, "title").length > 0);
      await waitFor(async () => asked(claudeStarts, "judge").length > 0);
      expect(asked(codexStarts, "judge")[0]).toMatchObject({ model: "m-b", effort: "low" });
      expect(asked(codexStarts, "title")[0]).toMatchObject({ model: "t-model", effort: "high" });
      expect(asked(claudeStarts, "judge")[0]).toMatchObject({ model: "claude-haiku-4-5", effort: "low" });
      expect(asked(claudeStarts, "title")[0]).toMatchObject({ model: "claude-haiku-4-5", effort: "low" });

      // a runner change goes back to the runner's default; the same runner keeps what was saved
      const changed = await patch({ ...choicePatches({ "judge": { runner: "claude" }, "titles": { runner: "claude" }, "judgeFallback": { runner: "codex" }, "routing": { runner: "codex" } }) }).then(j);
      expect(choiceFor(changed, "judge")).toEqual({ runner: "claude", model: "", effort: "" });
      expect(choiceFor(changed, "titles")).toEqual({ runner: "claude", model: "", effort: "" });
      expect(choiceFor(changed, "judgeFallback")).toEqual({ runner: "codex", model: "", effort: "" });
      expect(choiceFor(await patch(choicePatch("manual", { runner: "codex", model: "m-x", effort: "high" })).then(j), "manual")).toEqual({ runner: "codex", model: "m-x", effort: "high" });
      expect(choiceFor(await patch(choicePatch("manual", { runner: "claude" })).then(j), "manual")).toEqual({ runner: "claude", model: "", effort: "" });
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("既定に戻す of the jobs card is taken on an instance without every runner of the shipped defaults: a default's runner is accepted as it is on a new instance, another missing runner is still 400", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-reset-jobs-"));
    // claude alone is installed; the shipped defaults name other runners for some rows
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT, { efforts: ["low", "high"] })], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const d = (await fetch(`${b}/api/settings`).then(j)).defaults;
      const jobs = ["manual", "judge", "judgeFallback", "routing", "titles"] as const;
      const named = jobs.map((id) => choiceFor(d, id).runner);
      expect(named.some((r) => r !== "claude")).toBe(true); // else this instance proves nothing
      expect((await patch({ ...choicePatches({ "judge": { runner: "claude" }, "titles": { runner: "claude" } }) })).status).toBe(200);
      // what the card's button sends (apps/web/src/settingsDefaults.ts, `jobsCard`): each row removed, so no runner is checked
      const reset = {
        autoStart: null,
        reviewRunner: null,
        ...choicePatches(Object.fromEntries(jobs.map((id) => [id, null]))),
      };
      const r = await patch(reset);
      expect([r.status, r.status === 200 ? "" : await r.text()]).toEqual([200, ""]);
      const now = await fetch(`${b}/api/settings`).then(j);
      expect(jobs.map((id) => choiceFor(now, id).runner)).toEqual(named);
      // a runner that is neither installed nor the default of that row is refused as before
      for (const body of jobs.map((id) => choicePatch(id, { runner: "custom:sample" }))) {
        expect([JSON.stringify(body), (await patch(body)).status]).toEqual([JSON.stringify(body), 400]);
      }
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("bedrock: PATCH saves a region per runner, null goes back, a runner without bedrockModel is 400, the health lists the Bedrock models and the kind", async () => {
    const starts: StartOptions[] = [];
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-"));
    const cwd = mkdtempSync(join(tmpdir(), "switchboard-bedrock-cwd-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    // the Claude account's login is expired: the lapse must never turn into Bedrock by itself
    const claude = fakeAdapter(script, { starts, models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel, detect: () => ({ login: "expired", loginKind: undefined, loginExpiresAt: 1_800_000_000_000 }) });
    const cx = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude, fakeAdapter(script, { id: "custom:sample" })], { port: 0 });
    const b = `http://127.0.0.1:${cx.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const run = (id: string) => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === id));
    const create = () => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, title: "t", prompt: "p", runner: "claude" }) }).then(j);
    try {
      // no saved setting: the runner's own login (expired here), own models
      expect(await run("claude")).toMatchObject({ login: "expired", bedrockAvailable: true });
      expect((await run("claude")).models.map((x: { value: string }) => x.value)).toEqual(["claude-haiku-5-5"]);
      expect((await run("claude")).loginKind).toBeUndefined();
      expect((await fetch(`${b}/api/settings`).then(j)).bedrock).toEqual({});
      // only the region is kept; a bad region and a runner without Bedrock models are refused and save nothing
      expect((await patch({ bedrock: { claude: { region: "nowhere" } } })).status).toBe(400);
      expect((await patch({ bedrock: { "custom:sample": { region: "us-east-1" } } })).status).toBe(400);
      expect((await fetch(`${b}/api/settings`).then(j)).bedrock).toEqual({});
      const saved = await patch({ bedrock: { claude: { region: "ap-northeast-1", accessKey: "x" } } }).then(j);
      expect(saved.bedrock).toEqual({ claude: { region: "ap-northeast-1" } });
      expect(await run("claude")).toMatchObject({ login: "ok", loginKind: "bedrock" });
      expect((await run("claude")).loginExpiresAt).toBeUndefined(); // the Claude account's expiry does not apply on Bedrock
      expect((await run("claude")).models.map((x: { value: string }) => x.value)).toEqual(["global.anthropic.claude-haiku-5-5"]);
      expect((await run("custom:sample")).bedrockAvailable).toBe(false);
      await create();
      await Bun.sleep(50);
      expect(starts[0]?.bedrock).toEqual({ region: "ap-northeast-1" });
      // null goes back; a Bedrock turn did not vouch for the Claude account, so the lapse stays
      expect((await patch({ bedrock: { claude: null } })).status).toBe(200);
      expect(await run("claude")).toMatchObject({ login: "expired" });
      expect((await run("claude")).models.map((x: { value: string }) => x.value)).toEqual(["claude-haiku-5-5"]);
      // the lapsed login is not worked around: the next start carries no Bedrock
      await create();
      await Bun.sleep(50);
      expect(starts[1]?.bedrock).toBeUndefined();
    } finally {
      await cx.stop();
      rmSync(h, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("bedrock from the CLI: health says so and the ledger bills bedrock", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-cli-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    // the CLI's own settings put it on Bedrock: nothing is saved here
    const claude = fakeAdapter(script, { models: ["claude-haiku-5-5"], detect: () => ({ login: "ok", loginKind: "bedrock", bedrockFrom: "cli" }) });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const run = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "claude"));
    try {
      expect(await run()).toMatchObject({ login: "ok", loginKind: "bedrock", bedrockFrom: "cli" });
      expect((await fetch(`${b}/api/settings`).then(j)).bedrock).toEqual({});
      const t = await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: "t", prompt: "p", runner: "claude", model: "claude-haiku-5-5" }) }).then(j);
      await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "done");
      const rows = await fetch(`${b}/api/ledger/tasks?billing=bedrock`).then(j);
      expect(rows.map((r: { taskId: string }) => r.taskId)).toEqual([t.id]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("codex on bedrock from config.toml without a ChatGPT login", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-cli-nologin-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    // what the codex detection answers when config.toml is on Bedrock and `codex login status` says "Not logged in": the login is not asked
    const codex = fakeAdapter(script, { id: "codex", models: ["gpt-6-luna"], detect: () => ({ login: "ok", loginKind: "bedrock", bedrockFrom: "cli" }) });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [codex], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const run = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "codex"));
    try {
      const info = await run();
      expect(info).toMatchObject({ login: "ok", loginKind: "bedrock", bedrockFrom: "cli" });
      expect(info.login).not.toBe("expired");
      const t = await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: "t", prompt: "p", runner: "codex", model: "gpt-6-luna" }) }).then(j);
      await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "done");
      const rows = await fetch(`${b}/api/ledger/tasks?billing=bedrock`).then(j);
      expect(rows.map((r: { taskId: string }) => r.taskId)).toEqual([t.id]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("bedrock on the row and in the ledger agree", async () => {
    const authError: AgentEvent[] = [{ t: "session.start", runner: "codex", runnerSessionId: "sess-auth", cwd: "/tmp" }, { t: "error", message: "Not logged in" }, { t: "session.end", status: "error", summary: "Not logged in" }];
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    try {
      for (const login of ["ok", "expired"] as const) {
        for (const from of ["cli", undefined] as const) {
          for (const flagged of [false, true]) {
            const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-agree-"));
            const events: AgentEvent[] = [...authError];
            let state: Partial<RunnerDetection> = { login: "ok" };
            const codex = fakeAdapter(events, { id: "codex", models: ["gpt-6-luna"], detect: () => state });
            const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [codex], { port: 0, gh: NO_GH });
            const b = `http://127.0.0.1:${c.server.port}`;
            const health = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "codex"));
            const start = (title: string) => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title, prompt: "p", runner: "codex", model: "gpt-6-luna" }) }).then(j);
            const settled = async (id: string) => waitFor(async () => ["done", "error"].includes((await fetch(`${b}/api/tasks/${id}`).then(j)).task.status));
            try {
              // a turn that ended on the auth error marks the runner expired, then the detection changes under it
              if (flagged) { await settled((await start("auth")).id); expect((await health()).login).toBe("expired"); }
              state = from === "cli" ? { login, loginKind: "bedrock", bedrockFrom: "cli" } : { login };
              offset += 61_000; await health(); // over the minute this answer starts the check behind it; the next carries it
              const row = await health();
              // the Task stops on a question, so the Bedrock set is read while it works (bedrockRunning counts its members)
              events.splice(0, events.length, ...SCRIPT.filter((e) => e.t !== "tool.call" && e.t !== "tool.result"));
              const t = await start("agree");
              await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "waiting");
              const inSet = (await health()).bedrockRunning === 1;
              await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "perm1", decision: "allow" }) });
              await settled(t.id);
              const billed = (await fetch(`${b}/api/ledger/tasks?billing=bedrock`).then(j)).map((r: { taskId: string }) => r.taskId).includes(t.id);
              const label = `login ${login}, bedrockFrom ${from}, flagged ${flagged}`;
              expect({ label, inSet: row.bedrockFrom === "cli", billed: row.bedrockFrom === "cli" }).toEqual({ label, inSet, billed });
              // the detection's Bedrock is read as Bedrock, and as logged in, whatever marks the runner's own login
              if (from === "cli") expect(row).toMatchObject({ bedrockFrom: "cli", login: "ok" });
              if (from === undefined) expect(row.bedrockFrom).toBeUndefined();
            } finally {
              await c.stop();
              rmSync(h, { recursive: true, force: true });
            }
          }
        }
      }
    } finally {
      clock.mockRestore();
    }
  });

  test("codex on bedrock from config.toml stays on Bedrock when a ChatGPT turn marks the login expired", async () => {
    const begin = (id: string): AgentEvent => ({ t: "session.start", runner: "codex", runnerSessionId: id, cwd: "/tmp" });
    // a Task started on the ChatGPT login that ends on its auth error only after the config became Bedrock
    const events: AgentEvent[] = [begin("sess-old"), { t: "permission.ask", id: "p1", kind: "write", tool: "Write", input: {}, detail: "x" }, { t: "error", message: "Not logged in" }, { t: "session.end", status: "error", summary: "Not logged in" }];
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-cli-marked-"));
    let state: Partial<RunnerDetection> = { login: "ok" };
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(events, { id: "codex", models: ["gpt-6-luna"], detect: () => state })], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const post = (path: string, body: unknown) => fetch(`${b}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(j);
    const health = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "codex"));
    const detail = (id: string) => fetch(`${b}/api/tasks/${id}`).then(j);
    const start = (title: string) => post("/api/tasks", { cwd: h, title, prompt: "p", runner: "codex", model: "gpt-6-luna" });
    const settled = (id: string) => waitFor(async () => ["done", "error"].includes((await detail(id)).task.status));
    try {
      const old = await start("old");
      await waitFor(async () => (await detail(old.id)).task.status === "waiting");
      state = { login: "ok", loginKind: "bedrock", bedrockFrom: "cli" };
      offset += 61_000; await health(); await health();
      await post(`/api/tasks/${old.id}/permission`, { id: "p1", decision: "allow" });
      await settled(old.id);
      // the mark is about the ChatGPT login: the row still says Bedrock from the CLI's settings, logged in
      expect(await health()).toMatchObject({ login: "ok", bedrockFrom: "cli" });
      // a new Task is billed on Bedrock, and its AWS auth failure does not tell the person to log in to ChatGPT
      events.splice(0, events.length, begin("sess-aws"), { t: "usage", source: "reported", model: "gpt-6-luna", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 }, { t: "error", message: "unauthorized" }, { t: "session.end", status: "error", summary: "unauthorized" });
      const t = await start("aws");
      await settled(t.id);
      expect((await fetch(`${b}/api/ledger/tasks?billing=bedrock`).then(j)).map((r: { taskId: string }) => r.taskId)).toContain(t.id);
      expect(JSON.stringify(await detail(t.id))).not.toContain("のログインが切れています");
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
      clock.mockRestore();
    }
  });

  test("bedrockRunning counts live tasks started on Bedrock", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-running-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const claude = fakeAdapter(script, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel, gate, detect: () => ({ login: "ok", loginKind: "claude.ai" }) });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const run = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "claude"));
    try {
      expect((await run()).bedrockRunning).toBeUndefined();
      expect((await patch({ bedrock: { claude: { region: "ap-northeast-1" } } })).status).toBe(200);
      const t = await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: "t", prompt: "p", runner: "claude" }) }).then(j);
      await waitFor(async () => (await run()).bedrockRunning === 1);
      // the setting goes back: the Task still runs on Bedrock, and the count says so
      expect((await patch({ bedrock: { claude: null } })).status).toBe(200);
      expect(await run()).toMatchObject({ loginKind: "claude.ai", bedrockRunning: 1 });
      expect((await run()).bedrockFrom).toBeUndefined();
      release();
      await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "done");
      expect((await run()).bedrockRunning).toBeUndefined();
    } finally {
      release();
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("bedrock models follow the saved list", async () => {
    const starts: StartOptions[] = [];
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-list-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const claude = fakeAdapter(script, { starts, models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel, detect: () => ({ login: "ok", loginKind: "claude.ai" }) });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const run = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "claude"));
    const values = (l: { value: string }[]) => l.map((m) => m.value);
    try {
      // not on Bedrock: `models` is the list, and there is no separate one to edit
      expect(values((await run()).models)).toEqual(["claude-haiku-5-5"]);
      expect((await run()).listModels).toBeUndefined();
      expect((await patch({ bedrock: { claude: { region: "ap-northeast-1" } } })).status).toBe(200);
      expect(values((await run()).models)).toEqual(["global.anthropic.claude-haiku-5-5"]);
      expect(values((await run()).listModels)).toEqual(["claude-haiku-5-5"]);
      // a model saved in the list shows by its Bedrock id, and the list to edit keeps the original id
      expect((await patch({ models: { claude: [{ value: "claude-haiku-5-5", label: "haiku" }, { value: "claude-fable-5-2", label: "fable" }] } })).status).toBe(200);
      expect(values((await run()).models)).toEqual(["global.anthropic.claude-haiku-5-5", "global.anthropic.claude-fable-5-2"]);
      expect(values((await run()).listModels)).toEqual(["claude-haiku-5-5", "claude-fable-5-2"]);
      // one added later shows too
      expect((await patch({ models: { claude: [{ value: "claude-haiku-5-5", label: "haiku" }, { value: "claude-fable-5-2", label: "fable" }, { value: "claude-opus-5-5", label: "opus" }] } })).status).toBe(200);
      expect(values((await run()).models)).toContain("global.anthropic.claude-opus-5-5");
      const t = await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: "t", prompt: "p", runner: "claude", model: "global.anthropic.claude-fable-5-2" }) }).then(j);
      await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "done");
      expect(starts[0]).toMatchObject({ model: "global.anthropic.claude-fable-5-2", bedrock: { region: "ap-northeast-1" } });
      // back: the saved list as it is
      expect((await patch({ bedrock: { claude: null } })).status).toBe(200);
      expect(values((await run()).models)).toEqual(["claude-haiku-5-5", "claude-fable-5-2", "claude-opus-5-5"]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("Bedrock models drop a second option that maps to the same Bedrock id", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-dup-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const claude = fakeAdapter(script, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel, detect: () => ({ login: "ok", loginKind: "claude.ai" }) });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const run = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "claude"));
    const values = (l: { value: string }[]) => l.map((m) => m.value);
    try {
      expect((await patch({ models: { claude: [{ value: "claude-haiku-4-5", label: "haiku" }, { value: "global.anthropic.claude-haiku-4-5-20251001-v1:0", label: "haiku bedrock" }] } })).status).toBe(200);
      expect((await patch({ bedrock: { claude: { region: "ap-northeast-1" } } })).status).toBe(200);
      const r = await run();
      expect(values(r.models)).toEqual(["global.anthropic.claude-haiku-4-5-20251001-v1:0"]);
      expect(values(r.listModels)).toEqual(["claude-haiku-4-5", "global.anthropic.claude-haiku-4-5-20251001-v1:0"]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("on Bedrock 実装's Task model is saved by the id as chosen, a Bedrock form too", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-taskmodel-"));
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const claude = fakeAdapter(script, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel, detect: () => ({ login: "ok", loginKind: "claude.ai" }) });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await patch({ bedrock: { claude: { region: "ap-northeast-1" } } })).status).toBe(200);
      expect((await patch(choicePatch("completeTask", { model: "claude-haiku-5-5" }))).status).toBe(200);
      const saved = async () => choiceFor(await fetch(`${b}/api/settings`).then(j), "completeTask").model;
      expect(await saved()).toBe("claude-haiku-5-5");
      // a Bedrock form is saved as it is, as every model field does
      expect((await patch(choicePatch("completeTask", { model: "global.anthropic.claude-haiku-5-5" }))).status).toBe(200);
      expect(await saved()).toBe("global.anthropic.claude-haiku-5-5");
      // off Bedrock the same choice stays
      expect((await patch({ bedrock: { claude: null } })).status).toBe(200);
      expect(await saved()).toBe("global.anthropic.claude-haiku-5-5");
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("runner default model: PATCH saves a model / effort per runner (undetected, no-model runner, empty, bad effort are 400), a Task made without them gets them, given ones win, none saved stays empty", async () => {
    const starts: StartOptions[] = [];
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-runner-default-model-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script, { id: "codex", starts, models: ["fake-big", "fake-small"], efforts: ["low", "high"] }), fakeAdapter(script, { id: "custom:sample" })], { port: 0 });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const post = (body: unknown) => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(j);
    try {
      // (d) nothing saved: as before
      const none = await post({ cwd: h, title: "n", prompt: "p", runner: "codex" });
      expect(none.model).toBeNull();
      expect(none.effort).toBeNull();
      expect(starts[0]?.model).toBeUndefined();
      expect(starts[0]?.effort).toBeUndefined();
      expect((await patch(choicePatch("default:gone", { model: "x" }))).status).toBe(400);
      expect((await patch(choicePatch("default:custom:sample", { model: "x" }))).status).toBe(400);
      // an empty model is the runner's own: it saves nothing, and the row stays as it was
      expect((await patch(choicePatch("default:codex", { model: "" }))).status).toBe(200);
      expect(choiceFor(await fetch(`${b}/api/settings`).then(j), "default:codex")).toEqual({ runner: "codex", model: "", effort: "" });
      expect((await patch(choicePatch("default:codex", { effort: "nope" }))).status).toBe(400);
      // (a) saved and shown in settings and in the runner list
      expect((await patch(choicePatch("default:codex", { model: "fake-big", effort: "high" }))).status).toBe(200);
      const s = await fetch(`${b}/api/settings`).then(j);
      expect(choiceFor(s, "default:codex")).toEqual({ runner: "codex", model: "fake-big", effort: "high" });
      expect(s.runners.find((r: { id: string }) => r.id === "codex")).toMatchObject({ defaultModel: "fake-big", defaultEffort: "high" });
      // (b) a Task created without them gets them
      const t = await post({ cwd: h, title: "t", prompt: "p", runner: "codex" });
      expect(t).toMatchObject({ model: "fake-big", effort: "high" });
      expect(starts[1]).toMatchObject({ model: "fake-big", effort: "high" });
      // (c) the given ones win
      const g = await post({ cwd: h, title: "g", prompt: "p", runner: "codex", model: "fake-small", effort: "low" });
      expect(g).toMatchObject({ model: "fake-small", effort: "low" });
      expect(starts[2]).toMatchObject({ model: "fake-small", effort: "low" });
      // null removes
      expect((await patch(choicePatch("default:codex", null))).status).toBe(200);
      expect(choiceFor(await fetch(`${b}/api/settings`).then(j), "default:codex")).toEqual({ runner: "codex", model: "", effort: "" });
      const back = await post({ cwd: h, title: "b", prompt: "p", runner: "codex" });
      expect(back.model).toBeNull();
    } finally {
      await c.stop();
    }
  });

  test("runner default model: a saved effort the CLI no longer offers is dropped (the Task is still made), and the Fable budget follows the saved default model", async () => {
    const starts: StartOptions[] = [];
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-runner-default-stale-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script, { id: "claude", starts, models: ["claude-fable-5-2", "claude-sonnet-5-5"], efforts: ["low", "high"] })], { port: 0 });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const post = (body: unknown) => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(j);
    try {
      // a model of only spaces is empty
      expect((await patch(choicePatch("default:claude", { model: "  " }))).status).toBe(200);
      expect(choiceFor(await fetch(`${b}/api/settings`).then(j), "default:claude")).toEqual({ runner: "claude", model: "", effort: "" });
      expect((await patch({ ...choicePatch("default:claude", { model: "claude-fable-5-2" }), quotaAndResume: { defaultBudgetUsd: 5, fableBudgetUsd: 20 } })).status).toBe(200);
      // an effort saved before the CLI dropped it (written as the stored row, which PATCH would refuse now)
      c.db.setSetting("settings", choiceSettings({ "default:claude": { effort: "max" } }, c.db.getSetting("settings", {}) as Settings));
      const t = await post({ cwd: h, title: "t", prompt: "p", runner: "claude" });
      expect(t).toMatchObject({ model: "claude-fable-5-2", effort: null, budgetUsd: 20 });
      expect(starts[0]?.effort).toBeUndefined();
      // a given non-Fable model takes the plain default budget
      const g = await post({ cwd: h, title: "g", prompt: "p", runner: "claude", model: "claude-sonnet-5-5" });
      expect(g).toMatchObject({ model: "claude-sonnet-5-5", budgetUsd: 5 });
    } finally {
      await c.stop();
    }
  });

  test("subagentModel: PATCH saves a value for claude (other runner / empty or blank is 400, null removes), a local claude Task fixes it at creation and a resume keeps it, codex gets none", async () => {
    const starts: StartOptions[] = [];
    const cxStarts: StartOptions[] = [];
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-subagent-model-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script, { starts }), fakeAdapter(script, { id: "codex", starts: cxStarts })], { port: 0 });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const post = (path: string, body: unknown) => fetch(`${b}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const sub = async (r: Response | Promise<Response> = fetch(`${b}/api/settings`)) => choiceFor(await Promise.resolve(r).then(j), "subagent:claude");
      expect(await sub()).toEqual({ runner: "claude", model: "", effort: "" });
      expect((await patch(choicePatch("subagent:codex", { model: "x" }))).status).toBe(400);
      expect(await sub(patch(choicePatch("subagent:claude", { model: "" })))).toEqual({ runner: "claude", model: "", effort: "" }); // an empty model saves nothing
      expect(await sub()).toEqual({ runner: "claude", model: "", effort: "" });
      expect(await sub(patch(choicePatch("subagent:claude", { model: "x" })))).toEqual({ runner: "claude", model: "x", effort: "" });
      const info = (await fetch(`${b}/api/settings`).then(j)).runners as Array<{ id: string; subagentModel?: string; subagents?: boolean }>;
      expect(info.find((r) => r.id === "claude")).toMatchObject({ subagentModel: "x", subagents: true });
      expect(info.find((r) => r.id === "codex")?.subagents).toBeUndefined();
      const t = await post("/api/tasks", { cwd: h, title: "t", prompt: "p", runner: "claude" }).then(j);
      expect(t.subagentModel).toBe("x");
      expect(starts[0]?.subagentModel).toBe("x");
      await waitFor(async () => c.db.getTask(t.id)?.status === "done");
      // the setting changes later; this Task keeps what it was created with, read back from its row
      expect((await patch(choicePatch("subagent:claude", { model: "y" }))).status).toBe(200);
      await c.tasks.release(t.id);
      await post(`/api/tasks/${t.id}/send`, { text: "again" });
      expect(starts[1]).toMatchObject({ subagentModel: "x", resumeSessionId: "sess-1" });
      expect(await sub(patch(choicePatch("subagent:claude", { model: "  " })))).toEqual({ runner: "claude", model: "", effort: "" }); // blanks are an empty model: it clears the row
      const cx = await post("/api/tasks", { cwd: h, title: "cx", prompt: "p", runner: "codex" }).then(j);
      expect(cx.subagentModel).toBeNull();
      expect(cxStarts[0]?.subagentModel).toBeUndefined();
      expect(await sub(patch(choicePatch("subagent:claude", null)))).toEqual({ runner: "claude", model: "", effort: "" });
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("subagentEffort: PATCH saves a value for claude (bad value / other runner is 400, null removes), a local claude Task fixes it at creation and a resume keeps it, codex gets none", async () => {
    const starts: StartOptions[] = [];
    const cxStarts: StartOptions[] = [];
    const script = SCRIPT.filter((e) => e.t !== "permission.ask" && e.t !== "tool.call" && e.t !== "tool.result");
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-subagent-effort-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script, { starts, efforts: ["low", "medium"] }), fakeAdapter(script, { id: "codex", starts: cxStarts, efforts: ["medium"] })], { port: 0 });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const post = (path: string, body: unknown) => fetch(`${b}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const task = (id: string) => fetch(`${b}/api/tasks/${id}`).then(j);
    const done = (id: string) => waitFor(async () => (await task(id)).task.status === "done");
    try {
      const sub = async (r: Response | Promise<Response> = fetch(`${b}/api/settings`)) => choiceFor(await Promise.resolve(r).then(j), "subagent:claude");
      expect(await sub()).toEqual({ runner: "claude", model: "", effort: "" });
      expect((await patch(choicePatch("subagent:claude", { effort: "nope" }))).status).toBe(400);
      expect((await patch(choicePatch("subagent:gone", { effort: "low" }))).status).toBe(400);
      expect(await sub()).toEqual({ runner: "claude", model: "", effort: "" });
      expect(await sub(patch(choicePatch("subagent:claude", { effort: "medium" })))).toEqual({ runner: "claude", model: "", effort: "medium" });
      expect(await sub()).toEqual({ runner: "claude", model: "", effort: "medium" });
      const t = await post("/api/tasks", { cwd: h, title: "t", prompt: "p", runner: "claude" }).then(j);
      expect(t.subagentEffort).toBe("medium");
      expect(starts[0]?.subagentEffort).toBe("medium");
      await done(t.id);
      // the setting changes later; this Task keeps what it was created with
      expect((await patch(choicePatch("subagent:claude", { effort: "low" }))).status).toBe(200);
      await c.tasks.release(t.id);
      await post(`/api/tasks/${t.id}/send`, { text: "again" });
      expect(starts[1]).toMatchObject({ subagentEffort: "medium", resumeSessionId: "sess-1" });
      // only a Task created after the change gets the new value; codex never does
      const t2 = await post("/api/tasks", { cwd: h, title: "t2", prompt: "p", runner: "claude" }).then(j);
      expect(t2.subagentEffort).toBe("low");
      expect((await patch(choicePatch("subagent:codex", { effort: "medium" }))).status).toBe(400);
      const cx = await post("/api/tasks", { cwd: h, title: "cx", prompt: "p", runner: "codex" }).then(j);
      expect(cx.subagentEffort).toBeNull();
      expect(cxStarts[0]?.subagentEffort).toBeUndefined();
      // a claude shadow of a codex Task takes claude's setting too
      const lowStarts = () => starts.filter((s) => s.subagentEffort === "low").length;
      const before = lowStarts();
      const cx2 = await post("/api/tasks", { cwd: h, title: "cx2", prompt: "p", runner: "codex", shadowRunner: "claude" }).then(j);
      const shadowId = ((await fetch(`${b}/api/tasks`).then(j)) as TaskSummary[]).find((x) => x.shadowOf === cx2.id)!.id;
      const shadow = (await fetch(`${b}/api/tasks/${shadowId}`).then(j)).task as Task;
      expect(shadow).toMatchObject({ runner: "claude", subagentEffort: "low" });
      await waitFor(async () => lowStarts() > before);
      expect((await patch(choicePatch("subagent:codex", null))).status).toBe(200);
      expect(await sub(patch(choicePatch("subagent:claude", null)))).toEqual({ runner: "claude", model: "", effort: "" });
      const t3 = await post("/api/tasks", { cwd: h, title: "t3", prompt: "p", runner: "claude" }).then(j);
      expect(t3.subagentEffort).toBeNull();
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("bedrock: codex with bedrockModel can be switched, lists the Bedrock models, shows no expired login and bills at the API price", async () => {
    const starts: StartOptions[] = [];
    const h = mkdtempSync(join(tmpdir(), "switchboard-bedrock-codex-"));
    // a codex-like runner: tokens only, the model it was started with
    const script: AgentEvent[] = [
      { t: "session.start", runner: "codex", runnerSessionId: "c1", cwd: "/tmp", model: "openai.gpt-6-luna" },
      { t: "usage", source: "reported", model: "openai.gpt-6-luna", inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { t: "session.end", status: "ok" },
    ];
    // the OpenAI login is expired: on Bedrock that must not show
    const codex = fakeAdapter(script, { id: "codex", starts, models: ["gpt-6-luna"], bedrockModel: codexBedrockModel, detect: () => ({ login: "expired" }) });
    const cx = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [codex], { port: 0, gh: NO_GH });
    const b = `http://127.0.0.1:${cx.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const run = () => fetch(`${b}/api/health`).then(j).then((x) => x.runners.find((r: { id: string }) => r.id === "codex"));
    try {
      expect(await run()).toMatchObject({ login: "expired", bedrockAvailable: true });
      expect((await run()).models.map((x: { value: string }) => x.value)).toEqual(["gpt-6-luna"]);
      expect((await patch({ bedrock: { codex: { region: "ap-northeast-1", apiKey: "x" } } }).then(j)).bedrock).toEqual({ codex: { region: "ap-northeast-1" } });
      expect((await fetch(`${b}/api/settings`).then(j)).bedrock).toEqual({ codex: { region: "ap-northeast-1" } });
      expect(await run()).toMatchObject({ login: "ok", loginKind: "bedrock" });
      expect((await run()).models.map((x: { value: string }) => x.value)).toEqual(["openai.gpt-6-luna"]);
      const t = await fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: "t", prompt: "p", runner: "codex", model: "openai.gpt-6-luna" }) }).then(j);
      await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "done");
      expect(starts[0]?.bedrock).toEqual({ region: "ap-northeast-1" });
      // AWS bills Bedrock: actual cost = the API price of GPT-6 Luna ($0.1 / 1M input), not 0, not unpriced
      const rows = await fetch(`${b}/api/ledger/tasks`).then(j);
      expect(rows[0]).toMatchObject({ taskId: t.id, model: "openai.gpt-6-luna", unpriced: false });
      const s = await fetch(`${b}/api/ledger/summary`).then(j);
      expect(s.todayUsd).toBeCloseTo(0.1, 6);
      expect(s.billedTodayUsd).toBeCloseTo(0.1, 6);
      // back to the subscription: its own models and its own (expired) login again
      expect((await patch({ bedrock: { codex: null } })).status).toBe(200);
      expect(await run()).toMatchObject({ login: "expired" });
      expect((await run()).models.map((x: { value: string }) => x.value)).toEqual(["gpt-6-luna"]);
    } finally {
      await cx.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});
