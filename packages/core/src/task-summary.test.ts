import { describe, expect, test } from "bun:test";
import type { AgentEvent, EventEnvelope, OverviewSettings, RunnerAdapter, RunnerId, RunnerSession, StartOptions, OverviewSummary } from "@switchboard/protocol";
import type { WithChoice } from "./settings-choice.ts";
import { buildSummaryPrompt, parseSummary, summarizeTask, summaryLines, type SummaryInput } from "./task-summary.ts";

const SETTINGS: WithChoice<OverviewSettings> = { runner: "codex", model: "gpt-6-luna", effort: "", everyToolCalls: 40, inputChars: 12_000, timeoutMs: 90_000 };
const T0 = Date.UTC(2026, 11, 3, 1, 5, 0); // 10:05 in Asia/Tokyo

const env = (seq: number, ev: AgentEvent, ts = T0 + seq * 1000): EventEnvelope => ({ taskId: "t1", seq, ts, ev });
/** `n` records: a user message, then tool calls and a reply, over and over. */
function manyEvents(n: number): EventEnvelope[] {
  const out: EventEnvelope[] = [];
  for (let seq = 1; out.length < n; seq++) {
    const k = seq % 4;
    out.push(env(seq, k === 1 ? { t: "message.delta", role: "user", text: `依頼 ${seq}: ${"あ".repeat(80)}` } : k === 0 ? { t: "message.delta", role: "assistant", text: `返答 ${seq}: ${"い".repeat(80)}` } : { t: "tool.call", id: `c${seq}`, name: "Bash", summary: `bun test ${seq}`, input: {} } as AgentEvent));
  }
  return out;
}

const PREVIOUS: OverviewSummary = { now: "n".repeat(200), next: "x".repeat(200), done: Array.from({ length: 5 }, () => "d".repeat(200)), changes: Array.from({ length: 20 }, () => ({ at: "10:05", text: "c".repeat(200) })) };
const input = (over: Partial<SummaryInput> = {}): SummaryInput => ({ title: "t", firstRequest: "最初の依頼", backlog: null, previous: null, lines: "", turnEnded: true, ...over });

describe("入力の上限", () => {
  test("events 14,000 件でも、prompt は inputChars と固定の枠以内（前の要約あり・なし）", () => {
    const events = manyEvents(14_000);
    const children = Array.from({ length: 200 }, (_, i) => ({ number: i, title: "子".repeat(100), closed: false, pulls: [], firstAt: null, lastAt: null, current: false }));
    const FRAME = 1200 + 1000 + 6_500 + 3_000; // first request + backlog + the largest previous summary + instructions
    for (const previous of [null, PREVIOUS]) {
      const lines = summaryLines(events, 0, SETTINGS.inputChars);
      expect(lines.length).toBeLessThanOrEqual(SETTINGS.inputChars);
      const prompt = buildSummaryPrompt(input({ firstRequest: "あ".repeat(50_000), backlog: { aim: "ね".repeat(50_000), children }, previous, lines }), SETTINGS.inputChars);
      expect(prompt.length).toBeLessThanOrEqual(SETTINGS.inputChars + FRAME);
      // lines longer than the cap are cut by the prompt itself, keeping the newest part
      const long = buildSummaryPrompt(input({ previous, lines: `古い${"x".repeat(50_000)}新しい` }), SETTINGS.inputChars);
      expect(long.length).toBeLessThanOrEqual(SETTINGS.inputChars + FRAME);
      expect(long).toContain("新しい");
      expect(long).not.toContain("古い");
      const newest = [...events].reverse().find((e) => e.ev.t === "message.delta" && e.ev.role === "user")!;
      expect(prompt).toContain(`依頼 ${newest.seq}:`); // the newest part is kept
    }
  });

  test("afterSeq より後だけを読み、ターンの頭に時刻が付く", () => {
    const events = [env(1, { t: "message.delta", role: "user", text: "古い依頼" }), env(2, { t: "message.delta", role: "user", text: "新しい依頼" }, T0 + 60_000), env(3, { t: "tool.call", id: "a", name: "Read", summary: "a.ts", input: {} } as AgentEvent, T0 + 61_000)];
    const lines = summaryLines(events, 1, 1000);
    expect(lines).not.toContain("古い依頼");
    expect(lines).toBe("[10:06]\n利用者: 新しい依頼\n(ツール Read: a.ts)");
  });

  test("1 ターンが上限より長くても、残った部分の頭に時刻が残る", () => {
    const events = [env(1, { t: "message.delta", role: "user", text: "始めて" }), ...Array.from({ length: 300 }, (_, i) => env(i + 2, { t: "tool.call", id: `c${i}`, name: "Bash", summary: `${"x".repeat(140)} ${i}`, input: {} } as AgentEvent))];
    const lines = summaryLines(events, 0, 12_000);
    expect(lines.length).toBeLessThanOrEqual(12_000);
    expect(lines.startsWith("[10:05]\n")).toBe(true);
    expect(lines).toContain(" 299)");
  });

  test("題が長くても prompt の固定の枠を超えない", () => {
    expect(buildSummaryPrompt(input({ title: "題".repeat(50_000) }), 12_000).length).toBeLessThan(5_000);
  });

  test("Backlog のねらいと子 Task の題と閉じたかが prompt に入る", () => {
    const backlog = { aim: "状況タブを作る", children: [{ number: 7135, title: "要約の関数", closed: true, pulls: [], firstAt: null, lastAt: null, current: false }] };
    expect(buildSummaryPrompt(input({ backlog }), 12_000)).toContain("- #7135 要約の関数（閉じた）");
  });
});

