// test-reads: .github/workflows/ci.yml scripts/ci.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readHeavyHistory, withHeavySlot } from "../ops-kit/src/heavy";
import { NO_HOST } from "../ops-kit/src/secrets";
import type { Filed, OpenRequest } from "./file-request";
import { stepWithIdle } from "./local-ci";
import { ciSteps } from "./ci";
import { OffloadStartError, stepsOf, type Offload } from "./local-ci-offload";
import { baseTreeTar, causeIn, classifyCause, classifyMiss, tagPendingDirOf, writeTagPending, failedIn, failedTestFiles, failureRequest, followUp, hidePaths, latestPass, latestPassTag, MAX_TAG_RUNS, offloadFor, parseArgs, PERF_STREAK, PERF_WARNING_HEADING, perfKeys, perfStreak, perfStreakFollow, perfStreakTitle, warningsOf, REQUEST_TITLE, resolveRepo, resultSection, fileOncePerRun, reuseInput, runTmp, tagCi, tagCiExit, tagCiHeavyExit, exitWithCheck, releaseCheckFollow, shouldFollowReleaseCheck, judgesNewest, writeJobResult, type FollowDeps, type TagCiDeps, type TagCiEntry } from "./tag-ci";
import { historyOf, TAG_CI_RESULT } from "./tag-ci-records.fake";
import type { OffloadRecord } from "./offload-record";
import { RECORD_FAILED_EXIT } from "./release-check";
import { failLines } from "./tag-ci-container.ts";

const ciYml = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
const ciTs = await Bun.file(new URL("./ci.ts", import.meta.url)).text();
// the worktrees and failure logs: never the real ~/.cache
const CACHE = mkdtempSync(join(tmpdir(), "sb-tag-ci-test-"));
afterAll(() => rmSync(CACHE, { recursive: true, force: true }));

