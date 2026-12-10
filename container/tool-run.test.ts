// test-reads: container/Dockerfile aws/host/devtools.sh aws/host/node.sh
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PIN_FILES } from "../scripts/host-pin-files.ts";
import { main, TOOL_RUNS, type Deps } from "./tool-run.ts";

const ZIP = new TextEncoder().encode("the sam zip");
const SHA = createHash("sha256").update(ZIP).digest("hex");
const COSIGN = new TextEncoder().encode("the cosign binary");
const COSIGN_SHA = createHash("sha256").update(COSIGN).digest("hex");

/** A directory with the three pin files, an empty home, and fakes that record what was run and fetched. */
function place(o: { answers?: Record<string, string>; env?: Record<string, string>; uid?: number; samSha?: string; cosignSha?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "switchboard.tool-run-test."));
  const dir = join(root, "tree");
  const home = join(root, "home");
  for (const p of ["container", "aws/host"]) mkdirSync(join(dir, p), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(dir, "container/Dockerfile"), "ARG NODE_VERSION=24.1.2\nARG GH_STACK_VERSION=v0.3.0\nARG COMPOSE_VERSION=5.8.0\nARG BUN_VERSION=1.4.5\n");
  writeFileSync(join(dir, "aws/host/devtools.sh"), `SAM_VERSION=1.174.0\nSAM_SHA256=${o.samSha ?? SHA}\nCOSIGN_VERSION=3.1.6\nCOSIGN_SHA256=${o.cosignSha ?? COSIGN_SHA}\nPLAYWRIGHT_MCP_VERSION=0.0.86\n`);
  writeFileSync(join(dir, "aws/host/node.sh"), "NODE_VERSION=24.1.2\n");
  const ran: string[][] = [];
  const fetched: string[] = [];
  const logs: string[] = [];
  const answers: Record<string, string> = { node: "v24.1.2", "gh-stack": "gh stack version 0.3.0", sam: "SAM CLI, version 1.174.0", cosign: "GitVersion: v3.1.6", bun: "1.4.5", uname: "aarch64", unzip: "", ...o.answers };
  const deps: Deps = {
    env: o.env ?? {},
    uid: o.uid ?? 1000,
    home,
    run: (argv) => {
      ran.push(argv);
      const out = answers[argv[0]!.split("/").pop()!];
      return out === undefined ? { code: 127, out: "" } : { code: 0, out };
    },
    fetchBytes: async (url) => (fetched.push(url), url.endsWith("/cosign-linux-arm64") ? COSIGN : ZIP),
    log: (l) => logs.push(l),
    dir,
    tmp: root,
  };
  return { deps, ran, fetched, logs, home };
}

