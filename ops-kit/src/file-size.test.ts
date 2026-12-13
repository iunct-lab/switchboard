// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { CONFIG_ENV, fileSizeOf, type FileSize } from "./config.ts";
import { check, isTest, lineCount, measure, raisedAgainst, runFileSize, stillOverIn } from "./file-size.ts";

const fileSize = (over: Partial<FileSize> = {}): FileSize => ({
  roots: ["packages/core/src"],
  extensions: [".ts", ".tsx"],
  sourceLimit: 1000,
  testLimit: 2000,
  stillOver: {},
  ...over,
});

const settings = (stillOver: Record<string, number>) => JSON.stringify({ fileSize: { roots: ["packages/core/src"], extensions: [".ts", ".tsx"], sourceLimit: 1000, testLimit: 2000, stillOver } });

describe("file-size: the limits", () => {
  test("a source file of 1,001 lines fails and one of 1,000 passes; a test file of 2,001 fails and one of 2,000 passes", () => {
    const fs = fileSize();
    expect(check([{ path: "packages/core/src/a.ts", lines: 1000 }, { path: "apps/web/src/components/A.tsx", lines: 1000 }, { path: "packages/core/src/a.test.ts", lines: 2000 }], fs)).toEqual([]);
    expect(check([{ path: "packages/core/src/a.ts", lines: 1001 }], fs)).toEqual(["packages/core/src/a.ts: 1001 lines > 1000 (a source file): split it by feature"]);
    expect(check([{ path: "packages/core/src/a.test.ts", lines: 2001 }], fs)).toEqual(["packages/core/src/a.test.ts: 2001 lines > 2000 (a test file): split it by feature"]);
  });

  test("a test file is named with .test. or .spec., ends in _test.<extension>, or starts with test_; a helper the tests share is a source file", () => {
    expect(isTest("apps/web/src/a.test.tsx")).toBe(true);
    expect(isTest("packages/core/src/a.spec.ts")).toBe(true);
    expect(isTest("packages/core/src/a_test.ts")).toBe(true);
    expect(isTest("packages/core/src/test_a.ts")).toBe(true);
    expect(isTest("packages/core/src/api-test-harness.ts")).toBe(false);
    expect(isTest("packages/core/src/testing/a.ts")).toBe(false);
  });

  test("a listed file has exactly its ceiling's lines: above fails, below fails until the ceiling is lowered; an entry of a file within the limit or gone fails", () => {
    const fs = fileSize({ stillOver: { "packages/core/src/big.ts": 3000 } });
    expect(check([{ path: "packages/core/src/big.ts", lines: 3000 }], fs)).toEqual([]);
    expect(check([{ path: "packages/core/src/big.ts", lines: 1200 }], fs)).toEqual(["packages/core/src/big.ts: 1200 lines is under its ceiling 3000: lower the ceiling to 1200 in fileSize.stillOver (ops.config.json)"]);
    expect(check([{ path: "packages/core/src/big.ts", lines: 3001 }], fs)).toEqual(["packages/core/src/big.ts: 3001 lines > its ceiling 3000 (the limit is 1000; the ceiling only goes down)"]);
    expect(check([{ path: "packages/core/src/big.ts", lines: 1000 }], fs)).toEqual(["packages/core/src/big.ts: 1000 lines is within the limit of 1000: remove its entry from fileSize.stillOver (ops.config.json)"]);
    expect(check([], fs)).toEqual(["packages/core/src/big.ts: not there any more: remove its entry from fileSize.stillOver (ops.config.json)"]);
  });

  test("lines count as wc -l does, and measure reads the files of the given extensions under the roots only", () => {
    expect([lineCount(""), lineCount("a\n"), lineCount("a\nb"), lineCount("a\nb\n")]).toEqual([0, 1, 1, 2]);
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size."));
    try {
      mkdirSync(join(dir, "src/components"), { recursive: true });
      mkdirSync(join(dir, "src/node_modules/x"), { recursive: true });
      mkdirSync(join(dir, "other"), { recursive: true });
      writeFileSync(join(dir, "src/a.ts"), "x\n".repeat(1001));
      writeFileSync(join(dir, "src/components/B.tsx"), "x\n".repeat(3));
      writeFileSync(join(dir, "src/styles.css"), "x\n".repeat(5000));
      writeFileSync(join(dir, "src/node_modules/x/c.ts"), "x\n".repeat(5000));
      writeFileSync(join(dir, "other/d.ts"), "x\n".repeat(5000));
      const files = measure(dir, ["src"], [".ts", ".tsx"]);
      expect(files).toEqual([{ path: "src/a.ts", lines: 1001 }, { path: "src/components/B.tsx", lines: 3 }]);
      expect(check(files, fileSize({ roots: ["src"] }))).toEqual(["src/a.ts: 1001 lines > 1000 (a source file): split it by feature"]);
      expect(measure(dir, ["src"], [])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("file-size: the base's list", () => {
  test("against the base's list a ceiling may go down or go away, never up, and no entry is added", () => {
    const base = { "packages/core/src/big.ts": 3000, "apps/web/src/B.tsx": 1500 };
    expect(raisedAgainst(base, base)).toEqual([]);
    expect(raisedAgainst({ "packages/core/src/big.ts": 2999 }, base)).toEqual([]);
    expect(raisedAgainst({ "packages/core/src/big.ts": 3001, "apps/web/src/B.tsx": 1500 }, base)).toEqual(["packages/core/src/big.ts: its ceiling 3001 > the base's 3000: a ceiling only goes down"]);
    expect(raisedAgainst({ ...base, "packages/core/src/new.ts": 1100 }, base)).toEqual(["packages/core/src/new.ts: added to fileSize.stillOver (the base's list does not have it): nothing is added to the list, split the file"]);
  });

  test("the list is read from a settings text: a fileSize's stillOver, an empty one, no fileSize at all, and a text that is not one", () => {
    expect(stillOverIn(JSON.stringify({ fileSize: { roots: [], extensions: [], sourceLimit: 1000, testLimit: 2000, stillOver: { "a.ts": 1200 } } }))).toEqual({ "a.ts": 1200 });
    expect(stillOverIn(JSON.stringify({ fileSize: { roots: [], extensions: [], sourceLimit: 1000, testLimit: 2000, stillOver: {} } }))).toEqual({});
    expect(stillOverIn(JSON.stringify({ envPrefix: "OPSKIT" }))).toEqual({});
    expect(stillOverIn("{nope")).toBeNull();
    expect(stillOverIn("[]")).toBeNull();
    expect(stillOverIn(JSON.stringify({ fileSize: { roots: [] } }))).toBeNull();
  });
});

describe("file-size: the run", () => {
  const git = (dir: string, ...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  };
  // the checkout's state: its ops.config.json with this list, and each file with this many lines
  const put = (dir: string, list: Record<string, number>, lines: Record<string, number>) => {
    writeFileSync(join(dir, "ops.config.json"), settings(list));
    for (const [p, n] of Object.entries(lines)) writeFileSync(join(dir, p), "x\n".repeat(n));
  };

  test("a checkout with files over the limit: each is a warning (exit 0), the ceilings are compared with the base's ops.config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size."));
    try {
      mkdirSync(join(dir, "packages/core/src"), { recursive: true });
      put(dir, { "packages/core/src/big.ts": 1200 }, { "packages/core/src/big.ts": 1200, "packages/core/src/other.ts": 900 });
      git(dir, "init", "-q");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "base");
      const fs = fileSize({ roots: ["packages/core/src"], stillOver: { "packages/core/src/big.ts": 1200 } });
      expect(runFileSize(dir, fs, { env: { FILE_SIZE_BASE_REF: "HEAD" } })).toEqual({
        code: 0,
        lines: ["the ceilings are compared with HEAD", "files: 2 / over: 0 (warnings, not failures) / still over (listed): 1"],
      });
      // the file grows and its ceiling is raised to match: the raise is warned about against the base
      const grown = fileSize({ roots: ["packages/core/src"], stillOver: { "packages/core/src/big.ts": 1300 } });
      put(dir, { "packages/core/src/big.ts": 1300 }, { "packages/core/src/big.ts": 1300 });
      expect(runFileSize(dir, grown, { env: { FILE_SIZE_BASE_REF: "HEAD" } })).toEqual({
        code: 0,
        lines: [
          "warning: file-size: packages/core/src/big.ts: its ceiling 1300 > the base's 1200: a ceiling only goes down",
          "the ceilings are compared with HEAD",
          "files: 2 / over: 1 (warnings, not failures) / still over (listed): 1",
        ],
      });
      // another file goes over the limit and is put on the list: a warning, since the base's list does not have it
      const added = fileSize({ roots: ["packages/core/src"], stillOver: { "packages/core/src/big.ts": 1200, "packages/core/src/other.ts": 1001 } });
      put(dir, { "packages/core/src/big.ts": 1200 }, { "packages/core/src/big.ts": 1200, "packages/core/src/other.ts": 1001 });
      expect(runFileSize(dir, added, { env: { FILE_SIZE_BASE_REF: "HEAD" } }).lines[0]).toBe("warning: file-size: packages/core/src/other.ts: added to fileSize.stillOver (the base's list does not have it): nothing is added to the list, split the file");
      // a file that shrank is warned about until its ceiling follows
      const shrunk = fileSize({ roots: ["packages/core/src"], stillOver: { "packages/core/src/big.ts": 1200 } });
      put(dir, { "packages/core/src/big.ts": 1200 }, { "packages/core/src/big.ts": 1100 });
      expect(runFileSize(dir, shrunk, { env: { FILE_SIZE_BASE_REF: "HEAD" } }).lines[0]).toBe("warning: file-size: packages/core/src/big.ts: 1100 lines is under its ceiling 1200: lower the ceiling to 1100 in fileSize.stillOver (ops.config.json)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a base that cannot be read fails with the reason in one line; a base without ops.config.json is compared with an empty list", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size."));
    try {
      mkdirSync(join(dir, "packages/core/src"), { recursive: true });
      writeFileSync(join(dir, "packages/core/src/big.ts"), "x\n".repeat(1100));
      git(dir, "init", "-q");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "base without settings");
      const fs = fileSize({ roots: ["packages/core/src"], stillOver: { "packages/core/src/big.ts": 1100 } });
      const none = runFileSize(dir, fs, { env: { FILE_SIZE_BASE_REF: "no-such-ref" } });
      expect(none.code).toBe(1);
      expect(none.lines[0]).toBe("the ceilings cannot be compared with the base's (no-such-ref:ops.config.json: no such commit (no-such-ref))");
      expect(none.lines[1]).toBe("files: 1 / over: 0 (warnings, not failures) / still over (listed): 1");
      // the base's commit has no ops.config.json: the list is empty, so the listed file is "added"
      const empty = runFileSize(dir, fs, { env: { FILE_SIZE_BASE_REF: "HEAD" } });
      expect(empty.code).toBe(0);
      expect(empty.lines[0]).toBe("warning: file-size: packages/core/src/big.ts: added to fileSize.stillOver (the base's list does not have it): nothing is added to the list, split the file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FILE_SIZE_BASE_LIST is the base's list where there is no git: a ceiling above it is a warning (exit 0); a value that is not such a JSON fails (exit 1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size."));
    try {
      mkdirSync(join(dir, "packages/core/src"), { recursive: true });
      writeFileSync(join(dir, "packages/core/src/big.ts"), "x\n".repeat(1200));
      const fs = fileSize({ roots: ["packages/core/src"], stillOver: { "packages/core/src/big.ts": 1200 } });
      expect(runFileSize(dir, fs, { env: { FILE_SIZE_BASE_LIST: JSON.stringify({ "packages/core/src/big.ts": 1200 }) } })).toEqual({
        code: 0,
        lines: ["the ceilings are compared with FILE_SIZE_BASE_LIST", "files: 1 / over: 0 (warnings, not failures) / still over (listed): 1"],
      });
      expect(runFileSize(dir, fs, { env: { FILE_SIZE_BASE_LIST: JSON.stringify({ "packages/core/src/big.ts": 1199 }) } }).lines[0]).toBe("warning: file-size: packages/core/src/big.ts: its ceiling 1200 > the base's 1199: a ceiling only goes down");
      const notJson = runFileSize(dir, fs, { env: { FILE_SIZE_BASE_LIST: "{nope" } });
      expect(notJson.code).toBe(1);
      expect(notJson.lines[0]).toStartWith("the ceilings cannot be compared with the base's (FILE_SIZE_BASE_LIST: not JSON (");
      expect(runFileSize(dir, fs, { env: { FILE_SIZE_BASE_LIST: "[1200]" } }).lines[0]).toBe("the ceilings cannot be compared with the base's (FILE_SIZE_BASE_LIST: not a JSON object of path → ceiling)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("settings from OPS_KIT_CONFIG are not compared with a base (exit 0, said in one line); no fileSize in the settings is skipped", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size."));
    const other = mkdtempSync(join(tmpdir(), "ops-kit.file-size.cfg."));
    const oldEnv = process.env[CONFIG_ENV];
    try {
      mkdirSync(join(dir, "packages/core/src"), { recursive: true });
      writeFileSync(join(dir, "packages/core/src/big.ts"), "x\n".repeat(1100));
      writeFileSync(join(other, "ops.config.json"), settings({}));
      process.env[CONFIG_ENV] = join(other, "ops.config.json");
      const found = fileSizeOf(dir);
      expect(found?.fromCheckout).toBe(false);
      const r = runFileSize(dir, found!.fileSize, { fromCheckout: false, env: {} });
      expect(r.code).toBe(0);
      expect(r.lines).toEqual([
        "warning: file-size: packages/core/src/big.ts: 1100 lines > 1000 (a source file): split it by feature",
        "the ceilings are not compared with a base: the settings come from OPS_KIT_CONFIG, and the checkout's history holds no list of them",
        "files: 1 / over: 1 (warnings, not failures) / still over (listed): 0",
      ]);
      writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ envPrefix: "OPSKIT" }));
      expect(fileSizeOf(dir)).toBeNull();
    } finally {
      if (oldEnv === undefined) delete process.env[CONFIG_ENV];
      else process.env[CONFIG_ENV] = oldEnv;
      rmSync(dir, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("file-size: the command and the paths", () => {
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, undefined, (l) => out.push(l), (l) => err.push(l), async () => {}, { ...process.env, BACKLOG_URL: undefined });
    return { code, out, err };
  };

  test("the command says skipped in one line and exits 0 without fileSize, exits 2 when the settings cannot be read, and runs the settings --config names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size.cli."));
    try {
      writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ envPrefix: "OPSKIT" }));
      expect(await run(["file-size", "--config", join(dir, "ops.config.json")])).toEqual({ code: 0, out: ["file-size: skipped (no fileSize in the settings)"], err: [] });
      writeFileSync(join(dir, "broken.json"), "{");
      const broken = await run(["file-size", "--config", join(dir, "broken.json")]);
      expect(broken.code).toBe(2);
      expect(broken.err[0]).toStartWith("file-size: ");
      mkdirSync(join(dir, "packages/core/src"), { recursive: true });
      writeFileSync(join(dir, "packages/core/src/big.ts"), "x\n".repeat(1100));
      writeFileSync(join(dir, "named.json"), settings({}));
      const named = await run(["file-size", "--config", join(dir, "named.json")]);
      expect(named.out[0]).toBe("warning: file-size: packages/core/src/big.ts: 1100 lines > 1000 (a source file): split it by feature");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a root written with a trailing slash names the same files as one without", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size.slash."));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/a.ts"), "x\n");
      expect(measure(dir, ["src/"], [".ts"])).toEqual(measure(dir, ["src"], [".ts"]));
      expect(measure(dir, ["src/"], [".ts"]).map((f) => f.path)).toEqual(["src/a.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with settings from OPS_KIT_CONFIG, the roots are read from the checkout's root even when run in a folder below it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.file-size.sub."));
    const other = mkdtempSync(join(tmpdir(), "ops-kit.file-size.cfg."));
    const oldEnv = process.env[CONFIG_ENV];
    try {
      mkdirSync(join(dir, ".git"));
      mkdirSync(join(dir, "packages/core/src"), { recursive: true });
      writeFileSync(join(other, "ops.config.json"), settings({}));
      process.env[CONFIG_ENV] = join(other, "ops.config.json");
      expect(fileSizeOf(join(dir, "packages/core"))?.root).toBe(dir);
    } finally {
      if (oldEnv === undefined) delete process.env[CONFIG_ENV];
      else process.env[CONFIG_ENV] = oldEnv;
      rmSync(dir, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});
