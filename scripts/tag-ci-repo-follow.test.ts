// test-reads: scripts/setup/request_issue.sh .github/workflows/ci.yml scripts/ci.ts
/**
 * tag-ci's follow-up with --repo against real inputs: bun's timed `(fail)` lines, Releases with no mark or a pass between,
 * a request the app has not numbered yet, another repository's checkout. Only outside services are faked (gh / git, the app's API).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { runBacklog } from "../ops-kit/src/backlog-client";
import { NO_HOST } from "../ops-kit/src/secrets";
import { fileDepsFor, fileRequest, openRequests, type Filed } from "./file-request";
import { failLines } from "./local-ci";
import { historyOf, recordsOf } from "./tag-ci-records.fake";
import { classifyCause, followUp, resultSection, tagCi, type FollowDeps, type TagCiDeps, type TagCiEntry } from "./tag-ci";

const shaOf = (tag: string) => tag.replace(/\D/g, "").padEnd(40, "a");

/** followUp with --repo over the given Release bodies (newest first). */
async function follow(releases: Array<[string, string]>, newest: Omit<TagCiEntry, "sha">, walking = false, results: FollowDeps["results"] = recordsOf(() => releases.map(([, b]) => b)), history?: FollowDeps["history"]) {
  const filed: string[] = [];
  const printed: string[] = [];
  // the record holds the jobs that ended: not the run that just wrote the newest tag's last section
  const ended = releases.map(([t, b]) => (t === newest.tag && newest.ran ? b.slice(0, b.lastIndexOf("## CI")) : b));
  const d: FollowDeps = {
    results,
    history: history ?? historyOf(() => ended),
    sh: async (cmd) => {
      if (cmd.includes("tag")) return releases.map(([t]) => t).join("\n");
      if (cmd.includes("rev-parse")) return shaOf(cmd.at(-1)!.replace("^{commit}", ""));
      if (cmd.includes("log")) return "";
      return releases.find(([t]) => t === cmd[3])![1];
    },
    log: () => undefined,
    file: async (r): Promise<Filed> => (filed.push(r.title), { filed: 1 }),
    comment: async () => undefined,
    close: async () => undefined,
    open: async () => [],
    text: async () => "",
    print: (t) => void printed.push(t),
    walking,
  };
  await followUp([{ ...newest, sha: shaOf(newest.tag) }], "o/r", "/repo", false, d, "2026-11-30", NO_HOST);
  return { filed, printed };
}

const fail = (tag: string, fails: string[], step = "bun test") => resultSection({ sha: shaOf(tag), ok: false, step, fails }, NO_HOST);
const pass = (tag: string) => resultSection({ sha: shaOf(tag), ok: true }, NO_HOST);