test("runTmp: a run's TMPDIR is made under the first base that can be written, not under the caller's $TMPDIR; the last base is the fallback", () => {
  const first = mkdtempSync(join(CACHE, "os-tmp-"));
  const callers = mkdtempSync(join(CACHE, "callers-tmp-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = callers;
  try {
    const made = runTmp("switchboard.tag-ci-v1.0.0-tmp.", [first, tmpdir()]);
    expect(made.startsWith(join(first, "switchboard.tag-ci-v1.0.0-tmp."))).toBe(true);
    expect(readdirSync(callers)).toEqual([]);
    // the OS's temp dir is closed (no such directory stands for a sandbox's refusal): the caller's
    const fallback = runTmp("switchboard.tag-ci-v1.0.0-tmp.", [join(first, "closed"), tmpdir()]);
    expect(fallback.startsWith(join(callers, "switchboard.tag-ci-v1.0.0-tmp."))).toBe(true);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
});

const shaOf = (tag: string) => tag.replace(/\D/g, "").padEnd(40, "a").slice(0, 40);
/** The last result line of `sha` in a Release's body: what a run wrote for the reader (the tag CI itself reads the app's records, never this). */
const tagResult = (releaseBody: string, sha: string): "pass" | "fail" | null => {
  let last: "pass" | "fail" | null = null;
  for (const m of releaseBody.matchAll(new RegExp(TAG_CI_RESULT.source, "gm"))) if (m[2] === sha) last = m[1] as "pass" | "fail";
  return last;
};
const CHECK = "bun scripts/perf-ratchet.ts check perf-result.json --base perf-base.json || { cat perf-result.json; exit 1; }";

/**
 * A fake clone of o/r: `tags` newest first, each with its Release body (null = no Release) and how its CI goes
 * (`fail`: the step's script that fails and its output; none = every step passes). Edits of a Release change its body.
 * `records` is what the app has of the tag CI jobs it ran (commit → result), which is all the tag CI reads a result from: a tag
 * whose fixture body carries a result line was judged by an earlier job (`recorded` says otherwise: null = the line is there
 * and no job judged it), and a run's result is recorded as its job would when it ends. `d.results` throws `recordsDown`.
 */
function fake(tags: Array<{ tag: string; body: string | null; recorded?: "pass" | "fail" | null; at?: number; fail?: { at: string; output: string }; merged?: false; budget?: string; slowTest?: number; container?: true }>, yml = ciYml, select?: string | Error, changed = "") {
  const bodies = new Map(tags.map((t) => [t.tag, t.body]));
  const records = new Map<string, "pass" | "fail">();
  for (const t of tags) {
    const r = t.recorded !== undefined ? t.recorded : tagResult(t.body ?? "", shaOf(t.tag));
    if (r) records.set(shaOf(t.tag), r);
  }
  const state: { recordsDown?: Error } = {};
  const ran: Array<{ tag: string; script: string }> = [];
  const viewed: string[] = [];
  const worktrees: string[] = [];
  const edits: Array<{ tag: string; body: string }> = [];
  const diffs: string[] = [];
  const tagOfDir = (dir: string) => /switchboard\.tag-ci-(v\d+\.\d+\.\d+)\./.exec(dir)?.[1] ?? "?";
  const d: TagCiDeps = {
    sh: async (cmd, _cwd, input) => {
      const c = cmd.join(" ");
      diffs.push(...(cmd.includes("diff") ? [cmd.at(-1)!] : []));
      if (cmd.includes("diff") && cmd.includes("--name-only")) return changed;
      if (cmd[0] === "env") {
        if (select instanceof Error) throw select;
        return select ?? "";
      }
      // `merged: false` = a tag after the commit given to --merged
      if (c.includes(" tag -l ")) return `${tags.filter((t) => !cmd.includes("--merged") || t.merged !== false).map((t) => t.tag).join("\n")}\nv1.0\n`;
      // `at` = the tag's creatordate in unix seconds
      if (c.includes(" for-each-ref ")) return tags.map((t) => `${t.tag}\t${t.at ?? ""}`).join("\n");
      if (c.includes(" rev-parse ")) return `${shaOf(cmd.at(-1)!.replace("^{commit}", ""))}\n`;
      // every Release call names the host: the repair in release-tag.ts writes to github.com, so the reads and the result go there too, whatever GH_HOST says
      if (c.startsWith("gh release") && !cmd[cmd.indexOf("-R") + 1]?.startsWith("github.com/")) throw new Error(`gh release without the host: ${c}`);
      if (c.startsWith("gh release view")) {
        viewed.push(cmd[3]!);
        const b = bodies.get(cmd[3]!);
        if (b == null) throw new Error("gh release view failed: release not found");
        return `${b}\n`;
      }
      if (c.startsWith("gh release edit")) {
        bodies.set(cmd[3]!, input!);
        edits.push({ tag: cmd[3]!, body: input! });
        const written = tagResult(input!, shaOf(cmd[3]!));
        if (written) records.set(shaOf(cmd[3]!), written);
        return "";
      }
      if (cmd.includes("worktree") && cmd.includes("add")) {
        const dir = cmd[cmd.indexOf("--detach") + 1]!;
        worktrees.push(tagOfDir(dir));
        await Bun.write(`${dir}/.github/workflows/ci.yml`, yml);
        await Bun.write(`${dir}/scripts/ci.ts`, ciTs);
        if (select !== undefined) await Bun.write(`${dir}/scripts/test-select.ts`, "");
        if (tags.find((t) => t.tag === tagOfDir(dir))?.container) {
          await Bun.write(`${dir}/container/e2e-release.sh`, "");
          await Bun.write(`${dir}/container/e2e.sh`, "");
        }
        const budget = tags.find((t) => t.tag === tagOfDir(dir))?.budget;
        if (budget !== undefined) await Bun.write(`${dir}/scripts/perf-budget.json`, budget);
      }
      return "";
    },
    step: async (script, cwd) => {
      const tag = tagOfDir(cwd);
      ran.push({ tag, script: script.trim() });
      const entry = tags.find((t) => t.tag === tag);
      if (entry?.slowTest && script.trim() === "bun test") await Bun.sleep(entry.slowTest);
      const f = entry?.fail;
      return f && script.trim() === f.at ? { code: 1, output: f.output } : { code: 0, output: "ok" };
    },
    results: async (_repo, shas) => {
      if (state.recordsDown) throw state.recordsDown;
      return new Map(shas.flatMap((sha) => (records.has(sha) ? [[sha, records.get(sha)!] as const] : [])));
    },
    log: () => undefined,
    slot: (_name, fn) => fn(),
  };
  return { d, ran, viewed, worktrees, edits, bodies, diffs, records, state };
}

const testFail = { at: "bun test", output: "(fail) a > b\n1 fail" };

describe("tag-ci: no wait before the walk", () => {
  test("a single tag without a result, made a minute ago, runs", async () => {
    const NOW = 1_800_000_000_000;
    const f = fake([
      { tag: "v1.0.0", body: "- #1 x", at: (NOW - 60_000) / 1000 },
      { tag: "v0.9.0", body: `x\n[tag-ci] pass ${shaOf("v0.9.0")}`, at: (NOW - 100 * 3_600_000) / 1000 },
    ]);
    // the deps Switchboard's own run gets (sync and onPerfStreak): one young tag is enough, whatever the environment says
    const r = await tagCi({ ...f.d, now: () => NOW, sync: async () => undefined, onPerfStreak: async () => undefined }, "o/r", "/repo", CACHE);
    expect(f.ran.some((x) => x.tag === "v1.0.0")).toBe(true);
    expect(r[0]).toMatchObject({ tag: "v1.0.0", result: "pass", ran: true });
  });
});

describe("tag-ci: a tag left without a Release", () => {
  test("the repair before the walk creates it, and the walk runs that tag instead of stopping there", async () => {
    const f = fake([{ tag: "v2.0.0", body: null }, { tag: "v1.0.0", body: "- #0 y" }]);
    const logs: string[] = [];
    const d: TagCiDeps = { ...f.d, log: (l) => void logs.push(l), repair: async () => (f.bodies.set("v2.0.0", "- #1 x"), ["v2.0.0"]) };
    const r = await tagCi(d, "o/r", "/repo", CACHE);
    expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v2.0.0 pass"]);
    expect(tagCiExit(r)).toBe(0);
    expect(logs.some((l) => l.startsWith("v2.0.0: Release が無かったので作った"))).toBe(true);
  });

  test("a repair that fails is logged, and the walk stops at the missing Release as before", async () => {
    const f = fake([{ tag: "v2.0.0", body: null }, { tag: "v1.0.0", body: "- #0 y" }]);
    const logs: string[] = [];
    const d: TagCiDeps = { ...f.d, log: (l) => void logs.push(l), repair: async () => { throw new Error("HTTP 502"); } };
    const r = await tagCi(d, "o/r", "/repo", CACHE);
    expect(r).toEqual([]);
    expect(tagCiExit(r)).toBe(2);
    expect(logs.some((l) => l.includes("Release の欠けを作れなかった（HTTP 502）"))).toBe(true);
    expect(f.ran).toEqual([]);
  });
});

describe("tag-ci", () => {
  test("records pass on the newest tag", async () => {
    const f = fake([{ tag: "v1.0.0", body: "- #1 x" }, { tag: "v0.9.0", body: "- #0 y" }]);
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(r).toEqual([{ tag: "v1.0.0", sha: shaOf("v1.0.0"), result: "pass", ran: true }]);
    expect(tagCiExit(r)).toBe(0);
    expect(f.edits.map((e) => e.tag)).toEqual(["v1.0.0"]);
    // the notes stay, the mark goes after them, and reading it back gives pass
    expect(f.edits[0]!.body).toStartWith("- #1 x\n\n## CI\n");
    expect(tagResult(f.bodies.get("v1.0.0")!, shaOf("v1.0.0"))).toBe("pass");
    expect(f.worktrees).toEqual(["v1.0.0"]);
    expect(f.ran.some((x) => x.script === "bun test")).toBe(true);
  });

  test("main's bundle and bytes are recorded once each from the tag's worktree, pass or fail; a failed record changes nothing", async () => {
    for (const [fail, recordFails] of [[undefined, false], [testFail, false], [undefined, true]] as const) {
      const f = fake([{ tag: "v1.0.0", body: "- #1 x", fail }]);
      const puts: string[] = [];
      const contents: string[] = [];
      const logged: string[] = [];
      let removed = false;
      const d: TagCiDeps = {
        ...f.d,
        log: (l) => void logged.push(l),
        // the perf step leaves perf-base.json (with the journeys' bytes) in the tag's worktree
        step: async (script, cwd, env) => {
          await Bun.write(`${cwd}/perf-base.json`, JSON.stringify({ sha: "a".repeat(40), bundle: { js: 1000, css: 100 }, journeys: { "open-task": { bytes: 5, responses: { "/a": { count: 1, bytes: 5 } } } } }));
          await Bun.write(`${cwd}/perf-result.json`, JSON.stringify({ runs: 5, journeys: { "new-task": { msMedian: 9, msP90: 9, requests: 7, layoutCount: 6, recalcStyleCount: 8, layoutShift: 0.01, bytes: 5 } } }));
          return f.d.step(script, cwd, env);
        },
        sh: async (cmd, cwd, input) => {
          if (cmd.includes("worktree") && cmd.includes("remove")) removed = true;
          if (cmd[0] !== "gh" || cmd[1] !== "api") return f.d.sh(cmd, cwd, input);
          if (recordFails) throw new Error("gh api failed: gh: Server Error (HTTP 502)");
          if (cmd.includes("PUT")) {
            expect(removed).toBe(false);
            puts.push(cmd.find((a) => a.includes("/contents/"))!);
            contents.push(Buffer.from((JSON.parse(readFileSync(cmd[cmd.indexOf("--input") + 1]!, "utf8")) as { content: string }).content, "base64").toString("utf8"));
            return "{}";
          }
          if (cmd.some((a) => a.includes("/contents/"))) throw new Error("gh api failed: gh: Not Found (HTTP 404)");
          return "{}";
        },
      };
      const r = await tagCi(d, "o/r", "/repo", CACHE);
      expect(r[0]!.result).toBe(fail ? "fail" : "pass");
      expect(puts.map((p) => p.replace(/.*\/contents\//, ""))).toEqual(recordFails ? [] : ["bundle.tsv", "bytes.tsv", "counts.tsv"]);
      // the bytes record has the journey's per-path row, not only its header
      if (!recordFails) expect(contents[1]!).toContain(["open-task", "/a", "1", "5", "a".repeat(40)].join("\t"));
      // counts.tsv: a row per count of the tag (no times), with the tag and its commit; the environment is the run's (PERF_ENV=offload inside the external build)
      if (!recordFails) expect(contents[2]!.split("\n").filter((l) => l.includes("\tjourneys.new-task.layoutCount\t"))).toEqual([expect.stringMatching(/^\S+\t(github|local|offload)\tv1\.0\.0\t[0-9a-f]{40}\tjourneys\.new-task\.layoutCount\t6$/)]);
      expect(logged.filter((l) => l.includes("の記録")).length).toBe(3);
      if (!recordFails) expect(logged.filter((l) => l.includes("枝 perf-records") && l.includes("作業ツリーは変えていない")).length).toBe(3);
      expect(logged.some((l) => l.includes("枝 perf-records") && l.includes("の記録に失敗（結果は変えない）"))).toBe(recordFails);
      expect(removed).toBe(true);
    }
  });

  test("every test runs: the tag's bun test is never narrowed, even with the selection in the checkout", async () => {
    const f = fake([{ tag: "v1.0.0", body: "- #1 x" }]);
    const sh = f.d.sh;
    const d: TagCiDeps = {
      ...f.d,
      sh: async (cmd, cwd, input) => {
        const out = await sh(cmd, cwd, input);
        if (cmd.includes("worktree") && cmd.includes("add")) await Bun.write(`${cmd[cmd.indexOf("--detach") + 1]!}/scripts/test-select.ts`, "");
        return out;
      },
    };
    await tagCi(d, "o/r", "/repo", CACHE);
    expect(f.ran.map((x) => x.script).filter((s) => s.startsWith("bun test"))).toEqual(["bun test"]);
  });

  test("one heavy slot for the whole run: no step starts while another heavy job holds the machine's slot", async () => {
    const home = mkdtempSync(join(CACHE, "home-"));
    const o = { home, mem: () => undefined, pollMs: 10, log: () => undefined };
    const f = fake([{ tag: "v1.0.0", body: "- #1 x" }]);
    let released = 0;
    let firstStep = 0;
    let names: string[] = [];
    let holding!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    const other = withHeavySlot("local-ci o/r#1", async () => {
      holding();
      await Bun.sleep(100);
      released = performance.now();
    }, o);
    await held;
    const d: TagCiDeps = {
      ...f.d,
      step: async (script, cwd, env) => {
        firstStep ||= performance.now();
        return f.d.step(script, cwd, env);
      },
      slot: (name, fn) => {
        names = [...names, name];
        return withHeavySlot(name, fn, o);
      },
    };
    const [r] = await Promise.all([tagCi(d, "o/r", "/repo", CACHE, NO_HOST), other]);
    expect(names).toEqual(["tag-ci o/r"]);
    expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v1.0.0 pass"]);
    expect(firstStep).toBeGreaterThanOrEqual(released);
  });

  test("walks back v3 fail, v2 fail, v1 pass and stops at v1", async () => {
    const f = fake([{ tag: "v3.0.0", body: "", fail: testFail }, { tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }, { tag: "v0.1.0", body: "" }]);
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v3.0.0 fail true", "v2.0.0 fail true", "v1.0.0 pass true"]);
    expect(tagCiExit(r)).toBe(1);
    // v0 is not run nor even read
    expect(f.worktrees).toEqual(["v3.0.0", "v2.0.0", "v1.0.0"]);
    expect(f.viewed).not.toContain("v0.1.0");
    expect(tagResult(f.bodies.get("v3.0.0")!, shaOf("v3.0.0"))).toBe("fail");
    expect(f.bodies.get("v3.0.0")).toContain("`bun test` が落ちた:\n    (fail) a > b");
    expect(f.bodies.get("v0.1.0")).toBe("");
  });

  test("stops at a tag that already has a result", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: `- n\n\n## CI\n[tag-ci] fail ${shaOf("v1.0.0")}` }, { tag: "v0.1.0", body: "" }]);
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v2.0.0 fail true", "v1.0.0 fail false"]);
    expect(f.worktrees).toEqual(["v2.0.0"]);
    expect(f.edits.map((e) => e.tag)).toEqual(["v2.0.0"]);
  });

  test("--repo: a step with no output is cut, and the Release's section has the fail and the reason", async () => {
    const f = fake([{ tag: "v1.0.0", body: "- #1 x" }]);
    const r = await tagCi({ ...f.d, step: (script, _cwd, env) => (script.trim() === "bun test" ? stepWithIdle(1)("sleep 600", tmpdir(), env) : Promise.resolve({ code: 0, output: "ok" })) }, "o/r", "/repo", CACHE, NO_HOST);
    expect(r).toMatchObject([{ tag: "v1.0.0", result: "fail", fails: ["無進捗で打ち切り: 1 秒出力がなかった"] }]);
    const section = resultSection({ sha: shaOf("v1.0.0"), ok: false, step: r[0]!.step, fails: r[0]!.fails }, NO_HOST);
    expect(section).toContain(`[tag-ci] fail ${shaOf("v1.0.0")}`);
    expect(section).toContain("無進捗で打ち切り");
    expect(f.edits.at(-1)!.body).toContain("無進捗で打ち切り");
  });

  test("--sha: only that commit is judged, run again although its Release has a mark, the walk does not go back, and the job result names only what this run judged", async () => {
    const A = shaOf("v2.0.0");
    const old = `- n\n\n## CI\n[tag-ci] pass ${A}`;
    // without --sha the mark is read back and nothing runs (the job result would be empty)
    const plain = fake([{ tag: "v2.0.0", body: old }, { tag: "v1.0.0", body: "" }]);
    expect(await tagCi(plain.d, "o/r", "/repo", CACHE)).toEqual([{ tag: "v2.0.0", sha: A, result: "pass", ran: false }]);
    // a fail of the commit stops there: the older tag (no mark, it would run in a walk) is left alone
    const again = fake([{ tag: "v2.0.0", body: old, fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const r = await tagCi({ ...again.d, sha: A }, "o/r", "/repo", CACHE);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v2.0.0 fail true"]);
    expect(again.worktrees).toEqual(["v2.0.0"]);
    // a commit that is not the newest tag's: the tags before it are passed over without being read
    const older = fake([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }]);
    const o = await tagCi({ ...older.d, sha: shaOf("v1.0.0") }, "o/r", "/repo", CACHE);
    expect(o.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v1.0.0 pass true"]);
    expect(older.viewed).toEqual(["v1.0.0"]);
    // a commit no tag is at: nothing is judged
    expect(await tagCi({ ...fake([{ tag: "v2.0.0", body: "" }]).d, sha: "f".repeat(40) }, "o/r", "/repo", CACHE)).toEqual([]);
    const dir = mkdtempSync(join(CACHE, "job-"));
    writeJobResult(dir, r, () => undefined);
    const judged = () => JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).judged;
    expect(judged()).toEqual([{ sha: A, ok: false, failed: { step: r[0]!.step, fails: r[0]!.fails } }]);
    // at most 20 lines, no host path, and nothing of a failure that holds a value usable for auth
    const failing = (fails: string[]) => writeJobResult(dir, [{ tag: "v2.0.0", sha: A, result: "fail", ran: true, step: "bun test", fails }], () => undefined);
    failing([`(fail) ${homedir()}/x`, ...Array.from({ length: 30 }, (_, i) => `(fail) ${i}`)]);
    expect(judged()[0].failed.fails).toHaveLength(20);
    expect(judged()[0].failed.fails[0]).not.toContain(homedir());
    failing([`(fail) ghp_${"a1B2".repeat(9)}`]);
    expect(judged()).toEqual([{ sha: A, ok: false }]);
    // not a job (no folder): nothing is written, and a run that judged nothing writes an empty list
    writeJobResult(undefined, r, () => undefined);
    writeJobResult(dir, [{ tag: "v2.0.0", sha: A, result: "pass", ran: false }], () => undefined);
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toEqual({ judged: [] });
    expect(parseArgs(["--sha", A, "--repo", "o/r"])).toMatchObject({ sha: A, rest: ["--repo", "o/r"] });
    expect(() => parseArgs(["--sha", "abc"])).toThrow("40 桁");
  });

  test("a tag's result is in the job's result before the perf follow-up reads the older Releases, so a run cut there keeps it", async () => {
    const f = fake([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }]);
    const dir = mkdtempSync(join(CACHE, "job-"));
    let atFollowUp: unknown = "the follow-up did not read";
    const sh: TagCiDeps["sh"] = (cmd, cwd, input) => {
      if (cmd.join(" ").startsWith("gh release view v1.0.0")) atFollowUp = existsSync(join(dir, "result.json")) ? JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).judged : [];
      return f.d.sh(cmd, cwd, input);
    };
    await tagCi({ ...f.d, sh, onPerfStreak: async () => undefined, onJudged: (e) => writeJobResult(dir, e, () => undefined) }, "o/r", "/repo", CACHE);
    expect(atFollowUp).toEqual([{ sha: shaOf("v2.0.0"), ok: true }]);
  });

  test("a walk that throws on an older tag keeps, in the job's result, the tags it had judged before", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const dir = mkdtempSync(join(CACHE, "job-"));
    const sh: TagCiDeps["sh"] = (cmd, cwd, input) => (cmd.join(" ").startsWith("gh release edit v1.0.0") ? Promise.reject(new Error("HTTP 502")) : f.d.sh(cmd, cwd, input));
    await expect(tagCi({ ...f.d, sh, onJudged: (e) => writeJobResult(dir, e, () => undefined) }, "o/r", "/repo", CACHE)).rejects.toThrow("HTTP 502");
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toEqual({ judged: [{ sha: shaOf("v2.0.0"), ok: false, failed: { step: "bun test", fails: ["(fail) a > b"] } }] });
  });

  test("--sha of an older tag: the follow-up of the newest tag (the request, the comment on the open ones) is left to a run that judged it", async () => {
    const f = fake([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }]);
    expect(await judgesNewest(undefined, "/repo", f.d.sh)).toBe(true);
    expect(await judgesNewest(shaOf("v2.0.0"), "/repo", f.d.sh)).toBe(true);
    expect(await judgesNewest(shaOf("v1.0.0"), "/repo", f.d.sh)).toBe(false);
    expect(await judgesNewest("f".repeat(40), "/repo", f.d.sh)).toBe(false);
    expect(await judgesNewest(shaOf("v1.0.0"), "/repo", fake([]).d.sh)).toBe(false); // no tag at all
  });

  test("--sha: whether it follows the newest tag is asked after the fetch of the tags, so a tag made since the job was asked for does not get this run's follow-up", async () => {
    const after = fake([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "", fail: testFail }]);
    const before = fake([{ tag: "v1.0.0", body: "" }]);
    let fetched = false;
    // the clone lists only v1.0.0 until the walk fetches; then v2.0.0 is there too
    const sh: typeof after.d.sh = (cmd, cwd, input) => {
      if (cmd.includes("fetch")) fetched = true;
      return (fetched ? after : before).d.sh(cmd, cwd, input);
    };
    const A = shaOf("v1.0.0");
    const told: string[] = [];
    const d = { ...after.d, sh, sha: A, onNewest: async (e: TagCiEntry[]) => void told.push(e[0]!.tag), follows: () => judgesNewest(A, "/repo", sh) };
    expect(await judgesNewest(A, "/repo", sh)).toBe(true); // before the fetch it is the newest tag
    const r = await tagCi(d, "o/r", "/repo", CACHE);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v1.0.0 fail true"]);
    expect(told).toEqual([]); // v2.0.0 is the newest now: its follow-up is not this run's to make
    // asked about the newest tag, the same run follows up
    fetched = false;
    const again = await tagCi({ ...d, sha: shaOf("v2.0.0"), follows: () => judgesNewest(shaOf("v2.0.0"), "/repo", sh) }, "o/r", "/repo", CACHE);
    expect(again.map((x) => `${x.tag} ${x.ran}`)).toEqual(["v2.0.0 true"]);
  });

  test("second run calls no step", async () => {
    const f = fake([{ tag: "v1.0.0", body: "- #1 x" }]);
    await tagCi(f.d, "o/r", "/repo", CACHE);
    const steps = f.ran.length;
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(f.ran.length).toBe(steps);
    expect(f.edits).toHaveLength(1);
    expect(r).toEqual([{ tag: "v1.0.0", sha: shaOf("v1.0.0"), result: "pass", ran: false }]);
    expect(tagCiExit(r)).toBe(0);
  });

  test("previous tag: the steps' env names the tag before as PERF_BASE_REF; the first tag gets none", async () => {
    const f = fake([{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }]);
    const seen = new Map<string, string | undefined>();
    const d: TagCiDeps = { ...f.d, step: (script, cwd, env) => (seen.set(/switchboard\.tag-ci-(v\d+\.\d+\.\d+)\./.exec(cwd)?.[1] ?? "?", env?.PERF_BASE_REF), f.d.step(script, cwd, env)) };
    await tagCi(d, "o/r", "/repo", CACHE);
    expect([...seen]).toEqual([["v3.0.0", "v2.0.0"]]);
    const g = fake([{ tag: "v1.0.0", body: "" }]);
    const first = new Map<string, string | undefined>();
    await tagCi({ ...g.d, step: (script, cwd, env) => (first.set("v1.0.0", env?.PERF_BASE_REF), g.d.step(script, cwd, env)) }, "o/r", "/repo", CACHE);
    expect([...first]).toEqual([["v1.0.0", undefined]]);
  });

  describe("the perf steps are a warning in the Release, not part of the result", () => {
    const WARNING = "perf の警告（合否には数えない）:";
    const grew = "grew: bundle.js +1.10% (1000 → 1011 B) ≥ 1%: merging is the user's call (docs/design/perf.md)";
    const only = async (output: string) => {
      const f = fake([{ tag: "v2.0.0", body: "", fail: { at: CHECK, output } }, { tag: "v1.0.0", body: "" }]);
      const r = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      return { f, r, body: f.bodies.get("v2.0.0")! };
    };

    test("(a) an over alone: a pass, the mark has no reason, the line is under the warning heading", async () => {
      const { f, r, body } = await only("ceilings: local\nover: launch.ms = 900 > 800\n");
      expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v2.0.0 pass true"]);
      expect(f.worktrees).toEqual(["v2.0.0"]);
      expect(body).toContain(`\n[tag-ci] pass ${shaOf("v2.0.0")}\n`);
      expect(body).toContain(`\n${WARNING}\n    over: launch.ms = 900 > 800`);
      expect(body).not.toContain("が落ちた:");
      expect(tagResult(body, shaOf("v2.0.0"))).toBe("pass");
      expect(failedIn(body)).toBeNull();
    });

    test("(b) raised, grew, improved alone: a pass with the lines as the warning, in this order", async () => {
      const raised = "raised: launch.ms = 900 (main 800)";
      const improved = "improved: launch.ms = 600 (ceiling 800)";
      for (const lines of [[raised], [grew], [improved], [raised, grew, improved]]) {
        const { r, body } = await only(`ceilings: local\n${lines.join("\n")}\n`);
        expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v2.0.0 pass"]);
        expect(body).toContain(`\n${WARNING}\n${lines.map((l) => `    ${l}`).join("\n")}`);
        expect(body).not.toContain("が落ちた:");
      }
    });

    test("(c) an over and a failed bun test: a fail whose step and lines are bun test's alone; the perf line stays as the warning", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", fail: { at: CHECK, output: "ceilings: local\nover: launch.ms = 900 > 800\n" } }]);
      const test = { code: 1, output: "(fail) a > b\n1 fail" };
      const d: TagCiDeps = { ...f.d, step: async (script, cwd, env) => (script.trim() === "bun test" ? test : f.d.step(script, cwd, env)) };
      const r = await tagCi(d, "o/r", "/repo", CACHE, NO_HOST);
      expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v1.0.0 fail"]);
      expect(r[0]!.step).toBe("bun test");
      expect(r[0]!.fails).toEqual(["(fail) a > b"]);
      const body = f.bodies.get("v1.0.0")!;
      expect(body).toContain(`[tag-ci] fail ${shaOf("v1.0.0")}\n`);
      expect(failedIn(body)).toEqual({ step: "bun test", fails: ["(fail) a > b"] });
      expect(body).toContain(`${WARNING}\n    over: launch.ms = 900 > 800`);
    });

    test("(d) the perf step failed with no verdict (a bench that fell): a pass with a note that it could not judge", async () => {
      const { r, body } = await only("bench failed\n");
      expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v2.0.0 pass"]);
      expect(body).toContain(`${WARNING}\n    perf の判定ができなかった`);
      expect(tagResult(body, shaOf("v2.0.0"))).toBe("pass");
    });

    test("a perf step without keepGoing in a repository's CI does not stop the steps after it: a pass with the warning", async () => {
      const yml = `jobs:\n  ci:\n    steps:\n      - run: ${JSON.stringify(CHECK)}\n      - run: echo after\n`;
      const f = fake([{ tag: "v1.0.0", body: "", fail: { at: CHECK, output: "ceilings: local\nraised: launch.ms = 900 (main 800)\n" } }], yml);
      const r = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v1.0.0 pass"]);
      expect(f.ran.map((x) => x.script)).toEqual([CHECK, "echo after"]);
      expect(f.bodies.get("v1.0.0")).toContain("    raised: launch.ms = 900 (main 800)");
    });

    test("the warning keeps at most 20 lines and goes without host paths", () => {
      const lines = Array.from({ length: 25 }, (_, i) => `over: k${i} = 2 > ceiling 1`);
      const section = resultSection({ sha: shaOf("v1.0.0"), ok: true, warnings: [...lines, "over: /home/someone/x = 1"] }, NO_HOST);
      expect(section.split("\n").filter((l) => l.startsWith("    over:"))).toHaveLength(20);
      expect(resultSection({ sha: shaOf("v1.0.0"), ok: true, warnings: ["see /home/someone/x"] }, NO_HOST)).toContain("    see ~/x");
    });
  });

  test("a perf check that is over runs in the tag CI (a PR's local CI no longer runs it) and is a pass with the line as a warning", async () => {
    const over = { at: CHECK, output: "ceilings: local\nover: launch.ms = 900 > 800\n" };
    const f = fake([{ tag: "v1.0.0", body: "", fail: over }]);
    const r = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v1.0.0 pass"]);
    expect(r[0]).not.toHaveProperty("step");
    expect(f.ran.some((x) => x.script.includes("scripts/perf-bench.ts"))).toBe(true);
    expect(f.bodies.get("v1.0.0")).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
    expect(f.bodies.get("v1.0.0")).toContain("    over: launch.ms = 900 > 800");
  });

  describe("seconds over local.durations (the result is not changed)", () => {
    const budget = (test: number) => JSON.stringify({ local: { journeys: {}, durations: { typecheck: 1000, test } } });
    test("a pass over the ceiling: the Release lists the over line; still a pass, exit 0, no request", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", budget: budget(0), slowTest: 150 }]);
      const r = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      const body = f.bodies.get("v1.0.0")!;
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(tagCiExit(r)).toBe(0);
      expect(body).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
      expect(body).toMatch(/所要時間が上限を超えた（結果は変えない）:\n {4}over: durations\.test = \d+(\.\d)? > ceiling 0/);
      expect(failedIn(body)).toBeNull();
      expect(warningsOf(body)).toEqual([]);
      const q = requests(f);
      await followUp(r, "o/r", "/repo", true, q.d, undefined, NO_HOST);
      expect(q.open).toEqual([]);
    });
    test("a pass under the ceiling has no such line", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", budget: budget(1000), slowTest: 150 }]);
      await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      expect(f.bodies.get("v1.0.0")).not.toContain("所要時間");
    });
    test("a failed tag is not compared, and failedIn still reads its failed lines", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", budget: budget(0), slowTest: 150, fail: testFail }]);
      await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      const body = f.bodies.get("v1.0.0")!;
      expect(body).not.toContain("所要時間");
      expect(failedIn(body)).toEqual({ step: "bun test", fails: ["(fail) a > b"] });
    });
    test("a pass whose only failed step is perf's still compares the seconds, under the perf warning", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", budget: budget(0), slowTest: 150, fail: { at: CHECK, output: "ceilings: local\nover: launch.ms = 900 > 800\n" } }]);
      const r = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      const body = f.bodies.get("v1.0.0")!;
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(warningsOf(body)).toEqual(["over: launch.ms = 900 > 800"]);
      expect(body).toMatch(/所要時間が上限を超えた（結果は変えない）:\n {4}over: durations\.test = /);
    });
    test("a budget that cannot be read compares nothing and keeps the result", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", budget: "{ not json", slowTest: 150 }]);
      const r = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
      const body = f.bodies.get("v1.0.0")!;
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(body).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
      expect(body).not.toContain("所要時間");
    });
    test("resultSection: the lines come after the perf warning, which keeps its own lines", () => {
      const s = resultSection({ sha: shaOf("v1.0.0"), ok: true, warnings: ["over: x = 2 > ceiling 1"], durations: ["over: durations.test = 600 > ceiling 513.7"] }, NO_HOST);
      expect(warningsOf(s)).toEqual(["over: x = 2 > ceiling 1"]);
      expect(s.indexOf(PERF_WARNING_HEADING)).toBeLessThan(s.indexOf("所要時間が上限を超えた"));
    });
  });

  test("a failed bun test with the check's many lines: the Release's fail lines are bun test's, the warning keeps the check's 20", async () => {
    const test = { code: 1, output: "(fail) a > b\n1 fail" };
    const many = Array.from({ length: 25 }, (_, i) => `over: k${i} = 2 > ceiling 1`).join("\n");
    const g = fake([{ tag: "v1.0.0", body: "", fail: { at: CHECK, output: `ceilings: local\n${many}\n` } }]);
    const r2 = await tagCi({ ...g.d, step: async (script, cwd, env) => (script.trim() === "bun test" ? test : g.d.step(script, cwd, env)) }, "o/r", "/repo", CACHE, NO_HOST);
    expect(r2[0]!.fails).toEqual(["(fail) a > b"]);
    expect(g.bodies.get("v1.0.0")!.split("\n").filter((l) => l.startsWith("    over:"))).toHaveLength(20);
  });

  test("the failed lines go without host paths, and not at all with a value usable for auth", async () => {
    const leak = { at: "bun test", output: `(fail) reads ${join(CACHE, "x")}\n(fail) under /home/someone/work/a.ts and /Users/example/b.ts\n` };
    const f = fake([{ tag: "v1.0.0", body: "", fail: leak }]);
    await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
    const body = f.bodies.get("v1.0.0")!;
    expect(body).toContain("    (fail) under ~/work/a.ts and ~/b.ts");
    expect(body).not.toContain("/home/someone");
    expect(hidePaths(`at ${CACHE}/w/a.ts`, { [`${CACHE}/w`]: "<checkout>" })).toBe("at <checkout>/a.ts");
    const key = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const g = fake([{ tag: "v1.0.0", body: "", fail: { at: "bun test", output: `(fail) printed ${key}\n` } }]);
    await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST);
    const gb = g.bodies.get("v1.0.0")!;
    expect(gb).not.toContain(key);
    expect(gb).toContain("認証に使える値が含まれるので書かない");
    expect(tagResult(gb, shaOf("v1.0.0"))).toBe("fail");
    // the step's name is checked as its lines are: an unnamed step is named by its script
    const named = resultSection({ sha: shaOf("v1.0.0"), ok: false, step: `curl -H "x: ${key}" /home/someone/a`, fails: ["(fail) a"] }, NO_HOST);
    expect(named).not.toContain(key);
    expect(named).not.toContain("(fail) a");
    expect(resultSection({ sha: shaOf("v1.0.0"), ok: false, step: "bun /home/someone/x.ts" }, NO_HOST)).toContain("`bun ~/x.ts` が落ちた:");
  });

  test("--repo must be the origin of the working tree it runs in; without it, the script's clone", async () => {
    const run = (origin: string) => async (cmd: string[]) => (cmd.includes("rev-parse") ? "/w\n" : cmd.includes("get-url") ? `${origin}\n` : "");
    expect(await resolveRepo(["--repo", "o/r"], "/w", "/s", run("git@github.com:o/r.git"))).toEqual({ repo: "o/r", root: "/w" });
    expect(await resolveRepo([], "/w", "/s", run("https://github.com/x/y"))).toEqual({ repo: "x/y", root: "/s" });
    await expect(resolveRepo(["--repo", "o/r"], "/w", "/s", run("https://github.com/x/y"))).rejects.toThrow("--repo o/r と違う");
    await expect(resolveRepo(["12"], "/w", "/s", run("https://github.com/x/y"))).rejects.toThrow("知らない引数");
    await expect(resolveRepo(["--repo", "bad"], "/w", "/s", run("https://github.com/x/y"))).rejects.toThrow("owner/name");
  });

  test("a tag without a release is not run and the walk stops", async () => {
    const f = fake([{ tag: "v2.0.0", body: null }, { tag: "v1.0.0", body: "" }]);
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(r).toEqual([]);
    expect(tagCiExit(r)).toBe(2);
    expect(f.worktrees).toEqual([]);
    expect(f.viewed).toEqual(["v2.0.0"]);
  });

  test("tagResult reads the last mark of the sha", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    expect(tagResult(`x\n[tag-ci] pass ${A}\n[tag-ci] fail ${B}\n[tag-ci] fail ${A}\n`, A)).toBe("fail");
    expect(tagResult(`[tag-ci] pass ${B}`, A)).toBeNull();
    // a mark only counts at the start of a line, and with the whole sha
    expect(tagResult(`see [tag-ci] pass ${A}`, A)).toBeNull();
    expect(tagResult(`[tag-ci] pass ${A}0`, A)).toBeNull();
    expect(TAG_CI_RESULT.exec(resultSection({ sha: A, ok: true }))?.slice(1)).toEqual(["pass", A]);
    expect(resultSection({ sha: A, ok: false, step: "s", fails: Array.from({ length: 30 }, (_, i) => `(fail) t${i}`) }).split("\n").filter((l) => l.startsWith("    (fail)"))).toHaveLength(20);
  });
});