describe("ask の指示", () => {
  test("ターンの終わりなら、候補を挙げていない問いからも候補を作る指示と例が入り、途中なら null と指示する", () => {
    const ended = buildSummaryPrompt(input(), 12_000);
    expect(ended).toContain("挙げていなくても、聞かれている答えの形から候補を作る");
    expect(ended).toContain("例 2（候補を挙げていない返答）");
    expect(ended).toContain("例 3（何も求めていない返答）");
    const mid = buildSummaryPrompt(input({ turnEnded: false }), 12_000);
    expect(mid).toContain("ask は null（ターンの途中");
    expect(mid).not.toContain("例 2");
  });

  test("前の要約の問いは prompt に写さない", () => {
    const prompt = buildSummaryPrompt(input({ previous: { ...PREVIOUS, ask: { question: "前の問い", choices: ["前の候補"] } } }), 12_000);
    expect(prompt).not.toContain("前の問い");
    expect(prompt).not.toContain("前の候補");
  });

  test("新しい記録が無いまま作り直すときは、記録が前の要約より後でないと伝える", () => {
    const prompt = buildSummaryPrompt(input({ previous: PREVIOUS, lines: "利用者: x", reread: true }), 12_000);
    expect(prompt).toContain("## 記録");
    expect(prompt).not.toContain("## 前の要約より後の記録");
  });
});