describe("--repo follow-up", () => {
  test("AC1: the same bun test failing twice files a request (bun's own (fail) lines carry the elapsed time)", async () => {
    const before = failLines("(fail) grp > broken [0.12ms]\n");
    const now = failLines("(fail) grp > broken [0.31ms]\n");
    const r = await follow(
      [["v2.0.0", fail("v2.0.0", now)], ["v1.0.0", fail("v1.0.0", before)]],
      { tag: "v2.0.0", result: "fail", ran: true, step: "bun test", fails: now },
    );
    expect(r.filed).toHaveLength(1);
  });

  test("the result before is the app's record: a pass written after the fail in the older Release does not hide the repeat", async () => {
    const lines = ["(fail) a"];
    const releases: Array<[string, string]> = [["v2.0.0", fail("v2.0.0", lines)], ["v1.0.0", `${fail("v1.0.0", lines)}\n${pass("v1.0.0")}`]];
    const newest = { tag: "v2.0.0", result: "fail" as const, ran: true, step: "bun test", fails: lines };
    const record = (v1: "pass" | "fail"): FollowDeps["results"] => async () => new Map([[shaOf("v2.0.0"), "fail" as const], [shaOf("v1.0.0"), v1]]);
    const history: FollowDeps["history"] = async (_r, sha) => (sha === shaOf("v1.0.0") ? { last: "fail", before: null, lastFailed: { step: "bun test", fails: lines } } : { last: null, before: null });
    expect((await follow(releases, newest, false, record("fail"), history)).filed).toHaveLength(1);
    expect((await follow(releases, newest, false, record("pass"))).filed).toEqual([]);
  });

  test("the same commit judged twice: the result before is the app's record, whatever the line in the Release says", async () => {
    const lines = ["(fail) a"];
    const newest = { tag: "v2.0.0", result: "fail" as const, step: "bun test", fails: lines };
    const nothing: FollowDeps["results"] = async () => new Map();
    for (const ran of [true, false]) {
      const failed = (r: "pass" | "fail") => (r === "fail" ? { step: "bun test", fails: lines } : undefined);
      // a run that judged it now is not in the record yet; a result read from the record is its last one
      const record = (before: "pass" | "fail"): FollowDeps["history"] => async () => (ran ? { last: before, before: null, lastFailed: failed(before) } : { last: "fail", before, lastFailed: failed("fail"), beforeFailed: failed(before) });
      const releases = (line: "pass" | "fail"): Array<[string, string]> => [["v2.0.0", fail("v2.0.0", lines).replace("[tag-ci] fail", `[tag-ci] ${line}`) + fail("v2.0.0", lines)]];
      expect((await follow(releases("fail"), { ...newest, ran }, false, nothing, record("pass"))).filed).toEqual([]);
      expect((await follow(releases("pass"), { ...newest, ran }, false, nothing, record("fail"))).filed).toHaveLength(1);
    }
  });

  test("the failed step and lines compared are the app's record: a rewritten Release changes nothing, and a record without them files nothing", async () => {
    const same = { step: "bun test", fails: ["(fail) a"] };
    const other = { step: "bun test", fails: ["(fail) b"] };
    const results: FollowDeps["results"] = async () => new Map([[shaOf("v2.0.0"), "fail" as const], [shaOf("v1.0.0"), "fail" as const]]);
    for (const ran of [true, false]) {
      const newest = { tag: "v2.0.0", result: "fail" as const, ran, ...(ran ? same : {}) };
      const record = (v1: typeof same | undefined, v2: typeof same | null = same): FollowDeps["history"] => async (_r, sha) =>
        sha === shaOf("v1.0.0") ? { last: "fail", before: null, lastFailed: v1 } : ran ? { last: null, before: null } : { last: "fail", before: null, lastFailed: v2 ?? undefined };
      const written = (v2: string[], v1: string[]): Array<[string, string]> => [["v2.0.0", fail("v2.0.0", v2)], ["v1.0.0", fail("v1.0.0", v1)]];
      // the Releases say another failure, the record the same one: filed, with the record's lines
      expect((await follow(written(["(fail) x"], ["(fail) y"]), newest, false, results, record(same))).filed).toHaveLength(1);
      // the Releases say the same failure, the record another one
      expect((await follow(written(["(fail) a"], ["(fail) a"]), newest, false, results, record(other))).filed).toEqual([]);
      // a tag judged before the lines were kept: not known to be the same failure
      const old = await follow(written(["(fail) a"], ["(fail) a"]), newest, false, results, record(undefined));
      expect([old.filed, old.printed.length]).toEqual([[], 1]);
      if (!ran) expect((await follow(written(["(fail) a"], ["(fail) a"]), newest, false, results, record(same, null))).filed).toEqual([]);
    }
  });

  test("AC1: after the walk, the result marked before is read past a tag with no mark; during the walk it is not", async () => {
    const releases: Array<[string, string]> = [["v3.0.0", fail("v3.0.0", ["(fail) a"])], ["v2.0.0", "- no result"], ["v1.0.0", fail("v1.0.0", ["(fail) a"])]];
    const newest = { tag: "v3.0.0", result: "fail" as const, ran: true, step: "bun test", fails: ["(fail) a"] };
    // the walk may still judge v2: nothing is filed yet
    const during = await follow(releases, newest, true);
    expect(during.filed).toEqual([]);
    expect(during.printed).toHaveLength(1);
    // v2 stayed unjudged (the walk was cut there, or --sha judged v3 alone): v1's mark is the result before
    expect((await follow(releases, newest)).filed).toHaveLength(1);
  });

  test("AC2: the same tag passed on the run before (--sha rerun): the first fail after it files nothing", async () => {
    const r = await follow(
      [["v2.0.0", pass("v2.0.0") + fail("v2.0.0", ["(fail) a"])], ["v1.0.0", fail("v1.0.0", ["(fail) a"])]],
      { tag: "v2.0.0", result: "fail", ran: true, step: "bun test", fails: ["(fail) a"] },
    );
    expect(r.filed).toEqual([]);
  });

  test("AC3: a request the app has not numbered yet is reported by its localId", async () => {
    // the real `ops-kit backlog create` line of a GitHub-synced workspace; only the app's API is faked
    const out: string[] = [];
    const api = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/syncs")) return Response.json({ syncs: [{ workspaceId: "w", repository: "o/r", backlog: "github", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } }] });
      if (init?.method === "POST") return Response.json({ localId: "local-abc", number: null });
      return Response.json({});
    }) as typeof fetch;
    await runBacklog(["create", "--title", "t", "--label", "type:request"], { BACKLOG_URL: "http://app/api/backlog", GH_REPO: "o/r" }, { out: (s) => out.push(s), err: () => undefined }, { fetch: api });
    const logs: string[] = [];
    const releases: Record<string, string> = { "v2.0.0": fail("v2.0.0", ["(fail) a"]), "v1.0.0": fail("v1.0.0", ["(fail) a"]) };
    await followUp([{ tag: "v2.0.0", sha: shaOf("v2.0.0"), result: "fail", ran: true, step: "bun test", fails: ["(fail) a"] }], "o/r", "/repo", false, {
      sh: async (cmd) => (cmd.includes("tag") ? "v2.0.0\nv1.0.0" : cmd.includes("rev-parse") ? shaOf(cmd.at(-1)!.replace("^{commit}", "")) : cmd.includes("log") ? "" : releases[cmd[3]!]!),
      results: recordsOf(() => Object.values(releases)),
      history: historyOf(() => [releases["v1.0.0"]]),
      log: (l) => void logs.push(l),
      file: (req) => fileRequest(req, { env: { BACKLOG_URL: "x" }, records: async () => ({ issues: [] }), out: () => undefined, exec: async (cmd) => ({ code: 0, out: cmd[0] === "bash" ? `${out.join("\n")}\n` : "{}" }) }),
      comment: async () => undefined, close: async () => undefined, open: async () => [], text: async () => "", print: () => undefined,
    }, "2026-11-30", NO_HOST);
    expect(logs.filter((l) => l.startsWith("要望:"))).toEqual(["要望: local-abc（分類: コードの失敗）"]);
  });

  test("the open requests are read from --repo even when this process has another GH_REPO", async () => {
    const saved = process.env.GH_REPO;
    process.env.GH_REPO = "other/repo";
    try {
      const asked: string[] = [];
      const deps = fileDepsFor("o/target");
      await openRequests({ ...deps, env: { ...deps.env, BACKLOG_URL: undefined }, exec: async (cmd) => (asked.push(cmd.join(" ")), { out: "", code: 0 }) });
      expect(asked[0]).toContain("repos/o/target/issues");
    } finally {
      if (saved === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = saved;
    }
  });

  test("AC1: in another repository's Task without SWITCHBOARD_PROJECT_URL, request_issue.sh gets as far as the app", () => {
    const dir = mkdtempSync(join(tmpdir(), "other-repo."));
    try {
      Bun.spawnSync(["git", "init", "-q", dir]);
      Bun.spawnSync(["bash", "-c", 'printf "x" > "$1/body.md"', "_", dir]);
      const env = { ...process.env, GH_REPO: "o/target", BACKLOG_URL: "http://127.0.0.1:1/api/backlog" } as Record<string, string | undefined>;
      delete env.SWITCHBOARD_PROJECT_URL;
      const p = Bun.spawnSync(["bash", join(import.meta.dir, "./setup/request_issue.sh"), "t", join(dir, "body.md")], { cwd: dir, env, stderr: "pipe", stdout: "pipe" });
      expect(p.stderr.toString()).not.toContain("SWITCHBOARD_PROJECT_URL=<この Project の URL> を付けて");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AC3: the class comes from the step and the lines it kept (failLines)", () => {
    // an off-host build that could not run keeps its end: the host's
    expect(classifyCause("bun install --frozen-lockfile", failLines("sb-offload: exit 1（ビルドの失敗）\n"))).toBe("ホストに足りないもの");
    // a failed test (a path or ENOENT in its name too), a measure over its ceiling, a hung run cut: the code's
    expect(classifyCause("bun test", failLines("(fail) reads ENOENT > Cannot find module x [1.00ms]\n"))).toBe("コードの失敗");
    expect(classifyCause("bun scripts/perf-ratchet.ts check", failLines("over: launch.ms = 900 > 800\n"))).toBe("コードの失敗");
    expect(classifyCause("bun test", failLines("sb-offload: exit 124（時間切れ）\n"))).toBe("コードの失敗");
    // no line kept: the repository's own bun command is the code's (a type error), another program the host's (a command it lacks)
    expect(classifyCause("bun run typecheck", failLines("scripts/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n"))).toBe("コードの失敗");
    expect(classifyCause("sam validate --lint --template-file aws/template.yaml", failLines("bash: line 1: sam: command not found\n"))).toBe("ホストに足りないもの");
  });

});

