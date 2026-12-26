// test-reads: ops-kit/src/fixtures/outline/repo-other/
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** The answers a fake runner gives for each unit, by file; `fail` makes a unit's call throw. Every unit it is asked is recorded in `asked`. */
type Answers = { writes?: Record<string, unknown[]>; sections?: Record<string, unknown[]>; settings?: Record<string, unknown[]> };
function fakeRun(asked: string[], answers: Answers = {}, fail?: string): UnitRun {
  return async (prompt) => {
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
        expect(cap.out.at(-1)).toMatch(/^units 3; groups \d+$/);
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
});
