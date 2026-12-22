// test-reads: ops-kit/src/fixtures/outline/with-screen/ ops-kit/outline/prompts/
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KitRun } from "./deps-check-io.ts";
import { fileDups } from "./outline-dups-file.ts";
import { judgeDups, pairKey } from "./outline-dups-run.ts";
import type { UnitRun } from "./outline-facts.ts";
import { runOutlineBuild } from "./outline-run.ts";
import { OutlineCount } from "./outline.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (name: string): string => {
  const d = mkdtempSync(join(tmpdir(), `outline-dups-run.${name}.`));
  made.push(d);
  return d;
};

function git(cwd: string, ...args: string[]): void {
  const p = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString()}`);
}

/** Four files, each with one line that writes: two outputs' files and two settings' files, per side. */
const source = (n: number): string => `await Bun.write("out-${n}.txt", value); // LIMIT_${n}\n`;
const NAMES = ["a.ts", "b.ts", "c.ts", "d.ts"];
const SKELETON = {
  scopes: NAMES.map((file) => ({
    id: file[0]!,
    title: file,
    kind: "outside",
    files: [file],
    entries: [{ kind: "script", name: file, where: file }],
    units: [
      { file, ask: "writes", covers: [file] },
      { file, ask: "settings", covers: [file] },
    ],
  })),
};

function makeRepo(): string {
  const dir = tmp("repo");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ outline: { skeleton: ["cat", "skeleton.json"] } }));
  writeFileSync(join(dir, "skeleton.json"), JSON.stringify(SKELETON));
  NAMES.forEach((f, i) => writeFileSync(join(dir, f), source(i)));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const evidence = ["a.ts:1"];
const OUTPUT = { verdict: "shared", sources: [], differences: [], example: null, evidence };
const SETTING = { verdict: "layered", combine: "one-place", uses: [], howCombined: "one reader", surprise: null, evidence };

/** Two groups of outputs and two of settings, over `{a, b}` and `{c, d}`; the topics are worded anew on every grouping. */
function fakeRun(judged: string[], answer: (topic: string) => string | undefined = () => undefined, extra: object[] = []): UnitRun {
  let groupings = 0;
  return async (prompt) => {
    // the naming of a scope's rows (assembly): one output per row
    if (prompt.includes("「アウトプット」にまとめて名前を付ける")) {
      const rows = JSON.parse(prompt.match(/\n\[\n[\s\S]*?\n\]/)![0]) as { id: string }[];
      return JSON.stringify({ outputs: rows.map((r) => ({ name: r.id, what: "writes", rows: [r.id] })) });
    }
    if (prompt.includes("\n# 一覧\n")) {
      groupings++;
      judged.push("group");
      const list = JSON.parse(prompt.slice(prompt.indexOf("\n# 一覧\n") + "\n# 一覧\n".length)) as { outputs: { id: string }[]; settings: { key: string }[] };
      const ids = (scope: string) => list.outputs.filter((o) => o.id.startsWith(`${scope}:`)).map((o) => o.id);
      const keys = (scope: string) => list.settings.filter((s) => s.key.startsWith(`${scope}:`)).map((s) => s.key);
      return JSON.stringify({
        outputGroups: [
          { topic: `out ab ${groupings}`, relation: "same-fact", ids: [...ids("a"), ...ids("b")] },
          { topic: `out cd ${groupings}`, relation: "same-fact", ids: [...ids("c"), ...ids("d")] },
          ...extra,
        ],
        settingGroups: [
          { topic: `set ab ${groupings}`, keys: [...keys("a"), ...keys("b")] },
          { topic: `set cd ${groupings}`, keys: [...keys("c"), ...keys("d")] },
        ],
      });
    }
    const topic = prompt.match(/(?:同じ事実|同じこと)「(.+?)」/)?.[1];
    if (topic) {
      const name = topic.replace(/ \d+$/, "");
      judged.push(name);
      return answer(name) ?? JSON.stringify(name.startsWith("out") ? OUTPUT : SETTING);
    }
    const file = prompt.match(/(?:入口のファイル|部品のファイル): (\S+)/)![1]!;
    const n = NAMES.indexOf(file);
    const quote = source(n).trim();
    return prompt.includes("プロセスの外に残す")
      ? JSON.stringify({ writes: [{ sink: "file", target: `out ${n}`, line: 1, quote, what: "writes the value" }] })
      : JSON.stringify({ items: [{ key: `LIMIT_${n}`, label: "limit", what: "the limit", line: 1, quote }] });
  };
}