const ciYml = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
const ciTs = await Bun.file(new URL("./ci.ts", import.meta.url)).text();
const CACHE = mkdtempSync(join(tmpdir(), "sb-review-tag-ci-"));
afterAll(() => rmSync(CACHE, { recursive: true, force: true }));


/** `--repo` run as `main` wires it: followUp from onNewest during the walk, and again after it. */
async function runRepo(tags: Array<{ tag: string; body: string; fails?: boolean }>) {
  const bodies = new Map(tags.map((t) => [t.tag, t.body]));
  const tagOfDir = (dir: string) => /switchboard\.tag-ci-(v\d+\.\d+\.\d+)\./.exec(dir)?.[1] ?? "?";
  const filed: string[] = [];
  const logs: string[] = [];
  const d: TagCiDeps = {
    results: recordsOf(() => bodies.values()),
    sh: async (cmd, _cwd, input) => {
      const c = cmd.join(" ");
      if (c.includes(" tag -l ")) return tags.map((t) => t.tag).join("\n");
      if (c.includes(" rev-parse ")) return shaOf(cmd.at(-1)!.replace("^{commit}", ""));
      if (c.startsWith("gh release view")) return bodies.get(cmd[3]!)!;
      if (c.startsWith("gh release edit")) { bodies.set(cmd[3]!, input!); return ""; }
      if (cmd.includes("worktree") && cmd.includes("add")) {
        const dir = cmd[cmd.indexOf("--detach") + 1]!;
        await Bun.write(`${dir}/.github/workflows/ci.yml`, ciYml);
        await Bun.write(`${dir}/scripts/ci.ts`, ciTs);
      }
      return "";
    },
    step: async (script, cwd) => {
      const fails = tags.find((t) => t.tag === tagOfDir(cwd))?.fails;
      return fails && script.trim() === "bun test" ? { code: 1, output: "(fail) a > b\n1 fail" } : { code: 0, output: "ok" };
    },
    log: () => undefined,
    slot: (_n, fn) => fn(),
  };
  const ended = [...bodies.values()];
  const follow: FollowDeps = {
    results: d.results,
    history: historyOf(() => ended),
    sh: d.sh,
    log: (l) => void logs.push(l),
    file: async (r): Promise<Filed> => (filed.includes(r.title) ? { open: "#100" } : (filed.push(r.title), { filed: 100 })),
    comment: async () => undefined,
    close: async () => undefined,
    open: async () => [],
    text: async () => "",
    print: () => undefined,
  };
  // as main wires it: from onNewest during the walk, and again after it
  const report = (entries: TagCiEntry[], walking = false) => followUp(entries, "o/r", "/repo", false, { ...follow, walking }, "2026-11-30", NO_HOST);
  const entries = await tagCi({ ...d, onNewest: (e) => report(e, true) }, "o/r", "/repo", CACHE, NO_HOST);
  await report(entries);
  return { filed, logs, entries };
}

