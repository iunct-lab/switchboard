// test-reads: packages/core/src/routes/runners.ts packages/core/src/routes/settings.ts packages/core/src/server/logins.ts
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeBedrockModel } from "@switchboard/adapter-claude";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, j, startServer, useCoreDaemon, waitFor } from "./api-test-harness.ts";

// a fake device code, built so the tree holds no code-shaped literal
const CODE = ["ABCD", "EFGH"].join("-");

useCoreDaemon();

// A stand-in for an AWS login: prints a URL and a device code like the CLI does, then ends as `mode` says: `exit0` /
// `exit1` end at once, `wait` stays until killed. `exec` so that killing it ends the process that holds the pipes.
const fakeLogin = (dir: string, name: string, mode: "exit0" | "exit1" | "wait", marker?: string): string => {
  const path = join(dir, name);
  const end = mode === "wait" ? "exec sleep 30\n" : `exit ${mode === "exit0" ? 0 : 1}\n`;
  writeFileSync(path, `#!/bin/sh\n${marker ? `touch "${marker}"\n` : ""}echo "Open https://sso.example.test/device"\necho "Code ${CODE}"\n${end}`);
  chmodSync(path, 0o755);
  return path;
};

describe("AWS login of a Bedrock runner", () => {
  test("the command is saved as one trimmed line per runner, null or blank removes it, and only a Bedrock runner takes one", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-aws-login-settings-"));
    const claude = fakeAdapter(SCRIPT, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude, fakeAdapter(SCRIPT, { id: "custom:sample" })], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await fetch(`${b}/api/settings`).then(j)).bedrockLogin).toEqual({});
      // a runner without Bedrock is refused; a line with a line break is refused; nothing is saved by either
      expect((await patch({ bedrockLogin: { "custom:sample": "aws sso login" } })).status).toBe(400);
      expect((await patch({ bedrockLogin: { claude: "aws sso login\nrm -rf x" } })).status).toBe(400);
      expect((await fetch(`${b}/api/settings`).then(j)).bedrockLogin).toEqual({});
      // saved trimmed, as one line
      expect((await patch({ bedrockLogin: { claude: "  aws sso login --profile example-profile  " } })).status).toBe(200);
      expect((await fetch(`${b}/api/settings`).then(j)).bedrockLogin).toEqual({ claude: "aws sso login --profile example-profile" });
      // a blank line removes it; so does null
      expect((await patch({ bedrockLogin: { claude: "   " } })).status).toBe(200);
      expect((await fetch(`${b}/api/settings`).then(j)).bedrockLogin).toEqual({});
      await patch({ bedrockLogin: { claude: "aws sso login" } });
      await patch({ bedrockLogin: { claude: null } });
      expect((await fetch(`${b}/api/settings`).then(j)).bedrockLogin).toEqual({});
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("with no command saved the login is 404; the saved command runs and relays its URL and code; the request body never picks the command", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-aws-login-run-"));
    const bin = mkdtempSync(join(tmpdir(), "switchboard-aws-login-bin-"));
    const marker = join(bin, "other-command-ran");
    const saved = fakeLogin(bin, "saved-login", "exit1");
    const other = fakeLogin(bin, "other-login", "wait", marker);
    const claude = fakeAdapter(SCRIPT, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const post = (body?: unknown) => fetch(`${b}/api/runners/claude/aws-login`, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    try {
      expect((await post()).status).toBe(404);
      expect((await fetch(`${b}/api/runners/claude/aws-login`)).status).toBe(404);
      expect((await fetch(`${b}/api/runners/constructor/aws-login`, { method: "POST" })).status).toBe(404);
      await fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ bedrockLogin: { claude: saved } }) });
      // the body asks for another command: it is not run, the saved line is
      const r = await post({ command: other, args: [marker] }).then(j);
      expect(r).toMatchObject({ runner: "claude", state: "waiting", url: "https://sso.example.test/device", code: CODE });
      expect(existsSync(marker)).toBe(false);
      expect(await fetch(`${b}/api/runners/claude/aws-login`).then(j)).toMatchObject({ url: "https://sso.example.test/device", code: CODE });
      // the saved script ends with exit 1: the login is failed, and the screen gets the failure and can start it again
      await waitFor(async () => (await fetch(`${b}/api/runners/claude/aws-login`).then(j)).state === "failed");
      expect(await fetch(`${b}/api/runners/claude/aws-login`).then(j)).toMatchObject({ state: "failed", error: expect.stringContaining("exit 1") });
      expect(existsSync(marker)).toBe(false);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("a login that exits 0 is done, and DELETE cancels a waiting one", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-aws-login-done-"));
    const bin = mkdtempSync(join(tmpdir(), "switchboard-aws-login-done-bin-"));
    const ok = fakeLogin(bin, "ok-login", "exit0");
    const wait = fakeLogin(bin, "wait-login", "wait");
    const claude = fakeAdapter(SCRIPT, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const url = `${b}/api/runners/claude/aws-login`;
    const set = (line: string) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ bedrockLogin: { claude: line } }) });
    try {
      await set(ok);
      await fetch(url, { method: "POST" }).then(j);
      await waitFor(async () => (await fetch(url).then(j)).state === "done");
      await set(wait);
      await fetch(url, { method: "POST" }).then(j);
      expect((await fetch(url).then(j)).state).toBe("waiting");
      expect(await fetch(url, { method: "DELETE" }).then(j)).toMatchObject({ state: "failed", error: "取り消しました" });
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