/**
 * The request side over the fake clone: requests filed (an open one with the same title is not filed again, as
 * fileRequest does), comments, and what --repo printed. `git log` answers two commits.
 */
function requests(f: ReturnType<typeof fake>) {
  const open: OpenRequest[] = [];
  const comments: Array<{ ref: string; body: string }> = [];
  const printed: string[] = [];
  const bodies: string[] = [];
  const closed: Array<{ ref: string; body: string | null }> = [];
  const ended = [...f.bodies.values()];
  const d: FollowDeps = {
    sh: async (cmd, cwd, input) => (cmd.includes("log") ? "abc1234 fix: a\ndef5678 feat: b\n" : f.d.sh(cmd, cwd, input)),
    results: f.d.results,
    // the record holds the jobs that ended before these runs
    history: historyOf(() => ended),
    log: () => undefined,
    file: async (req): Promise<Filed> => {
      const same = open.find((o) => o.title === req.title);
      if (same) return { open: same.ref };
      open.push({ ref: `#${100 + open.length}`, title: req.title });
      bodies.push(req.body);
      return { filed: 99 + open.length };
    },
    comment: async (ref, body) => void comments.push({ ref, body }),
    close: async (ref, body) => {
      closed.push({ ref, body });
      const at = open.findIndex((o) => o.ref === ref);
      if (at >= 0) open.splice(at, 1);
    },
    open: async () => [...open, { ref: "#7", title: "要望: ほかの検査" }],
    text: async (ref) => [bodies[Number(ref.slice(1)) - 100] ?? "", ...comments.filter((c) => c.ref === ref).map((c) => c.body)].join("\n"),
    print: (t) => void printed.push(t),
  };
  return { d, open, comments, printed, bodies, closed };
}

describe("tag-ci: recordings and the walk", () => {
  const saved = process.env.SWITCHBOARD_FIXTURES;
  afterEach(() => {
    if (saved === undefined) delete process.env.SWITCHBOARD_FIXTURES;
    else process.env.SWITCHBOARD_FIXTURES = saved;
  });
  const listing = (f: ReturnType<typeof fake>, out: string | Error, withList = true) => {
    const lists: string[] = [];
    const d: TagCiDeps = {
      ...f.d,
      log: (l) => void lists.push(l),
      sh: async (cmd, cwd, input) => {
        if (cmd.at(-1) === "list") {
          lists.push("listed");
          expect(cmd.slice(0, 2)).toEqual(["env", "-i"]); // the checkout's code runs in the steps' clean environment
          if (out instanceof Error) throw out;
          return out;
        }
        const r = await f.d.sh(cmd, cwd, input);
        if (withList && cmd.includes("worktree") && cmd.includes("add")) await Bun.write(`${cmd[cmd.indexOf("--detach") + 1]!}/scripts/fixtures.ts`, "");
        return r;
      },
    };
    return { d, lists };
  };

  test("recordings asked for and missing: nothing runs, no mark, no walk, the names are logged and given to onSkip, exit 2", async () => {
    process.env.SWITCHBOARD_FIXTURES = "/vault";
    const f = fake([{ tag: "v2.0.0", body: "- b" }, { tag: "v1.0.0", body: "- a" }]);
    const { d, lists } = listing(f, "present packages/a.jsonl\nmissing packages/b.jsonl\n");
    const skipped: Array<[string, string[]]> = [];
    const r = await tagCi({ ...d, onSkip: (tag, missing) => void skipped.push([tag, missing]) }, "o/r", "/repo", CACHE, NO_HOST);
    expect(skipped).toEqual([["v2.0.0", ["packages/b.jsonl"]]]);
    expect(r).toEqual([]);
    expect(tagCiExit(r)).toBe(2);
    expect(f.ran).toEqual([]);
    expect(f.edits).toEqual([]);
    expect(f.worktrees).toEqual(["v2.0.0"]);
    expect(lists.some((l) => l.includes("packages/b.jsonl"))).toBe(true);
  });

  test("recordings asked for and all there: the tag runs", async () => {
    process.env.SWITCHBOARD_FIXTURES = "/vault";
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    const r = await tagCi(listing(f, "present packages/a.jsonl\n").d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((e) => e.result)).toEqual(["pass"]);
  });

  test("a checkout without the list (another repository) runs as before", async () => {
    process.env.SWITCHBOARD_FIXTURES = "/vault";
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    const { d, lists } = listing(f, new Error("no such file"), false);
    expect((await tagCi(d, "o/r", "/repo", CACHE, NO_HOST)).map((e) => e.result)).toEqual(["pass"]);
    expect(lists).not.toContain("listed");
  });

  test("a list that cannot be read: not judged, no mark", async () => {
    process.env.SWITCHBOARD_FIXTURES = "/vault";
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    expect(await tagCi(listing(f, new Error("broken")).d, "o/r", "/repo", CACHE, NO_HOST)).toEqual([]);
    expect(f.ran).toEqual([]);
    expect(f.edits).toEqual([]);
  });

  test("recordings asked for: the folder is synced with its branch before the list is read", async () => {
    process.env.SWITCHBOARD_FIXTURES = "/vault";
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    const { d, lists } = listing(f, "present packages/a.jsonl\n");
    const r = await tagCi({ ...d, sync: async () => void lists.push("synced") }, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((e) => e.result)).toEqual(["pass"]);
    expect(lists.indexOf("synced")).toBeGreaterThanOrEqual(0);
    expect(lists.indexOf("synced")).toBeLessThan(lists.indexOf("listed"));
  });

  test("a failed sync is logged and the list still judges", async () => {
    process.env.SWITCHBOARD_FIXTURES = "/vault";
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    const { d, lists } = listing(f, "missing packages/b.jsonl\n");
    const r = await tagCi({ ...d, sync: async () => { throw new Error("no branch"); } }, "o/r", "/repo", CACHE, NO_HOST);
    expect(r).toEqual([]);
    expect(lists.some((l) => l.includes("同期できなかった") && l.includes("no branch"))).toBe(true);
    expect(lists).toContain("listed");
  });

  test("recordings not asked for: no sync", async () => {
    delete process.env.SWITCHBOARD_FIXTURES;
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    let synced = false;
    await tagCi({ ...listing(f, "").d, sync: async () => void (synced = true) }, "o/r", "/repo", CACHE, NO_HOST);
    expect(synced).toBe(false);
  });

  test("recordings not asked for: the list is not read", async () => {
    delete process.env.SWITCHBOARD_FIXTURES;
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    const { d, lists } = listing(f, "missing packages/b.jsonl\n");
    expect((await tagCi(d, "o/r", "/repo", CACHE, NO_HOST)).map((e) => e.result)).toEqual(["pass"]);
    expect(lists).not.toContain("listed");
  });

  test("the walk stops after MAX_TAG_RUNS tags, and says so", async () => {
    delete process.env.SWITCHBOARD_FIXTURES;
    const f = fake(["v5.0.0", "v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0"].map((tag) => ({ tag, body: "- x", fail: testFail })));
    const { d, lists } = listing(f, "");
    const r = await tagCi(d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((e) => e.tag)).toEqual(["v5.0.0", "v4.0.0", "v3.0.0"].slice(0, MAX_TAG_RUNS));
    expect(lists.some((l) => l.includes("遡りをここで止める"))).toBe(true);
  });

  test("the newest tag's fail is reported before the walk: a cut walk loses no report", async () => {
    delete process.env.SWITCHBOARD_FIXTURES;
    const f = fake([{ tag: "v2.0.0", body: "- b", fail: testFail }, { tag: "v1.0.0", body: "- a" }]);
    const at: string[] = [];
    const onNewest = async (e: TagCiEntry[]) => { at.push(`${e.map((x) => x.tag)} ran=${f.worktrees.length}`); };
    await tagCi({ ...f.d, onNewest }, "o/r", "/repo", CACHE, NO_HOST);
    expect(at).toEqual(["v2.0.0 ran=1"]);
    expect(f.worktrees).toEqual(["v2.0.0", "v1.0.0"]);
  });

  test("a pass reports nothing before the end", async () => {
    delete process.env.SWITCHBOARD_FIXTURES;
    const f = fake([{ tag: "v1.0.0", body: "- a" }]);
    let called = 0;
    await tagCi({ ...f.d, onNewest: async () => void called++ }, "o/r", "/repo", CACHE, NO_HOST);
    expect(called).toBe(0);
  });
});

describe("tag-ci: a miss of the narrowed tests", () => {
  // as bun prints it: the heading, the test's error, the (fail) line
  const red = { at: "bun test", output: "bun test v1.4.4\na.test.ts:\nerror: x\n(fail) one [1ms]\nb.test.ts:\n(pass) two\n(fail) three [1ms]\n\n 1 pass\n 2 fail\n" };
  const sectionOf = async (select: string | Error | undefined, tags = [{ tag: "v2.0.0", body: "x", fail: red }, { tag: "v1.0.0", body: "- #1 x\n\n## CI\n[tag-ci] pass " + shaOf("v1.0.0") }]) => {
    const f = fake(tags, ciYml, select);
    await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
    return { body: f.edits[0]!.body, diffs: f.diffs };
  };

  test("failedTestFiles: by the heading, an error outside a test too, not the closing list", () => {
    expect(failedTestFiles(red.output)).toEqual(["a.test.ts", "b.test.ts"]);
    expect(failedTestFiles("c.test.ts:\n# Unhandled error between tests\n---\nd.test.tsx:\n(pass) x\n")).toEqual(["c.test.ts"]);
    expect(failedTestFiles("a.test.ts:\n(fail) x\nb.test.ts:\n(pass) y\n\n2 tests failed:\n(fail) x\n(fail) z\n")).toEqual(["a.test.ts"]);
    expect(failedTestFiles("(fail) no heading\n")).toEqual([]);
  });

  test("classifyMiss: a selection of every test misses nothing", () => {
    expect(classifyMiss(["a", "b"], ["a"])).toEqual({ missed: ["b"], selected: ["a"] });
    expect(classifyMiss(["a"], null)).toEqual({ missed: [], selected: ["a"] });
  });

  test("a red bun test: the line in the Release, from the change since the tag before; failedIn still reads the failure", async () => {
    const { body, diffs } = await sectionOf("selected: 1\na.test.ts  x");
    expect(body).toContain("\nselection: missed 1 / selected 1（落ちたテストファイル 2 件）\n");
    expect(diffs).toEqual(["v1.0.0"]);
    expect(failedIn(body)).toEqual({ step: "bun test", fails: ["(fail) one [1ms]", "(fail) three [1ms]"] });
    expect(tagResult(body, shaOf("v2.0.0"))).toBe("fail");
  });

  test("a change it cannot judge chose every test: nothing missed", async () => {
    expect((await sectionOf("full: bun.lock: 依存の定義や設定")).body).toContain("selection: missed 0 / selected 2（");
  });

  test("unclassified: no tag before, no selection, a failed selection, no file in the output", async () => {
    expect((await sectionOf("selected: 0", [{ tag: "v1.0.0", body: "x", fail: red }])).body).toContain("selection: unclassified（前のタグが無い）");
    expect((await sectionOf(undefined)).body).toContain("selection: unclassified（前のタグとの差分か選択を読めない）");
    expect((await sectionOf(new Error("exit 1"))).body).toContain("selection: unclassified（前のタグとの差分か選択を読めない）");
    const f = fake([{ tag: "v2.0.0", body: "x", fail: red }, { tag: "v1.0.0", body: `[tag-ci] pass ${shaOf("v1.0.0")}` }], ciYml, "selected: 0");
    const sh = f.d.sh;
    await tagCi({ ...f.d, sh: async (cmd, cwd, input) => { if (cmd.includes("ls-files")) throw new Error("git failed"); return sh(cmd, cwd, input); } }, "o/r", "/repo", CACHE, NO_HOST);
    expect(f.edits[0]!.body).toContain("selection: unclassified（前のタグとの差分か選択を読めない）");
    const tags = [{ tag: "v2.0.0", body: "x", fail: testFail }, { tag: "v1.0.0", body: `[tag-ci] pass ${shaOf("v1.0.0")}` }];
    expect((await sectionOf("selected: 0", tags)).body).toContain("selection: unclassified（落ちたテストファイルを読めない）");
  });

  test("another step's red has no line", async () => {
    const tags = [{ tag: "v2.0.0", body: "x", fail: { at: "bun run typecheck", output: "a.test.ts:\n(fail) x\n" } }, { tag: "v1.0.0", body: `[tag-ci] pass ${shaOf("v1.0.0")}` }];
    expect((await sectionOf("selected: 0", tags)).body).not.toContain("selection:");
  });
});

