// test-reads: ops-kit/src/fixtures/outline/repo-other/
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOutlineCompare } from "./outline-compare.ts";
import { appendRunnerUsage, buildOutline, type BuildOptions, runnerCommand, runOutlineBuild, runPrompt } from "./outline-run.ts";
import type { UnitRun } from "./outline-facts.ts";

const FIXTURE = join(import.meta.dir, "fixtures/outline/repo-other");

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

/** A git repository with the given files, committed. */
function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "outline-run.repo."));
  git(dir, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function commitFiles(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change");
}

const GROUP_HEADING = "「アウトプット」にまとめて名前を付ける";
const LINKS_HEADING = "作る者（makers）と関わる設定（settings）を挙げる";

/** The answers a fake runner gives for each unit, by file; `fail` makes a unit's call throw. Every unit it is asked is recorded in `asked`. */
type Answers = { writes?: Record<string, unknown[]>; sections?: Record<string, unknown[]>; settings?: Record<string, unknown[]> };
function fakeRun(asked: string[], answers: Answers = {}, fail?: string): UnitRun {
  return async (prompt) => {
    if (prompt.includes(LINKS_HEADING)) {
      // every output gets the first setting of the list (the ids are in the table)
      const settings = [...prompt.matchAll(/"id": "(s\d+)"/g)].map((m) => m[1]!);
      const outputs = [...prompt.matchAll(/"id": "(o\d+)"/g)].map((m) => m[1]!);
      return JSON.stringify({ outputs: outputs.map((id) => ({ id, makers: ["person"], settings: settings.slice(0, 1), unsure: null })) });
    }
    if (prompt.includes(GROUP_HEADING)) {
      // one output per sink: the rows are the JSON array after the table heading
      const rows = JSON.parse(prompt.match(/\n\[\n[\s\S]*?\n\]/)![0]) as { id: string }[];
      const bySink = new Map<string, string[]>();
      for (const r of rows) bySink.set(r.id.split("#")[1]!, [...(bySink.get(r.id.split("#")[1]!) ?? []), r.id]);
      return JSON.stringify({ outputs: [...bySink].map(([sink, ids]) => ({ name: `${sink} の出力`, what: `${sink} に残るもの`, rows: ids })) });
    }
    const kind = prompt.includes("プロセスの外に残す") ? "writes" : prompt.includes("描く節を全部挙げる") ? "sections" : "settings";
    const file = (prompt.match(/(?:入口のファイル|部品のファイル): (\S+)/) ?? [])[1]!;
    asked.push(`${kind} ${file}`);
    if (fail === file) throw new Error("the runner stopped");
    const list = (answers[kind] ?? {})[file] ?? [];
    const key = kind === "writes" ? "writes" : kind === "sections" ? "items" : "items";
    return JSON.stringify({ file, role: "テスト用の部品", [key]: kind === "writes" ? list : list, none: list.length ? null : "テスト用に無し" });
  };
}

const WEB = [`// the inbox screen`, `export const title = "受信箱の一覧";`, `export const note = "新しい項目はありません";`, ""].join("\n");
const CLI = [`// the report command`, `await Bun.write("report.html", html);`, `await runGit(["tag", "-a", "v1"]);`, ""].join("\n");
const SETTINGS = [`export const limit = Number(process.env.LIMIT_MS ?? 5000);`, ""].join("\n");
const SKELETON = JSON.stringify({
  title: "Test: overview",
  scopes: [
    {
      id: "web",
      title: "Screen",
      kind: "screen",
      files: ["web.tsx"],
      entries: [{ kind: "screen-route", name: "/inbox", where: "web.tsx" }],
      units: [{ file: "web.tsx", ask: "sections", covers: ["/inbox"] }],
    },
    {
      id: "cli",
      title: "Command",
      kind: "outside",
      files: ["cli.ts"],
      entries: [{ kind: "script", name: "report", where: "cli.ts" }],
      units: [{ file: "cli.ts", ask: "writes", covers: ["report"] }],
    },
    {
      id: "set",
      title: "Settings",
      kind: "settings",
      files: ["settings.ts"],
      entries: [{ kind: "key", name: "LIMIT_MS", where: "settings.ts" }],
      units: [{ file: "settings.ts", ask: "settings", covers: ["LIMIT_MS"] }],
    },
  ],
});
const CONFIG = JSON.stringify({ outline: { skeleton: ["cat", "skeleton.json"] } });
const FILES = { "ops.config.json": CONFIG, "skeleton.json": SKELETON, "web.tsx": WEB, "cli.ts": CLI, "settings.ts": SETTINGS };
const ANSWERS: Answers = {
  sections: {
    "web.tsx": [
      { kind: "section", title: "受信箱", line: 2, quote: 'export const title = "受信箱の一覧";', shownWhen: "always", what: "届いた項目の一覧", data: ["web.tsx:title"], actions: ["開く"], unsure: null },
      { kind: "notice", title: "新しい項目はありません", line: 3, quote: 'export const note = "新しい項目はありません";', shownWhen: "項目が無いとき", what: "空のときの案内" },
    ],
  },
  writes: {
    "cli.ts": [
      { sink: "file", target: "報告の HTML", line: 2, quote: 'await Bun.write("report.html", html);', via: null, when: "常に", what: "報告の HTML が残る" },
      { sink: "git", target: "タグ", line: 3, quote: 'await runGit(["tag", "-a", "v1"]);', via: null, when: "リリースのとき", what: "タグが付く" },
    ],
  },
  settings: {
    "settings.ts": [{ key: "LIMIT_MS", label: "時間の上限", what: "待つ上限のミリ秒", line: 1, quote: "export const limit = Number(process.env.LIMIT_MS ?? 5000);" }],
  },
};

function opts(repo: string, state: string, out: string, run: UnitRun, extra: Partial<BuildOptions> = {}): BuildOptions {
  return { repo, ref: "HEAD", runner: "claude", parallel: 2, stateDir: state, out, attach: false, run, ...extra };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

describe("outline build", () => {
  test("no --ref takes the newest v* tag of the local repository without gh, and --result names the version of the written page", () => {
    const repo = makeRepo({ "ops.config.json": CONFIG, "skeleton.json": JSON.stringify({ scopes: [] }) });
    const dir = mkdtempSync(join(tmpdir(), "outline-run.ref."));
    // a gh that fails, and leaves a mark when it is called
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch "${dir}/gh-called"\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` };
    expect(Bun.which("gh", { PATH: env.PATH })).toBe(join(bin, "gh"));
    const build = (name: string, ...args: string[]) => {
      const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "outline", "build", "--repo", repo, "--state", join(dir, `state-${name}`), "--out", join(dir, `${name}.html`), "--result", join(dir, `${name}.json`), ...args], { env, stdout: "pipe", stderr: "pipe" });
      return { code: p.exitCode, err: p.stderr.toString() };
    };
    const result = (name: string) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
    try {
      expect(git(repo, "remote")).toBe("");
      const none = build("none");
      expect(none.code).toBe(1);
      expect(none.err).toContain("--ref");
      expect(existsSync(join(dir, "none.html"))).toBe(false);
      expect(existsSync(join(dir, "none.json"))).toBe(false);
      // v1.0.0 comes first by name, v1.2.0 last: only the version order gives v1.10.0
      for (const t of ["v1.0.0", "v1.10.0", "v1.2.0"]) git(repo, "tag", t);
      expect(build("latest").code).toBe(0);
      expect(result("latest")).toEqual({ name: "v1.10.0" });
      expect(existsSync(join(dir, "latest.html"))).toBe(true);
      expect(build("head", "--ref", "HEAD").code).toBe(0);
      expect(result("head")).toEqual({ name: git(repo, "rev-parse", "HEAD").slice(0, 12) });
      // the scope's entry is covered by no unit: no page, so no result
      commitFiles(repo, { "skeleton.json": JSON.stringify({ scopes: [{ id: "s", title: "S", kind: "settings", files: ["x.ts"], entries: [{ kind: "key", name: "X", where: "x.ts" }], units: [] }] }) });
      expect(build("short", "--ref", "HEAD").code).toBe(1);
      expect(existsSync(join(dir, "short.html"))).toBe(false);
      expect(existsSync(join(dir, "short.json"))).toBe(false);
      expect(existsSync(join(dir, "gh-called"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("one command: outline build writes the five chapters in one call, with each section, its lines, its writes, and its settings", async () => {
    const repo = makeRepo(FILES);
    const state = mkdtempSync(join(tmpdir(), "outline-run.state."));
    const out = join(state, "page.html");
    const cap = io();
    try {
      const asked: string[] = [];
      const code = await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", out, "--state", state], cap.io, fakeRun(asked, ANSWERS));
      expect(code).toBe(0);
      expect([...new Set(asked)].sort()).toEqual(["sections web.tsx", "settings settings.ts", "writes cli.ts"]);
      const html = readFileSync(out, "utf8");
      for (const h of ["1. 構成", "2. 受け取り場所ごとの数", "3. アウトプットの一覧", "4. 設定", "5. 生成の記録"]) expect(html).toContain(`<h2>${h}</h2>`);
      expect(html).toContain("受信箱");
      expect(html).toContain("<code>web.tsx:2</code>");
      expect(html).toContain("根拠の行");
      expect(html).toContain("書く入口（1 行）");
      expect(html).toContain("報告の HTML：報告の HTML が残る");
      expect(html).toContain("新しい項目はありません");
      expect(html).toContain("時間の上限");
      expect(html).toContain("<code>LIMIT_MS</code>");
      expect(html).toContain("単位: 3");
      expect(cap.out.join("\n")).toContain("wrote");
      expect(cap.err.join("\n")).toContain("[");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("missing: an entry that no unit of its scope covers gives exit 1 and no page; a failed unit gives exit 1 and no page", async () => {
    const short = SKELETON.replace('"covers":["report"]', '"covers":[]');
    const repo = makeRepo({ ...FILES, "skeleton.json": short });
    const state = mkdtempSync(join(tmpdir(), "outline-run.state."));
    const out = join(state, "page.html");
    const cap = io();
    try {
      expect(await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", out, "--state", state], cap.io, fakeRun([], ANSWERS))).toBe(1);
      expect(existsSync(out)).toBe(false);
      expect(cap.err.join("\n")).toContain("missing cli: script report (cli.ts) is covered by no unit of its scope that has a result");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }

    const repo2 = makeRepo(FILES);
    const state2 = mkdtempSync(join(tmpdir(), "outline-run.state."));
    const out2 = join(state2, "page.html");
    const cap2 = io();
    try {
      expect(await runOutlineBuild(["--repo", repo2, "--ref", "HEAD", "--out", out2, "--state", state2], cap2.io, fakeRun([], ANSWERS, "cli.ts"))).toBe(1);
      expect(existsSync(out2)).toBe(false);
      expect(cap2.err.join("\n")).toContain("failed cli.ts (writes)");
    } finally {
      rmSync(repo2, { recursive: true, force: true });
      rmSync(state2, { recursive: true, force: true });
    }
  });

  test("every build is made from nothing: two builds of the same version in one folder ask the same calls (every unit, grouping and duplicate); the default state is outline-state next to --out only; a non-empty --state is exit 2", async () => {
    const repo = makeRepo(FILES);
    const state = mkdtempSync(join(tmpdir(), "outline-run.state."));
    const dirs = [mkdtempSync(join(tmpdir(), "outline-run.build.")), mkdtempSync(join(tmpdir(), "outline-run.build."))];
    const busy = mkdtempSync(join(tmpdir(), "outline-run.busy."));
    try {
      // the same folder twice (`buildOutline` takes the folder as given: the command's emptiness check is the next part)
      const runs: { asked: string[]; prompts: number; dupCalls: string[]; dupsJudged: number | undefined }[] = [];
      for (let i = 0; i < 2; i++) {
        const asked: string[] = [];
        const inner = fakeRun(asked, ANSWERS);
        const dupCalls: string[] = [];
        let prompts = 0;
        const r = await buildOutline(
          opts(repo, state, join(state, "page.html"), async (p) => {
            prompts++;
            // the duplicates: a grouping of two outputs, then the judgement of that group (its topic is in the prompt)
            if (p.includes("\n# 一覧\n")) {
              dupCalls.push("group");
              const list = JSON.parse(p.slice(p.indexOf("\n# 一覧\n") + "\n# 一覧\n".length)) as { outputs: { id: string }[] };
              return JSON.stringify({ outputGroups: [{ topic: "同じ一覧", relation: "same-fact", ids: list.outputs.slice(0, 2).map((o) => o.id) }], settingGroups: [] });
            }
            if (p.includes("同じ事実「")) {
              dupCalls.push("judge");
              return JSON.stringify({ verdict: "shared", sources: [], differences: [], example: null, evidence: ["web.tsx:2"] });
            }
            return inner(p);
          }, { dups: true }),
        );
        expect(r.ok).toBe(true);
        runs.push({ asked, prompts, dupCalls, dupsJudged: r.ok ? r.dups?.judged : undefined });
      }
      expect(runs[1]!.prompts).toBe(runs[0]!.prompts);
      expect(runs[0]!.prompts).toBeGreaterThan(3);
      expect(runs[1]!.asked.sort()).toEqual(runs[0]!.asked.sort());
      expect(runs[0]!.asked).toContain("writes cli.ts");
      // the duplicates are grouped and judged again on the second build too
      expect(runs[0]!.dupCalls).toEqual(["group", "judge"]);
      expect(runs[1]!.dupCalls).toEqual(["group", "judge"]);
      expect(runs[0]!.dupsJudged).toBe(1);
      expect(runs[1]!.dupsJudged).toBe(1);

      // the command: the default state is the folder next to --out, and each build starts from an empty one
      for (const dir of dirs) {
        const cap = io();
        const code = await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", join(dir, "page.html"), "--dups"], cap.io, fakeRun([], ANSWERS));
        expect(code).toBe(0);
        expect(readdirSync(dir).sort()).toEqual(["outline-state", "page.html"]);
        expect(cap.out.at(-1)).toBe("units new 3, resumed 0");
      }

      writeFileSync(join(busy, "old.json"), "{}");
      const cap = io();
      const out = join(busy, "page.html");
      expect(await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", out, "--state", busy], cap.io, fakeRun([], ANSWERS))).toBe(2);
      expect(cap.err.join("\n")).toContain("前の回の答えが残っています");
      expect(existsSync(out)).toBe(false);
      expect(await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", join(busy, "x.html"), "--fresh"], io().io, fakeRun([], ANSWERS))).toBe(2);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      for (const d of [...dirs, busy, state]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("other repo: a repository of another shape (no screen) gives the same five chapters through the same instructions", async () => {
    const repo = makeRepo({
      "ops.config.json": readFileSync(join(FIXTURE, "ops.config.json"), "utf8"),
      "outline-skeleton.json": readFileSync(join(FIXTURE, "outline-skeleton.json"), "utf8"),
      "jobs.sh": readFileSync(join(FIXTURE, "jobs.sh"), "utf8"),
    });
    const state = mkdtempSync(join(tmpdir(), "outline-run.state."));
    const out = join(state, "page.html");
    try {
      const asked: string[] = [];
      const answers: Answers = {
        writes: {
          "jobs.sh": [
            { sink: "file", target: "夜の報告", line: 5, quote: 'echo "day" > "$REPORT_DIR/nightly.txt"', via: null, when: "nightly を指定したとき", what: "夜の報告が残る" },
            { sink: "file", target: "週の写し", line: 8, quote: 'tar czf "$REPORT_DIR/weekly.tgz"', via: null, when: "weekly を指定したとき", what: "週の写しが残る" },
          ],
        },
        settings: { "ops.config.json": [{ key: "outline.skeleton", label: "骨組みの命令", what: "骨組みを出す命令", line: 2, quote: '"skeleton": ["cat", "outline-skeleton.json"]' }] },
      };
      const r = await buildOutline(opts(repo, state, out, fakeRun(asked, answers)));
      expect(r.ok).toBe(true);
      expect([...new Set(asked)].sort()).toEqual(["settings ops.config.json", "writes jobs.sh"]);
      const html = readFileSync(out, "utf8");
      for (const h of ["1. 構成", "2. 受け取り場所ごとの数", "3. アウトプットの一覧", "4. 設定", "5. 生成の記録"]) expect(html).toContain(`<h2>${h}</h2>`);
      expect(html).toContain("構成図なし");
      expect(html).toContain("Batch jobs");
      expect(html).toContain("file の出力");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("read-only: codex runs in its read-only sandbox, claude only reads (Read, Grep, Glob); the model is passed when given", () => {
    const codex = runnerCommand("codex", "/checkout", "/tmp/out.json").argv;
    const at = codex.indexOf("-s");
    expect(codex[at + 1]).toBe("read-only");
    expect(codex).not.toContain("workspace-write");
    expect(codex).not.toContain("--sandbox");
    expect(codex).not.toContain("-m");
    const withCodexModel = runnerCommand("codex", "/checkout", "/tmp/out.json", "gpt-x").argv;
    expect(withCodexModel[withCodexModel.indexOf("-m") + 1]).toBe("gpt-x");

    const claude = runnerCommand("claude", "/checkout", "/tmp/out.json").argv;
    const tools = claude.indexOf("--tools");
    expect(claude[tools + 1]).toBe("Read,Grep,Glob");
    expect(claude[claude.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(claude).not.toContain("--allowedTools");
    expect(claude).not.toContain("Bash");
    expect(claude).not.toContain("Edit");
    expect(claude).not.toContain("Write");
    const withModel = runnerCommand("claude", "/checkout", "/tmp/out.json", "sonnet-x").argv;
    expect(withModel[withModel.indexOf("--model") + 1]).toBe("sonnet-x");

    // each call is a conversation of one turn, so claude is told to write its cache with the 5-minute lifetime
    expect(runnerCommand("claude", "/checkout", "/tmp/out.json").env.FORCE_PROMPT_CACHING_5M).toBe("1");
    expect(runnerCommand("codex", "/checkout", "/tmp/out.json").env).not.toHaveProperty("FORCE_PROMPT_CACHING_5M");
  });

  test("usage: codex's --json and claude's JSON output are asked for; each call's usage lines go to the usage file, its result's to the answer", async () => {
    expect(runnerCommand("codex", "/checkout", "/tmp/out.json").argv).toContain("--json");
    const claudeArgv = runnerCommand("claude", "/checkout", "/tmp/out.json").argv;
    expect(claudeArgv[claudeArgv.indexOf("--output-format") + 1]).toBe("json");

    const dir = mkdtempSync(join(tmpdir(), "outline-run.usage."));
    const usage = join(dir, "claude.jsonl");
    const result = { type: "result", subtype: "success", result: "the answer", modelUsage: { "claude-opus-5": { inputTokens: 7, outputTokens: 2 } } };
    // claude: the JSON object's `result` line is the usage; other lines (and a non-JSON stdout) add nothing
    appendRunnerUsage("claude", JSON.stringify(result) + "\n", usage);
    appendRunnerUsage("claude", "not json", usage);
    expect(readFileSync(usage, "utf8")).toBe(JSON.stringify(result) + "\n");
    // codex: the turn lines, each with the model the call was given; events of other kinds add nothing
    const codexUsage = join(dir, "codex.jsonl");
    const turn = { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } };
    appendRunnerUsage("codex", [JSON.stringify({ type: "thread.started" }), JSON.stringify(turn), "junk", JSON.stringify(turn)].join("\n"), codexUsage, "gpt-5-nano");
    expect(readFileSync(codexUsage, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ ...turn, model: "gpt-5-nano" }, { ...turn, model: "gpt-5-nano" }]);
    appendRunnerUsage("codex", JSON.stringify(turn), codexUsage);
    expect(JSON.parse(readFileSync(codexUsage, "utf8").trim().split("\n").at(-1)!)).toEqual(turn);
    // codex's turn carries the session of its call: the thread the call started (`thread.started`), named with the model
    const threaded = join(dir, "threaded.jsonl");
    appendRunnerUsage("codex", [JSON.stringify({ type: "thread.started", thread_id: "th-7" }), JSON.stringify(turn)].join("\n"), threaded, "gpt-5-nano");
    expect(readFileSync(threaded, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ ...turn, model: "gpt-5-nano", session: "th-7" }]);

    // a call that exits non-zero still keeps the usage it printed (before the exit code is read); no answer is made from it
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${JSON.stringify(result)}'\nexit 1\n`);
    chmodSync(join(bin, "claude"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const failedUsage = join(dir, "failed.jsonl");
      await expect(runPrompt("claude", "prompt", dir, join(dir, "answer.out"), undefined, failedUsage)).rejects.toThrow("終了コード 1");
      expect(readFileSync(failedUsage, "utf8")).toBe(JSON.stringify(result) + "\n");
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("usage: outline build --usage reaches the runner's calls (no injected run): each call that ran leaves its usage line", async () => {
    const repo = makeRepo(FILES);
    const state = mkdtempSync(join(tmpdir(), "outline-run.state."));
    const usage = join(state, "claude.jsonl");
    const result = { type: "result", subtype: "success", result: "not an answer", modelUsage: { "claude-opus-5": { inputTokens: 3, outputTokens: 1 } } };
    const bin = join(state, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${JSON.stringify(result)}'\n`);
    chmodSync(join(bin, "claude"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", join(state, "page.html"), "--state", join(state, "s"), "--runner", "claude", "--usage", usage], io().io);
      const lines = readFileSync(usage, "utf8").trim().split("\n");
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(JSON.parse(l)).toEqual(result);
    } finally {
      process.env.PATH = savedPath;
      rmSync(repo, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });
  test("resume: a stopped run's answers are copied and its units are not asked again; a resumed run that stops again resumes the same way, and the source is not changed", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.resume."));
    try {
      // the first run stops at the screen's unit; the writes and settings units are answered and kept
      const s1 = join(base, "s1");
      const asked1: string[] = [];
      expect((await buildOutline(opts(repo, s1, join(base, "p1.html"), fakeRun(asked1, ANSWERS, "web.tsx")))).ok).toBe(false);
      expect(asked1).toContain("sections web.tsx");
      const kept = readdirSync(s1).sort();
      const runJson = readFileSync(join(s1, "run.json"), "utf8");

      // resumed from s1, the screen's unit is asked again and fails again: only that unit was asked
      const s2 = join(base, "s2");
      const asked2: string[] = [];
      expect((await buildOutline(opts(repo, s2, join(base, "p2.html"), fakeRun(asked2, ANSWERS, "web.tsx"), { resumeFrom: s1 }))).ok).toBe(false);
      expect(asked2).toEqual(["sections web.tsx"]);
      // the answers of s1 were copied into s2, and s1 is unchanged
      expect(readdirSync(s2).sort()).toEqual(expect.arrayContaining(kept));
      expect(readdirSync(s1).sort()).toEqual(kept);
      expect(readFileSync(join(s1, "run.json"), "utf8")).toBe(runJson);

      // the command resumes from s2 without --ref: the run.json's ref is used, the page is written, and the counts say what ran
      const cap = io();
      const dir = join(base, "c");
      const asked3: string[] = [];
      expect(await runOutlineBuild(["--repo", repo, "--out", join(dir, "page.html"), "--resume", s2], cap.io, fakeRun(asked3, ANSWERS))).toBe(0);
      expect(cap.err.join("\n")).toContain("resumed cli.ts writes");
      expect(cap.err.join("\n")).toContain("new web.tsx sections");
      expect(readdirSync(dir).sort()).toEqual(["outline-state", "page.html"]);
      expect(cap.out.at(-1)).toBe("units new 1, resumed 2");
      // the screen's unit is asked once per pass (two passes), and nothing else is asked
      expect(asked3).toEqual(["sections web.tsx", "sections web.tsx"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("resume refuses a run whose sha differs, or that has no run.json: exit 2 and nothing is asked", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.refuse."));
    try {
      const s1 = join(base, "s1");
      expect((await buildOutline(opts(repo, s1, join(base, "p1.html"), fakeRun([], ANSWERS, "web.tsx")))).ok).toBe(false);

      // another version: the repository has a new commit, so the sha differs
      commitFiles(repo, { "web.tsx": `${WEB}// changed\n` });
      const asked: string[] = [];
      const cap = io();
      expect(await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", join(base, "p2.html"), "--resume", s1], cap.io, fakeRun(asked, ANSWERS))).toBe(2);
      expect(cap.err.join("\n")).toContain("版（sha）が今の回と違う");
      expect(asked).toEqual([]);
      expect(existsSync(join(base, "p2.html"))).toBe(false);

      // a folder with no run.json is not a run to continue
      const s5 = join(base, "s5");
      mkdirSync(s5);
      const cap5 = io();
      expect(await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", join(base, "p5.html"), "--resume", s5], cap5.io, fakeRun(asked, ANSWERS))).toBe(2);
      expect(cap5.err.join("\n")).toContain("run.json");
      expect(asked).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("resume continues a run whose fixed instructions differ (an older run.json with prompts): no answer is asked again, and the new run.json has only ref and sha", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.oldprompts."));
    try {
      const s1 = join(base, "s1");
      expect((await buildOutline(opts(repo, s1, join(base, "p1.html"), fakeRun([], ANSWERS)))).ok).toBe(true);
      // the stopped run as an older build wrote it: its run.json has the prompts (the instructions of that build)
      const sha = git(repo, "rev-parse", "HEAD");
      writeFileSync(join(s1, "run.json"), JSON.stringify({ ref: "HEAD", sha, prompts: { group: "0".repeat(12), links: "0".repeat(12) } }));

      const s2 = join(base, "s2");
      const asked: string[] = [];
      const r = await buildOutline(opts(repo, s2, join(base, "p2.html"), fakeRun(asked, ANSWERS), { resumeFrom: s1 }));
      expect(r.ok).toBe(true);
      expect(r.ok && r.resumed).toBe(3);
      expect(asked).toEqual([]);
      expect(JSON.parse(readFileSync(join(s2, "run.json"), "utf8"))).toEqual({ ref: "HEAD", sha });
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("resume asks again only the units whose instructions changed, and the answer of the other instructions is removed from the state", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.changed."));
    try {
      const s1 = join(base, "s1");
      expect((await buildOutline(opts(repo, s1, join(base, "p1.html"), fakeRun([], ANSWERS)))).ok).toBe(true);
      // the writes unit's answer of the stopped run is one of other instructions: its file has another key (the unit's key is
      // its instructions' version and its file's text, so the answer that the current instructions give is not there)
      const units = join(s1, "units");
      const writes = readdirSync(units).filter((f) => (JSON.parse(readFileSync(join(units, f), "utf8")) as { ask: string }).ask === "writes");
      expect(writes).toHaveLength(1);
      renameSync(join(units, writes[0]!), join(units, writes[0]!.replace(/\.[0-9a-f]{16}\.json$/, ".0000000000000000.json")));

      const s2 = join(base, "s2");
      const asked: string[] = [];
      const r = await buildOutline(opts(repo, s2, join(base, "p2.html"), fakeRun(asked, ANSWERS), { resumeFrom: s1 }));
      expect(r.ok).toBe(true);
      expect(r.ok && r.resumed).toBe(2);
      // only the writes unit is asked again (once per pass); the sections and settings answers are taken from the state
      expect(asked).toEqual(["writes cli.ts", "writes cli.ts"]);
      // one answer per unit in the new state: the one of the other instructions is not left there (outline compare reads them all)
      expect(readdirSync(join(s2, "units"))).toHaveLength(3);
      expect(readdirSync(join(s1, "units"))).toHaveLength(3);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.each([
    ["claude", [{ type: "result", is_error: true, result: "Claude AI usage limit reached.\nYour limit resets at 5pm" }], "Claude AI usage limit reached. Your limit resets at 5pm"],
    ["codex", [{ type: "thread.started", thread_id: "t" }, { type: "turn.failed", error: { message: "You've hit your usage limit.\nTry again at 5pm" } }], "You've hit your usage limit. Try again at 5pm"],
  ] as const)("a %s call that exits non-zero names its reason in the error (one line)", async (runner, events, reason) => {
    const dir = mkdtempSync(join(tmpdir(), "outline-run.limit."));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, runner), `#!/bin/sh\ncat >/dev/null\ncat <<'EOF'\n${events.map((e) => JSON.stringify(e)).join("\n")}\nEOF\nexit 1\n`);
    chmodSync(join(bin, runner), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const message = await runPrompt(runner, "prompt", dir, join(dir, "answer.out")).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(message).toContain(`終了コード 1 で終わった: ${reason}`);
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("outline build: the makers and the settings", () => {
  test("links: a build gives each output its makers and the names of its settings, one call per scope", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.links."));
    const state = join(base, "state");
    const out = join(base, "page.html");
    try {
      const asked: string[] = [];
      const r = await buildOutline(opts(repo, state, out, fakeRun(asked, ANSWERS)));
      expect(r.ok).toBe(true);
      const html = readFileSync(out, "utf8");
      expect(html).toContain("作る者: 人の操作");
      expect(html).toContain("関わる設定: 時間の上限");
      expect(Object.keys(JSON.parse(readFileSync(join(state, "run.json"), "utf8"))).sort()).toEqual(["ref", "sha"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("links: a runner error of the links call stops the build (it is not written as a page with no makers)", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.links."));
    const out = join(base, "page.html");
    try {
      const asked: string[] = [];
      const inner = fakeRun(asked, ANSWERS);
      const run: UnitRun = (p) => (p.includes(LINKS_HEADING) ? Promise.reject(new Error("usage limit reached")) : inner(p));
      await expect(buildOutline(opts(repo, join(base, "state"), out, run))).rejects.toThrow("usage limit reached");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("outline build --unit: only the named units", () => {
  /** A fake runner that keeps every prompt it was given (grouping and links calls too). */
  function recording(asked: string[], prompts: string[], fail?: string): UnitRun {
    const inner = fakeRun(asked, ANSWERS, fail);
    return (p) => {
      prompts.push(p);
      return inner(p);
    };
  }

  test("only the named units are asked; no grouping or links call, no page and no result; outline compare reads the state", async () => {
    const repo = makeRepo(FILES);
    const base = mkdtempSync(join(tmpdir(), "outline-run.unit."));
    try {
      const asked: string[] = [];
      const prompts: string[] = [];
      const cap = io();
      const state = join(base, "state");
      const args = ["--repo", repo, "--ref", "HEAD", "--out", join(base, "page.html"), "--state", state, "--result", join(base, "result.json"), "--unit", "web.tsx", "--unit", "cli.ts"];
      expect(await runOutlineBuild(args, cap.io, recording(asked, prompts))).toBe(0);
      expect([...new Set(asked)].sort()).toEqual(["sections web.tsx", "writes cli.ts"]);
      expect(prompts.length).toBe(asked.length);
      expect(cap.out).toEqual(["outline: units only 2; no page written", "units new 2, resumed 0"]);
      expect(readdirSync(base).sort()).toEqual(["state"]);
      expect(existsSync(join(state, "page.json"))).toBe(false);
      expect(JSON.parse(readFileSync(join(state, "run.json"), "utf8")).units).toEqual(["web.tsx", "cli.ts"]);
      const compared = io();
      expect(runOutlineCompare([state, state], compared.io)).toBe(0);
      expect(compared.out.join("\n")).toContain("write\ta=2\tb=2");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a run of some units refuses --attach and --dups, and a name the skeleton does not have: exit 2 and nothing is asked", async () => {
    const repo = makeRepo(FILES);
    git(repo, "tag", "v1.0.0");
    const base = mkdtempSync(join(tmpdir(), "outline-run.unit."));
    try {
      for (const [i, [extra, named]] of (
        [
          [["--unit", "web.tsx", "--attach"], "--attach"],
          [["--unit", "web.tsx", "--dups"], "--dups"],
          [["--unit", "web.tsx", "--unit", "nowhere.ts"], "nowhere.ts"],
          [["--unit", "web.tsx", "--resume", join(base, "none")], "--resume"],
        ] as const
      ).entries()) {
        const asked: string[] = [];
        const cap = io();
        const args = ["--repo", repo, "--ref", "v1.0.0", "--out", join(base, `p${i}.html`), "--state", join(base, `s${i}`), ...extra];
        expect(await runOutlineBuild(args, cap.io, fakeRun(asked, ANSWERS))).toBe(2);
        expect(cap.err.join("\n")).toContain(named);
        expect(asked).toEqual([]);
        expect(existsSync(join(base, `p${i}.html`))).toBe(false);
        // the same state folder can be given again after the mistake is corrected
        expect(existsSync(join(base, `s${i}`)) ? readdirSync(join(base, `s${i}`)) : []).toEqual([]);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a resumed run of some units asks only the ones left and writes no page; it keeps no page.json of the stopped run and refuses --attach", async () => {
    const repo = makeRepo(FILES);
    git(repo, "tag", "v1.0.0");
    const base = mkdtempSync(join(tmpdir(), "outline-run.unit."));
    try {
      const s1 = join(base, "s1");
      const first = io();
      const args = ["--repo", repo, "--ref", "v1.0.0", "--out", join(base, "p1.html"), "--state", s1, "--unit", "web.tsx", "--unit", "cli.ts"];
      expect(await runOutlineBuild(args, first.io, fakeRun([], ANSWERS, "web.tsx"))).toBe(1);
      expect(first.err.join("\n")).toContain("failed web.tsx (sections)");
      writeFileSync(join(s1, "page.json"), "{}");

      for (const flag of ["--attach", "--dups"]) {
        const asked: string[] = [];
        expect(await runOutlineBuild(["--repo", repo, "--out", join(base, "p2.html"), "--state", join(base, `s${flag}`), "--resume", s1, flag], io().io, fakeRun(asked, ANSWERS))).toBe(2);
        expect(asked).toEqual([]);
      }

      const asked: string[] = [];
      const cap = io();
      const s3 = join(base, "s3");
      expect(await runOutlineBuild(["--repo", repo, "--out", join(base, "p3.html"), "--state", s3, "--resume", s1], cap.io, fakeRun(asked, ANSWERS))).toBe(0);
      expect(asked).toEqual(["sections web.tsx", "sections web.tsx"]);
      expect(cap.out).toEqual(["outline: units only 2; no page written", "units new 1, resumed 1"]);
      expect(existsSync(join(base, "p3.html"))).toBe(false);
      expect(existsSync(join(s3, "page.json"))).toBe(false);
      expect(JSON.parse(readFileSync(join(s3, "run.json"), "utf8")).units).toEqual(["web.tsx", "cli.ts"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("outline render --state: the page of a finished run again", () => {
  const redraw = (env: Record<string, string | undefined>, ...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "outline", "render", ...args], { env, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  test("the same bytes as the build's page, with no runner call; a state with no page.json, or one that cannot be read, is exit 2", async () => {
    const repo = makeRepo({
      ...FILES,
      "ops.config.json": JSON.stringify({ outline: { skeleton: ["cat", "skeleton.json"], architecture: "diagram.html" } }),
      "diagram.html": "<svg><title>the diagram</title></svg>",
    });
    const base = mkdtempSync(join(tmpdir(), "outline-run.redraw."));
    // a runner that leaves a mark when it is called
    const bin = join(base, "bin");
    mkdirSync(bin);
    for (const name of ["claude", "codex"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\ntouch "${base}/runner-called"\nexit 1\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    try {
      const state = join(base, "state");
      const out = join(base, "page.html");
      let calls = 0;
      // an empty label is an answer the build takes, so the redraw takes it too
      const unnamed = { "settings.ts": [{ ...(ANSWERS.settings!["settings.ts"]![0] as object), label: "" }] };
      const inner = fakeRun([], { ...ANSWERS, settings: unnamed });
      const r = await buildOutline(
        opts(repo, state, out, (p) => {
          calls++;
          return inner(p);
        }),
      );
      expect(r.ok).toBe(true);
      const built = readFileSync(out);
      for (const part of ["the diagram", "作る者: 人の操作", "file の出力", "まとめを聞いた範囲: Command", "割れて確かめた数"]) expect(built.toString()).toContain(part);
      const after = calls;
      // the repository moves on: the redraw draws the version of the run
      commitFiles(repo, { "skeleton.json": SKELETON.replace("Test: overview", "Changed") });

      const again = redraw(env, "--state", state, "--out", join(base, "again.html"), "--repo", repo);
      expect(again.err).toBe("");
      expect(again.code).toBe(0);
      expect(Buffer.compare(readFileSync(join(base, "again.html")), built)).toBe(0);
      expect(calls).toBe(after);
      expect(existsSync(join(base, "runner-called"))).toBe(false);

      for (const text of [undefined, "{", "{}"]) {
        rmSync(join(state, "page.json"), { force: true });
        if (text !== undefined) writeFileSync(join(state, "page.json"), text);
        const refused = redraw(env, "--state", state, "--out", join(base, "no.html"), "--repo", repo);
        expect(refused.code).toBe(2);
        expect(refused.err).toContain(join(state, "page.json"));
        expect(existsSync(join(base, "no.html"))).toBe(false);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);
});