describe("答えの読み取り", () => {
  test("JSON の前後に文がある答えを読む", () => {
    const s = parseSummary('はい、要約です。\n{"now": "実装中", "next": "テスト", "done": ["a", "b"], "changes": [{"at": "10:30", "text": "案を変えた"}]}\n以上です。');
    expect(s).toEqual({ now: "実装中", next: "テスト", done: ["a", "b"], changes: [{ at: "10:30", text: "案を変えた" }], ask: null });
  });

  test("欠けた欄は空で入り、時刻でない at は空になる", () => {
    expect(parseSummary('{"now": "続き", "changes": [{"at": "昼", "text": "戻した"}, {"text": ""}]}')).toEqual({ now: "続き", next: "", done: [], changes: [{ at: "", text: "戻した" }], ask: null });
  });

  test("長すぎる文は 200 字、done は新しい 5 つ、changes は新しい 20 に切る", () => {
    const s = parseSummary(JSON.stringify({ now: "あ".repeat(500), next: "", done: Array.from({ length: 9 }, (_, i) => `d${i}`), changes: Array.from({ length: 30 }, (_, i) => ({ at: "", text: `c${i}` })) }));
    expect(s.now).toHaveLength(200);
    expect(s.done).toEqual(["d4", "d5", "d6", "d7", "d8"]);
    expect(s.changes).toHaveLength(20);
    expect(s.changes.at(-1)!.text).toBe("c29");
  });

  test("問いと候補あり / 問いだけ / どちらも無し", () => {
    const base = '"now": "待ち", "next": "", "done": [], "changes": []';
    expect(parseSummary(`{${base}, "ask": {"question": "どちらで進めますか", "choices": ["案 A", "案 B"]}}`).ask).toEqual({ question: "どちらで進めますか", choices: ["案 A", "案 B"] });
    expect(parseSummary(`{${base}, "ask": {"question": "自由に書いてください", "choices": []}}`).ask).toEqual({ question: "自由に書いてください", choices: [] });
    expect(parseSummary(`{${base}, "ask": {"question": "候補の欄が無い"}}`).ask).toEqual({ question: "候補の欄が無い", choices: [] });
    expect(parseSummary(`{${base}, "ask": null}`).ask).toBeNull();
    expect(parseSummary(`{${base}}`).ask).toBeNull();
  });

  test("hands は true のときだけ読み、指示にも書く", () => {
    const base = `"now": "待ち", "ask": {"question": "実機で確認しましたか", "choices": []`;
    expect(parseSummary(`{${base}, "hands": true}}`).ask!.hands).toBe(true);
    for (const more of [`, "hands": false`, `, "hands": "true"`, ""]) expect(parseSummary(`{${base}${more}}}`).ask).not.toHaveProperty("hands");
    expect(buildSummaryPrompt(input({ turnEnded: true }), 12_000)).toContain("hands を true");
  });

  test("問いは 200 字、候補は 4 個まで各 200 字、文字列でない候補と空は捨て、問いが空なら ask は無い", () => {
    const base = '"now": "待ち"';
    const long = parseSummary(JSON.stringify({ now: "待ち", ask: { question: "あ".repeat(500), choices: ["い".repeat(500), 5, " ", null, "b", "c", "d", "e"] } })).ask!;
    expect(long.question).toHaveLength(200);
    expect(long.choices).toHaveLength(4);
    expect(long.choices[0]).toHaveLength(200);
    expect(long.choices.slice(1)).toEqual(["b", "c", "d"]);
    expect(parseSummary(`{${base}, "ask": {"question": " ", "choices": ["はい"]}}`).ask).toBeNull();
    expect(parseSummary(`{${base}, "ask": "はい"}`).ask).toBeNull();
  });

  test("background と推奨は返答にあるときの欄として読み、推奨が選択肢に無ければ捨てる", () => {
    const ask = (more: object) => parseSummary(JSON.stringify({ now: "待ち", ask: { question: "どうするか", choices: ["A: まとめる", "B: 分ける"], ...more } })).ask!;
    expect(ask({ background: "配布の\n形の話", recommendation: { choice: "B: 分ける", why: "小さい" } })).toEqual({ question: "どうするか", choices: ["A: まとめる", "B: 分ける"], background: "配布の 形の話", recommendation: { choice: "B: 分ける", why: "小さい" } });
    // the short head names the choice: kept as the choice's own text
    expect(ask({ recommendation: { choice: "A", why: "早い" } }).recommendation).toEqual({ choice: "A: まとめる", why: "早い" });
    for (const more of [{}, { background: " ", recommendation: null }, { recommendation: { choice: "C: やめる", why: "x" } }, { recommendation: { why: "x" } }, { recommendation: "A" }])
      expect(ask(more)).toEqual({ question: "どうするか", choices: ["A: まとめる", "B: 分ける"] });
    expect([...ask({ background: "あ".repeat(500) }).background!]).toHaveLength(200);
  });

  test("background と推奨は、返答に書いてあるときだけ書くよう指示する", () => {
    const prompt = buildSummaryPrompt(input({}), 12_000);
    expect(prompt).toContain("返答に書いてあるときだけ足す。書いていなければ欄ごと省き、自分で考えて作らない");
    expect(prompt).toContain('"background"');
    expect(prompt).toContain('"recommendation"');
  });

  test("ターンの途中の要約（turnEnded: false）は、答えに ask があっても欄ごと無い（読んでいない印。null は「何も求めていない」）", () => {
    expect(parseSummary('{"now": "作業中", "ask": {"question": "いいですか", "choices": ["はい"]}}', false)).not.toHaveProperty("ask");
    expect(parseSummary('{"now": "作業中", "ask": {"question": "いいですか", "choices": ["はい"]}}', true).ask).not.toBeNull();
  });

  test("読めない答えは throw", () => {
    expect(() => parseSummary("要約できませんでした")).toThrow(/no summary/);
    expect(() => parseSummary('{"next": "x"}')).toThrow(/no summary/);
    expect(() => parseSummary('{"now": " "}')).toThrow(/no summary/);
  });
});