const marked = (tag: string) => resultSection({ sha: shaOf(tag), ok: false, step: "bun test", fails: ["(fail) a > b"] }, NO_HOST);

describe("--repo follow-up during the walk", () => {
  test("AC2: the tag before has no result yet and passes in this same walk: the newest tag's fail is a first fail, nothing is filed", async () => {
    const r = await runRepo([{ tag: "v3.0.0", body: "", fails: true }, { tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: marked("v1.0.0") }]);
    expect(r.entries.map((e) => `${e.tag} ${e.result} ${e.ran}`)).toEqual(["v3.0.0 fail true", "v2.0.0 pass true"]);
    expect(r.filed).toEqual([]);
  });

  test("AC1: a walk cut at the tag before leaves it unjudged for good; the same fail as the mark before it is still filed by a later run", async () => {
    const bodies = new Map([["v3.0.0", ""], ["v2.0.0", ""], ["v1.0.0", marked("v1.0.0")]]);
    const filed: string[] = [];
    const tagOfDir = (dir: string) => /switchboard\.tag-ci-(v\d+\.\d+\.\d+)\./.exec(dir)?.[1] ?? "?";
    const d: TagCiDeps = {
      results: recordsOf(() => bodies.values()),
      sh: async (cmd, _cwd, input) => {
        const c = cmd.join(" ");
        if (c.includes(" tag -l ")) return [...bodies.keys()].join("\n");
        if (c.includes(" rev-parse ")) return shaOf(cmd.at(-1)!.replace("^{commit}", ""));
        if (c.startsWith("gh release view")) return bodies.get(cmd[3]!)!;
        if (c.startsWith("gh release edit")) { bodies.set(cmd[3]!, input!); return ""; }
        if (cmd.includes("worktree") && cmd.includes("add")) {
          const dir = cmd[cmd.indexOf("--detach") + 1]!;
          await Bun.write(`${dir}/.github/workflows/ci.yml`, ciYml);
          await Bun.write(`${dir}/scripts/ci.ts`, ciTs);
        }
        return "";
      },
      step: async (script, cwd) => {
        // the run is cut while the tag before is running
        if (tagOfDir(cwd) === "v2.0.0") throw new Error("run cut");
        return script.trim() === "bun test" ? { code: 1, output: "(fail) a > b\n1 fail" } : { code: 0, output: "ok" };
      },
      log: () => undefined,
      slot: (_n, fn) => fn(),
    };
    let ended: string[] = [];
    const follow: FollowDeps = {
      results: d.results,
      history: historyOf(() => ended),
      sh: d.sh,
      log: () => undefined,
      file: async (r): Promise<Filed> => (filed.includes(r.title) ? { open: "#100" } : (filed.push(r.title), { filed: 100 })),
      comment: async () => undefined,
      close: async () => undefined,
      open: async () => [],
      text: async () => "",
      print: () => undefined,
    };
    const report = (entries: TagCiEntry[], walking = false) => followUp(entries, "o/r", "/repo", false, { ...follow, walking }, "2026-11-30", NO_HOST);
    const run = async () => {
      ended = [...bodies.values()];
      const entries = await tagCi({ ...d, onNewest: (e) => report(e, true) }, "o/r", "/repo", CACHE, NO_HOST);
      await report(entries);
      return entries;
    };
    await expect(run()).rejects.toThrow("run cut");
    expect(bodies.get("v3.0.0")).toContain(`[tag-ci] fail ${shaOf("v3.0.0")}`);
    // the next two scheduled runs stop at the newest tag's mark: the tag before is never run
    for (let i = 0; i < 2; i++) expect((await run()).map((e) => `${e.tag} ${e.ran}`)).toEqual(["v3.0.0 false"]);
    expect(bodies.get("v2.0.0")).not.toContain("[tag-ci] ");
    expect(filed).toHaveLength(1);
  });
});

