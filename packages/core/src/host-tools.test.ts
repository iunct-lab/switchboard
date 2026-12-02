import { expect, test } from "bun:test";
import { compareHostTools, hostPin, HOST_TOOLS, type HostToolDeps } from "./host-tools.ts";

const PINS = `DOCKER_VERSION=29.10.1
COMPOSE_VERSION=5.8.0
UV_VERSION=0.13.10
GITLEAKS_VERSION=8.30.1
SAM_VERSION=1.174.0
COSIGN_VERSION=3.1.4
PLAYWRIGHT_VERSION=1.65.1
PLAYWRIGHT_MCP_VERSION=0.0.86
GH_STACK_VERSION=v0.3.0
BUN_VERSION=1.4.4
`;

/** What each tool printed on the host on 2026-12-02, with the version put in. */
const printed = (v: Record<string, string>): Record<string, string> => ({
  "/usr/local/lib/docker-rootless/bin/docker --version": `Docker version ${v.docker}, build c48360f`,
  "/usr/local/lib/docker/cli-plugins/docker-compose version": `Docker Compose version v${v.compose}`,
  "uv --version": `uv ${v.uv} (aarch64-unknown-linux-gnu)`,
  "gitleaks version": v.gitleaks!,
  "sam --version": `SAM CLI, version ${v.sam}`,
  "cosign version": `  ______   ______\ncosign: A tool for Container Signing 1.0.0 of nothing\nGitVersion:    v${v.cosign}\nGoVersion: go1.25.3`,
  "gh extension list": `gh other\towner/other\tv9.9.9\ngh stack\tgithub/gh-stack\tv${v.stack}`,
  "bun --version": v.bun!,
});
const SAME = { docker: "29.10.1", compose: "5.8.0", uv: "0.13.10", gitleaks: "8.30.1", sam: "1.174.0", cosign: "3.1.4", stack: "0.3.0", bun: "1.4.4" };

/** A host whose tools print `out`, and whose npx cache holds playwright `pw` naming chromium revision `rev` (installed when `browser`). */
const host = (out: Record<string, string>, pw = "1.65.1", browser = true, mcp = "0.0.86"): HostToolDeps => ({
  home: "/h",
  run: async (argv) => (argv.join(" ") in out ? { code: 0, out: out[argv.join(" ")]! } : null),
  list: (dir) => (dir === "/h/.npm/_npx" ? ["old", "new"] : dir === "/h/.cache/ms-playwright" ? (browser ? ["chromium-1255", "ffmpeg-1013"] : ["chromium-1200"]) : []),
  read: (path) =>
    path === "/h/.npm/_npx/old/node_modules/playwright/package.json" ? `{"version":"1.60.0"}`
    : path === "/h/.npm/_npx/new/node_modules/playwright/package.json" ? `{"version":"${pw}"}`
    : path === "/h/.claude.json" ? JSON.stringify({ mcpServers: { playwright: { command: "npx", args: ["-y", `@playwright/mcp@${mcp}`, "--headless"] } } })
    : path === "/h/.npm/_npx/new/node_modules/playwright-core/browsers.json" ? `{"browsers":[{"name":"chromium","revision":"1255"}]}`
    : null,
});
const states = (rows: Awaited<ReturnType<typeof compareHostTools>>, state: string) => rows.filter((r) => r.state === state).map((r) => r.name);

test("every tool at its pin: no row differs and none is unreadable", async () => {
  const rows = await compareHostTools(PINS, host(printed(SAME)));
  expect(rows.map((r) => r.name)).toEqual(HOST_TOOLS.map((t) => t.name));
  expect(states(rows, "same")).toHaveLength(HOST_TOOLS.length);
  expect(rows.find((r) => r.name === "GH_STACK_VERSION")).toMatchObject({ pinned: "0.3.0", installed: "0.3.0" });
});

test("tools older than their pins are named with both versions", async () => {
  const rows = await compareHostTools(PINS, host(printed({ ...SAME, compose: "5.7.1", sam: "1.172.1" }), "1.65.1", true, "0.0.85"));
  expect(rows.filter((r) => r.state === "differs").map((r) => [r.label, r.installed, r.pinned])).toEqual([
    ["Docker Compose", "5.7.1", "5.8.0"],
    ["SAM CLI", "1.172.1", "1.174.0"],
    ["Playwright MCP", "0.0.85", "0.0.86"],
  ]);
  expect(states(rows, "unreadable")).toEqual([]);
});

test("a tool that gives no version is unreadable, not the same", async () => {
  const out = printed(SAME);
  delete out["sam --version"]; // the command is not there
  out["gitleaks version"] = "dev build"; // an answer without a version
  const rows = await compareHostTools(PINS, { ...host(out), run: async (argv) => (argv[0] === "uv" ? { code: 1, out: "uv 0.13.10" } : host(out).run(argv)) });
  expect(states(rows, "unreadable")).toEqual(["UV_VERSION", "GITLEAKS_VERSION", "SAM_VERSION"]);
  expect(rows.find((r) => r.name === "SAM_VERSION")).toMatchObject({ pinned: "1.174.0", installed: null });
  expect(states(rows, "differs")).toEqual([]);
});

test("a pin whose line cannot be read is unreadable, and its tool is not asked", async () => {
  const asked: string[] = [];
  const h = host(printed(SAME));
  const rows = await compareHostTools(PINS.replace("SAM_VERSION=1.174.0", "SAM_VERSION=latest").replace("BUN_VERSION=1.4.4\n", ""), { ...h, run: (argv) => (asked.push(argv[0]!), h.run(argv)) });
  expect(states(rows, "unreadable")).toEqual(["SAM_VERSION", "BUN_VERSION"]);
  expect(asked).not.toContain("sam");
  expect(hostPin("X_VERSION=v1.2.3\n", "X_VERSION")).toBe("1.2.3");
});

test("Playwright is at its pin only when the pinned package's chromium revision is installed; an older package with its browser differs", async () => {
  const pw = async (d: HostToolDeps) => (await compareHostTools(PINS, d)).find((r) => r.name === "PLAYWRIGHT_VERSION");
  expect(await pw(host(printed(SAME)))).toMatchObject({ state: "same", installed: "1.65.1" });
  // the pin was raised after the last rebuild: the host holds an older package and its browser, so it differs
  expect(await pw(host(printed(SAME), "1.64.0"))).toMatchObject({ state: "differs", installed: "1.64.0", pinned: "1.65.1" });
  // no package's browser is installed: there is no telling
  expect(await pw(host(printed(SAME), "1.65.1", false))).toMatchObject({ state: "unreadable", installed: null });
});

test("Playwright MCP is read from Claude Code's registration, and no command is run for it", async () => {
  const asked: string[] = [];
  const h = host(printed(SAME));
  const mcp = async (d: HostToolDeps) => (await compareHostTools(PINS, { ...d, run: (argv) => (asked.push(argv[0]!), d.run(argv)) })).find((r) => r.name === "PLAYWRIGHT_MCP_VERSION");
  expect(await mcp(h)).toMatchObject({ state: "same", installed: "0.0.86" });
  expect(asked).not.toContain("claude");
  // no registration, or a file that is not JSON: unreadable
  expect(await mcp({ ...h, read: (p) => (p === "/h/.claude.json" ? "{}" : h.read(p)) })).toMatchObject({ state: "unreadable", installed: null });
  expect(await mcp({ ...h, read: (p) => (p === "/h/.claude.json" ? "{" : h.read(p)) })).toMatchObject({ state: "unreadable", installed: null });
});