async function build(repo: string, state: string, run: UnitRun, flags: string[] = ["--dups"]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runOutlineBuild(
    ["--repo", repo, "--ref", "HEAD", "--out", join(state, "page.html"), "--state", state, "--passes", "1", ...flags],
    { out: (s) => out.push(s), err: (s) => err.push(s) },
    run,
  );
  return { code, last: out.at(-1), err: err.join("\n") };
}

type Latest = { at: string; results: { topic: string; members: string[]; verdict: { evidence: string[]; verdict: string } }[]; failed: { key: string; reason: string }[] };
const latestOf = (state: string): Latest => JSON.parse(readFileSync(join(state, "dups", "latest.json"), "utf8"));
const kept = (state: string): number => readdirSync(join(state, "dups", "cache")).length;

test("changed scopes: a second build judges only the groups that have a member in the changed file, whatever their topics say", async () => {
  const repo = makeRepo();
  const state = tmp("state");
  const first: string[] = [];
  expect((await build(repo, state, fakeRun(first))).code).toBe(0);
  expect(first.sort()).toEqual(["group", "out ab", "out cd", "set ab", "set cd"]);

  // nothing changed: nothing is judged, and the kept grouping is used
  const same: string[] = [];
  expect((await build(repo, state, fakeRun(same))).last).toContain("duplicates judged 4, failed 0");
  expect(same).toEqual([]);

  writeFileSync(join(repo, "a.ts"), `${source(0)}// changed\n`);
  git(repo, "commit", "-q", "-a", "-m", "change");
  const second: string[] = [];
  expect((await build(repo, state, fakeRun(second))).code).toBe(0);
  expect(second.sort()).toEqual(["out ab", "set ab"]);
  expect(latestOf(state).results.length).toBe(4);
});

test("changed scopes: the key follows the ids, the files and the instructions, not the order of the members", () => {
  const key = pairKey({ ids: ["a:x", "b:y"] }, { "a.ts": "1", "b.ts": "2" }, "v1");
  expect(pairKey({ ids: ["b:y", "a:x"] }, { "b.ts": "2", "a.ts": "1" }, "v1")).toBe(key);
  expect(pairKey({ ids: ["a:x", "b:z"] }, { "a.ts": "1", "b.ts": "2" }, "v1")).not.toBe(key);
  expect(pairKey({ ids: ["a:x", "b:y"] }, { "a.ts": "1", "b.ts": "3" }, "v1")).not.toBe(key);
  expect(pairKey({ ids: ["a:x", "b:y"] }, { "a.ts": "1", "b.ts": "2" }, "v2")).not.toBe(key);
});

test("broken: an answer that does not read is counted, not kept and asked again, and the page is written all the same", async () => {
  const repo = makeRepo();
  const state = tmp("state");
  const first: string[] = [];
  const r = await build(repo, state, fakeRun(first, (topic) => (topic === "out ab" ? '{"verdict": "shared", "evidence": [' : undefined)));
  expect(r.code).toBe(0);
  expect(r.last).toContain("duplicates judged 3, failed 1");
  expect(existsSync(join(state, "page.html"))).toBe(true);
  expect(latestOf(state).failed.length).toBe(1);
  expect(latestOf(state).failed[0]!.reason).toStartWith("out ab");
  expect(kept(state)).toBe(3);

  const second: string[] = [];
  expect((await build(repo, state, fakeRun(second))).last).toContain("duplicates judged 4, failed 0");
  expect(second).toEqual(["out ab"]); // the grouping was kept, the failed judgement was not
});

test("broken: an id that is not in the list, and a grouping that does not read, are counted and the grouping is asked again", async () => {
  const repo = makeRepo();
  const state = tmp("state");
  const unknown = [{ topic: "ghost", relation: "same-fact", ids: ["a:nothing", "b:nothing"] }];
  const r = await build(repo, state, fakeRun([], () => undefined, unknown));
  expect(r.code).toBe(0);
  expect(r.last).toContain("duplicates judged 4, failed 1");
  expect(latestOf(state).failed[0]!.reason).toContain("a:nothing");
  expect(existsSync(join(state, "dups", "groups.json"))).toBe(false);

  const facts = fakeRun([]);
  const broken = await build(repo, state, async (p) => (p.includes("\n# 一覧\n") ? "no JSON" : facts(p)));
  expect(broken.code).toBe(0);
  expect(broken.last).toContain("duplicates judged 0, failed 1");
  expect(latestOf(state).failed[0]!.key).toBe("group");
  expect(existsSync(join(state, "dups", "groups.json"))).toBe(false);
});