function replay(id: RunnerId, events: AgentEvent[], starts: StartOptions[] = []): RunnerAdapter {
  return {
    id,
    permissionModes: [{ value: "read-only", label: "r", description: "r" }],
    async detect() {
      return { available: true, version: "replay" };
    },
    start(o, emit) {
      starts.push(o);
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      queueMicrotask(() => (events.forEach(emit), exit(0)));
      return { send: () => undefined, respondPermission: () => undefined, abort: async () => exit(0), close: async () => exit(0), exited } satisfies RunnerSession;
    },
  };
}

describe("summarizeTask", () => {
  const answer = (text: string): AgentEvent[] => [{ t: "message.delta", role: "assistant", text }, { t: "usage", source: "reported", model: "gpt-6-luna", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, { t: "session.end", status: "ok" }];

  test("設定のランナーとモデルで、読むだけのターンを 1 回頼み、要約と使用量を返す", async () => {
    const starts: StartOptions[] = [];
    const usage: Array<[RunnerId, string | null]> = [];
    const out = await summarizeTask(input({ lines: "利用者: やって" }), { adapters: new Map([["codex", replay("codex", [{ t: "session.start", runner: "codex", runnerSessionId: "sum-1", cwd: "/data/suggest" }, ...answer('{"now": "着手", "next": "実装", "done": [], "changes": []}')], starts)]]), settings: SETTINGS, cwd: "/data/suggest", onUsage: (r, _ev, session) => usage.push([r, session]) });
    expect(out).toEqual({ now: "着手", next: "実装", done: [], changes: [], ask: null, runner: "codex", model: "gpt-6-luna" });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cwd: "/data/suggest", model: "gpt-6-luna", permissionMode: "read-only", persistSession: false });
    expect(starts[0]!.prompt).toContain("利用者: やって");
    expect(usage).toEqual([["codex", "sum-1"]]);
  });

  test("代わりのランナーは持たない: 入っていないランナーは throw し、読めない答えも throw", async () => {
    await expect(summarizeTask(input(), { adapters: new Map(), settings: SETTINGS, cwd: "/d" })).rejects.toThrow(/not installed/);
    const claude = replay("claude", answer('{"now": "x"}'));
    await expect(summarizeTask(input(), { adapters: new Map([["claude", claude], ["codex", replay("codex", answer("読めない"))]]), settings: SETTINGS, cwd: "/d" })).rejects.toThrow(/no summary/);
  });
});
