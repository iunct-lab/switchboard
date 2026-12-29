// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SkillSampleInfo, WorkspaceSkill } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, j, startServer } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { chosenSkills } from "./workspace-skills.ts";

const md = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} の説明\n---\n\n${body}\n`;

let dir: string;
let home: string;
let meta: string;
let core: Awaited<ReturnType<typeof startServer>>;
let base: string;

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const boot = async () => {
  core = await startServer({ ...loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), repoRoot: meta }, [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
  base = `http://127.0.0.1:${core.server.port}`;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-test-skills-"));
  home = join(dir, "home");
  meta = join(dir, "meta");
  write(join(meta, "ops-kit/skills/task-to-pr/SKILL.md"), md("task-to-pr", "確定"));
  write(join(meta, "ops-kit/skill-samples/slides/SKILL.md"), md("slides", "サンプル 1"));
  write(join(meta, "ops-kit/skill-samples/slides/template.html"), "<p>1</p>");
  await boot();
});

afterAll(async () => {
  await core.stop();
  rmSync(dir, { recursive: true, force: true });
});

const list = (ws: string) => fetch(`${base}/api/skills/${ws}`).then(j) as Promise<WorkspaceSkill[]>;
const put = (ws: string, name: string, body: unknown) => fetch(`${base}/api/skills/${ws}/${name}`, { method: "PUT", body: JSON.stringify(body) });
const addWorkspace = async (name: string) => {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  return ((await fetch(`${base}/api/workspaces`, { method: "POST", body: JSON.stringify({ backlog: "github", path, name }) }).then(j)) as { id: string }).id;
};
const written = (ws: string, name: string, path = "SKILL.md") => join(home, "workspace-skills", ws, name, path);

describe("/api/skills", () => {
  test("lists the samples with their description and files", async () => {
    const samples = (await fetch(`${base}/api/skills/samples`).then(j)) as SkillSampleInfo[];
    expect(samples).toEqual([{ name: "slides", description: "slides の説明", files: { "SKILL.md": md("slides", "サンプル 1"), "template.html": "<p>1</p>" } }]);
  });

  test("as the sample, changed and own: saved, followed, kept over a restart, restored from the database, gone with the workspace", async () => {
    const ws = await addWorkspace("app");
    const changed = { "SKILL.md": md("my-slides", "変えた"), "template.html": "<p>mine</p>" };
    const own = { "SKILL.md": md("own", "自分の") };
    expect((await put(ws, "slides", { sample: "slides", files: null })).status).toBe(200);
    expect(await put(ws, "my-slides", { sample: "slides", files: changed }).then(j)).toEqual({ name: "my-slides", sample: "slides", follows: false, missing: false, files: changed });
    expect((await put(ws, "own", { sample: null, files: own })).status).toBe(200);
    expect(await list(ws)).toEqual([
      { name: "my-slides", sample: "slides", follows: false, missing: false, files: changed },
      { name: "own", sample: null, follows: false, missing: false, files: own },
      { name: "slides", sample: "slides", follows: true, missing: false, files: { "SKILL.md": md("slides", "サンプル 1"), "template.html": "<p>1</p>" } },
    ]);
    // only the ones with their own text are written; the followed one is read from the sample
    expect(readFileSync(written(ws, "my-slides", "template.html"), "utf8")).toBe("<p>mine</p>");
    expect(existsSync(written(ws, "slides"))).toBe(false);
    expect(chosenSkills(core.db, home, meta, ws)).toEqual([
      { name: "my-slides", dir: join(home, "workspace-skills", ws, "my-slides") },
      { name: "own", dir: join(home, "workspace-skills", ws, "own") },
      { name: "slides", dir: join(meta, "ops-kit/skill-samples/slides") },
    ]);

    writeFileSync(join(meta, "ops-kit/skill-samples/slides/template.html"), "<p>2</p>");
    const before = await list(ws);
    expect(before.map((s) => s.files["template.html"])).toEqual(["<p>mine</p>", undefined, "<p>2</p>"]);

    await core.stop();
    rmSync(join(home, "workspace-skills"), { recursive: true });
    await boot();
    expect(await list(ws)).toEqual(before);
    expect(readFileSync(written(ws, "my-slides", "template.html"), "utf8")).toBe("<p>mine</p>");
    expect(readFileSync(written(ws, "own"), "utf8")).toBe(own["SKILL.md"]);

    // replacing drops the files the new text no longer has
    expect((await put(ws, "my-slides", { sample: "slides", files: { "SKILL.md": md("my-slides", "直した") } })).status).toBe(200);
    expect(existsSync(written(ws, "my-slides", "template.html"))).toBe(false);

    expect((await fetch(`${base}/api/skills/${ws}/own`, { method: "DELETE" })).status).toBe(200);
    expect(existsSync(written(ws, "own"))).toBe(false);
    expect((await fetch(`${base}/api/skills/${ws}/own`, { method: "DELETE" })).status).toBe(404);

    const other = await addWorkspace("other");
    expect(await list(other)).toEqual([]);
    expect((await fetch(`${base}/api/workspaces/${ws}`, { method: "DELETE", body: "{}" })).status).toBe(200);
    expect(core.db.listWorkspaceSkills()).toEqual([]);
    expect(existsSync(join(home, "workspace-skills", ws))).toBe(false);
  });

  test("a sample gone from Git: a followed one is listed as missing, and saving its own text keeps it", async () => {
    const ws = await addWorkspace("gone");
    write(join(meta, "ops-kit/skill-samples/old/SKILL.md"), md("old", "古い"));
    expect((await put(ws, "old", { sample: "old", files: null })).status).toBe(200);
    rmSync(join(meta, "ops-kit/skill-samples/old"), { recursive: true });
    expect(await list(ws)).toEqual([{ name: "old", sample: "old", follows: true, missing: true, files: {} }]);
    expect((await put(ws, "old", { sample: "old", files: null })).status).toBe(400);
    expect(await put(ws, "old", { sample: "old", files: { "SKILL.md": md("old", "自分で") } }).then(j)).toMatchObject({ follows: false, missing: true });
  });

  test("an unusable body is refused with its reason and nothing is saved", async () => {
    const ws = await addWorkspace("refused");
    const refusal = async (name: string, body: unknown) => {
      const r = await put(ws, name, body);
      expect(r.status).toBe(400);
      return ((await r.json()) as { error: string }).error;
    };
    expect(await refusal("task-to-pr", { sample: null, files: { "SKILL.md": md("task-to-pr", "x") } })).toContain("同じ名前");
    // a sample under another name cannot be followed: its SKILL.md names the sample
    expect(await refusal("renamed", { sample: "slides", files: null })).toContain("name を renamed に");
    expect(await refusal("x", { sample: null, files: null })).toContain("サンプルが Git にありません");
    expect(await refusal("x", { sample: "../x", files: { "SKILL.md": md("x", "x") } })).toContain("サンプルの名前が不正");
    await refusal("x", { sample: null, files: {}, extra: 1 });
    expect(await list(ws)).toEqual([]);
    expect((await put("ws_none", "x", { sample: null, files: { "SKILL.md": md("x", "x") } })).status).toBe(404);
    expect((await fetch(`${base}/api/skills/ws_none`)).status).toBe(404);
  });
});