test("broken: without --dups nothing is grouped or written", async () => {
  const repo = makeRepo();
  const state = tmp("state");
  const judged: string[] = [];
  const r = await build(repo, state, fakeRun(judged), []);
  expect(r.code).toBe(0);
  expect(r.last).not.toContain("duplicates");
  expect(judged).toEqual([]);
  expect(existsSync(join(state, "dups"))).toBe(false);
});

test("pairs: the groups of the fixture counts are written with a judgement and path:line evidence, in the shape file-dups reads", async () => {
  const fixtures = join(import.meta.dir, "fixtures/outline/with-screen/counts");
  const counts = readdirSync(fixtures).map((f) => OutlineCount.parse(JSON.parse(readFileSync(join(fixtures, f), "utf8"))));
  const state = tmp("state");
  const asked: string[] = [];
  const run: UnitRun = async (prompt) => {
    if (prompt.includes("\n# 一覧\n")) {
      return JSON.stringify({
        outputGroups: [
          { topic: "items", relation: "same-fact", ids: ["web:Inbox (web/inbox.ts)", "web:Items feed"] },
          { topic: "list and one", relation: "list-detail", ids: ["web:Inbox (web/inbox.ts)", "web:Settings page (web/settings.ts)"] },
          { topic: "report and copy", relation: "record-copy", ids: ["jobs:Nightly report (jobs/nightly.sh)", "web:Items feed"] },
        ],
        settingGroups: [],
      });
    }
    asked.push(prompt);
    return JSON.stringify({ ...OUTPUT, verdict: "different-processing", differences: [{ kind: "logic", text: "one drops the old ones", intended: null }], evidence: ["web/inbox.ts:21"] });
  };
  expect(await judgeDups({ counts, checkout: tmp("checkout"), stateDir: state, run, parallel: 2, ref: "v1.0.0", sha: "abc1234", at: "2026-01-02T00:00:00Z" })).toEqual({ judged: 3, failed: 0 });
  // only the group of one fact from several places is asked about
  expect(asked.length).toBe(1);
  expect(asked[0]).toContain("web/api.ts:listItems");
  expect(latestOf(state).results.map((r) => [r.verdict.verdict, r.verdict.evidence])).toEqual([
    ["different-processing", ["web/inbox.ts:21"]],
    ["same-source-different-view", ["web/inbox.ts:21", "web/settings.ts:9"]],
    ["record-copy", ["jobs/nightly.sh:5", "server/items.ts:40"]],
  ]);

  const filed: string[] = [];
  const kit: KitRun = async (argv) => {
    if (argv[0] === "request") {
      filed.push(readFileSync(argv[2]!, "utf8"));
      return { code: 0, out: ">> 要望を作成: #1" };
    }
    return { code: 0, out: JSON.stringify({ items: [] }) };
  };
  expect(await fileDups({ stateDir: state, kit, now: new Date(2026, 0, 2), out: () => {}, err: () => {} })).toBe(0);
  expect(filed[0]).toContain("- 出る所: web:Inbox (web/inbox.ts)・web:Items feed");
});

test("pairs: two settings with one key in two files of a scope are two members, and one key in one file is one", async () => {
  const setting = (what: string, where: string) => ({ name: what, key: "model", what, where });
  const counts = [OutlineCount.parse({ scope: "app", settings: [setting("of a schedule", "schedule.ts:1"), setting("of a task", "task.ts:1"), setting("of a task, again", "task.ts:9")] })];
  const state = tmp("state");
  let keys: string[] = [];
  const run: UnitRun = async (prompt) => {
    if (!prompt.includes("\n# 一覧\n")) return JSON.stringify(SETTING);
    const list = JSON.parse(prompt.slice(prompt.indexOf("\n# 一覧\n") + "\n# 一覧\n".length)) as { settings: { key: string }[] };
    keys = list.settings.map((s) => s.key);
    return JSON.stringify({ outputGroups: [], settingGroups: [{ topic: "model", keys }] });
  };
  expect(await judgeDups({ counts, checkout: tmp("checkout"), stateDir: state, run, parallel: 1, ref: "v1.0.0", sha: "abc1234", at: "2026-01-02T00:00:00Z" })).toEqual({ judged: 1, failed: 0 });
  expect(keys).toEqual(["app:model (schedule.ts)", "app:model (task.ts)"]);
  expect(latestOf(state).results[0]!.members).toEqual(keys);
});

