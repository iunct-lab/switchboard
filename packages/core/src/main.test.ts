// test-reads: packages/core/src/main.ts
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db, needsMigration } from "./db.ts";

// `bun main.ts` listening off loopback (the cloud host): /api/health tells an unauthorized caller only whether a
// token is needed, so the startup banner must ask with the token. It crashed on `health.runners` on the first deploy.
test("main.ts starts off loopback and prints its runners (it reads its own health with the token)", async () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-main-"));
  const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
    env: { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_HOST: "0.0.0.0", SWITCHBOARD_PORT: "0", SWITCHBOARD_CANDIDATE: "1", SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "none"), SWITCHBOARD_SUPERVISED: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    let out = "";
    const reader = p.stdout.getReader();
    const deadline = Date.now() + 20_000;
    // one read in flight at a time: a read left behind by the 500 ms tick still gets its chunk, so no output is lost
    let pending = reader.read();
    while (!/runner codex/.test(out) && Date.now() < deadline) {
      const r = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
      if (!r) continue;
      if (r.done) break;
      out += new TextDecoder().decode(r.value);
      pending = reader.read();
    }
    expect(out).toContain("switchboard core  http://0.0.0.0:");
    expect(out).toMatch(/runner (claude|codex)/);
    expect(p.exitCode).toBeNull(); // still running
  } finally {
    p.kill();
    await p.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

// the runners lead their own process groups, so stopping the daemon takes what a runner left behind with it.
test("SIGTERM takes the runners' children with the daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-main-"));
  const bin = join(home, "bin");
  const dir = join(home, "pids");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bin);
  mkdirSync(dir);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi\nif [ "$1" = "auth" ]; then exit 0; fi\necho $$ > "${dir}/self.pid"\nsleep 300 &\necho $! > "${dir}/child.pid"\ncat > /dev/null\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pidOf = (f: string) => {
    try {
      return Number(readFileSync(join(dir, f), "utf8").trim()) || 0;
    } catch {
      return 0;
    }
  };
  const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SWITCHBOARD_HOST: "127.0.0.1", SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_CANDIDATE: "1", SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "none"), SWITCHBOARD_SUPERVISED: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    let out = "";
    const reader = p.stdout.getReader();
    const deadline = Date.now() + 20_000;
    let pending = reader.read();
    while (!/runner codex/.test(out) && Date.now() < deadline) {
      const r = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
      if (!r) continue;
      if (r.done) break;
      out += new TextDecoder().decode(r.value);
      pending = reader.read();
    }
    const port = /switchboard core  http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
    expect(port).toBeDefined();
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: home, title: "pg", prompt: "hi", runner: "claude" }) });
    expect(res.status).toBeLessThan(300);
    const t0 = Date.now();
    while ((!pidOf("child.pid") || !pidOf("self.pid")) && Date.now() - t0 < 10_000) await Bun.sleep(50);
    const self = pidOf("self.pid");
    const child = pidOf("child.pid");
    expect(self).toBeGreaterThan(0);
    expect(alive(child)).toBe(true);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
    const t1 = Date.now();
    while ((alive(self) || alive(child)) && Date.now() - t1 < 5000) await Bun.sleep(20);
    expect(alive(self)).toBe(false);
    expect(alive(child)).toBe(false);
  } finally {
    p.kill();
    await p.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 40_000);

type HealthRunner = { id: string; label?: string; available: boolean; note?: string };
async function bootAndRead(extraEnv: Record<string, string>, seed?: (home: string) => void, check?: (home: string) => void): Promise<{ out: string; runners: string[]; info: HealthRunner[] }> {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-main-"));
  seed?.(home);
  const env: Record<string, string | undefined> = { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_HOST: "127.0.0.1", SWITCHBOARD_PORT: "0", SWITCHBOARD_CANDIDATE: "1", SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "none"), SWITCHBOARD_SUPERVISED: "" };
  const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], { env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  try {
    let out = "";
    const reader = p.stdout.getReader();
    const deadline = Date.now() + 20_000;
    let pending = reader.read();
    let seenCodexAt = 0;
    // the banner lists the runners in order (claude, codex, then the saved servers) in one synchronous burst; a short grace lets a later line follow the codex one
    while ((!seenCodexAt || Date.now() - seenCodexAt < 300) && Date.now() < deadline) {
      const r = await Promise.race([pending, Bun.sleep(300).then(() => null)]);
      if (!r) continue;
      if (r.done) break;
      out += new TextDecoder().decode(r.value);
      pending = reader.read();
      if (!seenCodexAt && /runner codex/.test(out)) seenCodexAt = Date.now();
    }
    const port = /switchboard core  http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
    expect(port).toBeDefined();
    const health = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { runners: HealthRunner[] };
    check?.(home);
    return { out, runners: health.runners.map((r) => r.id), info: health.runners };
  } finally {
    p.kill();
    await p.exited;
    rmSync(home, { recursive: true, force: true });
  }
}

