// test-reads: packages/core/src/server.ts packages/core/src/config.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { NO_HISTORY } from "./api-test-harness.ts";

// A daemon started without `gh` must not reach GitHub: the `gh` of PATH is a recorder that logs each call and fails.
// The daemon runs in a child process whose PATH has the recorder first (Bun resolves `gh` from the PATH it started with).
let root = "";
let log = "";
let child: ReturnType<typeof Bun.spawn> | undefined;
let base = "";
let auth: Record<string, string> = {};
let env: Record<string, string | undefined> = {};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "switchboard-test-nogh-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  log = join(root, "gh-calls.log");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const home = join(root, "home");
  mkdirSync(home);
  const boot = join(root, "boot.ts");
  writeFileSync(boot, `import { loadConfig } from ${JSON.stringify(join(import.meta.dir, "config.ts"))};
import { startServer } from ${JSON.stringify(join(import.meta.dir, "server.ts"))};
const core = await startServer(loadConfig(process.env), [], { port: 0, selfdevChecks: false, dryRunRestart: true, backlogAutoImport: true });
console.log("PORT " + core.server.port + " TOKEN " + core.token);
`);
  env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_SUPERVISED: "", ...NO_HISTORY };
  child = Bun.spawn(["bun", boot], {
    env,
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  const deadline = Date.now() + 20_000;
  while (!/PORT \d+ TOKEN \S+\n/.test(out) && Date.now() < deadline) {
    const r = await reader.read();
    if (r.done) break;
    out += new TextDecoder().decode(r.value);
  }
  const m = /PORT (\d+) TOKEN (\S+)/.exec(out)!;
  base = `http://127.0.0.1:${m[1]}`;
  auth = { authorization: `Bearer ${m[2]}` };
}, 30_000);

afterAll(async () => {
  child?.kill();
  await child?.exited;
  rmSync(root, { recursive: true, force: true });
});

const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

test("startServer without opts.gh: import, backlog, ledger and GitHub status never run gh", async () => {
  // the recorder is what a real `gh` would have been: it is first on PATH
  const probe = Bun.spawnSync(["gh", "probe"], { env });
  expect(probe.exitCode).toBe(1);
  expect(calls()).toEqual(["probe"]);
  rmSync(log);

  const repo = join(root, "repo");
  mkdirSync(repo);
  for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  }
  const reg = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { ...auth, origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ backlog: "github", path: repo }) });
  expect(reg.status).toBeLessThan(300);

  for (const path of ["/api/backlog?refresh=1", "/api/backlog", "/api/ledger/summary", "/api/github/status"]) {
    const r = await fetch(`${base}${path}`, { headers: auth });
    expect(r.status).toBe(200);
    await r.text();
  }
  await Bun.sleep(300); // a background import has had its moment
  expect(calls()).toEqual([]);
}, 30_000);