describe("tag-ci --latest-pass", () => {
  const mark = (tag: string, r: "pass" | "fail") => `notes\n\n## CI\n[tag-ci] ${r} ${shaOf(tag)}\n`;

  test("latest pass skips fail and unrecorded tags", async () => {
    const f = fake([{ tag: "v3.0.0", body: mark("v3.0.0", "fail") }, { tag: "v2.0.0", body: "" }, { tag: "v1.5.0", body: null }, { tag: "v1.0.0", body: mark("v1.0.0", "pass") }, { tag: "v0.9.0", body: mark("v0.9.0", "pass") }]);
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).toBe("v1.0.0");
    // read only, from the app's records: no Release read, no CI run, no Release edited
    expect(f.viewed).toEqual([]);
    expect(f.ran).toEqual([]);
    expect(f.edits).toEqual([]);
    expect(await latestPass(["v3.0.0", "v2.0.0", "v1.0.0"], async (t) => ({ "v3.0.0": "fail", "v1.0.0": "pass" } as const)[t as "v3.0.0"] ?? null)).toBe("v1.0.0");
  });

  test("latest pass with no pass exits 1", async () => {
    const f = fake([{ tag: "v2.0.0", body: mark("v2.0.0", "fail") }, { tag: "v1.0.0", body: mark("v1.0.0", "fail") }]);
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).toBeNull();
    expect(await latestPass([], async () => "pass")).toBeNull();
    // a pass mark of another commit (the tag was moved) is not this tag's pass
    const moved = fake([{ tag: "v1.0.0", body: `[tag-ci] pass ${"b".repeat(40)}` }]);
    expect(await latestPassTag(moved.d.sh, "o/r", "/repo", undefined, moved.d.results)).toBeNull();
  });

  test("contained-in drops tags after the commit", async () => {
    const f = fake([{ tag: "v3.0.0", body: mark("v3.0.0", "pass"), merged: false }, { tag: "v2.0.0", body: mark("v2.0.0", "fail") }, { tag: "v1.0.0", body: mark("v1.0.0", "pass") }]);
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).toBe("v3.0.0");
    f.viewed.length = 0;
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", "c0ffee", f.d.results)).toBe("v1.0.0");
    expect(f.viewed).toEqual([]);
  });

  test("a pass written in a Release's body is nobody's pass: only a job of the app that judged the commit is", async () => {
    // v3: the body says pass and no job judged it; v2: the body says pass and the app's record says fail; v1: the body says nothing and the record says pass
    const f = fake([
      { tag: "v3.0.0", body: mark("v3.0.0", "pass"), recorded: null },
      { tag: "v2.0.0", body: mark("v2.0.0", "pass"), recorded: "fail" },
      { tag: "v1.0.0", body: "notes", recorded: "pass" },
    ]);
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).toBe("v1.0.0");
    // the scheduled run takes v3.0.0 as not judged yet and runs it, whatever its Release says
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(r).toMatchObject([{ tag: "v3.0.0", result: "pass", ran: true }]);
    expect(f.ran.some((x) => x.tag === "v3.0.0")).toBe(true);
  });

  test("records that cannot be read are not 'no result': --latest-pass throws (exit 2), and the run runs nothing and writes nothing", async () => {
    const f = fake([{ tag: "v2.0.0", body: "- #1 x" }, { tag: "v1.0.0", body: mark("v1.0.0", "pass") }]);
    f.state.recordsDown = new Error("backlog: the app is not reachable");
    await expect(latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).rejects.toThrow("not reachable");
    const logs: string[] = [];
    const r = await tagCi({ ...f.d, log: (l) => void logs.push(l) }, "o/r", "/repo", CACHE);
    expect([r, tagCiExit(r), f.ran, f.edits]).toEqual([[], 2, [], []]);
    expect(logs.some((l) => l.includes("記録をアプリから読めない"))).toBe(true);
    // a run of one commit (the promotion's job) reads no recorded result, so it judges its commit all the same
    const one = await tagCi({ ...f.d, sha: shaOf("v2.0.0") }, "o/r", "/repo", CACHE);
    expect(one.map((e) => `${e.tag} ${e.result} ${e.ran}`)).toEqual(["v2.0.0 pass true"]);
  });

  test("a walk back's older pass is the latest pass once the run's job recorded it", async () => {
    // the newest tag fails and the run walks back to v1.0.0, which passes: both results are the run's record
    const f = fake([{ tag: "v2.0.0", body: "- #2 y", fail: testFail }, { tag: "v1.0.0", body: "- #1 x" }]);
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).toBeNull();
    const r = await tagCi(f.d, "o/r", "/repo", CACHE);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v2.0.0 fail true", "v1.0.0 pass true"]);
    expect(await latestPassTag(f.d.sh, "o/r", "/repo", undefined, f.d.results)).toBe("v1.0.0");
    // a second run reads the records and runs nothing
    f.ran.length = 0;
    expect(await tagCi(f.d, "o/r", "/repo", CACHE)).toMatchObject([{ tag: "v2.0.0", result: "fail", ran: false }]);
    expect(f.ran).toEqual([]);
  });

  test("the arguments: --latest-pass and --contained-in come off before --repo is read", () => {
    expect(parseArgs(["--latest-pass", "--contained-in", "abc", "--repo", "o/r"])).toEqual({ latestPass: true, containedIn: "abc", local: false, sha: undefined, rest: ["--repo", "o/r"] });
    expect(parseArgs(["--repo", "o/r"])).toEqual({ latestPass: false, containedIn: undefined, local: false, sha: undefined, rest: ["--repo", "o/r"] });
    expect(() => parseArgs(["--contained-in", "abc"])).toThrow("--latest-pass");
    expect(() => parseArgs(["--latest-pass", "--contained-in"])).toThrow("コミット");
  });
});

describe("tag-ci requests", () => {
  test("a run cut after the walk wrote the pass: the next run tells the open request", async () => {
    const f = fake([{ tag: "v3.0.0", body: "- c\n\n## CI\n[tag-ci] fail " + shaOf("v3.0.0") + "\n\n`bun test` が落ちた:\n    (fail) a > b\n" }, { tag: "v2.0.0", body: "- b\n\n[tag-ci] pass " + shaOf("v2.0.0") }]);
    const q = requests(f);
    q.open.push({ ref: "#100", title: failureRequest({ tag: "v3.0.0", sha: shaOf("v3.0.0"), step: "bun test", fails: ["(fail) a > b"], lastPass: "v1.0.0", commits: [] }, "2026-10-30", NO_HOST).title });
    q.bodies[0] = `v3.0.0（${shaOf("v3.0.0").slice(0, 7)}）\n最後に通ったタグ: v1.0.0`;
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    expect(q.comments.map((c) => c.body)).toEqual([expect.stringContaining("最後に通ったタグ: v2.0.0")]);
    expect(q.comments[0]!.body).toContain("戻す先の候補: v2.0.0（間のマージ 2 件。戻すなら bun scripts/rollback-pr.ts v2.0.0 --repo o/r）");
  });

  test("filed before the walk, then the walk finds a pass: the open request is told once", async () => {
    const f = fake([{ tag: "v3.0.0", body: "- c", fail: testFail }, { tag: "v2.0.0", body: "- b" }, { tag: "v1.0.0", body: "- a\n\n[tag-ci] pass " + shaOf("v1.0.0") }]);
    const q = requests(f);
    const entries = await tagCi({ ...f.d, onNewest: (e) => followUp(e, "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST) }, "o/r", "/repo", CACHE, NO_HOST);
    await followUp(entries, "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    await followUp(entries, "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    expect(q.open.length).toBe(1);
    expect(q.comments.map((c) => c.body)).toEqual([expect.stringContaining("最後に通ったタグ: v2.0.0")]);
  });

  test("files a title once per run", async () => {
    let n = 0;
    const file = fileOncePerRun(async (): Promise<Filed> => ({ filed: 100 + n++ }));
    expect(await file({ title: "要望: a", body: "x" })).toEqual({ filed: 100 });
    expect(await file({ title: "要望: a", body: "x" })).toEqual({ open: "#100" });
    expect(await file({ title: "要望: b", body: "x" })).toEqual({ filed: 101 });
    expect(n).toBe(2);
  });

  test("a filing that throws after creating the request is not filed again in the same run", async () => {
    // the Issue can exist although filing failed (setting the Project Status), and the open list may not show it yet
    let n = 0;
    const file = fileOncePerRun(async (_req, out): Promise<Filed> => {
      n++;
      out(">> 要望を作成: #100 https://github.com/o/r/issues/100\n");
      throw new Error("request_issue.sh exit 1");
    });
    await expect(file({ title: "要望: a", body: "x" })).rejects.toThrow("exit 1");
    expect(await file({ title: "要望: a", body: "x" })).toEqual({ open: "#100" });
    expect(n).toBe(1);
  });

  test("a filing that throws before creating anything is filed by the run's next call", async () => {
    let n = 0;
    const file = fileOncePerRun(async (): Promise<Filed> => {
      if (n++ === 0) throw new Error("gh api exit 1");
      return { filed: 100 };
    });
    await expect(file({ title: "要望: a", body: "x" })).rejects.toThrow("exit 1");
    expect(await file({ title: "要望: a", body: "x" })).toEqual({ filed: 100 });
    expect(n).toBe(2);
  });

  test("followUp twice in one run files once", async () => {
    // one run: a fresh fake and cache each time, so what the first run wrote does not reach the second
    const runTwice = async (wrap: boolean) => {
      const f = fake([{ tag: "v3.0.0", body: "- c", fail: testFail }, { tag: "v2.0.0", body: "- b" }, { tag: "v1.0.0", body: "- a\n\n[tag-ci] pass " + shaOf("v1.0.0") }]);
      const q = requests(f);
      const cache = mkdtempSync(join(tmpdir(), "sb-tag-ci-test-"));
      // GitHub's open list lags: a request just filed is not in it, so fileRequest's own check never sees it
      const filedTitles: string[] = [];
      const lagging = async (req: { title: string; body: string }): Promise<Filed> => {
        filedTitles.push(req.title);
        q.bodies.push(req.body);
        return { filed: 99 + filedTitles.length };
      };
      const logs: string[] = [];
      const d: FollowDeps = { ...q.d, file: wrap ? fileOncePerRun(lagging) : lagging, log: (l) => void logs.push(l) };
      try {
        const entries = await tagCi({ ...f.d, onNewest: (e) => followUp(e, "o/r", "/repo", true, d, "2026-10-30", NO_HOST) }, "o/r", "/repo", cache, NO_HOST);
        await followUp(entries, "o/r", "/repo", true, d, "2026-10-30", NO_HOST);
      } finally {
        rmSync(cache, { recursive: true, force: true });
      }
      return { filedTitles, requestLogs: logs.filter((l) => l.startsWith("要望を立てた")) };
    };
    // without the wrapper the same two calls file twice
    const raw = await runTwice(false);
    expect(raw.filedTitles).toHaveLength(2);
    expect(raw.requestLogs).toHaveLength(2);
    const once = await runTwice(true);
    expect(once.filedTitles).toHaveLength(1);
    expect(once.requestLogs).toHaveLength(1);
  });

  test("a failing newest tag files a request with the tag, step, lines, last pass and commits", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    expect(q.open).toHaveLength(1);
    expect(q.open[0]!.title).toStartWith(`${REQUEST_TITLE}bun test で落ちる（`);
    const body = q.bodies[0]!;
    for (const s of ["落ちたタグ: v2.0.0（200aaaa）", "手順: bun test", "  (fail) a > b", "最後に通ったタグ: v1.0.0", "その間のコミット（v1.0.0..v2.0.0）:", "  abc1234 fix: a", "- 誰の言葉: 定期の検査", "- いつ: 2026-10-30", "## 派生 PBI"]) expect(body).toContain(s);
    // over: / raised: lines are lines as (fail) is
    const over = failureRequest({ tag: "v3.0.0", sha: "c".repeat(40), step: "check", fails: ["over: launch.ms = 900 > 800", "raised: x = 2 (main 1)"], lastPass: null, commits: [] }, "2026-10-30", NO_HOST);
    expect(over.body).toContain("  over: launch.ms = 900 > 800\n  raised: x = 2 (main 1)");
    expect(over.body).toContain("最後に通ったタグ: 不明");
  });

  test("the body names the rollback candidate and the merge count, all of them past the 50 listed", () => {
    const commits = Array.from({ length: 60 }, (_, i) => `h${i} fix: ${i}`);
    const r = (lastPass: string | null, cs: string[]) => failureRequest({ tag: "v3.0.0", sha: "c".repeat(40), step: "bun test", fails: ["(fail) a"], lastPass, commits: cs, repo: "o/r" }, "2026-10-30", NO_HOST);
    const withPass = r("v1.0.0", commits);
    expect(withPass.body).toContain("戻す先の候補: v1.0.0（v3.0.0 まで 60 件のマージ。戻すなら bun scripts/rollback-pr.ts v1.0.0 --repo o/r）");
    expect(withPass.body).not.toContain("h55 fix");
    expect(withPass.title).toBe(r("v2.0.0", []).title);
    expect(r(null, []).body).toContain("戻す先の候補: 不明（");
  });

  test("the same failure comments on the open request instead of filing", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    const g = fake([{ tag: "v3.0.0", body: "", fail: testFail }, { tag: "v2.0.0", body: `[tag-ci] fail ${shaOf("v2.0.0")}` }]);
    await followUp(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, { ...q.d, sh: g.d.sh }, "2026-10-31", NO_HOST);
    expect(q.open).toHaveLength(1);
    expect(q.comments).toEqual([{ ref: "#100", body: `v3.0.0（${shaOf("v3.0.0").slice(0, 7)}）でも同じ失敗` }]);
    // another step's failure is another request
    const h = fake([{ tag: "v4.0.0", body: "", fail: { at: "bun run typecheck", output: "error TS1" } }, { tag: "v3.0.0", body: `[tag-ci] fail ${shaOf("v3.0.0")}` }]);
    await followUp(await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, { ...q.d, sh: h.d.sh }, "2026-10-31", NO_HOST);
    expect(q.open).toHaveLength(2);
  });

  test("a pass closes the open request that names no derived PBI, with the tag in what it says, once", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    const g = fake([{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: `[tag-ci] fail ${shaOf("v2.0.0")}` }]);
    await followUp(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d);
    // a second run finds v3's result and says nothing again
    await followUp(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d);
    expect(q.comments).toEqual([]);
    expect(q.closed).toEqual([{ ref: "#100", body: "v3.0.0 で通った\n派生 PBI が無いのでタグの CI が閉じた（原因は PBI を経ずに直った）" }]);
    expect(q.open).toHaveLength(0);
  });

  test("a comment that failed to post is posted by the next run, once", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    const down = { ...q.d, comment: async () => { throw new Error("app down"); } };
    // the same failure on v3: its comment fails, the next run (v3 read from before) posts it
    const g = fake([{ tag: "v3.0.0", body: "", fail: testFail }, { tag: "v2.0.0", body: `[tag-ci] fail ${shaOf("v2.0.0")}` }]);
    await expect(followUp(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, { ...down, sh: g.d.sh }, "2026-10-31", NO_HOST)).rejects.toThrow("app down");
    for (let i = 0; i < 2; i++) await followUp(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, { ...q.d, sh: g.d.sh }, "2026-10-31", NO_HOST);
    expect(q.comments).toEqual([{ ref: "#100", body: `v3.0.0（${shaOf("v3.0.0").slice(0, 7)}）でも同じ失敗` }]);
    // a pass whose close failed does not throw; the next run closes it
    const h = fake([{ tag: "v4.0.0", body: "" }, { tag: "v3.0.0", body: `[tag-ci] fail ${shaOf("v3.0.0")}` }]);
    const downClose = { ...q.d, close: async () => { throw new Error("app down"); } };
    await followUp(await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, downClose);
    expect(q.closed).toEqual([]);
    for (let i = 0; i < 2; i++) await followUp(await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d);
    expect(q.closed.map((c) => c.ref)).toEqual(["#100"]);
    expect(q.comments).toHaveLength(1);
  });

  test("the last pass is read past a recorded fail, from the Releases", async () => {
    const f = fake([{ tag: "v3.0.0", body: "", fail: testFail }, { tag: "v2.0.0", body: `[tag-ci] fail ${shaOf("v2.0.0")}` }, { tag: "v1.0.0", body: `[tag-ci] pass ${shaOf("v1.0.0")}` }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    expect(q.bodies[0]).toContain("最後に通ったタグ: v1.0.0\n戻す先の候補: v1.0.0（v3.0.0 まで");
  });

  test("a recorded fail whose request was not filed files it on the next run, once, without a comment", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "" }]);
    const q = requests(f);
    const first = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
    // filing failed on the run that recorded v2
    await expect(followUp(first, "o/r", "/repo", true, { ...q.d, file: async () => { throw new Error("app down"); } }, "2026-10-30", NO_HOST)).rejects.toThrow("app down");
    const again = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(again.map((x) => `${x.tag} ${x.ran}`)).toEqual(["v2.0.0 false"]);
    await followUp(again, "o/r", "/repo", true, q.d, "2026-10-31", NO_HOST);
    await followUp(again, "o/r", "/repo", true, q.d, "2026-10-31", NO_HOST);
    expect(q.open).toHaveLength(1);
    expect(q.comments).toEqual([]);
    // read back from the Release, the failure has the title the run would have given it
    expect(q.open[0]!.title).toBe(failureRequest({ tag: "v2.0.0", sha: shaOf("v2.0.0"), step: "bun test", fails: ["(fail) a > b"], lastPass: null, commits: [] }, "x", NO_HOST).title);
    expect(failedIn(f.bodies.get("v2.0.0")!)).toEqual({ step: "bun test", fails: ["(fail) a > b"] });
  });

  test("the request body has no home path", async () => {
    const leak = { at: "bun test", output: `(fail) reads ${join(CACHE, "x")}\n(fail) under /home/someone/work/a.ts and /Users/example/b.ts\n` };
    const f = fake([{ tag: "v1.0.0", body: "", fail: leak }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", true, q.d, "2026-10-30", NO_HOST);
    const body = q.bodies[0]!;
    expect(body).toContain("  (fail) under ~/work/a.ts and ~/b.ts");
    for (const p of ["/home/", "/Users/"]) expect(body).not.toContain(p);
    const r = failureRequest({ tag: "v1.0.0", sha: "a".repeat(40), step: "bun /home/someone/x.ts", fails: [], lastPass: "v0.9.0", commits: ["abc fix /root/y"] }, "2026-10-30", NO_HOST);
    expect(`${r.title}\n${r.body}`).not.toMatch(/\/home\/|\/root\//);
    // a value usable for auth leaves the step, lines and commits out
    const key = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const k = failureRequest({ tag: "v1.0.0", sha: "a".repeat(40), step: "bun test", fails: [`(fail) ${key}`], lastPass: null, commits: [] }, "2026-10-30", NO_HOST);
    expect(`${k.title}\n${k.body}`).not.toContain(key);
    expect(k.body).toContain("認証に使える値が含まれるので書かない");
    // a value in a commit subject leaves the body's detail out but not the title: the same failure keeps its title
    const c = (commits: string[]) => failureRequest({ tag: "v1.0.0", sha: "a".repeat(40), step: "bun test", fails: ["(fail) a"], lastPass: "v0.9.0", commits }, "2026-10-30", NO_HOST);
    expect(c([`abc fix ${key}`]).title).toBe(c(["abc fix"]).title);
    expect(c([`abc fix ${key}`]).body).not.toContain(key);
    // a value after the 20 lines a Release keeps does not change the title either (read back, those lines are gone)
    const lines = Array.from({ length: 20 }, (_, i) => `(fail) t${i}`);
    const at = (fails: string[]) => failureRequest({ tag: "v1.0.0", sha: "a".repeat(40), step: "bun test", fails, lastPass: null, commits: [] }, "2026-10-30", NO_HOST).title;
    expect(at([...lines, `(fail) ${key}`])).toBe(at(lines));
  });

  test("--repo files no request and prints the body", async () => {
    const f = fake([{ tag: "v1.0.0", body: "", fail: testFail }]);
    const q = requests(f);
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", false, q.d, "2026-10-30", NO_HOST);
    expect(q.open).toHaveLength(0);
    expect(q.printed).toHaveLength(1);
    expect(q.printed[0]).toContain("落ちたタグ: v1.0.0");
    // a later run that reads the recorded fail prints it again (the scheduled Task's stop has its reason every time)
    // the first run's job has ended: its result is in the record
    q.d.history = historyOf(() => f.bodies.values());
    await followUp(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", false, q.d, "2026-10-30", NO_HOST);
    expect(q.printed).toHaveLength(2);
    expect(q.open).toHaveLength(0);
    // nor comments on a pass
    const g = fake([{ tag: "v2.0.0", body: "" }]);
    await followUp(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), "o/r", "/repo", false, q.d);
    expect(q.comments).toEqual([]);
  });

  const repoFollow = (entries: TagCiEntry[], q: ReturnType<typeof requests>, sh?: FollowDeps["sh"]) => followUp(entries, "o/r", "/repo", false, { ...q.d, ...(sh ? { sh } : {}), log: (l) => void logs.push(l) }, "2026-10-30", NO_HOST);
  let logs: string[] = [];
  beforeEach(() => void (logs = []));

  test("--repo: a fail at the same step as the result before files a request in that repository, and the next one comments", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "", fail: testFail }]);
    const q = requests(f);
    // the walk ran both: the tag before has the same fail marked, so v2's follow-up files
    await repoFollow(await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST), q);
    expect(q.printed).toEqual([]);
    expect(q.open).toHaveLength(1);
    expect(q.bodies[0]).toContain("落ちたタグ: v2.0.0");
    // a newer tag failing the same way: the open request is commented, nothing new is filed
    const g = fake([{ tag: "v3.0.0", body: "", fail: testFail }, { tag: "v2.0.0", body: f.bodies.get("v2.0.0")! }, { tag: "v1.0.0", body: f.bodies.get("v1.0.0")! }]);
    q.d.history = historyOf(() => f.bodies.values());
    await repoFollow(await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST), q, g.d.sh);
    expect(q.open).toHaveLength(1);
    expect(q.comments.some((c) => c.ref === "#100" && c.body.includes("v3.0.0"))).toBe(true);
    expect(q.printed).toEqual([]);
  });

  test("--repo: a first fail, or a fail at another step, files nothing and prints the request's text", async () => {
    const first = fake([{ tag: "v1.0.0", body: "", fail: testFail }]);
    const q = requests(first);
    await repoFollow(await tagCi(first.d, "o/r", "/repo", CACHE, NO_HOST), q);
    expect(q.open).toEqual([]);
    expect(q.printed).toHaveLength(1);
    expect(q.printed[0]).toContain("落ちたタグ: v1.0.0");
    // the tag before failed at another step
    const other = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: `[tag-ci] fail ${shaOf("v1.0.0")}\n\n\`bun run typecheck\` が落ちた:\n    error TS1` }]);
    const r = requests(other);
    await repoFollow(await tagCi(other.d, "o/r", "/repo", CACHE, NO_HOST), r);
    expect(r.open).toEqual([]);
    expect(r.printed).toHaveLength(1);
    // the tag before passed
    const passed = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: `[tag-ci] pass ${shaOf("v1.0.0")}` }]);
    const p = requests(passed);
    await repoFollow(await tagCi(passed.d, "o/r", "/repo", CACHE, NO_HOST), p);
    expect(p.open).toEqual([]);
    expect(p.printed).toHaveLength(1);
    expect(logs.some((l) => l.startsWith("要望:"))).toBe(false);
  });

  test("--repo: a filed or commented request prints its number and the cause's class on stderr", async () => {
    const f = fake([{ tag: "v2.0.0", body: "", fail: testFail }, { tag: "v1.0.0", body: "", fail: testFail }]);
    const q = requests(f);
    const entries = await tagCi(f.d, "o/r", "/repo", CACHE, NO_HOST);
    await repoFollow(entries, q);
    expect(logs).toContain("要望を立てた: #100");
    expect(logs).toContain("要望: #100（分類: コードの失敗）");
    logs = [];
    await repoFollow(entries, q);
    expect(logs).toContain("要望: #100（分類: コードの失敗）");
    expect(classifyCause("bun test", ["(fail) a > b"])).toBe("コードの失敗");
    expect(classifyCause("sam build", [])).toBe("ホストに足りないもの");
  });
});

