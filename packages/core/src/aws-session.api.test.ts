// test-reads: packages/core/src/server/task-hooks.ts packages/core/src/aws-session.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeBedrockModel } from "@switchboard/adapter-claude";
import type { AgentEvent } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// A Task whose turn ends on the AWS session's loss (the text is the one a Bedrock CLI printed with no SSO token; fake values)
const AWS_TEXT = "API Error: Could not load AWS credentials · The SSO session associated with this profile is invalid.";
const awsScript: AgentEvent[] = [
  { t: "session.start", runner: "claude", runnerSessionId: "sess-aws", cwd: "/tmp" },
  { t: "error", message: AWS_TEXT },
  { t: "session.end", status: "error", summary: AWS_TEXT },
];

describe("a Bedrock Task whose AWS session is gone", () => {
  test("a Bedrock Task gets the status line and the aws-session stop; a Task started without Bedrock on the same text gets neither", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-aws-session-"));
    const claude = fakeAdapter(awsScript, { models: ["claude-haiku-5-5"], bedrockModel: claudeBedrockModel });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude, fakeAdapter(SCRIPT, { id: "custom:sample" })], { port: 0, selfdevChecks: false, gh: NO_GH, judge: undefined, titleSuggester: undefined });
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown) => fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const start = () => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: h, title: "t", prompt: "p", runner: "claude" }) }).then(j);
    const events = async (id: string) => (await fetch(`${b}/api/tasks/${id}`).then(j)).events as { ev: AgentEvent }[];
    const hasLine = (evs: { ev: AgentEvent }[]) => evs.some((e) => e.ev.t === "status" && e.ev.text.includes("AWS セッションが切れています。判断待ちの「AWS にログインし直す」"));
    try {
      // on Bedrock: the Task's turn ends on the AWS text, so it gets the line and the stop
      expect((await patch({ bedrock: { claude: { region: "us-east-1" } } })).status).toBe(200);
      const bedrock = await start();
      await waitFor(async () => (await fetch(`${b}/api/tasks/${bedrock.id}`).then(j)).task.status === "error");
      expect(hasLine(await events(bedrock.id))).toBe(true);
      expect(c.tasks.stopOf(bedrock.id, "aws-session")).toMatchObject({ reason: "auth", target: "claude", state: "waiting", op: "aws.login", safety: "before-effect" });
      // the evidence is the fixed sentence: the AWS text (which can name a profile) is not written into the stop
      expect(c.tasks.stopOf(bedrock.id, "aws-session")?.evidence).not.toContain("Could not load");

      // off Bedrock: the same text on a Task started without Bedrock gets neither
      expect((await patch({ bedrock: { claude: null } })).status).toBe(200);
      const plain = await start();
      await waitFor(async () => (await fetch(`${b}/api/tasks/${plain.id}`).then(j)).task.status === "error");
      expect(hasLine(await events(plain.id))).toBe(false);
      expect(c.tasks.stopOf(plain.id, "aws-session")).toBeUndefined();
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});
