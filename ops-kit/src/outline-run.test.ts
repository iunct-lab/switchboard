// test-reads: ops-kit/src/fixtures/outline/repo-other/ ops-kit/outline/prompts/
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appendRunnerUsage, runnerCommand, runOutlineBuild, runPrompt, webOf } from "./outline-run.ts";
import type { Ask } from "./outline.ts";

const FIXTURE = join(import.meta.dir, "fixtures/outline/repo-other");

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(name: string): string {
  const d = mkdtempSync(join(tmpdir(), `outline-run.${name}.`));
  made.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function commit(dir: string, subject: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", subject);
}

const DETAILS = {
  title: "Sample: overview",
  screens: [{ file: "ui/list.tsx", doc: "The list.", heads: [{ line: 1, text: "待っているもの", by: [{ name: "waitingOf", file: "core/wait.ts", line: 1 }], own: ["shown = rows.filter(isOpen)"] }, { line: 1, text: "閉じる" }, { line: 1, text: "誰も挙げない文言" }] }],
  timers: [{ file: "core/wait.ts", line: 1, name: "setInterval(read)" }],
  settings: [{ key: "wait.limit", file: "core/wait.ts", line: 1, doc: "How long." }, { key: "wait.unused", file: "core/wait.ts", line: 1 }],
};
const CONFIG = { outline: { leaveOut: [{ name: "documents", pattern: "\\.md$" }, { name: "settings", pattern: "\\.json$" }], details: ["cat", "details.json"] } };

/** v1.0.0 has a list; v1.1.0 comes after it; then a chat is built in two places, with a document of its own, a fix, and a source nobody's reading finds. */
function makeRepo(details: unknown = DETAILS): string {
  const dir = tmp("repo");
  git(dir, "init", "-q", "-b", "main");
  commit(dir, "feat: the list", { "ops.config.json": JSON.stringify(CONFIG), "details.json": JSON.stringify(details), "ui/list.tsx": "// the list\n", "core/wait.ts": "/** What waits. */\n" });
  git(dir, "tag", "v1.0.0");
  commit(dir, "feat: sort the list", { "ui/list.tsx": "// the list, sorted\n" });
  git(dir, "tag", "v1.1.0");
  commit(dir, "feat(core): keep a chat", { "core/chat.zig": "// a chat, in a form nothing here reads\n" });
  commit(dir, "feat(ui): show the chat <beside> the list", { "ui/list.tsx": "// the list and the chat\n" });
  commit(dir, "Write to a chat by voice", { "core/voice.zig": "x\n" });
  commit(dir, "feat(docs): how to use the chat", { "chat.md": "# chat\n" });
  commit(dir, "fix: the order of the list", { "ui/list.tsx": "// the list and the chat, in order\n" });
  commit(dir, "docs: a word", { "chat.md": "# Chat\n" });
  return dir;
}

/** The numbers and the ids of a prompt's list, by what their lines say. */
const listed = (prompt: string, heading: string) => {
  const at = prompt.indexOf(`\n# ${heading}`);
  const end = prompt.indexOf("\n# ", at + 1);
  return new Map(prompt.slice(at, end < 0 ? undefined : end).split("\n").flatMap((l) => { const m = /^([CHSO]?\d+) (.*)$/.exec(l); return m ? [[m[2]!, m[1]!] as const] : []; }));
};
const idOf = (list: Map<string, string>, word: string): string => [...list].find(([l]) => l.includes(word))![1];

type Fake = { place?: (json: any, n: number) => unknown; summary?: (json: any) => unknown };
/** A runner that answers by the prompt; `asked` keeps the prompts. */
function fakeAsk(asked: string[], fake: Fake = {}): Ask {
  let placed = 0;
  return async (prompt) => {
    asked.push(prompt);
    if (prompt.includes("\n# 全ファイル\n")) {
      const n = (name: string) => Number(idOf(listed(prompt, "全ファイル"), name));
      const json = {
        outputs: [
          { name: "一覧", what: "待っているものが分かる。", auto: "auto", where: ["画面"], files: [n("list.tsx")] },
          { name: "会話", what: "話した中身が残る。", auto: "manual", where: ["マシンのファイル"], files: [`${Math.min(n("chat.zig"), n("voice.zig"))}`, n("chat.zig"), n("voice.zig")] },
        ],
        base: [{ what: "待ちの土台", files: [n("wait.ts")] }],
        unknown: [],
      };
      return JSON.stringify(fake.place ? fake.place(json, ++placed) : json);
    }
    const [c, h, s, o] = [listed(prompt, "変更"), listed(prompt, "画面の部品"), listed(prompt, "設定"), listed(prompt, "アウトプット")];
    const json = {
      // the voice change is left out of the answer, and an id that is not in the list is named
      features: [{ name: "会話の画面", what: "一覧の横で話せる。", changes: [idOf(c, "keep a chat"), idOf(c, "show the chat"), idOf(c, "how to use"), "C99"] }],
      info: [{ name: "待っているもの", what: "何が待っているか。", out: idOf(o, "一覧"), auto: "auto", h: [idOf(h, "待っているもの")] }],
      controls: [idOf(h, "閉じる")],
      settings: { [idOf(o, "一覧")]: [idOf(s, "wait.limit")] },
    };
    return `Here it is.\n${JSON.stringify(fake.summary ? fake.summary(json) : json)}`;
  };
}

/** A summary that sorts nothing. */
const NOTHING = JSON.stringify({ features: [], info: [], controls: [], settings: {} });

async function build(repo: string, ask: Ask, ...args: string[]) {
  const dir = tmp("out");
  const page = join(dir, "page.html");
  const out: string[] = [];
  const err: string[] = [];
  const code = await runOutlineBuild(["--repo", repo, "--ref", "HEAD", "--out", page, "--result", join(dir, "result.json"), ...args], { out: (s) => out.push(s), err: (s) => err.push(s) }, ask);
  const html = existsSync(page) ? readFileSync(page, "utf8") : null;
  return { code, dir, html, out: out.join("\n"), err: err.join("\n"), result: existsSync(join(dir, "result.json")) ? JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) : null };
}
/** A chapter of the page, and the sections of a class in it. */
const chapter = (html: string, n: number) => html.slice(html.indexOf(`<h2 id="c${n}">`), html.indexOf(`<h2 id="c${n + 1}">`) >>> 0);
const sections = (html: string, cls: string) => html.split(`<section class="card ${cls}"`).slice(1).map((s) => s.slice(0, s.indexOf("</section>")));