// A promotion candidate runs on a throwaway copy in a tmpfs home: the migration runs, the copy before it is not taken.
// The same boot lists the built-in runners only: nothing is registered without a saved entry.
test("main.ts lists claude and codex only with nothing saved, and as a candidate migrates an older database without taking the snapshot before it", async () => {
  const dbPath = (home: string) => join(home, "switchboard.db");
  const { out, runners } = await bootAndRead({}, (home) => {
    new Db(dbPath(home)).close();
    const raw = new Database(dbPath(home));
    raw.exec("ALTER TABLE tasks DROP COLUMN background");
    raw.close();
    expect(needsMigration(dbPath(home))).toBe(true); // the precondition: this DB needs a migration (else the test proves nothing)
  }, (home) => {
    expect(existsSync(join(home, "snapshots"))).toBe(false);
    expect(needsMigration(dbPath(home))).toBe(false);
  });
  expect(out).toMatch(/runner claude/);
  expect(runners.every((r) => r === "claude" || r === "codex")).toBe(true);
}, 40_000);

// A daemon started inside a running daemon's Task or job, on that daemon's database, stops before the snapshot and the
// first open: an unmerged branch's migration would otherwise move the live schema.
test("main.ts under a running daemon's mark leaves that daemon's database unmigrated and takes no snapshot", async () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-main-"));
  const dbPath = join(home, "switchboard.db");
  try {
    new Db(dbPath).close();
    const raw = new Database(dbPath);
    raw.exec("ALTER TABLE tasks DROP COLUMN background");
    raw.close();
    expect(needsMigration(dbPath)).toBe(true);
    const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
      env: { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_DAEMON_HOME: home, SWITCHBOARD_HOST: "127.0.0.1", SWITCHBOARD_PORT: "0", SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "none") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await p.exited;
    expect(code).not.toBe(0);
    expect(await new Response(p.stderr).text()).toContain("running daemon");
    expect(needsMigration(dbPath)).toBe(true);
    expect(existsSync(join(home, "snapshots"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

// the ADK servers saved in Settings are read at start and run as `custom:<name>` with their label; a server that does
// not answer is listed as unavailable with the reason.
test("a saved ADK entry of any name, with its app and artifact prefix to skip, is listed as custom:<name>", async () => {
  const adk = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/list-apps" ? Response.json(["x_app", "sample_agent"]) : new Response("no", { status: 404 })) });
  try {
    const base = `http://127.0.0.1:${adk.port}`;
    const { info } = await bootAndRead({}, (home) => {
      const db = new Db(join(home, "switchboard.db"));
      db.setCustomRunners([
        { port: "adk", name: "x", label: "Agent X", url: base, app: "x_app" },
        { port: "adk", name: "gone", label: "Gone", url: "http://127.0.0.1:1", app: "y" },
        { port: "agui", name: "ag", label: "AG agent", url: `${base}/agui`, sendWorkspaceMcp: false },
        { port: "adk", name: "plain", label: "Plain agent", url: base, app: "sample_agent", artifactSkipPrefix: "tool_output_" },
      ]);
      db.close();
    });
    const by = (id: string) => info.find((r) => r.id === id);
    expect(by("custom:x")).toMatchObject({ label: "Agent X", available: true });
    expect(by("custom:ag")).toMatchObject({ label: "AG agent", available: true }); // AG-UI: any HTTP answer is reachable
    expect(by("custom:gone")).toMatchObject({ label: "Gone", available: false });
    expect(by("custom:gone")?.note).toContain("not reachable");
    expect(by("custom:plain")).toMatchObject({ label: "Plain agent", available: true });
    expect(by("plain")).toBeUndefined(); // no runner of the bare name
  } finally {
    await adk.stop(true);
  }
}, 40_000);

// The daily archive must not move the schema: only the daemon's start does, and it takes the snapshot before it first.
test("events-archive leaves a database that needs a migration as it is and prepares nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-archive-"));
  try {
    const dbPath = join(home, "switchboard.db");
    new Db(dbPath).close();
    const raw = new Database(dbPath);
    raw.exec("ALTER TABLE tasks DROP COLUMN background");
    raw.close();
    expect(needsMigration(dbPath)).toBe(true); // the precondition: this DB needs a migration (else the test proves nothing)
    const dir = join(home, "archive");
    const run = async (...args: string[]) => {
      const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts"), "events-archive", ...args], {
        env: { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_SUPERVISED: "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return { out, code };
    };
    const prepared = await run("prepare", dir, "--encrypt", "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq");
    expect(prepared.code).toBe(0);
    expect(prepared.out).toContain("still needs a migration");
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toEqual([]);
    expect(needsMigration(dbPath)).toBe(true);
    expect(existsSync(join(home, "snapshots"))).toBe(false);
    const committed = await run("commit", dir);
    expect(committed.code).toBe(0);
    expect(needsMigration(dbPath)).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 40_000);

// The daily archive reads the days from the saved setting: with 14 saved, a task that ended 20 days ago moves.
test.skipIf(!Bun.which("age"))("events-archive prepare moves by the days saved in the settings", async () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-archive-days-"));
  try {
    const key = join(home, "age-key.txt");
    expect(Bun.spawnSync(["age-keygen", "-o", key]).exitCode).toBe(0);
    const recipient = Bun.spawnSync(["age-keygen", "-y", key]).stdout.toString().trim();
    const ended = Date.now() - 20 * 86_400_000;
    const db = new Db(join(home, "switchboard.db"));
    db.insertTask({ id: "twenty", workspaceId: null, title: "twenty", runner: "claude", cwd: "/w", scope: ["/w"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: ended, createdAt: ended, updatedAt: ended });
    db.appendEventAt("twenty", { t: "message.delta", role: "assistant", text: "x".repeat(2_000), messageId: "a1" }, ended);
    db.setSetting("settings", { eventsArchiveDays: 14 });
    db.close();
    const dir = join(home, "archive");
    const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts"), "events-archive", "prepare", dir, "--encrypt", recipient], {
      env: { ...process.env, SWITCHBOARD_HOME: home, SWITCHBOARD_SUPERVISED: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(out).toContain("older than 14 days");
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).map((e: { taskId: string }) => e.taskId)).toEqual(["twenty"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 40_000);

// main.ts is the one entry that hands the daemon the real `gh`: with a recording `gh` first on PATH, GET /api/github/status reaches it.
// (A daemon started without `gh` reaches nothing: no-gh-default.api.test.ts.)
test("main.ts passes the real gh: GET /api/github/status runs `gh auth status`", async () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-main-"));
  const bin = join(home, "bin");
  const log = join(home, "gh-calls.log");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, SWITCHBOARD_HOME: home, SWITCHBOARD_HOST: "127.0.0.1", SWITCHBOARD_PORT: "0", SWITCHBOARD_CANDIDATE: "1", SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "none"), SWITCHBOARD_SUPERVISED: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    let out = "";
    const reader = p.stdout.getReader();
    const deadline = Date.now() + 20_000;
    while (!/switchboard core  http:\/\/127\.0\.0\.1:\d+/.test(out) && Date.now() < deadline) {
      const r = await reader.read();
      if (r.done) break;
      out += new TextDecoder().decode(r.value);
    }
    const port = /switchboard core  http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
    expect(port).toBeDefined();
    expect((await fetch(`http://127.0.0.1:${port}/api/github/status`)).status).toBe(200);
    const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
    expect(calls.some((l) => l.startsWith("auth status"))).toBe(true);
  } finally {
    p.kill();
    await p.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 40_000);
