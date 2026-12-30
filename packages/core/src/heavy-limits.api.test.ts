// test-reads: none
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HeavyLimits, OpsResources } from "@switchboard/protocol";
import { heavyConfig, heavyConfigPath } from "../../../ops-kit/src/heavy.ts";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, j, startServer, useCoreDaemon } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";

useCoreDaemon();

const DEFAULTS = { max: 1, minFreeMb: 1536 };

/** A real daemon whose home directory (where `heavy.json` is) is a temporary one. */
async function withDaemon(fn: (d: { home: string; path: string; write: (text: string) => void; get: () => Promise<Response>; patch: (body: unknown) => Promise<Response>; base: string }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "switchboard-heavy-limits-"));
  const homeSpy = spyOn(os, "homedir").mockReturnValue(home);
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: join(home, "sb"), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
  const base = `http://127.0.0.1:${c.server.port}`;
  const path = heavyConfigPath(home);
  try {
    await fn({
      home,
      path,
      base,
      write: (text) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      },
      get: () => fetch(`${base}/api/ops/heavy`),
      patch: (body) => fetch(`${base}/api/ops/heavy`, { method: "PATCH", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  } finally {
    await c.stop();
    homeSpy.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
}

const FILE = { max: 3, floors: { typecheck: 768 }, taskMinFreeMb: 250, other: 1 };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("heavy limits: a saved value is the one `ops-kit heavy` and the resources screen read, and the rest of the file stays", async () => {
  await withDaemon(async ({ home, path, base, write, get, patch }) => {
    write(JSON.stringify(FILE));
    expect(HeavyLimits.parse(await get().then(j))).toEqual({ max: 3, minFreeMb: 1536, defaults: DEFAULTS });

    const res = await patch({ max: 2 });
    expect(res.status).toBe(200);
    expect(HeavyLimits.parse(await res.json())).toEqual({ max: 2, minFreeMb: 1536, defaults: DEFAULTS });
    expect(read(path)).toEqual({ ...FILE, max: 2 });
    expect(heavyConfig(home).max).toBe(2);
    expect(OpsResources.parse(await fetch(`${base}/api/ops/resources`).then(j)).slots.max).toBe(2);

    expect((await patch({ minFreeMb: 0 })).status).toBe(200);
    expect(read(path)).toEqual({ ...FILE, max: 2, minFreeMb: 0 });
    expect(heavyConfig(home).minFreeMb).toBe(0);
    expect(readdirSync(dirname(path))).toEqual(["heavy.json"]); // no draft left beside it
  });
});

test("heavy limits: a wrong value or an unknown key is a 400 and the file is not touched", async () => {
  await withDaemon(async ({ path, write, patch }) => {
    const text = JSON.stringify(FILE);
    write(text);
    for (const bad of [{ max: 0 }, { max: 1.5 }, { max: "2" }, { minFreeMb: -1 }, { max: 2, floors: {} }, { taskMinFreeMb: 1 }, "not json"]) {
      const res = await patch(bad);
      expect([bad, res.status]).toEqual([bad, 400]);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });
});

test("heavy limits: null removes the key, and the default comes back", async () => {
  await withDaemon(async ({ path, write, patch }) => {
    write(JSON.stringify({ ...FILE, minFreeMb: 100 }));
    const res = await patch({ max: null, minFreeMb: null });
    expect(HeavyLimits.parse(await res.json())).toEqual({ ...DEFAULTS, defaults: DEFAULTS });
    expect(read(path)).toEqual({ floors: FILE.floors, taskMinFreeMb: 250, other: 1 });
  });
});

test("heavy limits: a file that does not read is a 500 naming it, and is not written over", async () => {
  await withDaemon(async ({ path, write, get, patch }) => {
    for (const text of ["{ max: 2", "[2]"]) {
      write(text);
      for (const res of [await get(), await patch({ max: 2 })]) {
        expect(res.status).toBe(500);
        expect(((await res.json()) as { error: string }).error).toContain(path);
      }
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    rmSync(path);
    mkdirSync(path); // there, but it cannot be opened
    for (const res of [await get(), await patch({ max: 2 })]) {
      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: string }).error).toContain(path);
    }
  });
});

test("heavy limits: with no file the defaults show, and a save makes it with its folder", async () => {
  await withDaemon(async ({ home, path, get, patch }) => {
    expect(HeavyLimits.parse(await get().then(j))).toEqual({ ...DEFAULTS, defaults: DEFAULTS });
    expect(existsSync(dirname(path))).toBe(false);
    expect((await patch({ max: 2 })).status).toBe(200);
    expect(read(path)).toEqual({ max: 2 });
    expect(heavyConfig(home)).toEqual({ max: 2, minFreeMb: 1536 });
  });
});