describe("tag-ci: a worsening that stays (perf streak)", () => {
  const over = (k: string) => `over: ${k} = 900 > 800`;
  const marked = (tag: string, lines: string[] = []) => `- c\n\n## CI\n[tag-ci] pass ${shaOf(tag)}\n${lines.length ? `\n${PERF_WARNING_HEADING}\n${lines.map((l) => `    ${l}`).join("\n")}\n` : ""}`;

  test("perfKeys reads over: and grew: keys only", () => {
    expect(PERF_STREAK).toBe(3);
    expect(perfKeys([over("launch.ms"), "grew: bundle.js +2.00% (1 → 2 B) ≥ 1%: x", "grew: bytes.launch +1.5% (1 → 2 B)", "raised: a = 2 (main 1)", "improved: b = 1 < 2", "bytes: note", "perf の判定ができなかった（bench が落ちたか、check が判定の前に止まった）"])).toEqual(["launch.ms", "bundle.js", "bytes.launch"]);
  });

  test("warningsOf reads the indented lines under the heading and stops at the first line that is not", () => {
    expect(warningsOf(`${marked("v1.0.0", ["over: a = 2 > 1", "grew: bundle.x +1%"])}\nafter`)).toEqual(["over: a = 2 > 1", "grew: bundle.x +1%"]);
    expect(warningsOf(marked("v1.0.0"))).toEqual([]);
  });

  test("perfStreak: 2 runs give nothing, 3 give the key, a clean run between or another key breaks it", () => {
    const a = [over("launch.requests"), over("new-task.recalcStyleCount")];
    expect(perfStreak(a, [[over("launch.requests")]])).toEqual([]);
    expect(perfStreak(a, [[over("launch.requests")], [over("launch.requests")]])).toEqual(["launch.requests"]);
    expect(perfStreak(a, [[over("launch.requests")], [], [over("launch.requests")]])).toEqual([]);
    expect(perfStreak(a, [[over("launch.requests")], [over("launch.layoutCount")]])).toEqual([]);
    expect(perfStreak(["raised: launch.requests = 2 (main 1)"], [[over("launch.requests")], [over("launch.requests")]])).toEqual([]);
  });

  const perfFail = { at: CHECK, output: "ceilings: local\nover: launch.requests = 9 > 8\n" };

  test("a run through tagCi: it calls once two earlier results are read, with the keys that streak (none too); a tag with no mark is passed over", async () => {
    const lines = ["over: launch.requests = 9 > 8"];
    const calls: Array<{ tag: string; keys: string[] }> = [];
    const onPerfStreak = async (tag: string, _sha: string, keys: string[]) => void calls.push({ tag, keys });
    const one = fake([{ tag: "v3.0.0", body: "", fail: perfFail }, { tag: "v2.0.0", body: marked("v2.0.0", lines) }, { tag: "v1.0.0", body: marked("v1.0.0") }]);
    await tagCi({ ...one.d, onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
    expect(calls).toEqual([{ tag: "v3.0.0", keys: [] }]);
    const two = fake([{ tag: "v4.0.0", body: "", fail: perfFail }, { tag: "v3.0.0", body: "- no mark" }, { tag: "v2.0.0", body: marked("v2.0.0", lines) }, { tag: "v1.0.0", body: marked("v1.0.0", lines) }]);
    await tagCi({ ...two.d, onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
    expect(calls).toEqual([{ tag: "v3.0.0", keys: [] }, { tag: "v4.0.0", keys: ["launch.requests"] }]);
    // the first run alone: nothing earlier
    const alone = fake([{ tag: "v1.0.0", body: "", fail: perfFail }]);
    calls.length = 0;
    await tagCi({ ...alone.d, onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
    expect(calls).toEqual([]);
  });

  test("a run through tagCi finds the earlier results past any number of tags without a mark, and hands their lines on", async () => {
    const lines = ["over: launch.requests = 9 > 8"];
    const got: Array<{ tag: string; earlier: string[] }> = [];
    const onPerfStreak = async (tag: string, _sha: string, _keys: string[], _lines: string[], earlier: Array<{ tag: string; lines: string[] }>) =>
      void got.push({ tag, earlier: earlier.map((e) => `${e.tag} ${e.lines.join(",")}`) });
    const gap = (from: number) => Array.from({ length: 40 }, (_, i) => ({ tag: `v${from - i}.0.0`, body: "- no mark" }));
    const f = fake([{ tag: "v90.0.0", body: "", fail: perfFail }, ...gap(89), { tag: "v49.0.0", body: marked("v49.0.0", lines) }, ...gap(48), { tag: "v8.0.0", body: marked("v8.0.0", lines) }]);
    await tagCi({ ...f.d, onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
    expect(got).toEqual([{ tag: "v90.0.0", earlier: [`v49.0.0 ${lines[0]}`, `v8.0.0 ${lines[0]}`] }]);
  });

  test("perfStreakFollow files once per key and adds no comment to the open one", async () => {
    const q = requests(fake([]));
    const lines = ["over: launch.requests = 9 > 8"];
    await perfStreakFollow("v4.0.0", shaOf("v4.0.0"), ["launch.requests"], lines, q.d, "2026-11-12");
    expect(q.open.map((o) => o.title)).toEqual(["perf が悪化し続けている: launch.requests"]);
    expect(q.bodies[0]).toContain("誰の言葉: 定期の検査");
    expect(q.comments).toEqual([]);
    await perfStreakFollow("v5.0.0", shaOf("v5.0.0"), ["launch.requests"], lines, q.d, "2026-11-12");
    await perfStreakFollow("v5.0.0", shaOf("v5.0.0"), ["launch.requests"], lines, q.d, "2026-11-12");
    expect(q.open).toHaveLength(1);
    expect(q.comments).toEqual([]);
    expect(q.closed).toEqual([]);
  });

  describe("an open request closes when its key is out of the last 3 results (through tagCi)", () => {
    const key = "launch.requests";
    const lines = [over(key)];
    const seeded = (f: ReturnType<typeof fake>, keys = [key]) => {
      const q = requests(f);
      for (const k of keys) {
        q.open.push({ ref: `#${100 + q.open.length}`, title: perfStreakTitle(k) }), q.bodies.push("## 要望\n");
      }
      const onPerfStreak: TagCiDeps["onPerfStreak"] = (tag, sha, ks, ls, earlier, newest) => perfStreakFollow(tag, sha, ks, ls, q.d, "2026-12-08", earlier, newest);
      return { q, d: { ...f.d, onPerfStreak } };
    };
    const run = (d: TagCiDeps) => tagCi(d, "o/r", "/repo", CACHE, NO_HOST);
    const sha7 = (t: string) => shaOf(t).slice(0, 7);

    test("3 results without the key close it once, naming the 3 tags, even when the run has no warning", async () => {
      const { q, d } = seeded(fake([{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: marked("v2.0.0") }, { tag: "v1.0.0", body: marked("v1.0.0") }]));
      await run(d);
      expect(q.closed).toHaveLength(1);
      expect(q.closed[0]!.ref).toBe("#100");
      for (const t of ["v3.0.0", "v2.0.0", "v1.0.0"]) expect(q.closed[0]!.body).toContain(`${t}（${sha7(t)}）`);
      expect(q.comments).toEqual([]);
    });

    test("the key in the run's warning or in one of the 2 results before it keeps the request open", async () => {
      for (const tags of [
        [{ tag: "v3.0.0", body: "", fail: perfFail }, { tag: "v2.0.0", body: marked("v2.0.0") }, { tag: "v1.0.0", body: marked("v1.0.0") }],
        [{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: marked("v2.0.0") }, { tag: "v1.0.0", body: marked("v1.0.0", lines) }],
        [{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: marked("v2.0.0", lines) }, { tag: "v1.0.0", body: marked("v1.0.0") }],
      ]) {
        const { q, d } = seeded(fake(tags));
        await run(d);
        expect(q.closed).toEqual([]);
        expect(q.comments).toEqual([]);
      }
    });

    test("fewer than 3 readable results close nothing", async () => {
      const { q, d } = seeded(fake([{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: marked("v2.0.0") }, { tag: "v1.0.0", body: null }]));
      await run(d);
      expect(q.closed).toEqual([]);
    });

    test("a walk back closes nothing: the older tags' windows never close, and the newest's fail at bun test is not counted as measuring perf", async () => {
      const { q, d } = seeded(fake([{ tag: "v5.0.0", body: "", fail: testFail }, { tag: "v4.0.0", body: "" }, { tag: "v3.0.0", body: marked("v3.0.0") }, { tag: "v2.0.0", body: marked("v2.0.0") }]));
      await run(d);
      expect(q.closed).toEqual([]);
    });

    test("a close that fails is logged and the other request is still closed; the run's result stands", async () => {
      const { q, d } = seeded(fake([{ tag: "v3.0.0", body: "" }, { tag: "v2.0.0", body: marked("v2.0.0") }, { tag: "v1.0.0", body: marked("v1.0.0") }]), [key, "bundle"]);
      const close = q.d.close;
      q.d.close = async (ref, body) => (ref === "#100" ? Promise.reject(new Error("app down")) : close(ref, body));
      const out = await run(d);
      expect(out.map((e) => e.result)).toEqual(["pass"]);
      expect(q.closed.map((c) => c.ref)).toEqual(["#101"]);
    });

    test("after a close the same key 3 in a row files a new request, once", async () => {
      const { q, d } = seeded(fake([{ tag: "v4.0.0", body: "" }, { tag: "v3.0.0", body: marked("v3.0.0") }, { tag: "v2.0.0", body: marked("v2.0.0") }]));
      await run(d);
      const again = seeded(fake([{ tag: "v7.0.0", body: "", fail: perfFail }, { tag: "v6.0.0", body: marked("v6.0.0", lines) }, { tag: "v5.0.0", body: marked("v5.0.0", lines) }]), []);
      await run(again.d);
      expect(again.q.open.map((o) => o.title)).toEqual([perfStreakTitle(key)]);
    });
  });

  test("perfStreakFollow's request names each tag of the streak with its line for the key", async () => {
    const q = requests(fake([]));
    const at = (tag: string, n: number) => ({ tag, sha: shaOf(tag), lines: [`over: launch.requests = ${n} > 8`, "over: other.key = 2 > 1"] });
    await perfStreakFollow("v6.0.0", shaOf("v6.0.0"), ["launch.requests"], at("v6.0.0", 11).lines, q.d, "2026-11-12", [at("v5.0.0", 10), at("v4.0.0", 9)]);
    const body = q.bodies[0]!;
    for (const [tag, n] of [["v6.0.0", 11], ["v5.0.0", 10], ["v4.0.0", 9]] as const) {
      expect(body).toContain(`${tag}（${shaOf(tag).slice(0, 7)}）:`);
      expect(body).toContain(`over: launch.requests = ${n} > 8`);
    }
    expect(body).not.toContain("other.key");
  });
});

describe("tag-ci: known failures (known-failures.json at the tag's commit)", () => {
  const entry = (test: string, until: string) => ({ test, issue: 4800, until });
  // the registry is read at the tag's own sha: `git ls-tree <sha> -- known-failures.json`, then `git show <sha>:known-failures.json`
  const withRegistry = (f: ReturnType<typeof fake>, registry: unknown[] | string, today: string, shown: string[] = []): TagCiDeps => ({
    ...f.d,
    today,
    sh: async (cmd, cwd, input) => {
      if (cmd.includes("ls-tree") && cmd.at(-1) === "known-failures.json") return "known-failures.json\n";
      if (cmd.includes("show") && cmd.at(-1)!.endsWith(":known-failures.json")) {
        shown.push(cmd.at(-1)!);
        return typeof registry === "string" ? registry : JSON.stringify(registry);
      }
      return f.d.sh(cmd, cwd, input);
    },
  });
  // bun 1.4's output: the file's heading, `(fail)` lines without the file, the summary
  const fails = (...lines: string[]) => ({ at: "bun test", output: ["a.test.ts:", ...lines, "", " 0 pass", ` ${lines.length} fail`].join("\n") });

  test("only registered failures: pass, the release lists what was subtracted", async () => {
    const f = fake([{ tag: "v1.0.0", body: "", fail: fails("(fail) a > b [3.00ms]") }]);
    const shown: string[] = [];
    const r = await tagCi(withRegistry(f, [entry("a.test.ts > a > b", "2026-12-01")], "2026-11-13", shown), "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => x.result)).toEqual(["pass"]);
    expect(tagCiExit(r)).toBe(0);
    expect(shown).toEqual([`${shaOf("v1.0.0")}:known-failures.json`]);
    const body = f.bodies.get("v1.0.0")!;
    expect(tagResult(body, shaOf("v1.0.0"))).toBe("pass");
    expect(body).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
    expect(body).toContain("既知の失敗を差し引いた（known-failures.json、このタグのコミットの登録）:\n- `a.test.ts > a > b`（#4800、期限 2026-12-01）");
    expect(body).not.toContain("が落ちた:");
    expect(failedIn(body)).toBeNull();
  });

  test("an unregistered failure mixed in: fail, the lines are the unregistered ones only", async () => {
    const f = fake([{ tag: "v1.0.0", body: "", fail: fails("(fail) a > b", "(fail) c > d") }]);
    const r = await tagCi(withRegistry(f, [entry("a.test.ts > a > b", "2026-12-01")], "2026-11-13"), "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => x.result)).toEqual(["fail"]);
    const body = f.bodies.get("v1.0.0")!;
    expect(body).toContain("`bun test` が落ちた:\n    (fail) c > d");
    expect(failedIn(body)).toEqual({ step: "bun test", fails: ["(fail) c > d"] });
    expect(body).not.toContain("(fail) a > b");
  });

  test("an expired entry is not subtracted and is named", async () => {
    const f = fake([{ tag: "v1.0.0", body: "", fail: fails("(fail) a > b") }]);
    const r = await tagCi(withRegistry(f, [entry("a.test.ts > a > b", "2026-11-12")], "2026-11-13"), "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => x.result)).toEqual(["fail"]);
    const body = f.bodies.get("v1.0.0")!;
    expect(body).toContain("`bun test` が落ちた:\n    (fail) a > b");
    expect(body).toContain("期限切れで差し引かなかった:\n- `a.test.ts > a > b`（#4800、期限 2026-11-12）");
  });

  test("a registry that cannot be read: nothing subtracted, the Release says so and the walk goes on", async () => {
    const f = fake([{ tag: "v1.0.0", body: "", fail: fails("(fail) a > b") }]);
    const r = await tagCi(withRegistry(f, `[{"test":"a.test.ts > a > b","issue":4800}]`, "2026-11-13"), "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => x.result)).toEqual(["fail"]);
    const body = f.bodies.get("v1.0.0")!;
    expect(body).toContain(`[tag-ci] fail ${shaOf("v1.0.0")}`);
    expect(body).toContain("known-failures.json（このタグのコミットの登録）を読めなかったので差し引いていない: known-failures.json: line 1: until must be");
  });

  test("another failed step beside bun test: nothing is subtracted", async () => {
    const f = fake([{ tag: "v1.0.0", body: "", fail: fails("(fail) a > b") }]);
    const d = withRegistry(f, [entry("a.test.ts > a > b", "2026-12-01")], "2026-11-13");
    const step = d.step!;
    const r = await tagCi({ ...d, step: async (s, c, ...rest) => (s.trim() === "bun run typecheck" ? { code: 1, output: "error TS1" } : step(s, c, ...rest)) }, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => x.result)).toEqual(["fail"]);
    expect(f.bodies.get("v1.0.0")).not.toContain("既知の失敗を差し引いた");
  });
});

describe("tag-ci: the build off the host", () => {
  const WARNING = "perf の警告（合否には数えない）:";
  const lines = (script: string) => [...script.matchAll(/bash -e -c '((?:[^']|'\\'')*)'; c=\$\?(; \[ "\$c" -eq 0 \] \|\| exit "\$c")?/g)].map((m) => ({ run: m[1]!.replaceAll("'\\''", "'"), stops: m[2] !== undefined }));

  /** A build that runs nothing: the log it would leave, with `fail`'s step failing (a step that stops the build ends the log) and `files` as the log's `sb-file:` lines. */
  function fakeOffload(failing?: { at: string; output: string } | Array<{ at: string; output: string }>, files: Record<string, string> = {}) {
    const started: Array<{ script: string; cwd: string; baseTree?: string; imageRoot?: string; size: string }> = [];
    const offload: Offload = {
      start: async (script, cwd, o) => {
        started.push({ script: `${script}\n${stepsOf(script)}`, cwd, size: o.size, ...(o.baseTree ? { baseTree: o.baseTree } : {}), ...(o.imageRoot ? { imageRoot: o.imageRoot } : {}) });
        return { build: `b${started.length}` };
      },
      collect: async (build) => {
        const script = started[Number(build.slice(1)) - 1]!.script;
        const out: string[] = [];
        let code = 0;
        const fails = failing === undefined ? [] : Array.isArray(failing) ? failing : [failing];
        for (const [i, s] of lines(script).entries()) {
          const fail = fails.find((f) => s.run.trim() === f.at);
          const failed = fail !== undefined;
          out.push(`sb-step: ${i} begin 1.0`, failed ? fail.output : "ok", "", `sb-step: ${i} exit ${failed ? 1 : 0} 2.0`);
          if (failed && s.stops) {
            code = 1;
            break;
          }
        }
        for (const [name, text] of Object.entries(files)) out.push(`sb-file: ${name} ${Buffer.from(text).toString("base64")}`);
        return { code, output: out.join("\n") };
      },
    };
    return { offload, started };
  }

  /** `fake`'s deps with the build: the host's `step` and `slot` fail the test, and `git archive` / `tar` are recorded. */
  function offloaded(tags: Parameters<typeof fake>[0], o: ReturnType<typeof fakeOffload>) {
    const f = fake(tags);
    const calls: string[] = [];
    const archived: string[] = [];
    const shaFiles: string[] = [];
    const d: TagCiDeps = {
      ...f.d,
      offload: o.offload,
      step: async () => {
        calls.push("step");
        return { code: 0, output: "" };
      },
      slot: async () => {
        calls.push("slot");
        throw new Error("the host's slot is not taken");
      },
      sh: async (cmd, cwd, input) => {
        if (cmd.includes("archive")) {
          archived.push(cmd.at(-1)!);
          await Bun.write(cmd[cmd.indexOf("-o") + 1]!, "tar");
          return "";
        }
        if (cmd[0] === "tar") {
          shaFiles.push(readFileSync(join(cmd[cmd.indexOf("-C") + 1]!, cmd.at(-1)!), "utf8"));
          return "";
        }
        return f.d.sh(cmd, cwd, input);
      },
    };
    return { f, d, calls, archived, shaFiles };
  }

  test("a build given: no slot and no step of the host's CI; the one build holds the CI's every step and PERF_ENV=offload", async () => {
    const o = fakeOffload();
    const h = offloaded([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }], o);
    const r = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v2.0.0 pass true"]);
    expect(h.calls).toEqual([]);
    expect(o.started).toHaveLength(1);
    const script = o.started[0]!.script;
    expect(script).toContain("export PERF_ENV=offload");
    expect(lines(script).map((l) => l.run.trim())).toContain("bun test");
    expect(lines(script).some((l) => l.run.includes("scripts/perf-bench.ts"))).toBe(true);
    expect(h.f.bodies.get("v2.0.0")).toContain(`[tag-ci] pass ${shaOf("v2.0.0")}`);
  });

  test("a build given gets the repository: the build's checkout has an origin (the public tree check asks for it)", async () => {
    const o = fakeOffload();
    await tagCi(offloaded([{ tag: "v1.0.0", body: "" }], o).d, "o/r", "/repo", CACHE, NO_HOST);
    expect(o.started[0]!.script).toContain("git remote add origin 'https://github.com/o/r.git'");
  });

  test("the seconds of a build off the host are not compared with the host's local.durations", async () => {
    const o = fakeOffload();
    const h = offloaded([{ tag: "v1.0.0", body: "", budget: JSON.stringify({ local: { journeys: {}, durations: { typecheck: 0, test: 0 } } }) }], o);
    const r = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => x.result)).toEqual(["pass"]);
    expect(h.f.bodies.get("v1.0.0")).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
    expect(h.f.bodies.get("v1.0.0")).not.toContain("所要時間");
  });

  test("the compared tag goes to the build as a tar of the tag before, with its commit in .sb-sha; the first tag gets origin/main's tip", async () => {
    const o = fakeOffload();
    const h = offloaded([{ tag: "v3.0.0", body: "", fail: undefined }, { tag: "v2.0.0", body: "" }], o);
    await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(h.archived).toEqual([shaOf("v2.0.0")]);
    expect(h.shaFiles).toEqual([`${shaOf("v2.0.0")}\n`]);
    expect(o.started[0]!.baseTree).toMatch(/base\.tar$/);
    const first = fakeOffload();
    const g = offloaded([{ tag: "v1.0.0", body: "" }], first);
    await tagCi(g.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(g.archived).toEqual([shaOf("origin/main")]);
    expect(first.started[0]!.baseTree).toMatch(/base\.tar$/);
  });

  test("an sb-offload that does not know --base-tree gets no tar: the build runs without the compared tag, and the tag's result is the other steps'", async () => {
    const o = fakeOffload();
    let asked = 0;
    o.offload.knows = async (flag) => (asked++, flag !== "--base-tree");
    const h = offloaded([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }], o);
    const logs: string[] = [];
    h.d.log = (l) => void logs.push(l);
    const r = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v2.0.0 pass true"]);
    expect(o.started).toHaveLength(1);
    expect(o.started[0]!.baseTree).toBeUndefined();
    expect(h.archived).toEqual([]);
    expect(asked).toBe(1);
    expect(logs.filter((l) => l.includes("--base-tree を知らない"))).toHaveLength(1);
    const known = fakeOffload();
    known.offload.knows = async () => true;
    await tagCi(offloaded([{ tag: "v1.0.0", body: "" }], known).d, "o/r", "/repo", CACHE, NO_HOST);
    expect(known.started[0]!.baseTree).toMatch(/base\.tar$/);
  });

  test("the ci image's source: the tag's own checkout for this clone, the named tree (Switchboard's) for another repository's tags", async () => {
    const own = fakeOffload();
    await tagCi(offloaded([{ tag: "v1.0.0", body: "" }], own).d, "o/r", "/repo", CACHE, NO_HOST);
    expect(own.started[0]!.imageRoot).toBeUndefined();
    const other = fakeOffload();
    await tagCi({ ...offloaded([{ tag: "v1.0.0", body: "" }], other).d, imageRoot: "/switchboard" }, "o/other", "/other", CACHE, NO_HOST);
    expect(other.started[0]!.imageRoot).toBe("/switchboard");
    // a build left by a run that is gone starts nothing, so it names no image either: only its result is read
  });

  test("a build whose setup failed is not the tag's fail: no mark, the walk stops, exit 2", async () => {
    const o = fakeOffload();
    o.offload.collect = async () => ({ code: 1, output: "sb-setup: bun install が失敗\nsb-offload: exit 1" });
    const h = offloaded([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }], o);
    const r = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r).toEqual([]);
    expect(tagCiExit(r)).toBe(2);
    expect(h.f.edits).toEqual([]);
    expect(h.f.worktrees).toEqual(["v2.0.0"]);
    // the build's record is removed: the next run starts a build, it does not read this log again
    expect(existsSync(tagPendingDirOf(CACHE)) ? readdirSync(tagPendingDirOf(CACHE)) : []).toEqual([]);
  });

  test("a build that sb-offload could not start is not the tag's fail: no mark, no request's material, the walk stops and nothing is judged (exit 2)", async () => {
    const o = fakeOffload();
    o.offload.start = async () => {
      throw new OffloadStartError(1, "sha256sum: /w/container/Dockerfile: No such file or directory\n");
    };
    const h = offloaded([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }], o);
    const logs: string[] = [];
    h.d.log = (l) => void logs.push(l);
    let newest = 0;
    h.d.onNewest = async () => void newest++;
    const r = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r).toEqual([]);
    expect(tagCiExit(r)).toBe(2);
    // no `gh release edit`: the Release keeps no [tag-ci] line, and the older tag is not run in its place
    expect(h.f.edits).toEqual([]);
    expect(h.f.worktrees).toEqual(["v2.0.0"]);
    expect(newest).toBe(0);
    expect(logs.join("\n")).toContain("v2.0.0: 外のビルドを始められなかった（exit 1）\nsha256sum: /w/container/Dockerfile: No such file or directory\nv2.0.0: 判定しない（印は書かない）");
    expect(existsSync(tagPendingDirOf(CACHE)) ? readdirSync(tagPendingDirOf(CACHE)) : []).toEqual([]);
    // an sb-offload from before --image-root, asked to run another repository's tag, starts nothing either
    const old = fakeOffload();
    old.offload.knows = async (flag) => flag !== "--image-root";
    const g = offloaded([{ tag: "v1.0.0", body: "" }], old);
    expect(await tagCi({ ...g.d, imageRoot: "/switchboard" }, "o/other", "/other", CACHE, NO_HOST)).toEqual([]);
    expect(old.started).toEqual([]);
    expect(g.f.edits).toEqual([]);
  });

  test("the steps Switchboard keeps for the workspace run for a tag whose checkout has no ops.config.json", async () => {
    const dir = mkdtempSync(join(CACHE, "ws-"));
    writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ ci: { steps: [{ run: "make check" }] } }));
    const o = fakeOffload();
    const h = offloaded([{ tag: "v1.0.0", body: "" }], o);
    const asked: string[] = [];
    const r = await tagCi({ ...h.d, workspace: (root) => (asked.push(root), { name: "lib", file: join(dir, "ops.config.json") }) }, "o/other", "/other", CACHE, NO_HOST);
    expect(asked).toEqual(["/other"]);
    expect(lines(o.started[0]!.script).map((l) => l.run)).toEqual(["make check"]);
    expect(r.map((x) => x.result)).toEqual(["pass"]);
  });

  test("baseTreeTar: the tar of the commit, then .sb-sha added from a folder it removes", async () => {
    const dir = mkdtempSync(join(CACHE, "tar-"));
    const out = join(dir, "base.tar");
    const cmds: string[][] = [];
    const sh: TagCiDeps["sh"] = async (cmd) => {
      cmds.push(cmd);
      return cmd.includes("rev-parse") ? `${"b".repeat(40)}\n` : "";
    };
    expect(await baseTreeTar("v1.0.0", "/repo", out, sh)).toBe(out);
    expect(cmds.map((c) => c.slice(0, 4).join(" "))).toEqual(["git -C /repo rev-parse", "git -C /repo archive", "tar -rf " + out + " -C"]);
    expect(cmds[1]!.at(-1)).toBe("b".repeat(40));
    expect(existsSync(cmds[2]![4]!)).toBe(false);
  });

  describe("perf's warning and a fail are the same as on the host (the rules of the perf warning)", () => {
    const grew = "grew: bundle.js +1.10% (1000 → 1011 B) ≥ 1%: merging is the user's call (docs/design/perf.md)";
    const raised = "raised: launch.ms = 900 (main 800)";
    const run = async (output: string) => {
      const h = offloaded([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }], fakeOffload({ at: CHECK, output }));
      return { r: await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST), body: h.f.bodies.get("v2.0.0")! };
    };

    test("over, raised and grew alone: a pass, the lines are the warning", async () => {
      for (const ls of [["over: launch.ms = 900 > 800"], [raised], [grew], [raised, grew]]) {
        const { r, body } = await run(`ceilings: offload\n${ls.join("\n")}\n`);
        expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v2.0.0 pass"]);
        expect(body).toContain(`\n${WARNING}\n${ls.map((l) => `    ${l}`).join("\n")}`);
        expect(body).not.toContain("が落ちた:");
      }
    });

    test("a perf step with no verdict is a pass with a note; a failed bun test is a fail that names it, the perf line staying as the warning", async () => {
      const { r, body } = await run("bench failed\n");
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(body).toContain(`${WARNING}\n    perf の判定ができなかった`);
      const over = { at: CHECK, output: "ceilings: offload\nover: launch.ms = 900 > 800\n" };
      const o = fakeOffload(over);
      const collect = o.offload.collect;
      o.offload.collect = async (b) => {
        const c = await collect(b);
        return { code: 1, output: `${c.output}\nsb-step: ${lines(o.started[0]!.script).length - 1} begin 3.0\n(fail) a > b\n1 fail\n\nsb-step: ${lines(o.started[0]!.script).length - 1} exit 1 4.0` };
      };
      const h = offloaded([{ tag: "v1.0.0", body: "" }], o);
      const f = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
      expect(f.map((x) => `${x.result} ${x.step}`)).toEqual(["fail bun test"]);
      expect(h.f.bodies.get("v1.0.0")).toContain(`${WARNING}\n    over: launch.ms = 900 > 800`);
    });
  });

  test("a failed perf base keeps the check's lines", async () => {
    // the base step fails as ci.ts's does without a tree, and the check still judges the ceilings and exits 1 on an improved: line
    const base = ciSteps.find((x) => x.name.startsWith("bun scripts/perf-ratchet.ts base"))!.run.trim();
    const reason = "perf-base: 比べるタグの木がビルドに渡らなかった（PERF_BASE_TREE が無い。外のビルドの buildspec が古い可能性: aws/template.yaml を配備する）";
    const improved = "improved: journeys.launch.requests = 0 < ceiling 13 − 2 × 1: lower it";
    const h = offloaded([{ tag: "v1.0.0", body: "" }], fakeOffload([{ at: base, output: reason }, { at: CHECK, output: `ceilings: offload\n${improved}\nbundle: not compared (perf-base.json is missing: the base step did not measure)\n` }]));
    const r = await tagCi(h.d, "o/r", "/repo", CACHE, NO_HOST);
    expect(r.map((x) => `${x.tag} ${x.result}`)).toEqual(["v1.0.0 pass"]);
    const body = h.f.bodies.get("v1.0.0")!;
    expect(body).toContain(`${WARNING}\n    ${improved}\n    perf の bundle・bytes を比べられなかった: 比べるタグの木がビルドに渡らなかった（PERF_BASE_TREE が無い`);
    expect(body).not.toContain("perf の判定ができなかった");
    expect(body).toContain("[tag-ci] pass");
  });

  test("the counts of a build's run are recorded for the offload environment", async () => {
    const files = { "perf-result.json": JSON.stringify({ runs: 5, journeys: { "new-task": { msMedian: 9, msP90: 9, requests: 7, layoutCount: 6, recalcStyleCount: 8, layoutShift: 0.01, bytes: 5 } } }) };
    const h = offloaded([{ tag: "v1.0.0", body: "" }], fakeOffload(undefined, files));
    const contents: string[] = [];
    const d: TagCiDeps = {
      ...h.d,
      sh: async (cmd, cwd, input) => {
        if (cmd[0] !== "gh" || cmd[1] !== "api") return h.d.sh(cmd, cwd, input);
        if (cmd.includes("PUT")) {
          contents.push(Buffer.from((JSON.parse(readFileSync(cmd[cmd.indexOf("--input") + 1]!, "utf8")) as { content: string }).content, "base64").toString("utf8"));
          return "{}";
        }
        if (cmd.some((a) => a.includes("/contents/"))) throw new Error("gh api failed: gh: Not Found (HTTP 404)");
        return "{}";
      },
    };
    await tagCi(d, "o/r", "/repo", CACHE);
    expect(contents.find((c) => c.includes("layoutCount"))!.split("\n").filter((l) => l.includes("\tjourneys.new-task.layoutCount\t"))).toEqual([expect.stringMatching(/^\S+\toffload\tv1\.0\.0\t[0-9a-f]{40}\tjourneys\.new-task\.layoutCount\t6$/)]);
  });

  test("previous tag: FILE_SIZE_BASE_REF is the tag before, in the host's steps' env and for the list a build off the host gets; the first tag gets none", async () => {
    // on the host: every step's env
    const f = fake([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }]);
    const refs = new Set<string | undefined>();
    await tagCi({ ...f.d, step: (script, cwd, env) => (refs.add(env?.FILE_SIZE_BASE_REF), f.d.step(script, cwd, env)) }, "o/r", "/repo", CACHE, NO_HOST);
    expect([...refs]).toEqual(["v1.0.0"]);
    const g = fake([{ tag: "v1.0.0", body: "" }]);
    const first = new Set<string | undefined>();
    await tagCi({ ...g.d, step: (script, cwd, env) => (first.add(env?.FILE_SIZE_BASE_REF), g.d.step(script, cwd, env)) }, "o/r", "/repo", CACHE, NO_HOST);
    expect([...first]).toEqual([undefined]);
    // off the host: the list is read from that ref of the host's clone and goes in the build's script
    const shown: string[] = [];
    const listAt = (ref: string) => JSON.stringify({ fileSize: { roots: ["apps/web/src"], extensions: [".tsx"], sourceLimit: 1000, testLimit: 2000, stillOver: { "apps/web/src/A.tsx": ref === "v1.0.0" ? 1100 : 1200 } } });
    for (const tags of [[{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }], [{ tag: "v1.0.0", body: "" }]]) {
      const o = fakeOffload();
      const h = offloaded(tags, o);
      shown.length = 0;
      await tagCi({ ...h.d, sh: async (cmd, cwd, input) => (cmd.includes("show") ? (shown.push(cmd.at(-1)!), listAt(cmd.at(-1)!.split(":")[0]!)) : h.d.sh(cmd, cwd, input)) }, "o/r", "/repo", CACHE, NO_HOST);
      if (tags.length === 2) {
        expect(shown).toEqual(["v1.0.0:ops.config.json"]);
        expect(o.started[0]!.script).toContain(`export FILE_SIZE_BASE_LIST='{"apps/web/src/A.tsx":1100}'\n`);
      } else expect(shown).toEqual(["origin/main:ops.config.json"]);
    }
  });

  describe("reuse: an earlier build of the same input key", () => {
    /** Two runs of the same tag's content with the real runCheckout / runBuild: the first starts a build whose log ends as `ending` says, the second asks again. */
    async function twice(ending: string | undefined, o: { hours?: string; ageHours?: number; code?: number; otherBase?: true; between?: true } = {}) {
      const rows: OffloadRecord[] = [];
      const run = fakeOffload();
      const base = run.offload.collect;
      const collected: string[] = [];
      run.offload.log = { append: (r) => void rows.push(r), read: (since) => rows.filter((r) => Date.parse(r.at) >= since) };
      run.offload.collect = async (b) => {
        collected.push(b);
        const out = await base(b);
        // `between`: the build was stopped before its last step began (that step's marks are not in the log)
        const last = Math.max(...[...out.output.matchAll(/^sb-step: (\d+) /gm)].map((m) => Number(m[1])));
        const body = o.between ? out.output.split("\n").filter((l) => !l.startsWith(`sb-step: ${last} `)).join("\n") : out.output;
        return { ...out, ...(o.code !== undefined ? { code: o.code } : {}), output: ending === undefined ? body : `${body}\n${ending}` };
      };
      const h = offloaded([{ tag: "v1.0.0", body: "" }], run);
      const sh = h.d.sh;
      // the key reads the work tree with git: the fake worktree is made a repository
      let moved = false;
      h.d.sh = async (cmd, cwd, input) => {
        // the second run compares with another commit
        if (moved && cmd.includes("rev-parse") && cmd.at(-1)!.endsWith("^{commit}")) return `${"f".repeat(40)}\n`;
        const out = await sh(cmd, cwd, input);
        if (cmd.includes("worktree") && cmd.includes("add")) await Bun.spawn(["git", "init", "-q", cmd[cmd.indexOf("--detach") + 1]!], { stdout: "ignore", stderr: "ignore" }).exited;
        return out;
      };
      const logs: string[] = [];
      const d: TagCiDeps = { ...h.d, log: (l) => (logs.push(l), h.d.log(l)) };
      const before = process.env.SWITCHBOARD_OFFLOAD_REUSE_HOURS;
      if (o.hours !== undefined) process.env.SWITCHBOARD_OFFLOAD_REUSE_HOURS = o.hours;
      try {
        await tagCi(d, "o/r", "/repo", mkdtempSync(join(CACHE, "reuse-")), NO_HOST);
        const first = rows.length;
        for (const r of rows) r.at = new Date(Date.parse(r.at) - (o.ageHours ?? 0) * 3_600_000).toISOString();
        h.f.bodies.set("v1.0.0", "");
        h.f.records.clear();
        moved = !!o.otherBase;
        const again = await tagCi(d, "o/r", "/repo", mkdtempSync(join(CACHE, "reuse-")), NO_HOST);
        return { run, collected, logs, again, first, body: h.f.bodies.get("v1.0.0")! };
      } finally {
        if (before === undefined) delete process.env.SWITCHBOARD_OFFLOAD_REUSE_HOURS;
        else process.env.SWITCHBOARD_OFFLOAD_REUSE_HOURS = before;
      }
    }

    test("reuse: a tag whose input key has a passed build in the window takes that build's output and starts none", async () => {
      const r = await twice("sb-offload: exit 0");
      expect(r.first).toBe(1);
      expect(r.run.started).toHaveLength(1);
      expect(r.collected).toEqual(["b1", "b1"]);
      expect(r.again.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v1.0.0 pass true"]);
      expect(r.body).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
      expect(r.logs.some((l) => l.includes("前のビルド b1") && l.includes("通った結果を使った"))).toBe(true);
    });

    test("reuse: a failed, unfinished, out-of-window or zero-width earlier build is not reused by the tag CI", async () => {
      const cases: Array<[string, Awaited<ReturnType<typeof twice>>]> = [
        ["exit 1", await twice("sb-offload: exit 1")],
        ["unfinished", await twice(undefined)],
        ["out of window", await twice("sb-offload: exit 0", { ageHours: 48 })],
        ["zero width", await twice("sb-offload: exit 0", { hours: "0" })],
        ["the collector's exit is not 0", await twice("sb-offload: exit 0", { code: 130 })],
        ["compared with another commit", await twice("sb-offload: exit 0", { otherBase: true })],
        ["stopped between steps, the exit line in the log", await twice("sb-offload: exit 0", { between: true })],
      ];
      for (const [name, r] of cases) {
        expect(r.run.started.length, name).toBe(2);
        expect(r.logs.some((l) => l.includes("通った結果を使った")), name).toBe(false);
      }
    });
  });

  test("reuseInput: the tag's commit, the compared commit and another repository's ci image, by commit and content", () => {
    const root = mkdtempSync(join(CACHE, "image-"));
    mkdirSync(join(root, "container"));
    writeFileSync(join(root, "container/Dockerfile"), "FROM a\n");
    const own = reuseInput("s", "b1", undefined);
    expect(reuseInput("s", "b1", undefined)).toBe(own);
    expect(reuseInput("t", "b1", undefined)).not.toBe(own);
    expect(reuseInput("s", "b2", undefined)).not.toBe(own);
    expect(reuseInput("s", undefined, undefined)).not.toBe(own);
    const image = reuseInput("s", "b1", root);
    expect(image).not.toBe(own);
    writeFileSync(join(root, "container/Dockerfile"), "FROM b\n");
    expect(reuseInput("s", "b1", root)).not.toBe(image);
    expect(() => reuseInput("s", "b1", join(root, "none"))).toThrow(); // one that cannot be named: the caller reuses nothing
  });

  describe("pending: a build started and its run gone", () => {
    const pendingFiles = (cache: string) => (existsSync(tagPendingDirOf(cache)) ? readdirSync(tagPendingDirOf(cache)) : []);
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5);
      expect(ok()).toBe(true);
    };

    test("pending: the run after one cut off while waiting writes the mark from the build's result, starts no build and removes the record", async () => {
      const cache = mkdtempSync(join(CACHE, "pending-"));
      const o = fakeOffload();
      const collect = o.offload.collect;
      const h = offloaded([{ tag: "v1.0.0", body: "" }], o);
      // the first run's wait never ends: the process is gone
      o.offload.collect = () => new Promise(() => undefined);
      void tagCi(h.d, "o/r", "/repo", cache, NO_HOST).catch(() => undefined);
      await until(() => pendingFiles(cache).length === 1);
      expect(JSON.parse(readFileSync(join(tagPendingDirOf(cache), pendingFiles(cache)[0]!), "utf8"))).toEqual({ repo: "o/r", tag: "v1.0.0", sha: shaOf("v1.0.0"), before: null, build: "b1", at: expect.any(Number) });
      expect(h.f.bodies.get("v1.0.0")).toBe("");
      o.offload.collect = collect;
      const r = await tagCi(h.d, "o/r", "/repo", cache, NO_HOST);
      expect(r.map((x) => `${x.tag} ${x.result} ${x.ran}`)).toEqual(["v1.0.0 pass true"]);
      expect(o.started).toHaveLength(1);
      expect(h.f.bodies.get("v1.0.0")).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
      expect(pendingFiles(cache)).toEqual([]);
    });

    test("pending: a record of another commit (the tag moved) is not used: the tag runs again with a build of its own and the record is gone after the mark", async () => {
      const cache = mkdtempSync(join(CACHE, "pending-"));
      writeTagPending(cache, { repo: "o/r", tag: "v1.0.0", sha: "0".repeat(40), before: null, build: "b7", at: Date.now() });
      const o = fakeOffload();
      const h = offloaded([{ tag: "v1.0.0", body: "" }], o);
      await tagCi(h.d, "o/r", "/repo", cache, NO_HOST);
      expect(o.started).toHaveLength(1);
      expect(h.f.bodies.get("v1.0.0")).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
      expect(pendingFiles(cache)).toEqual([]);
    });

    test("pending: a record whose build's log is gone says so on one line, is removed and the tag runs again", async () => {
      const cache = mkdtempSync(join(CACHE, "pending-"));
      writeTagPending(cache, { repo: "o/r", tag: "v1.0.0", sha: shaOf("v1.0.0"), before: null, build: "b7", at: Date.now() - 8 * 24 * 3600 * 1000 });
      const o = fakeOffload();
      const collect = o.offload.collect;
      o.offload.collect = async (b) => (b === "b7" ? { code: 1, output: "sb-offload: b7 ended SUCCEEDED without the command's exit code" } : collect(b));
      const h = offloaded([{ tag: "v1.0.0", body: "" }], o);
      const logs: string[] = [];
      await tagCi({ ...h.d, log: (l) => (logs.push(l), h.d.log(l)) }, "o/r", "/repo", cache, NO_HOST);
      expect(logs.filter((l) => l.includes("結果を書けない"))).toHaveLength(1);
      expect(o.started).toHaveLength(1);
      expect(h.f.bodies.get("v1.0.0")).toContain(`[tag-ci] pass ${shaOf("v1.0.0")}`);
      expect(pendingFiles(cache)).toEqual([]);
    });

    test("pending: a younger record whose result cannot be read stays, starts no build and writes no mark", async () => {
      const cache = mkdtempSync(join(CACHE, "pending-"));
      writeTagPending(cache, { repo: "o/r", tag: "v1.0.0", sha: shaOf("v1.0.0"), before: null, build: "b8", at: Date.now() - 24 * 3600 * 1000 });
      const o = fakeOffload();
      const collect = o.offload.collect;
      o.offload.collect = async (b) => (b === "b8" ? { code: 255, output: "" } : collect(b));
      const h = offloaded([{ tag: "v1.0.0", body: "" }], o);
      const logs: string[] = [];
      await tagCi({ ...h.d, log: (l) => (logs.push(l), h.d.log(l)) }, "o/r", "/repo", cache, NO_HOST);
      expect(logs.filter((l) => l.includes("記録を残し"))).toHaveLength(1);
      expect(o.started).toHaveLength(0);
      expect(h.f.bodies.get("v1.0.0") ?? "").not.toContain("[tag-ci]");
      expect(pendingFiles(cache)).toHaveLength(1);
    });
  });

  describe("where it runs: a build, --local, no build on the host", () => {
    const build = fakeOffload().offload;

    test("--local is read by parseArgs and keeps the arguments for resolveRepo; with it the build is not used even where there is one", () => {
      expect(parseArgs(["--local", "--repo", "o/r"])).toMatchObject({ local: true, rest: ["--repo", "o/r"] });
      expect(parseArgs([]).local).toBe(false);
      expect(offloadFor(true, () => build)).toBeUndefined();
      expect(offloadFor(false, () => build)).toBe(build);
      expect(offloadFor(false, () => undefined)).toBeUndefined();
    });

    test("without a build (--local, or none on the host): one slot, the host's steps, PERF_BASE_REF and no PERF_ENV; the counts go to the `local` ceilings", async () => {
      const f = fake([{ tag: "v2.0.0", body: "" }, { tag: "v1.0.0", body: "" }]);
      const slots: string[] = [];
      const envs: Array<Record<string, string>> = [];
      const d: TagCiDeps = {
        ...f.d,
        slot: (name, fn) => (slots.push(name), fn()),
        step: (script, cwd, env) => (envs.push(env), f.d.step(script, cwd, env)),
      };
      for (const offload of [offloadFor(true, () => build), offloadFor(false, () => undefined)]) {
        slots.length = 0;
        envs.length = 0;
        f.ran.length = 0;
        f.bodies.set("v2.0.0", "");
        f.records.clear();
        await tagCi({ ...d, ...(offload ? { offload } : {}) }, "o/r", "/repo", CACHE, NO_HOST);
        expect(slots).toEqual(["tag-ci o/r"]);
        expect(f.ran.some((x) => x.script === "bun test")).toBe(true);
        expect(envs.length).toBeGreaterThan(0);
        for (const e of envs) expect([e.PERF_BASE_REF, "PERF_ENV" in e]).toEqual(["v1.0.0", false]);
      }
    });
  });

  describe("the container's E2E", () => {
    /** The build's `exec` (the E2E scripts, each in a build of its own) with the codes it returns per command; the CI's own build is `fakeOffload`'s and passes. */
    function execOffload(codes: Record<string, number> = {}, failing?: { at: string; output: string }) {
      const base = fakeOffload(failing);
      const execs: Array<{ command: string; cwd: string; size: string }> = [];
      const offload: Offload = {
        ...base.offload,
        exec: async (command, cwd, o) => {
          execs.push({ command, cwd, size: o.size });
          const code = codes[command] ?? 0;
          return { code, output: code === 0 ? "ok" : `step 1\nFAIL: v0.3.0 did not come up\nsb-offload: exit ${code}` };
        },
      };
      return { offload, execs, base };
    }
    const walk = (tags: Parameters<typeof fake>[0], o: ReturnType<typeof execOffload>) => {
      const h = offloaded(tags, o.base);
      return { f: h.f, run: (self = true) => tagCi({ ...h.d, offload: o.offload, ...(self ? { containerE2E: true as const } : {}) }, "o/r", "/repo", CACHE, NO_HOST) };
    };

    test("both E2E exit 0: each runs in its own medium build of the tag's tree and the tag passes", async () => {
      const o = execOffload();
      const r = await walk([{ tag: "v1.0.0", body: "", container: true }], o).run();
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(o.execs.map((e) => `${e.command} ${e.size}`)).toEqual(["bash container/e2e-release.sh medium", "bash container/e2e.sh medium"]);
      expect(o.execs[0]!.cwd).toMatch(/switchboard\.tag-ci-v1\.0\.0\./);
    });

    test("the E2E start while the CI build is still running, not after it ends", async () => {
      const o = execOffload();
      let ciDone = false;
      let openAtExec: boolean | undefined;
      let seen!: () => void;
      const gate = new Promise<void>((r) => (seen = r));
      const collect = o.offload.collect;
      // the CI build ends only once an E2E has been started (or after 300 ms, so a sequential run fails the check instead of hanging)
      o.offload.collect = async (b) => {
        await Promise.race([gate, Bun.sleep(300)]);
        ciDone = true;
        return collect(b);
      };
      const exec = o.offload.exec!;
      o.offload.exec = async (command, cwd, opts) => {
        openAtExec ??= !ciDone;
        seen();
        return exec(command, cwd, opts);
      };
      const r = await walk([{ tag: "v1.0.0", body: "", container: true }], o).run();
      expect(openAtExec).toBe(true);
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(o.execs).toHaveLength(2);
    });

    test("a run that reads a build an earlier run left starts no E2E while that record cannot be read", async () => {
      const cache = mkdtempSync(join(CACHE, "pending-"));
      writeTagPending(cache, { repo: "o/r", tag: "v1.0.0", sha: shaOf("v1.0.0"), before: null, build: "b8", at: Date.now() - 24 * 3600 * 1000 });
      const o = execOffload();
      const collect = o.offload.collect;
      o.offload.collect = async (b) => (b === "b8" ? { code: 255, output: "" } : collect(b));
      const h = offloaded([{ tag: "v1.0.0", body: "", container: true }], o.base);
      await tagCi({ ...h.d, offload: o.offload, containerE2E: true }, "o/r", "/repo", cache, NO_HOST);
      expect(o.execs).toEqual([]);
      expect(o.base.started).toHaveLength(0);
      expect(h.f.bodies.get("v1.0.0") ?? "").not.toContain("[tag-ci]");
    });

    test("a CI build that could not start waits for the running E2E before the tree goes and drops their result: no mark", async () => {
      const o = execOffload({ "bash container/e2e-release.sh": 1 });
      o.offload.start = async () => {
        throw new OffloadStartError(1, "no image\n");
      };
      const exec = o.offload.exec!;
      let ended = 0;
      o.offload.exec = async (command, cwd, opts) => {
        await Bun.sleep(20);
        const r = await exec(command, cwd, opts);
        ended++;
        return r;
      };
      const h = offloaded([{ tag: "v1.0.0", body: "", container: true }], o.base);
      let endedAtRemove: number | undefined;
      const sh = h.d.sh;
      const d: TagCiDeps = { ...h.d, offload: o.offload, containerE2E: true, sh: async (cmd, cwd, input) => {
        if (cmd.includes("worktree") && cmd.includes("remove")) endedAtRemove = ended;
        return sh(cmd, cwd, input);
      } };
      const r = await tagCi(d, "o/r", "/repo", CACHE, NO_HOST);
      expect(endedAtRemove).toBe(2);
      expect(r).toEqual([]);
      expect(h.f.edits).toEqual([]);
    });

    test("container/e2e-release.sh exiting 1 fails the tag, and the Release's ## CI names it with its last lines; the other script still runs", async () => {
      const o = execOffload({ "bash container/e2e-release.sh": 1 });
      const w = walk([{ tag: "v1.0.0", body: "", container: true }], o);
      const r = await w.run();
      expect(r.map((x) => x.result)).toEqual(["fail"]);
      expect(tagCiExit(r)).toBe(1);
      expect(r[0]!.step).toBe("container/e2e-release.sh");
      expect(o.execs).toHaveLength(2);
      const body = w.f.bodies.get("v1.0.0")!;
      expect(tagResult(body, shaOf("v1.0.0"))).toBe("fail");
      expect(failedIn(body)).toEqual({ step: "container/e2e-release.sh", fails: expect.arrayContaining(["FAIL: v0.3.0 did not come up"]) });
      expect(causeIn(body)).toBe("コードの失敗");
    });

    test("no sb-offload: neither is run, one line says so, and the result is the CI steps' alone", async () => {
      const f = fake([{ tag: "v1.0.0", body: "", container: true }]);
      const r = await tagCi({ ...f.d, containerE2E: true }, "o/r", "/repo", CACHE, NO_HOST);
      expect(r.map((x) => x.result)).toEqual(["pass"]);
      expect(f.bodies.get("v1.0.0")).toContain("コンテナの E2E: 回していない（外のビルドを使えない: sb-offload が無いか、offload.json が use: false で containerE2E が無い）");
      // a build that cannot run a command alone is the same
      const o = execOffload();
      delete o.offload.exec;
      const w = walk([{ tag: "v1.0.0", body: "", container: true }], o);
      expect((await w.run()).map((x) => x.result)).toEqual(["pass"]);
      expect(w.f.bodies.get("v1.0.0")).toContain("コンテナの E2E: 回していない");
    });

    test("the CI's steps on the host, the E2E off it (containerE2E): both medium builds, and their exit codes judge the tag like any step", async () => {
      const hosted = (o: ReturnType<typeof execOffload>) => {
        const f = fake([{ tag: "v1.0.0", body: "", container: true }]);
        return { f, run: () => tagCi({ ...f.d, e2eOffload: o.offload, containerE2E: true }, "o/r", "/repo", CACHE, NO_HOST) };
      };
      const ok = execOffload();
      const pass = hosted(ok);
      expect((await pass.run()).map((x) => x.result)).toEqual(["pass"]);
      expect(ok.execs.map((e) => `${e.command} ${e.size}`)).toEqual(["bash container/e2e-release.sh medium", "bash container/e2e.sh medium"]);
      // the CI's steps did not go to the E2E's build
      expect(ok.base.started).toHaveLength(0);
      expect(pass.f.bodies.get("v1.0.0")).not.toContain("コンテナの E2E");

      const red = hosted(execOffload({ "bash container/e2e.sh": 1 }));
      expect((await red.run()).map((x) => x.result)).toEqual(["fail"]);
      expect(tagResult(red.f.bodies.get("v1.0.0")!, shaOf("v1.0.0"))).toBe("fail");

      const none = execOffload();
      none.offload.exec = async () => ({ code: 1, output: "sb-offload: no free build in 15 minutes (2 run at a time)" });
      const unjudged = hosted(none);
      expect(await unjudged.run()).toEqual([]);
      expect(tagResult(unjudged.f.bodies.get("v1.0.0") ?? "", shaOf("v1.0.0"))).toBeNull();
    });

    test("another repository's tag (--repo) runs neither script of the same path and says nothing of them", async () => {
      const o = execOffload({ "bash container/e2e-release.sh": 1, "bash container/e2e.sh": 1 });
      const w = walk([{ tag: "v1.0.0", body: "", container: true }], o);
      expect((await w.run(false)).map((x) => x.result)).toEqual(["pass"]);
      expect(o.execs).toEqual([]);
      expect(w.f.bodies.get("v1.0.0")).not.toContain("コンテナの E2E");
    });

    test("a build that ended without the command's exit line (no free build, a stopped build) judges nothing: no mark", async () => {
      const o = execOffload();
      o.offload.exec = async () => ({ code: 1, output: "sb-offload: 2 builds are running; waiting for one to end\nsb-offload: no free build in 15 minutes (2 run at a time)" });
      const w = walk([{ tag: "v1.0.0", body: "", container: true }], o);
      expect(await w.run()).toEqual([]);
      expect(tagResult(w.f.bodies.get("v1.0.0") ?? "", shaOf("v1.0.0"))).toBeNull();
      // the CI build's record stays: the next run reads that result again and runs only the E2E anew
      expect(readdirSync(tagPendingDirOf(CACHE))).toHaveLength(1);
      rmSync(tagPendingDirOf(CACHE), { recursive: true, force: true });
    });

    test("a failure already found is written even when an E2E build ended without its exit line: a failed CI step, or the other script", async () => {
      const noBuild = { code: 1, output: "sb-offload: no free build in 15 minutes (2 run at a time)" };
      const ci = execOffload({}, { at: "bun test", output: "(fail) a > b\n1 fail" });
      ci.offload.exec = async () => noBuild;
      const w = walk([{ tag: "v1.0.0", body: "", container: true }], ci);
      expect((await w.run()).map((x) => x.result)).toEqual(["fail"]);
      expect(tagResult(w.f.bodies.get("v1.0.0")!, shaOf("v1.0.0"))).toBe("fail");
      expect(w.f.bodies.get("v1.0.0")).toContain("は判定できなかった");
      const e2e = execOffload();
      e2e.offload.exec = async (command) => (command.includes("e2e-release") ? { code: 1, output: "FAIL: image build\nsb-offload: exit 1" } : noBuild);
      const v = walk([{ tag: "v1.0.0", body: "", container: true }], e2e);
      expect((await v.run()).map((x) => x.result)).toEqual(["fail"]);
      expect(failedIn(v.f.bodies.get("v1.0.0")!)).toEqual({ step: "container/e2e-release.sh", fails: ["FAIL: image build"] });
      expect(v.f.bodies.get("v1.0.0")).toContain("container/e2e.sh（sb-offload exit 1） は判定できなかった");
    });

    test("a script whose log says sb-offload: exit 0 passed, even when sb-offload ended non-zero after it", async () => {
      const o = execOffload();
      o.offload.exec = async () => ({ code: 1, output: "PASS\nsb-offload: exit 0\nsb-offload: could not read the state of p:aaaa" });
      const w = walk([{ tag: "v1.0.0", body: "", container: true }], o);
      expect((await w.run()).map((x) => x.result)).toEqual(["pass"]);
    });

    test("a FAIL: line's run ids (a Task's id, a commit's sha) are replaced, so the same failure keeps the same lines", () => {
      const a = failLines(`FAIL: timed out: task task_0123456789ab done\nFAIL: current is x, not the clone's HEAD (${"a".repeat(40)})\nsb-offload: exit 1`, 1);
      const b = failLines(`FAIL: timed out: task task_ba9876543210 done\nFAIL: current is x, not the clone's HEAD (${"b".repeat(40)})\nsb-offload: exit 1`, 1);
      expect(a).toEqual(b);
      expect(a).toEqual(["FAIL: timed out: task task_ID done", "FAIL: current is x, not the clone's HEAD (SHA)"]);
    });

    test("a failure's lines are its FAIL: lines, the same from build to build, so its request title is the same", async () => {
      const log = (stamp: string, build: string) => ["FAIL: v0.3.0 (ok) is promoted", ...Array.from({ length: 30 }, (_, i) => `switchboard-1  | ${stamp} daemon line ${i}`), "sb-offload: exit 1", `[Container] ${stamp} Phase complete: BUILD State: SUCCEEDED`, `sb-offload: sent the work tree and started p:${build} (medium)`].join("\n");
      const title = async (stamp: string, build: string) => {
        const o = execOffload();
        o.offload.exec = async (command) => ({ code: command.includes("e2e-release") ? 1 : 0, output: log(stamp, build) });
        const w = walk([{ tag: "v1.0.0", body: "", container: true }], o);
        await w.run();
        const f = failedIn(w.f.bodies.get("v1.0.0")!)!;
        expect(f.fails).toEqual(["FAIL: v0.3.0 (ok) is promoted"]);
        return failureRequest({ tag: "v1.0.0", sha: shaOf("v1.0.0"), ...f, lastPass: null, commits: [] }, "2026-12-01", NO_HOST).title;
      };
      expect(await title("2026/12/01 01:00:00", "aaaa")).toBe(await title("2026/12/01 05:00:00", "bbbb"));
    });

    test("a tag whose tree has no container/e2e-release.sh runs neither, even with a build that would fail", async () => {
      const o = execOffload({ "bash container/e2e-release.sh": 1, "bash container/e2e.sh": 1 });
      const w = walk([{ tag: "v1.0.0", body: "" }], o);
      expect((await w.run()).map((x) => x.result)).toEqual(["pass"]);
      expect(o.execs).toEqual([]);
      expect(w.f.bodies.get("v1.0.0")).toContain("このタグに container/e2e-release.sh が無い");
    });
  });
});