describe("outline build", () => {
  test("a file the answer gives no place stops the build: it is asked once more, then named, and no page is written", async () => {
    const repo = makeRepo();
    const drop = (json: any) => ({ ...json, outputs: json.outputs.map((o: any) => ({ ...o, files: o.name === "会話" ? o.files.slice(0, 1) : o.files })) });
    const asked: string[] = [];
    const lost = await build(repo, fakeAsk(asked, { place: drop }));
    expect(lost.code).toBe(1);
    expect(lost.err).toContain("置き場所の無いファイルが 1 本ある: core/voice.zig");
    expect(lost.html).toBeNull();
    expect(lost.result).toBeNull();
    expect(asked.length).toBe(2);
    expect(asked[1]).toContain("core/voice.zig");
    // the second answer holds: the page is written
    const again = await build(repo, fakeAsk([], { place: (json, n) => (n === 1 ? drop(json) : json) }));
    expect(again.code).toBe(0);
    expect(again.html).toContain("core/voice.zig");
  });

  test("the first chapter names every change that may add a feature: one feature's changes together wherever they are, and the ones the answer leaves out", async () => {
    const { code, html, out } = await build(makeRepo(), fakeAsk([]));
    expect(code).toBe(0);
    expect(out).toContain("changes 6, features 1, not sorted 1");
    const first = chapter(html!, 1);
    const [feature, ...others] = sections(first, "feature");
    expect(others).toEqual([]);
    // two outputs, and a change that touched only a file the rules leave out
    for (const s of ["feat(core): keep a chat", "feat(ui): show the chat &lt;beside&gt; the list", "feat(docs): how to use the chat"]) expect(feature).toContain(s);
    expect(feature).toContain('<a href="#o1">一覧</a>');
    expect(feature).toContain('<a href="#o2">会話</a> <span class="b new">新しい</span>');
    // not in the answer, and with a subject of no convention
    expect(first.slice(first.indexOf("機能にまとまらなかった変更（1）"))).toContain("Write to a chat by voice");
    expect(first).not.toContain("fix: the order");
    expect(html).not.toContain("sort the list");
    const outputs = sections(html!, "output");
    expect(outputs[0]).toContain("fix: the order of the list");
    expect(chapter(html!, 4)).toContain("規則で除いたファイルだけを触った、追加でない変更: 1 件");
  });

  test("a summary of another shape stops the build: it is asked once more, and no page is written", async () => {
    const repo = makeRepo();
    const inner = (json: any) => ({ ...json, features: json.features.map(({ changes, ...f }: any) => ({ ...f, change: changes })) });
    for (const summary of [() => ({ error: "cannot sort" }), (json: any) => ({ result: json }), ({ features, ...json }: any) => ({ ...json, feature: features }), inner]) {
      const asked: string[] = [];
      const r = await build(repo, fakeAsk(asked, { summary }));
      expect(r.code).toBe(1);
      expect(r.html).toBeNull();
      expect(asked.length).toBe(3);
      expect(asked[2]).toContain("前の答えの問題");
    }
  });

  test("a file that was moved is not a new one", async () => {
    const repo = makeRepo();
    git(repo, "tag", "v1.2.0");
    git(repo, "mv", "core/chat.zig", "core/talk.zig");
    git(repo, "commit", "-q", "-m", "refactor: a better name");
    const { html } = await build(repo, async (p) => (p.includes("# 全ファイル") ? JSON.stringify({ outputs: [{ name: "全部", what: "x", auto: "auto", where: ["画面"], files: ["1-4"] }] }) : NOTHING));
    expect(html).toContain("core/talk.zig");
    expect(html).not.toContain('class="b new"');
  });

  test("--since: the changes go back to the version it names; one that is not before the version is a misuse, and the first version has none to compare", async () => {
    const repo = makeRepo();
    const wide = await build(repo, fakeAsk([]), "--since", "v1.0.0");
    expect(chapter(wide.html!, 1)).toContain("sort the list");
    // a version named by its commit is shown by its tag, else short
    expect((await build(repo, fakeAsk([]), "--since", git(repo, "rev-parse", "v1.0.0"))).html).toContain("前の文書の版 v1.0.0 からの変更");
    const untagged = git(repo, "rev-parse", "HEAD~5");
    expect((await build(repo, async (p) => (p.includes("# 全ファイル") ? fakeAsk([])(p) : NOTHING), "--since", untagged)).html).toContain(`前の文書の版 ${untagged.slice(0, 12)} からの変更`);
    const asked: string[] = [];
    const same = await build(repo, fakeAsk(asked), "--since", "HEAD");
    expect(same.code).toBe(2);
    const later = await build(repo, fakeAsk(asked), "--ref", "v1.0.0", "--since", "v1.1.0");
    expect(later.code).toBe(2);
    expect(asked).toEqual([]);
    const oldest = fakeAsk([], { place: undefined });
    const first = await build(repo, async (p) => (p.includes("# 全ファイル") ? JSON.stringify({ outputs: [{ name: "一覧", what: "x", auto: "auto", where: ["画面"], files: ["1-2"] }] }) : oldest(p.replace("# 変更\n（なし）", "# 変更\nC1 keep a chat\nC2 show the chat\nC3 how to use"))), "--ref", "v1.0.0");
    expect(first.code).toBe(0);
    expect(chapter(first.html!, 1)).toContain("比べる前の版が無い");
    expect(first.html).not.toContain('class="b new"');
  });

  test("details go inside the outputs; a source and a wording they do not explain are on the page by name", async () => {
    const { html, result, dir } = await build(makeRepo(), fakeAsk([]));
    const [list, chat] = sections(html!, "output");
    expect(list).toContain("「待っているもの」 ← waitingOf");
    expect(list).toContain("shown = rows.filter(isOpen)");
    expect(list).toContain("関わる設定: wait.limit");
    // no details name these files
    expect(chat).toContain("core/chat.zig");
    expect(chat).toContain("core/voice.zig");
    const rest = chapter(html!, 4);
    expect(rest).toContain("誰も挙げない文言");
    expect(rest).toContain("wait.unused");
    // its file is part of the base
    expect(rest).toContain("setInterval(read)");
    expect(rest).not.toContain("閉じる");
    expect(rest).toContain("documents 1、settings 2（全 7 本のうち）");
    expect(html).toContain("<h1>Sample: overview</h1>");
    expect(result.name).toBe(result.sha.slice(0, 12));
    expect(existsSync(join(dir, "outline-state", "place.json"))).toBe(true);
  });

  test("the parts, the buttons, the writes and the starts of the details draw the figures and change nothing of what a runner is asked", async () => {
    const [screen] = DETAILS.screens;
    const drawn = {
      ...DETAILS,
      screens: [{ ...screen!, heads: screen!.heads.map((h) => ({ ...h, when: "rows.length > 0" })), parts: [{ name: "List", line: 1, end: 9, uses: [] }], actions: [{ line: 1, text: "開くボタン" }] }],
      writes: [{ file: "core/chat.zig", line: 1, to: "マシンのファイル: 会話の記録" }],
      starts: [{ file: "core/chat.zig", by: [{ kind: "code", file: "core/voice.zig", line: 1 }] }],
    };
    const plain: string[] = [];
    const withParts: string[] = [];
    const flat = await build(makeRepo(), fakeAsk(plain));
    const parts = await build(makeRepo(drawn), fakeAsk(withParts));
    expect(parts.html).toContain(">開くボタン<");
    expect(flat.html).toContain('aria-label="画面の構造 list.tsx"');
    expect(flat.html).toContain("書く行を読み取れなかった");
    for (const s of [">コード core/voice.zig:1<", ">マシンのファイル: 会話の記録（1 行目）<"]) expect(parts.html).toContain(s);
    expect(withParts.length).toBe(2);
    expect(withParts).toEqual(plain);
  });

  test("other repo: with no details, no version before and no origin, the page is written through the same instructions", async () => {
    const repo = tmp("other");
    git(repo, "init", "-q", "-b", "main");
    commit(repo, "init", { "ops.config.json": readFileSync(join(FIXTURE, "ops.config.json"), "utf8"), "jobs.sh": readFileSync(join(FIXTURE, "jobs.sh"), "utf8") });
    const asked: string[] = [];
    const { code, html } = await build(repo, async (p) => {
      asked.push(p);
      return JSON.stringify({ outputs: [{ name: "夜の報告", what: "報告が残る。", auto: "auto", where: ["マシンのファイル"], files: [1] }] });
    });
    expect(code).toBe(0);
    // nothing to sort: only the files are asked about
    expect(asked.length).toBe(1);
    expect(asked[0]).toContain("1 jobs.sh — nightly and weekly runs of the batch tool");
    expect(sections(html!, "output")[0]).toContain("jobs.sh");
    expect(html).toContain("構成図なし");
    expect(html).not.toContain("https://");
  });

  test("no --ref takes the newest v* tag by version; a state folder with answers in it is a misuse", async () => {
    const repo = makeRepo();
    git(repo, "tag", "v1.10.0");
    git(repo, "tag", "v1.9.0", "v1.0.0");
    const dir = tmp("ref");
    const run = () => runOutlineBuild(["--repo", repo, "--out", join(dir, "p.html"), "--result", join(dir, "r.json")], { out: () => {}, err: () => {} }, fakeAsk([]));
    expect(await run()).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "r.json"), "utf8"))).toEqual({ name: "v1.10.0", sha: git(repo, "rev-parse", "HEAD") });
    expect(await run()).toBe(2);
    expect(git(repo, "worktree", "list").split("\n").length).toBe(1);
  });

  test("the links go to the origin's web address, without what is used to sign in", () => {
    expect(webOf("git@code.example.com:acme/app.git")).toBe("https://code.example.com/acme/app");
    expect(webOf("https://user:secret@code.example.com/acme/app.git")).toBe("https://code.example.com/acme/app");
    expect(webOf("ssh://git@code.example.com:2222/acme/app")).toBe("https://code.example.com/acme/app");
    expect(webOf("/srv/git/app.git")).toBeUndefined();
  });

  test("read-only: codex runs in its read-only sandbox, claude has no tool, or only Read, Grep and Glob when it is to read the code; the model is passed when given", () => {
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
    expect(claude[tools + 1]).toBe("");
    const reading = runnerCommand("claude", "/checkout", "/tmp/out.json", undefined, true).argv;
    expect(reading[reading.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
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

  test("usage: outline build --usage reaches the runner's calls: each call that ran leaves its usage line, also when its answer does not hold", async () => {
    const dir = tmp("usage");
    const usage = join(dir, "claude.jsonl");
    const result = { type: "result", subtype: "success", result: "not an answer", modelUsage: { "claude-opus-5": { inputTokens: 3, outputTokens: 1 } } };
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${JSON.stringify(result)}'\n`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${join(dir, "bin")}:${savedPath}`;
    try {
      expect(await runOutlineBuild(["--repo", makeRepo(), "--ref", "HEAD", "--out", join(dir, "page.html"), "--usage", usage], { out: () => {}, err: () => {} })).toBe(1);
      expect(readFileSync(usage, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([result, result]);
      expect(existsSync(join(dir, "page.html"))).toBe(false);
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
