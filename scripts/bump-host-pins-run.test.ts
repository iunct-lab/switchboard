// test-reads: container/Dockerfile aws/host/devtools.sh aws/host/node.sh container/tool-run.ts
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readPins } from "./host-pins.ts";
import { main, type Deps } from "./bump-host-pins.ts";

const root = join(import.meta.dir, "..");
const PATHS = ["aws/host/devtools.sh", "aws/host/node.sh", "container/Dockerfile"];
const read = (p: string) => readFileSync(join(root, p), "utf8");
const { pins } = readPins(read("aws/host/node.sh"), read("aws/host/devtools.sh"));
const pinned = (n: string) => pins.find((p) => p.name === n)!.pinned;
const UV_NEW = pinned("UV_VERSION").replace(/\.(\d+)$/, (_m, p: string) => `.${Number(p) + 1}`);
const NOW = new Date("2026-11-20T00:00:00Z");
const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// only uv has a newer version
async function fetchText(url: string): Promise<string> {
  if (url === "https://nodejs.org/dist/index.json") return JSON.stringify([{ version: `v${pinned("NODE_VERSION")}`, date: "2026-01-01", lts: "K" }]);
  if (url.startsWith("https://download.docker.com/linux/static/stable/aarch64/") && !url.endsWith(".sha256"))
    return `<a href="docker-${pinned("DOCKER_VERSION")}.tgz">x</a>  2026-01-01 00:00:00  1M\n`;
  const gh = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases\?per_page=20$/.exec(url);
  if (gh) {
    const to: Record<string, string> = { "docker/compose": "COMPOSE_VERSION", "astral-sh/uv": "UV_VERSION", "gitleaks/gitleaks": "GITLEAKS_VERSION", "aws/aws-sam-cli": "SAM_VERSION", "github/gh-stack": "GH_STACK_VERSION", "sigstore/cosign": "COSIGN_VERSION" };
    const rows = [{ tag_name: `v${pinned(to[gh[1]!]!)}`, published_at: ago(100) }];
    if (gh[1] === "astral-sh/uv") rows.push({ tag_name: UV_NEW, published_at: ago(20) });
    return JSON.stringify(rows);
  }
  const npm = /^https:\/\/registry\.npmjs\.org\/(.+)$/.exec(url);
  if (npm) {
    const v = pinned(npm[1] === "playwright" ? "PLAYWRIGHT_VERSION" : "PLAYWRIGHT_MCP_VERSION");
    return JSON.stringify({ time: { [v]: ago(100) }, versions: { [v]: {} } });
  }
  const f = /^(.*)\.sha256$/.exec(url);
  if (f) return `${sha(f[1]!)}  x\n`;
  throw new Error(`unexpected ${url}`);
}

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } as Record<string, string>;
const run = (cwd: string, cmd: string[], input?: string) => {
  const p = Bun.spawnSync(cmd, { cwd, env: ENV, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stderr: "pipe" });
  return { ok: p.exitCode === 0, out: p.stdout.toString().trim(), err: p.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = run(cwd, ["git", ...a]);
  if (!r.ok) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  return r.out;
};

/** a bare origin with the pin files, the clone the script runs in, and another clone that can move main */
function repos() {
  const d = mkdtempSync(join(tmpdir(), "switchboard.bump-run."));
  git(d, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(d, "clone", "-q", "origin.git", "other");
  const other = join(d, "other");
  for (const p of [...PATHS, "container/tool-run.ts"]) {
    mkdirSync(dirname(join(other, p)), { recursive: true });
    writeFileSync(join(other, p), read(p));
  }
  git(other, "add", "-A");
  git(other, "commit", "-qm", "seed");
  git(other, "push", "-q", "origin", "HEAD:main");
  git(d, "clone", "-q", "origin.git", "clone");
  return { other, clone: join(d, "clone"), origin: join(d, "origin.git") };
}

function deps(clone: string, collect: () => Promise<string>, logs: string[]): Deps {
  return {
    sh: (cmd, input) => {
      if (cmd[0] === "git" && cmd[1] === "remote") return { ok: true, out: "git@github.com:o/r.git" };
      if (cmd[0] === "gh") return { ok: true, out: cmd[2] === "create" ? "https://github.com/o/r/pull/9" : "" };
      return run(clone, cmd, input);
    },
    fetchText,
    fetchBytes: async (url) => new Response(url).body!,
    now: () => NOW,
    log: (l) => logs.push(l),
    repo: "o/r",
    offload: () => ({ start: async () => ({ build: "b1" }), collect: async () => ({ code: 0, output: await collect() }) }),
  };
}
const OK = `tool-run: UV_VERSION uv --version => ${UV_NEW} ok`;

describe("bump-host-pins with a real git clone", () => {
  test("sb-offload that read the log again from the head (every line printed twice) still opens the PR", async () => {
    const r = repos();
    const logs: string[] = [];
    // what `sb-offload --collect` prints when late events were skipped (aws/host/offload.sh, follow_build): the first pass, then the whole log again
    const output = [OK, "sb-offload: exit 0", "[Container] late line", OK, "sb-offload: exit 0", "sb-offload: read the log again from the head (1 lines were missing)"].join("\n");
    const code = await main(["--pr"], deps(r.clone, async () => output, logs));
    expect(logs.at(-1)).toBe("PR: https://github.com/o/r/pull/9");
    expect(code).toBe(0);
  });

  test("main moved (and was fetched) during the build: the PR's commit does not revert main's change", async () => {
    const r = repos();
    const logs: string[] = [];
    const code = await main(
      ["--pr"],
      deps(r.clone, async () => {
        const f = join(r.other, "container/Dockerfile");
        writeFileSync(f, readFileSync(f, "utf8").replace(/^ARG CLAUDE_VERSION=.*$/m, "ARG CLAUDE_VERSION=9.9.9"));
        git(r.other, "commit", "-qam", "raise claude");
        git(r.other, "push", "-q", "origin", "HEAD:main");
        git(r.clone, "fetch", "-q", "origin", "main");
        return `${OK}\nsb-offload: exit 0`;
      }, logs),
    );
    expect(code).toBe(0);
    expect(git(r.origin, "diff", "host-pins/bump^", "host-pins/bump", "--", "container/Dockerfile")).not.toContain("CLAUDE_VERSION");
  });

  test("a dry run with an unreadable offload.json still runs (it needs no place to run anything)", () => {
    const d = mkdtempSync(join(tmpdir(), "switchboard.bump-run-cli."));
    const bin = join(d, "bin");
    mkdirSync(bin);
    mkdirSync(join(d, ".config/switchboard"), { recursive: true });
    writeFileSync(join(d, ".config/switchboard/offload.json"), "{");
    // gh answers the repository's name; git's fetch fails, so a script that gets as far as main() says 判定できない (exit 2)
    for (const [name, body] of [["gh", "echo o/r"], ["git", "exit 1"], ["sb-offload", "exit 2"]] as const) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const p = Bun.spawnSync([process.execPath, join(root, "scripts/bump-host-pins.ts")], { cwd: d, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: d, TMPDIR: tmpdir() }, stdout: "pipe", stderr: "pipe" });
    expect(p.stdout.toString()).toContain("判定できない（failed: git fetch origin main）");
    expect(p.exitCode).toBe(2);
  });
});
