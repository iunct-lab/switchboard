import { expect, test } from "bun:test";
import type { RunnerId, RunnerInfo } from "@switchboard/protocol";
import { abortNote, aguiNotices, customRunnerFromDraft, isAdkRunner, ledgerRunners, listedRunners, rememberRunnerLabels, runnerClass, runnerLabel, sendsOffHost, shadowCandidates } from "./runners.ts";

const info = (id: string) => ({ id, available: true, permissionModes: [], models: [], efforts: [] }) as unknown as RunnerInfo;

test("listedRunners lists what the daemon lists and keeps a saved one", () => {
  expect(listedRunners([info("claude"), info("codex")])).toEqual(["claude", "codex"]);
  expect(listedRunners(undefined)).toEqual(["claude", "codex"]);
  expect(listedRunners([info("claude"), info("codex")], "custom:sample")).toEqual(["claude", "codex", "custom:sample"]);
  expect(listedRunners([info("claude"), info("codex"), info("custom:sample")])).toEqual(["claude", "codex", "custom:sample"]);
});

test("ledgerRunners adds a recorded runner that is not listed", () => {
  expect(ledgerRunners(["claude", "codex"], ["custom:sample", "claude", "custom:sample"])).toEqual(["claude", "codex", "custom:sample"]);
});

test("ledgerRunners adds nothing without records", () => {
  expect(ledgerRunners(["claude", "codex"], [])).toEqual(["claude", "codex"]);
});

test("runnerLabel prefers the daemon's label, then the built-in name, then the id", () => {
  expect(runnerLabel("claude")).toBe("Claude");
  expect(runnerLabel("custom:r", { label: "Research" })).toBe("Research");
  expect(runnerLabel("custom:unknown")).toBe("custom:unknown");
  rememberRunnerLabels([{ ...info("custom:x"), label: "Agent X" } as RunnerInfo]);
  expect(runnerLabel("custom:x")).toBe("Agent X");
});

test("isAdkRunner: the servers added in Settings", () => {
  expect(isAdkRunner("custom:x")).toBe(true);
  expect(isAdkRunner("claude")).toBe(false);
});

test("isAdkRunner and runnerClass read the kind, not the name: custom:sample and custom:other give the same results", () => {
  expect(isAdkRunner("custom:sample")).toBe(true);
  expect(isAdkRunner("custom:other")).toBe(true);
  expect(isAdkRunner("sample")).toBe(false); // a bare id is not a connection added in Settings
  expect(runnerClass("custom:sample")).toBe("added");
  expect(runnerClass("custom:other")).toBe("added");
  expect(runnerClass("claude")).toBe("claude");
  expect(runnerClass("codex")).toBe("codex");
});

test("customRunnerFromDraft keeps only a token variable's name and says why a draft cannot be added", () => {
  const d = { port: "adk" as const, sendWorkspaceMcp: false, name: "research", label: "", url: "http://127.0.0.1:8001/", app: "research_agent", tokenEnv: "", artifactSkipPrefix: "" };
  expect(customRunnerFromDraft(d, [])).toEqual({ entry: { port: "adk", name: "research", label: "research", url: "http://127.0.0.1:8001", app: "research_agent" } });
  expect(customRunnerFromDraft({ ...d, tokenEnv: "RESEARCH_TOKEN" }, [])).toEqual({ entry: { port: "adk", name: "research", label: "research", url: "http://127.0.0.1:8001", app: "research_agent", tokenEnv: "RESEARCH_TOKEN" } });
  expect("error" in customRunnerFromDraft({ ...d, tokenEnv: "sk-secret-value" }, [])).toBe(true);
  expect("error" in customRunnerFromDraft({ ...d, name: "Bad Name" }, [])).toBe(true);
  expect("error" in customRunnerFromDraft({ ...d, url: "ftp://x" }, [])).toBe(true);
  expect("error" in customRunnerFromDraft({ ...d, app: " " }, [])).toBe(true);
  expect("error" in customRunnerFromDraft(d, [{ port: "adk", name: "research", label: "r", url: "http://x", app: "a" }])).toBe(true);
});