test("pairs: a group closed as not planned is not filed again when a member's output is written in one more file", async () => {
  const section = { place: "画面", name: "Status", what: "w", part: "view.tsx", where: "view.tsx:1" };
  const output = (files: string[]) => ({ place: "マシンのファイル", name: "Status", what: "w", members: files.map((file) => ({ file, line: 1, target: "t", when: "", what: "w" })) });
  const checkout = tmp("checkout");
  const state = tmp("state");
  const filed: string[] = [];
  const kit: KitRun = async (argv) => {
    if (argv[0] === "request") {
      filed.push(readFileSync(argv[2]!, "utf8"));
      return { code: 0, out: ">> 要望を作成: #1" };
    }
    if (argv[1] === "view") return { code: 0, out: JSON.stringify({ issue: { state: "CLOSED", stateReason: "NOT_PLANNED", body: filed[0] } }) };
    return { code: 0, out: JSON.stringify({ items: filed.length && argv.includes("closed") ? [{ number: 1, title: "二重の検査: 2026-01-02" }] : [] }) };
  };
  const run: UnitRun = async (prompt) => {
    if (!prompt.includes("\n# 一覧\n")) return JSON.stringify({ ...OUTPUT, verdict: "different-processing", differences: [{ kind: "logic", text: "d", intended: null }] });
    const list = JSON.parse(prompt.slice(prompt.indexOf("\n# 一覧\n") + "\n# 一覧\n".length)) as { outputs: { id: string }[] };
    return JSON.stringify({ outputGroups: [{ topic: "status", relation: "same-fact", ids: list.outputs.map((o) => o.id) }], settingGroups: [] });
  };
  const last: string[] = [];
  for (const files of [["a.ts"], ["a.ts", "a2.ts"]]) {
    const counts = [OutlineCount.parse({ scope: "app", outputs: [section, output(files)] })];
    expect(await judgeDups({ counts, checkout, stateDir: state, run, parallel: 1, ref: "v1.0.0", sha: "abc1234", at: "2026-01-02T00:00:00Z" })).toEqual({ judged: 1, failed: 0 });
    expect(await fileDups({ stateDir: state, kit, now: new Date(2026, 0, 2), out: (s) => last.push(s), err: () => {} })).toBe(0);
  }
  expect(last).toEqual(["要望: 起票した #1", "要望: 上げる組なし（既出 1 組）"]);
  expect(filed[0]).toContain("- 出る所: app:Status・app:Status (view.tsx)\n");
});

test("pairs: groups of the same names from different files are judged, kept and filed apart", async () => {
  const setting = (key: string, file: string) => ({ name: key, key, what: "w", where: `${file}:1` });
  const both = (key: string) => [setting(key, "a.ts"), setting(key, "b.ts")];
  const counts = [OutlineCount.parse({ scope: "app", settings: both("model") }), OutlineCount.parse({ scope: "run", settings: both("model") })];
  const state = tmp("state");
  let judged = 0;
  const run: UnitRun = async (prompt) => {
    if (prompt.includes("\n# 一覧\n")) {
      const settingGroups = [["a.ts", "b.ts"], ["b.ts", "a.ts"]].map(([x, y]) => ({ topic: `${x} first`, keys: [`app:model (${x})`, `run:model (${y})`] }));
      return JSON.stringify({ outputGroups: [], settingGroups });
    }
    judged++;
    return JSON.stringify({ ...SETTING, verdict: "independent-overlap", combine: "separate" });
  };
  expect(await judgeDups({ counts, checkout: tmp("checkout"), stateDir: state, run, parallel: 1, ref: "v1.0.0", sha: "abc1234", at: "2026-01-02T00:00:00Z" })).toEqual({ judged: 2, failed: 0 });
  expect(judged).toBe(2);
  let body = "";
  const kit: KitRun = async (argv) => {
    if (argv[0] === "request") body = readFileSync(argv[2]!, "utf8");
    return { code: 0, out: argv[0] === "request" ? ">> 要望を作成: #1" : JSON.stringify({ items: [] }) };
  };
  expect(await fileDups({ stateDir: state, kit, now: new Date(2026, 0, 2), out: () => {}, err: () => {} })).toBe(0);
  expect(body.split("\n").filter((l) => l.startsWith("- 出る所:"))).toEqual(["- 出る所: app:model (a.ts)・run:model (b.ts)", "- 出る所: app:model (b.ts)・run:model (a.ts)"]);
});
