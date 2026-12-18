// test-reads: packages/core/src/server/asks.ts packages/core/src/server/logins.ts packages/core/src/aws-session.ts packages/core/src/approval-batch.ts
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeBedrockModel } from "@switchboard/adapter-claude";
import type { AgentEvent, AskBatch } from "@switchboard/protocol";
import type { StartOptions } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { AWS_RESUME_TEXT } from "./aws-session.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// The text a Bedrock CLI printed with no SSO token (fake values), as in aws-session.api.test.ts
const AWS_TEXT = "API Error: Could not load AWS credentials · The SSO session associated with this profile is invalid.";
const awsScript: AgentEvent[] = [
  { t: "session.start", runner: "claude", runnerSessionId: "sess-aws", cwd: "/tmp" },
  { t: "error", message: AWS_TEXT },
  { t: "session.end", status: "error", summary: AWS_TEXT },
];
// the fake code and URL of the login; they must never reach the DB or a log, only the screen's memory views
// a fake device code, built so the tree holds no code-shaped literal
const CODE = ["QRST", "6789"].join("-");
const URL_TEXT = "https://sso.example.test/device";

// A stand-in for the AWS login command: prints a URL and a device code, waits until `gate` exists, then exits `code`.
const fakeLogin = (dir: string, name: string, gate: string, code: 0 | 1): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho "Open ${URL_TEXT}"\necho "Code ${CODE}"\nwhile [ ! -f "${gate}" ]; do sleep 0.05; done\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
};

describe("a Bedrock runner's AWS login resumes its Tasks stopped on the lost session", () => {
  test("the batch per runner shows the login; exit 0 sends on that runner's Tasks only; exit 1 sends nothing and keeps the failure", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-aws-resume-"));
    const bin = mkdtempSync(join(tmpdir(), "switchboard-aws-resume-bin-"));
    const gateFail = join(bin, "gate-fail");
    const gateOk = join(bin, "gate-ok");
    const failing = fakeLogin(bin, "login-fail", gateFail, 1);
    const working = fakeLogin(bin, "login-ok", gateOk, 0);
    // what each runner was given to go on with: a Task that stopped on an error is started again with the text sent to it
    const startsClaude: StartOptions[] = [];
    const startsCodex: StartOptions[] = [];
    const claude = fakeAdapter(awsScript, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel, starts: startsClaude });
    const codex = fakeAdapter(awsScript, { id: "codex", models: ["gpt-5.5"], bedrockModel: claudeBedrockModel, starts: startsCodex });
    const resumed = (starts: StartOptions[]) => starts.filter((o) => o.prompt.endsWith(AWS_RESUME_TEXT)).length;
    // the daemon's log: everything it writes to the console during the test
    const logged: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude, codex], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const start = (runner: string) => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: runner, prompt: "p", runner }) }).then(j);
    const asks = async () => (await fetch(`${b}/api/asks`).then(j)).batches as AskBatch[];
    const aws = async (runner: string) => (await asks()).find((x) => x.id === `batch:aws:${runner}`);
    const login = (method: "POST" | "GET" | "DELETE") => fetch(`${b}/api/runners/claude/aws-login`, { method }).then(j);
    try {
      expect((await patch({ bedrock: { claude: { region: "us-east-1" }, codex: { region: "us-east-1" } }, bedrockLogin: { claude: failing } })).status).toBe(200);
      const t1 = await start("claude");
      const t2 = await start("claude");
      const t3 = await start("codex");
      for (const t of [t1, t2, t3]) await waitFor(async () => (await fetch(`${b}/api/tasks/${t.id}`).then(j)).task.status === "error");

      // one batch per runner; the claude batch carries no login yet, but says a command is saved
      expect((await aws("claude"))).toMatchObject({ kind: "aws", runner: "claude", awsLogin: null, awsCommand: true, asks: [{ taskId: t1.id }, { taskId: t2.id }] });
      expect((await aws("codex"))).toMatchObject({ kind: "aws", runner: "codex", awsCommand: false, asks: [{ taskId: t3.id }] });
      // an answer to the batch through the answer route is refused: a login is not an answer
      expect((await fetch(`${b}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "batch:aws:claude", answer: { kind: "allow" } }) })).status).toBe(400);

      // exit 1: the URL and code show on the batch while it waits; the failure stays; nothing is sent
      expect(await login("POST")).toMatchObject({ runner: "claude", state: "waiting", url: URL_TEXT, code: CODE });
      expect(await aws("claude")).toMatchObject({ awsLogin: { state: "waiting", url: URL_TEXT, code: CODE } });
      writeFileSync(gateFail, "");
      await waitFor(async () => (await login("GET")).state === "failed");
      expect(await aws("claude")).toMatchObject({ awsLogin: { state: "failed", error: expect.stringContaining("exit 1") }, awsCommand: true });
      await Bun.sleep(100);
      expect(resumed(startsClaude)).toBe(0);
      expect(resumed(startsCodex)).toBe(0);

      // exit 0 with the login saved again: the claude Tasks are sent on, the codex Task is not
      expect((await patch({ bedrockLogin: { claude: working } })).status).toBe(200);
      await login("POST");
      writeFileSync(gateOk, "");
      await waitFor(async () => resumed(startsClaude) === 2);
      await Bun.sleep(100);
      expect(resumed(startsClaude)).toBe(2);
      expect(resumed(startsCodex)).toBe(0);

      // the code and the URL are kept in no DB file and in no log line; the screen's memory views had them
      const dbBytes = [join(h, "switchboard.db"), join(h, "switchboard.db-wal")].map((p) => { try { return readFileSync(p).toString("latin1"); } catch { return ""; } }).join("\n");
      expect(dbBytes).not.toContain(CODE);
      expect(dbBytes).not.toContain("sso.example.test");
      expect(logged.join("\n")).not.toContain(CODE);
      expect(logged.join("\n")).not.toContain("sso.example.test");
    } finally {
      for (const k of ["log", "warn", "error"] as const) console[k] = orig[k];
      await c.stop();
      rmSync(h, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