describe("tag-ci: heavy history exit", () => {
  // the walk runs through the real withHeavySlot (a temp home); the history's exit codes of the run
  async function historyOf(tags: Parameters<typeof fake>[0]) {
    const home = mkdtempSync(join(CACHE, "home-"));
    const o = { home, mem: () => undefined, pollMs: 10, log: () => undefined };
    const f = fake(tags);
    const d: TagCiDeps = { ...f.d, slot: (name, fn, exit) => withHeavySlot(name, fn, { ...o, exitOf: exit }) };
    await tagCi(d, "o/r", "/repo", CACHE, NO_HOST);
    return readHeavyHistory(home).filter((e) => e.name === "tag-ci o/r").map((e) => e.exitCode);
  }

  test("heavy history exit: every tag tried passed, so 0", async () => {
    expect(await historyOf([{ tag: "v1.0.0", body: "- #1 x" }])).toEqual([0]);
  });

  test("heavy history exit: a tag tried failed, so 1", async () => {
    expect(await historyOf([{ tag: "v1.0.0", body: "", fail: testFail }])).toEqual([1]);
  });

  test("heavy history exit: no tag tried (its result is already written), so null", async () => {
    expect(await historyOf([{ tag: "v1.0.0", body: `x\n[tag-ci] pass ${shaOf("v1.0.0")}` }])).toEqual([null]);
  });

  test("heavy history exit: tagCiHeavyExit reads only the entries that ran", () => {
    expect(tagCiHeavyExit([{ tag: "v1", sha: "a", result: "pass", ran: false }])).toBeNull();
    expect(tagCiHeavyExit([{ tag: "v2", sha: "b", result: "fail", ran: true }, { tag: "v1", sha: "a", result: "pass", ran: false }])).toBe(1);
    // the newest failed, an older one passed: the walk failed, whichever entry is read last
    expect(tagCiHeavyExit([{ tag: "v2", sha: "b", result: "fail", ran: true }, { tag: "v1", sha: "a", result: "pass", ran: true }])).toBe(1);
    expect(tagCiHeavyExit([{ tag: "v2", sha: "b", result: "pass", ran: true }, { tag: "v1", sha: "a", result: "fail", ran: true }])).toBe(1);
  });
});