/** v1 is marked as failed at `step`; v2 is run now and its only CI step fails the same way, keeping no failLines line. */
async function runNamed(ciYml: string, step: string) {
  const bodies = new Map([["v2.0.0", ""], ["v1.0.0", resultSection({ sha: shaOf("v1.0.0"), ok: false, step, fails: [] }, NO_HOST)]]);
  const logs: string[] = [];
  const ran: string[] = [];
  const d: TagCiDeps = {
    results: recordsOf(() => bodies.values()),
    sh: async (cmd, _cwd, input) => {
      const c = cmd.join(" ");
      if (c.includes(" tag -l ")) return [...bodies.keys()].join("\n");
      if (c.includes(" rev-parse ")) return shaOf(cmd.at(-1)!.replace("^{commit}", ""));
      if (c.startsWith("gh release view")) return bodies.get(cmd[3]!)!;
      if (c.startsWith("gh release edit")) { bodies.set(cmd[3]!, input!); return ""; }
      if (cmd.includes("worktree") && cmd.includes("add")) await Bun.write(`${cmd[cmd.indexOf("--detach") + 1]!}/.github/workflows/ci.yml`, ciYml);
      return "";
    },
    step: async (script) => {
      ran.push(script.trim());
      return { code: 2, output: "scripts/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n" };
    },
    log: () => undefined,
    slot: (_n, fn) => fn(),
  };
  const ended = [...bodies.values()];
  const follow: FollowDeps = {
    results: d.results,
    history: historyOf(() => ended),
    sh: d.sh,
    log: (l) => void logs.push(l),
    file: async (): Promise<Filed> => ({ filed: 100 }),
    comment: async () => undefined,
    close: async () => undefined,
    open: async () => [],
    text: async () => "",
    print: () => undefined,
  };
  const report = (entries: TagCiEntry[]) => followUp(entries, "o/r", "/repo", false, follow, "2026-11-30", NO_HOST);
  const entries = await tagCi({ ...d, onNewest: (e) => followUp(e, "o/r", "/repo", false, { ...follow, walking: true }, "2026-11-30", NO_HOST) }, "o/r", "/repo", CACHE, NO_HOST);
  logs.length = 0;
  await report(entries);
  return { ran, logs: logs.filter((l) => l.startsWith("要望:")) };
}

