import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import type { HostToolDeps } from "./host-tools.ts";
import { NO_HISTORY, SCRIPT, fakeAdapter, j, startServer } from "./api-test-harness.ts";

/** A daemon under a fake sb-rescue whose status says `rebuild`, on a host where only uv answers (0.13.9). */
async function underRescue(rebuild: boolean, fn: (release: () => Promise<{ hostTools: Array<{ name: string; state: string; installed: string | null; pinned: string | null }> | null; hostToolsPending: boolean; lastRebuild: number | null }>, asked: string[]) => Promise<void>) {
  const rescue = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ current: "c".repeat(40), previous: null, state: "running", busy: null, lastError: null, history: [], rebuild, lastRebuild: rebuild ? 1795000000000 : null }) });
  const h = mkdtempSync(join(tmpdir(), "switchboard-test-host-tools-"));
  const asked: string[] = [];
  const deps: HostToolDeps = { home: h, list: () => [], read: () => null, run: async (argv) => (asked.push(argv[0]!), argv[0] === "uv" ? { code: 0, out: "uv 0.13.9" } : null) };
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY, SWITCHBOARD_RESCUE_URL: `http://127.0.0.1:${rescue.port}` }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, hostTools: { deps, devtoolsSh: "UV_VERSION=0.13.10\nSAM_VERSION=1.174.0\n" } });
  try {
    await fn(() => fetch(`http://127.0.0.1:${c.server.port}/api/daemon/release`).then(j), asked);
  } finally {
    await c.stop();
    await rescue.stop(true);
    rmSync(h, { recursive: true, force: true });
  }
}

test("GET /api/daemon/release names the host's tools that differ from the pins, read once per daemon, and the last rebuild", async () => {
  await underRescue(true, async (release, asked) => {
    let r = await release();
    // the first read starts the comparison and does not wait for it: it says so, and a reader asks again
    expect(r).toMatchObject({ hostTools: null, hostToolsPending: true });
    for (const t0 = Date.now(); r.hostTools === null && Date.now() - t0 < 5000; r = await release()) await Bun.sleep(10);
    expect(r.hostTools!.filter((t) => t.state === "differs")).toEqual([expect.objectContaining({ name: "UV_VERSION", installed: "0.13.9", pinned: "0.13.10" })]);
    // sam did not answer and the other pins are not in the text: none of them reads as the same
    expect(r.hostTools!.filter((t) => t.state === "same")).toEqual([]);
    expect(r.hostTools!.find((t) => t.name === "SAM_VERSION")).toMatchObject({ state: "unreadable", installed: null, pinned: "1.174.0" });
    expect(r.hostToolsPending).toBe(false);
    expect(r.lastRebuild).toBe(1795000000000);
    const n = asked.length;
    await release();
    expect(asked.length).toBe(n);
  });
});

test("without 作り直す the tools are not asked and nothing is returned", async () => {
  await underRescue(false, async (release, asked) => {
    expect(await release()).toMatchObject({ managed: true, hostTools: null, hostToolsPending: false, lastRebuild: null });
    await Bun.sleep(50);
    expect((await release()).hostTools).toBeNull();
    expect(asked).toEqual([]);
  });
});
