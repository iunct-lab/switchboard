// test-reads: packages/core/fixtures/ scripts/parallel-guard.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { cleanModel } from "./model-id.ts";
import { choiceFor, choicePatches } from "@switchboard/protocol";
import { NO_HISTORY, SCRIPT, fakeAdapter, j, startServer, useCoreDaemon } from "./api-test-harness.ts";

useCoreDaemon();

/** The forms an id comes in, each as it is typed (with blanks around it) and as it must be saved. */
const IDS = ["claude-sonnet-5-5", "anthropic.claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5", "jp.anthropic.claude-sonnet-5-5", "gpt-6-luna", "jp.openai.gpt-6-luna"];
const FORMS = IDS.flatMap((id) => [{ typed: id, saved: id }, { typed: `  ${id}\t`, saved: id }]);

describe("model save", () => {
  test("cleanModel trims and does not look at the form of the id", () => {
    expect(cleanModel("  jp.openai.gpt-6-luna \n")).toBe("jp.openai.gpt-6-luna");
    expect(cleanModel("   ")).toBe("");
    expect(cleanModel("not a model")).toBe("not a model");
  });

  test("every place that takes a model saves the same id for the same input, whatever its form", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-model-save-"));
    const claude = fakeAdapter(SCRIPT, { models: ["claude-sonnet-5-5"], efforts: ["low"] });
    const codex = fakeAdapter(SCRIPT, { id: "codex", models: ["gpt-6-luna"] });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude, codex], { port: 0 });
    const b = `http://127.0.0.1:${c.server.port}`;
    const send = (method: string, path: string, body: unknown) => fetch(`${b}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const settings = async () => await fetch(`${b}/api/settings`).then(j);
    const meta = ((await fetch(`${b}/api/workspaces`).then(j)) as Array<{ id: string; kind: string }>).find((w) => w.kind === "meta")!;
    try {
      for (const { typed, saved } of FORMS) {
        const ok = async (r: Promise<Response>) => expect((await r).status).toBeLessThan(300);
        // the settings: every field that holds a model
        const ids = ["default:claude", "review:claude", "subagent:claude", "routing", "judge", "titles", "overview", "autoStart", "completeTask", "kind:fix", "judgeFallback", "manual"] as const;
        await ok(send("PATCH", "/api/settings", choicePatches(Object.fromEntries(ids.map((id) => [id, id === "kind:fix" ? { runner: "claude", model: typed } : { model: typed }])))));
        const s = await settings();
        expect(ids.map((id) => choiceFor(s, id).model)).toEqual(ids.map(() => saved));
        // a Task's creation, and a change of its model
        const t = await send("POST", "/api/tasks", { cwd: h, title: "t", prompt: "p", runner: "claude", model: typed }).then(j);
        expect(t.model).toBe(saved);
        expect(await send("POST", `/api/tasks/${t.id}/model`, { model: typed }).then(j)).toMatchObject({ model: saved });
        // a schedule's save, new and changed
        const sch = await send("POST", "/api/schedules", { title: "s", cron: "0 0 * * *", workspaceId: meta.id, runner: "claude", prompt: "p", model: typed, enabled: false }).then(j);
        expect(sch.model).toBe(saved);
        expect((await send("PATCH", `/api/schedules/${sch.id}`, { model: typed }).then(j)).model).toBe(saved);
      }
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  }, 60000);
});