test("customRunnerFromDraft: any name that fits the rule is added like any other, and an ADK entry keeps the artifact prefix to skip", () => {
  const d = { port: "adk" as const, sendWorkspaceMcp: false, name: "sample", label: "", url: "http://127.0.0.1:8001", app: "sample_agent", tokenEnv: "", artifactSkipPrefix: " tool_output_ " };
  expect(customRunnerFromDraft(d, [])).toEqual({ entry: { port: "adk", name: "sample", label: "sample", url: "http://127.0.0.1:8001", app: "sample_agent", artifactSkipPrefix: "tool_output_" } });
  expect(customRunnerFromDraft({ ...d, artifactSkipPrefix: "  " }, [])).toEqual({ entry: { port: "adk", name: "sample", label: "sample", url: "http://127.0.0.1:8001", app: "sample_agent" } });
  const agui = customRunnerFromDraft({ ...d, port: "agui" }, []);
  expect("entry" in agui && "artifactSkipPrefix" in agui.entry).toBe(false);
});

test("sendsOffHost: loopback stays on the machine", () => {
  expect(sendsOffHost("http://127.0.0.1:8000")).toBe(false);
  expect(sendsOffHost("http://localhost:8000")).toBe(false);
  expect(sendsOffHost("http://[::1]:8000")).toBe(false);
  expect(sendsOffHost("https://agent.example.com")).toBe(true);
  expect(sendsOffHost("https://127.agent.example.com")).toBe(true); // a name that starts like loopback is not loopback
});

test("customRunnerFromDraft: an AG-UI entry has no app and carries the Workspace MCP choice", () => {
  const d = { port: "agui" as const, sendWorkspaceMcp: false, name: "my-agui", label: "", url: "http://127.0.0.1:9000/agent/", app: "stale", tokenEnv: "", artifactSkipPrefix: "tool_output_" };
  expect(customRunnerFromDraft(d, [])).toEqual({ entry: { port: "agui", name: "my-agui", label: "my-agui", url: "http://127.0.0.1:9000/agent/", sendWorkspaceMcp: false } });
  expect(customRunnerFromDraft({ ...d, sendWorkspaceMcp: true, tokenEnv: "T" }, [])).toEqual({ entry: { port: "agui", name: "my-agui", label: "my-agui", url: "http://127.0.0.1:9000/agent/", tokenEnv: "T", sendWorkspaceMcp: true } });
});

test("aguiNotices: the request notice needs an outside URL, the token notice needs the check, the confirm notice is always", () => {
  expect(aguiNotices({ url: "", sendWorkspaceMcp: false })).toEqual(["confirm"]);
  expect(aguiNotices({ url: "http://127.0.0.1:9000", sendWorkspaceMcp: false })).toEqual(["confirm"]);
  expect(aguiNotices({ url: "https://agent.example.com", sendWorkspaceMcp: false })).toEqual(["request", "confirm"]);
  expect(aguiNotices({ url: "http://localhost:9000", sendWorkspaceMcp: true })).toEqual(["token", "confirm"]);
  expect(aguiNotices({ url: "https://agent.example.com", sendWorkspaceMcp: true })).toEqual(["request", "token", "confirm"]);
});

test("abortNote: only an aborted custom runner says the server may not have stopped", () => {
  expect(abortNote("custom:x", "aborted")).toContain("分かりません");
  expect(abortNote("custom:x", "ok")).toBeUndefined();
  expect(abortNote("custom:x", "error")).toBeUndefined();
  expect(abortNote("claude", "aborted")).toBeUndefined();
});

const ids = (...r: string[]) => r as RunnerId[];

test("shadowCandidates is the one place the common 並走 default and each kind's 並走 take their choices from", () => {
  const listed = ids("claude", "codex");
  // without a connection added in Settings, the common default still offers both detected runners
  expect(shadowCandidates(listed, new Set(listed))).toEqual(["claude", "codex"]);
  // a kind whose main runner is codex offers claude only
  expect(shadowCandidates(listed, new Set(listed), "codex")).toEqual(["claude"]);
  // not detected is no candidate; a connection added in Settings is one like the others
  expect(shadowCandidates(ids("claude", "codex", "custom:sample", "custom:x"), new Set(ids("claude", "custom:sample", "custom:x")))).toEqual(["claude", "custom:sample", "custom:x"]);
  expect(shadowCandidates(ids("claude", "custom:sample"), new Set(ids("claude", "custom:sample")), "custom:sample")).toEqual(["claude"]);
});
