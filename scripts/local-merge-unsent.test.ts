// test-reads: scripts/local-merge.ts
// The setting `localChanges`: merges made while origin was away stay listed until origin has them, so a later push finds every record.
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerAdapter, Workspace } from "@switchboard/protocol";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer, type CoreServer } from "../packages/core/src/server.ts";
import { unsentOf } from "../packages/core/src/backlog-local.ts";
import { main, pushMain } from "./local-merge.ts";

let core: CoreServer | undefined;
let home: string | undefined;
afterEach(async () => {
  if (core) await core.stop();
  if (home) rmSync(home, { recursive: true, force: true });
  core = home = undefined;
});

const idle: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  start: () => ({ send() {}, respondPermission() {}, async abort() {}, async close() {}, exited: new Promise(() => {}) }),
};

test("origin: 11 judged merges made while origin was away are all sent by --push once it is back", async () => {
  home = mkdtempSync(join(tmpdir(), "sb-unsent-"));
  const repo = join(home, "repo");
  const originDir = join(home, "origin.git");
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);
  git("remote", "add", "origin", originDir);
  git("push", "-q", "origin", "main");

  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, [idle], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: async () => { throw new Error("gh called"); } });
  const root = `http://127.0.0.1:${core.server.port}/api`;
  const send = async (method: string, path: string, body: object) => (await fetch(`${root}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
  const ws = (await send("POST", "/workspaces", { path: repo, backlog: "switchboard" })) as Workspace;
  expect((await send("PATCH", `/workspaces/${ws.id}`, { localChanges: true })).localChanges).toBe(true);
  const tokenFile = join(home, "client-token");
  writeFileSync(tokenFile, "k\n");
  const run = async (args: string[]) => {
    const out: string[] = [];
    const code = await main(args, repo, { env: { BACKLOG_URL: `${root}/backlog`, BACKLOG_TOKEN_FILE: tokenFile, BACKLOG_WORKSPACE: ws.id }, cache: home!, log: (s) => out.push(s), err: (s) => out.push(s) });
    return { code, out: out.join("\n") };
  };

  git("remote", "set-url", "origin", join(home, "away.git"));
  for (let i = 0; i < 11; i++) {
    const branch = `sb/x-${i}`;
    git("checkout", "-q", "-b", branch, "main");
    writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", `change ${i}`);
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    const n = (await send("POST", "/backlog", { workspaceId: ws.id, title: `c${i}`, change: { head: branch, base: "main" } })).number as number;
    const at = Date.now();
    const job = { taskId: "task_x", pr: n, cwd: repo, startedAt: at, repo: `local:${ws.id}`, as: null, kinds: [] };
    const review = core.db.insertJob({ ...job, kind: "review", runner: "claude", head });
    core.db.finishJob(review.id, { status: "pass", exitCode: 0, summary: "", endedAt: at });
    core.db.setJobResult(review.id, { result: { review: { findings: [], firstLine: "[claude] review" } } });
    const ci = core.db.insertJob({ ...job, kind: "local-ci", runner: null, head: null });
    core.db.finishJob(ci.id, { status: "pass", exitCode: 0, summary: "", endedAt: at });
    core.db.setJobResult(ci.id, { head, base: git("rev-parse", "main"), result: { ci: { outcome: "pass" } } });
    const merged = await run([String(n)]);
    expect(merged.out).toContain("未送信");
    expect(merged.code).toBe(3);
  }

  git("remote", "set-url", "origin", originDir);
  const pushed = await run(["--push"]);
  expect(pushed.code).toBe(0);
  expect(execFileSync("git", ["-C", originDir, "rev-parse", "refs/heads/main"], { encoding: "utf8" }).trim()).toBe(git("rev-parse", "main"));
}, 180_000);

test("origin moved on its own and nobody fetched: a send refused as moved leaves the unsent value saying diverged", async () => {
  const h = mkdtempSync(join(tmpdir(), "unsent-moved-"));
  const origin = join(h, "origin.git");
  const repo = join(h, "app");
  const other = join(h, "other");
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...args]).toString().trim();
  try {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "a");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    execFileSync("git", ["clone", "-q", origin, other]);
    git(other, "commit", "-q", "--allow-empty", "-m", "c");
    git(other, "push", "-q", "origin", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "b");
    const sent = await pushMain(repo, "main", git(repo, "rev-parse", "main"), { env: {} });
    expect(sent.result).toBe("moved");
    expect(unsentOf({ path: repo, localChanges: true })?.diverged).toBe(true);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test("a merge stopped because origin moved leaves the unsent value saying diverged", async () => {
  home = mkdtempSync(join(tmpdir(), "sb-premerge-"));
  const repo = join(home, "repo");
  const originDir = join(home, "origin.git");
  const other = join(home, "other");
  mkdirSync(repo);
  const gitAt = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...a], { encoding: "utf8" }).trim();
  const git = (...a: string[]) => gitAt(repo, ...a);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);
  git("remote", "add", "origin", originDir);
  git("push", "-q", "origin", "main");

  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  core = await startServer(cfg, [idle], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: async () => { throw new Error("gh called"); } });
  const root = `http://127.0.0.1:${core.server.port}/api`;
  const send = async (method: string, path: string, body: object) => (await fetch(`${root}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
  const ws = (await send("POST", "/workspaces", { path: repo, backlog: "switchboard" })) as Workspace;
  await send("PATCH", `/workspaces/${ws.id}`, { localChanges: true });
  const tokenFile = join(home, "client-token");
  writeFileSync(tokenFile, "k\n");

  git("checkout", "-q", "-b", "sb/x", "main");
  writeFileSync(join(repo, "f.txt"), "f\n");
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  const n = (await send("POST", "/backlog", { workspaceId: ws.id, title: "c", change: { head: "sb/x", base: "main" } })).number as number;
  const at = Date.now();
  const job = { taskId: "task_x", pr: n, cwd: repo, startedAt: at, repo: `local:${ws.id}`, as: null, kinds: [] };
  const review = core.db.insertJob({ ...job, kind: "review", runner: "claude", head });
  core.db.finishJob(review.id, { status: "pass", exitCode: 0, summary: "", endedAt: at });
  core.db.setJobResult(review.id, { result: { review: { findings: [], firstLine: "[claude] review" } } });
  const ci = core.db.insertJob({ ...job, kind: "local-ci", runner: null, head: null });
  core.db.finishJob(ci.id, { status: "pass", exitCode: 0, summary: "", endedAt: at });
  core.db.setJobResult(ci.id, { head, base: git("rev-parse", "main"), result: { ci: { outcome: "pass" } } });

  // someone else pushes to origin's main; nothing here fetches
  execFileSync("git", ["clone", "-q", originDir, other]);
  gitAt(other, "commit", "-q", "--allow-empty", "-m", "outside");
  gitAt(other, "push", "-q", "origin", "main");

  const out: string[] = [];
  const code = await main([String(n)], repo, { env: { BACKLOG_URL: `${root}/backlog`, BACKLOG_TOKEN_FILE: tokenFile, BACKLOG_WORKSPACE: ws.id }, cache: home, log: (s) => out.push(s), err: (s) => out.push(s) });
  expect(out.join("\n")).toContain("外で進んだ");
  expect(code).toBe(1);
  expect(unsentOf({ path: repo, localChanges: true })?.diverged).toBe(true);
}, 60_000);