const namedYml = (name: string | null) => `name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - ${name ? `name: ${name}\n        ` : ""}run: bun run typecheck
`;

describe("--repo follow-up: the cause of a named step", () => {
  test("AC3: an unnamed `bun run typecheck` step that fails is the code's failure", async () => {
    const r = await runNamed(namedYml(null), "bun run typecheck");
    expect(r.ran).toEqual(["bun run typecheck"]);
    expect(r.logs).toEqual(["要望: #100（分類: コードの失敗）"]);
  });

  test("AC3: the same step with a `name:` (a type error in the repository's own bun command) is still the code's failure", async () => {
    const r = await runNamed(namedYml("Type check"), "Type check");
    expect(r.ran).toEqual(["bun run typecheck"]);
    expect(r.logs).toEqual(["要望: #100（分類: コードの失敗）"]);
  });

  test("AC3: the next run, reading the same fail back from the Release, prints the same class", async () => {
    const bodies = new Map([["v2.0.0", ""], ["v1.0.0", resultSection({ sha: shaOf("v1.0.0"), ok: false, step: "Type check", fails: [] }, NO_HOST)]]);
    const logs: string[] = [];
    let filed = false;
    const d: TagCiDeps = {
      results: recordsOf(() => bodies.values()),
      sh: async (cmd, _cwd, input) => {
        const c = cmd.join(" ");
        if (c.includes(" tag -l ")) return [...bodies.keys()].join("\n");
        if (c.includes(" rev-parse ")) return shaOf(cmd.at(-1)!.replace("^{commit}", ""));
        if (c.startsWith("gh release view")) return bodies.get(cmd[3]!)!;
        if (c.startsWith("gh release edit")) { bodies.set(cmd[3]!, input!); return ""; }
        if (cmd.includes("worktree") && cmd.includes("add")) await Bun.write(`${cmd[cmd.indexOf("--detach") + 1]!}/.github/workflows/ci.yml`, namedYml("Type check"));
        return "";
      },
      step: async () => ({ code: 2, output: "scripts/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n" }),
      log: () => undefined,
      slot: (_n, fn) => fn(),
    };
    let ended: string[] = [];
    const follow: FollowDeps = {
      results: d.results,
      history: historyOf(() => ended),
      sh: d.sh,
      log: (l) => void logs.push(l),
      file: async (): Promise<Filed> => {
        if (filed) return { open: "#100" };
        filed = true;
        return { filed: 100 };
      },
      comment: async () => undefined,
      close: async () => undefined,
      open: async () => [],
      text: async () => "",
      print: () => undefined,
    };
    const scheduledRun = async () => {
      logs.length = 0;
      ended = [...bodies.values()];
      const entries: TagCiEntry[] = await tagCi(d, "o/r", "/repo", CACHE, NO_HOST);
      await followUp(entries, "o/r", "/repo", false, follow, "2026-11-30", NO_HOST);
      return { ran: entries[0]!.ran, cause: logs.filter((l) => l.startsWith("要望:") && l.includes("分類")) };
    };
    expect(await scheduledRun()).toEqual({ ran: true, cause: ["要望: #100（分類: コードの失敗）"] });
    expect(await scheduledRun()).toEqual({ ran: false, cause: ["要望: #100（分類: コードの失敗）"] });
  });
});