describe("tool-run", () => {
  test("固定の版を答えれば ok で exit 0", async () => {
    const p = place();
    expect(await main(["NODE_VERSION", "GH_STACK_VERSION", "SAM_VERSION"], p.deps)).toBe(0);
    expect(p.logs).toEqual([
      "tool-run: NODE_VERSION node --version => 24.1.2 ok",
      "tool-run: GH_STACK_VERSION gh-stack --version => 0.3.0 ok",
      "tool-run: SAM_VERSION sam --version => 1.174.0 ok",
    ]);
    expect(p.fetched).toEqual(["https://github.com/aws/aws-sam-cli/releases/download/v1.174.0/aws-sam-cli-linux-arm64.zip"]);
  });

  test("固定と違う版を答えれば ng で exit 1", async () => {
    const p = place({ answers: { node: "v24.1.3" } });
    expect(await main(["NODE_VERSION"], p.deps)).toBe(1);
    expect(p.logs).toEqual(["tool-run: NODE_VERSION node --version => 24.1.3 ng"]);
  });

  test("版を答えない（出力が空・exit 非 0）道具は 答えなし ng で exit 1", async () => {
    const empty = place({ answers: { node: "" } });
    expect(await main(["NODE_VERSION"], empty.deps)).toBe(1);
    expect(empty.logs).toEqual(["tool-run: NODE_VERSION node --version => 答えなし ng"]);
    // docker-compose is not among the fake's tools: exit 127, and what a failed tool prints is not read
    const failed = place();
    expect(await main(["COMPOSE_VERSION", "NODE_VERSION"], failed.deps)).toBe(1);
    expect(failed.logs[0]).toBe("tool-run: COMPOSE_VERSION docker-compose version => 答えなし ng");
    expect(failed.logs[1]).toEndWith("ok");
  });

  test("環境に認証の値があれば何も動かさず exit 2", async () => {
    for (const env of ["GH_TOKEN", "AWS_ACCESS_KEY_ID"]) {
      const p = place({ env: { [env]: "x" } });
      expect(await main(["NODE_VERSION", "SAM_VERSION"], p.deps)).toBe(2);
      expect([p.ran, p.fetched]).toEqual([[], []]);
      expect(p.logs).toEqual([`tool-run: 動かさない（環境に ${env} がある）`]);
    }
    for (const d of [".config/gh", ".switchboard", ".aws"]) {
      const p = place();
      mkdirSync(join(p.home, d, "sub"), { recursive: true });
      writeFileSync(join(p.home, d, "sub", "file"), "");
      expect(await main(["NODE_VERSION", "SAM_VERSION"], p.deps)).toBe(2);
      expect([p.ran, p.fetched]).toEqual([[], []]);
    }
  });

  // the build's setup leaves the aws CLI's ~/.aws/cli/cache/session.db in the steps' home; a cached role credential is a *.json beside it
  test("~/.aws は aws CLI の session.db だけなら動かし、同じ場所の json があれば動かさない", async () => {
    const p = place();
    mkdirSync(join(p.home, ".aws/cli/cache"), { recursive: true });
    writeFileSync(join(p.home, ".aws/cli/cache/session.db"), "");
    expect(await main(["NODE_VERSION"], p.deps)).toBe(0);
    writeFileSync(join(p.home, ".aws/cli/cache/0a1b.json"), "{}");
    p.ran.length = 0;
    expect(await main(["NODE_VERSION"], p.deps)).toBe(2);
    expect(p.ran).toEqual([]);
  });

  test("uid 0 では何も動かさず exit 2", async () => {
    const p = place({ uid: 0 });
    expect(await main(["NODE_VERSION", "SAM_VERSION"], p.deps)).toBe(2);
    expect([p.ran, p.fetched]).toEqual([[], []]);
  });

  test("SAM の zip の sha256 が SAM_SHA256 と違えば展開も実行もしない", async () => {
    const p = place({ samSha: "0".repeat(64) });
    expect(await main(["SAM_VERSION"], p.deps)).toBe(1);
    expect(p.ran.map((a) => a[0])).toEqual(["uname"]);
    expect(p.logs).toEqual(["tool-run: SAM_VERSION sam --version => 答えなし（sha256 が SAM_SHA256 と違う） ng"]);
  });

  test("知らない名前・名前なしは何も動かさず exit 2", async () => {
    const p = place();
    expect(await main(["NODE_VERSION", "NOPE_VERSION"], p.deps)).toBe(2);
    expect(await main([], p.deps)).toBe(2);
    expect(p.ran).toEqual([]);
  });

  test("固定の行が読めない道具は動かさずに ng（npx が最新の版を取りに行かない）", async () => {
    const p = place();
    writeFileSync(join(p.deps.dir, "aws/host/devtools.sh"), "PLAYWRIGHT_MCP_VERSION=0.0.86 # note\n");
    expect(await main(["PLAYWRIGHT_MCP_VERSION"], p.deps)).toBe(1);
    expect(p.ran).toEqual([]);
    expect(p.logs[0]).toEndWith("=> 答えなし（固定の行が読めない） ng");
  });

  test("取ってこられない・ファイルが読めないときは答えなしと分けて exit 2", async () => {
    const p = place();
    p.deps.fetchBytes = async () => {
      throw new Error("github.com answered 503");
    };
    expect(await main(["SAM_VERSION", "NODE_VERSION"], p.deps)).toBe(2);
    expect(p.logs).toEqual(["tool-run: 判定できない（github.com answered 503）"]);
  });

  test("cosign は COSIGN_SHA256 と照らして ok、Bun は image の bun --version を答えで照らす", async () => {
    const p = place();
    expect(await main(["COSIGN_VERSION", "BUN_VERSION"], p.deps)).toBe(0);
    expect(p.logs).toEqual(["tool-run: COSIGN_VERSION cosign version => 3.1.6 ok", "tool-run: BUN_VERSION bun --version => 1.4.5 ok"]);
    expect(p.fetched).toEqual(["https://github.com/sigstore/cosign/releases/download/v3.1.6/cosign-linux-arm64"]);
    expect(p.ran.some((a) => a[0]!.endsWith("/cosign") && a[1] === "version")).toBe(true);
    // a bun that answers another version is ng, and the pin's line in the Dockerfile is what is read
    const other = place({ answers: { bun: "1.4.4" } });
    expect(await main(["BUN_VERSION"], other.deps)).toBe(1);
    expect(other.logs).toEqual(["tool-run: BUN_VERSION bun --version => 1.4.4 ng"]);
  });

  test("cosign の sha256 が COSIGN_SHA256 と違えば展開せず実行もしない、arm64 でなければ取らない", async () => {
    const bad = place({ cosignSha: "0".repeat(64) });
    expect(await main(["COSIGN_VERSION"], bad.deps)).toBe(1);
    expect(bad.ran.map((a) => a[0])).toEqual(["uname"]);
    expect(bad.logs).toEqual(["tool-run: COSIGN_VERSION cosign version => 答えなし（sha256 が COSIGN_SHA256 と違う） ng"]);
    const x86 = place({ answers: { uname: "x86_64" } });
    expect(await main(["COSIGN_VERSION"], x86.deps)).toBe(1);
    expect(x86.fetched).toEqual([]);
    expect(x86.logs).toEqual(["tool-run: COSIGN_VERSION cosign version => 答えなし（arm64 の物を動かせない（x86_64）） ng"]);
  });

  test("TOOL_RUNS のキーは PIN_FILES のキーと同じ", () => {
    expect(Object.keys(TOOL_RUNS).sort()).toEqual(Object.keys(PIN_FILES).sort());
  });
});
