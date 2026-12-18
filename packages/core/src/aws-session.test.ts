import { describe, expect, test } from "bun:test";
import { isAwsAuthText } from "./login.ts";
import { awsSessionEnded, awsSessionStop, AWS_SESSION_STOP } from "./aws-session.ts";
import type { TurnEnd } from "./tasks/state.ts";

const turn = (summary: string, status: "ok" | "error" = "error", errors: string[] = []): TurnEnd => ({ end: { t: "session.end", status, summary }, errors });

describe("AWS session loss in a Bedrock turn", () => {
  test("the texts taken from the runners on Bedrock with no SSO token or fake temporary credentials match", () => {
    // Claude Code, a profile with no cached SSO token (the account and profile names are left out)
    expect(isAwsAuthText("API Error: Could not load AWS credentials · The SSO session associated with this profile is invalid. To refresh this SSO session run aws sso login with the corresponding profile.")).toBe(true);
    // Codex, the same profile
    expect(isAwsAuthText("stream disconnected before completion: failed to load AWS credentials: an error occurred while loading credentials")).toBe(true);
    // Codex, fake temporary credentials
    expect(isAwsAuthText("unexpected status 401 Unauthorized: The security token included in the request is invalid., url: https://bedrock.example.test/openai/v1/responses")).toBe(true);
    expect(isAwsAuthText("ExpiredTokenException: The security token included in the request is expired")).toBe(true);
    expect(isAwsAuthText("Token has expired and refresh failed")).toBe(true);
    expect(isAwsAuthText("error: expiredtoken")).toBe(true);
  });

  test("a network, a limit, a refused model and a usage limit do not match", () => {
    expect(isAwsAuthText("request timed out after 60s")).toBe(false);
    expect(isAwsAuthText("read ECONNRESET")).toBe(false);
    expect(isAwsAuthText("ThrottlingException: Too many requests, please wait before trying again.")).toBe(false);
    expect(isAwsAuthText("ValidationException: The provided model identifier is invalid.")).toBe(false);
    expect(isAwsAuthText("You've hit your limit · resets 5pm")).toBe(false);
    expect(isAwsAuthText(undefined)).toBe(false);
  });

  test("a turn ends on the AWS session's loss only as an error whose summary or error line matches", () => {
    expect(awsSessionEnded(turn("Could not load AWS credentials"))).toBe(true);
    expect(awsSessionEnded(turn("the run failed", "error", ["failed to load AWS credentials"]))).toBe(true);
    expect(awsSessionEnded(turn("Could not load AWS credentials", "ok"))).toBe(false);
    expect(awsSessionEnded(turn("request timed out", "error", ["ThrottlingException"]))).toBe(false);
  });

  test("the stop carries a fixed evidence sentence, never the AWS text", () => {
    const s = awsSessionStop("claude", "waiting");
    expect(s).toMatchObject({ id: AWS_SESSION_STOP, op: "aws.login", target: "claude", reason: "auth", safety: "before-effect", state: "waiting", conditions: [], actions: [] });
    expect(s.evidence).toBe("claude の Bedrock のターンが AWS の資格情報の切れで終わった");
    expect(s.evidence).not.toContain("SSO");
  });
});