describe("release check follow", () => {
  const sha = (n: number) => String(n).repeat(40);
  const mark = (verdict: "pass" | "fail", n: number) => `notes\n[release-check] ${verdict} ${sha(n)}\n`;
  /** The public repository: its Releases as the API lists them, and each tag's commit. */
  function pub(releases: Array<{ tag_name: string; prerelease: boolean; body: string; draft?: boolean }>, exit = 0) {
    const ran: string[][] = [];
    const lines: string[] = [];
    const asked: string[] = [];
    const d = {
      sh: (async (cmd: string[]) => {
        asked.push(cmd.join(" "));
        if (cmd.join(" ") === "gh api repos/pub/lic/releases?per_page=10") return JSON.stringify(releases);
        const commit = /^gh api repos\/pub\/lic\/commits\/v0\.(\d)\.0 -q \.sha$/.exec(cmd.join(" "));
        if (commit) return `${sha(Number(commit[1]))}\n`;
        throw new Error(`unexpected ${cmd.join(" ")}`);
      }) as TagCiDeps["sh"],
      log: (l: string) => void lines.push(l),
      run: async (argv: string[]) => {
        ran.push(argv);
        return exit;
      },
    };
    return { d, ran, lines, asked };
  }
  const latest = { tag_name: "v0.4.0", prerelease: false, body: mark("pass", 4) };

  test("a prerelease newer than Latest with no mark is checked once", async () => {
    // newest first as the API gives them; v0.3.0 is a prerelease older than Latest and is left alone
    const p = pub([{ tag_name: "v0.6.0", prerelease: true, body: "notes" }, { tag_name: "v0.5.0", prerelease: true, body: "notes" }, latest, { tag_name: "v0.3.0", prerelease: true, body: "" }]);
    expect(await releaseCheckFollow(p.d, "pub/lic")).toBe("checked");
    expect(p.ran).toEqual([[process.execPath, "scripts/release-check.ts", "v0.6.0", "--record"]]);
    expect(p.lines).toEqual(["公開前の確認: v0.6.0 は pass"]);
    // a fail is a judged check too: the mark is the check's to write
    const failed = pub([{ tag_name: "v0.5.0", prerelease: true, body: "notes" }, latest], 1);
    expect([await releaseCheckFollow(failed.d, "pub/lic"), failed.lines]).toEqual(["checked", ["公開前の確認: v0.5.0 は fail"]]);
    // no public repository, and nothing newer than Latest: nothing runs
    expect(await releaseCheckFollow(p.d, null)).toBe("none");
    const none = pub([latest, { tag_name: "v0.3.0", prerelease: true, body: "" }]);
    expect([await releaseCheckFollow(none.d, "pub/lic"), none.ran]).toEqual(["none", []]);
  });

  test("a prerelease with a mark is not checked again", async () => {
    // v0.6.0 failed its check, v0.5.0 has none yet: the one without a mark is taken; a draft is never taken
    const p = pub([{ tag_name: "v0.7.0", prerelease: true, body: "", draft: true }, { tag_name: "v0.6.0", prerelease: true, body: mark("fail", 6) }, { tag_name: "v0.5.0", prerelease: true, body: "notes" }, latest]);
    expect(await releaseCheckFollow(p.d, "pub/lic")).toBe("checked");
    expect(p.ran.map((a) => a[2])).toEqual(["v0.5.0"]);
    const marked = pub([{ tag_name: "v0.6.0", prerelease: true, body: mark("fail", 6) }, { tag_name: "v0.5.0", prerelease: true, body: mark("pass", 5) }, latest]);
    expect([await releaseCheckFollow(marked.d, "pub/lic"), marked.ran, marked.lines]).toEqual(["none", [], []]);
    // a mark of another commit (the tag was moved) is not this Release's result
    const moved = pub([{ tag_name: "v0.6.0", prerelease: true, body: mark("pass", 9) }, latest]);
    expect([await releaseCheckFollow(moved.d, "pub/lic"), moved.ran.map((a) => a[2])]).toEqual(["checked", ["v0.6.0"]]);
  });

  test("a --sha run and a --repo run never call it", () => {
    expect(shouldFollowReleaseCheck([], undefined)).toBe(true);
    expect(shouldFollowReleaseCheck(["--local"], undefined)).toBe(true);
    expect(shouldFollowReleaseCheck(["--sha", "a".repeat(40)], "a".repeat(40))).toBe(false);
    expect(shouldFollowReleaseCheck(["--repo", "o/n"], undefined)).toBe(false);
    expect(shouldFollowReleaseCheck(["--repo", "o/n", "--sha", "a".repeat(40)], "a".repeat(40))).toBe(false);
  });

  test("a check that could not judge leaves the prerelease unmarked, says why and ends the run with 2", async () => {
    const p = pub([{ tag_name: "v0.5.0", prerelease: true, body: "notes" }, latest], 2);
    expect(await releaseCheckFollow(p.d, "pub/lic")).toBe("undecided");
    expect(p.lines).toEqual(["公開前の確認: 判定できなかった（v0.5.0）"]);
    // nothing but the two reads and the check itself: the follow writes no mark of its own
    expect(p.asked).toEqual(["gh api repos/pub/lic/releases?per_page=10", "gh api repos/pub/lic/commits/v0.5.0 -q .sha"]);
    expect([exitWithCheck(0, "undecided"), exitWithCheck(1, "undecided"), exitWithCheck(2, "undecided")]).toEqual([2, 1, 2]);
    // a check that judged but could not record its result (release-check's own exit code for it) is not passed over as a fail
    const unrecorded = pub([{ tag_name: "v0.5.0", prerelease: true, body: "notes" }, latest], RECORD_FAILED_EXIT);
    expect([await releaseCheckFollow(unrecorded.d, "pub/lic"), unrecorded.lines]).toEqual(["undecided", [`公開前の確認: 結果を記録できなかった（v0.5.0、exit ${RECORD_FAILED_EXIT}）`]]);
    expect([exitWithCheck(0, "checked"), exitWithCheck(1, "checked"), exitWithCheck(0, "none")]).toEqual([0, 1, 0]);
  });
});
