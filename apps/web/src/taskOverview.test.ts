import { describe, expect, test } from "bun:test";
import type { TaskOverview } from "@switchboard/protocol";
import { clockToTs, OverviewReader, overviewRows, refreshOutcome, unchangedMessage, RELOAD_MS, SETTLE_MS, shouldReload, summaryFailure, summaryStamp } from "./taskOverview.ts";

const NOW = Date.UTC(2026, 11, 3, 3, 0, 0);
const base = (over: Partial<TaskOverview> = {}): TaskOverview => ({
  what: { firstRequest: "最初の依頼", kind: null, runner: "claude", model: null, backlog: null, backlogMissing: false },
  now: null,
  counts: { turns: 3, tools: 120, toolFailures: 4, elapsedMs: 3_725_000, waitedMs: 90_000, stops: 2, denials: 1 },
  notable: [],
  turns: [],
  lastSeq: 10,
  summary: null,
  sinceSummary: 120,
  chains: [],
  holding: null,
  jobs: [],
  ...over,
});
const crit = (n: number, checked: boolean) => ({ n, checked, text: `${n}. 条件` });

describe("何の Task か", () => {
  const withBacklog = (children: TaskOverview["what"]["backlog"] extends infer B ? NonNullable<B>["children"] : never, criteria = [crit(1, true), crit(2, false)]) =>
    base({ what: { ...base().what, kind: { kind: "stage", issue: 7131, action: "complete" }, backlog: { number: 7131, kind: "pbi", aim: "ねらいの文", criteria, children, fetchedAt: NOW } } });
  const child = (number: number, over: object = {}) => ({ number, title: `子 ${number}`, closed: false, pulls: [], firstAt: null, lastAt: null, current: false, ...over });

  test("子 Task は 済 / 今 / 未 の印と PR と触れた時刻、触れていないものはそう出る", () => {
    const r = overviewRows(withBacklog([
      child(1, { closed: true, pulls: [{ number: 9, state: "MERGED" }], firstAt: NOW - 3600_000, lastAt: NOW - 60_000 }),
      child(2, { current: true, firstAt: NOW - 600_000, lastAt: NOW }),
      child(3),
    ]), NOW);
    expect(r.what.children.map((c) => [c.number, c.mark, c.markWord])).toEqual([[1, "done", "済"], [2, "now", "今"], [3, "todo", "未"]]);
    expect(r.what.children[0]!.pulls).toEqual(["PR #9 マージ済み"]);
    expect(r.what.children[0]!.touched).toContain("11:59");
    expect(r.what.children[2]!.touched).toBe("まだ触れていない");
  });

  test("受け入れ条件は n / m、チェック済みと未チェックの頭 3 行を出し、残りは畳む", () => {
    const criteria = [crit(1, true), crit(2, false), crit(3, true), ...[4, 5, 6, 7, 8].map((n) => crit(n, false))];
    const c = overviewRows(withBacklog([], criteria), NOW).what.criteria!;
    expect(c.label).toBe("受け入れ条件 2 / 8");
    expect(c.shown.map((x) => x.n)).toEqual([1, 2, 3, 4, 5]);
    expect(c.rest.map((x) => x.n)).toEqual([6, 7, 8]);
  });

  test("保存値が無いときは最初の依頼の頭と 1 行の説明、題は出さない", () => {
    const r = overviewRows(base({ what: { ...base().what, kind: { kind: "stage", issue: 9, action: "complete" }, backlogMissing: true } }), NOW);
    expect(r.what.aim).toBe("最初の依頼");
    expect(r.what.note).toBe("Backlog の保存値がありません。最初の依頼の頭を出しています");
    expect(r.what.criteria).toBeNull();
    expect(overviewRows(base(), NOW).what.note).toBeNull();
  });
  test("写しの本文にねらいの節が無い Issue は、最初の依頼を出す", () => {
    const backlog = { number: 12, kind: "task" as const, aim: "", criteria: [], children: [], fetchedAt: NOW };
    const r = overviewRows(base({ what: { ...base().what, firstRequest: "12 の原因を調べて", kind: { kind: "about", issue: 12 }, backlog } }), NOW);
    expect(r.what.aim).toBe("12 の原因を調べて");
    expect(r.what.note).toBeNull();
  });
});

describe("何の Task かの 1 行", () => {
  const backlog = (kind: "pbi" | "request" | "task") => ({ number: 8600, kind, aim: "", criteria: [], children: [], fetchedAt: NOW });
  const line = (kind: TaskOverview["what"]["kind"], stored: "pbi" | "request" | "task" | null = null) => {
    const k = overviewRows(base({ what: { ...base().what, kind, backlog: stored && backlog(stored) } }), NOW).what.kind;
    return k && `${k.before}${k.number === null ? "" : `#${k.number}`}${k.after}`;
  };
  test("工程 / PBI についての頼み / 工程に当たらない / 何も足さない の 4 通り", () => {
    expect(line({ kind: "stage", issue: 8665, action: "close" }, "pbi")).toBe("PBI #8665 の工程: 閉じる");
    expect(line({ kind: "about", issue: 8600 }, "pbi")).toBe("PBI #8600 についての頼み（工程ではない）");
    expect(line({ kind: "plain" })).toBe("工程に当たらない頼み（指揮の会話から）");
    expect(line(null)).toBeNull();
  });
  test("写しの種類で書き分け、工程の名前は Backlog の行のボタンと同じ語", () => {
    expect(line({ kind: "about", issue: 8600 }, "request")).toBe("要望 #8600 についての頼み（工程ではない）");
    expect(line({ kind: "about", issue: 8600 }, "task")).toBe("Task #8600 についての頼み（工程ではない）");
    const actions = ["to-pbi", "to-tasks", "complete", "check", "close", "direct"] as const;
    expect(actions.map((action) => line({ kind: "stage", issue: 1, action }))).toEqual(["PBI にする", "Task に分解", "実装する", "状況を確認", "閉じる", "直行で直す"].map((w) => `Issue #1 の工程: ${w}`));
  });
});

describe("数字・切り替え・ターン", () => {
  test("数字は経過と待ちを時間の書式で、数はそのまま", () => {
    const r = overviewRows(base(), NOW);
    expect(Object.fromEntries(r.counts)).toMatchObject({ ツール: "120", ツールの失敗: "4", 経過: "1 時間 2 分", 待ち: "1 分 30 秒", 止まり: "2", 拒否: "1" });
  });
  test("切り替えは種類の名前つきで、空なら notable は空（「ありません」は画面）", () => {
    const n = (seq: number, kind: TaskOverview["notable"][number]["kind"]) => ({ ts: NOW, seq, kind, text: kind });
    const r = overviewRows(base({ notable: (["stop", "denied", "error", "user", "tool-failures"] as const).map((k, i) => n(i, k)) }), NOW);
    expect(r.notable.map((x) => x.kindWord)).toEqual(["止まり", "拒否", "エラー", "利用者の返信", "失敗"]);
    expect(overviewRows(base(), NOW).notable).toEqual([]);
  });
  test("走っているターンは「実行中」、言葉の無いエラー終了は理由を言う", () => {
    const turn = (n: number, endedAt: number | null, endedBy: "ok" | "error" | null, result = "") => ({ n, startedAt: NOW - 1000, endedAt, tools: 2, request: "依頼", result, endedBy });
    const r = overviewRows(base({ turns: [turn(1, NOW, "error"), turn(2, null, null)] }), NOW);
    expect(r.turns[0]!.result).toBe("エラーで終了");
    expect(r.turns[1]!.running).toBe(true);
    expect(r.turns[1]!.span).toContain("実行中");
  });
  test("今は走っている Task だけ、最後のツールは名前と要約", () => {
    expect(overviewRows(base(), NOW).now).toBeNull();
    const r = overviewRows(base({ now: { turn: 3, lastTool: { name: "Bash", summary: "ls", ts: NOW }, lastSaid: { text: "続けます", ts: NOW } } }), NOW);
    expect(r.now).toEqual({ turn: "ターン 3", tool: "Bash ls", said: "続けます" });
  });
});

describe("読み直す時機", () => {
  const working = { status: "running", statusAt: 100 } as const;
  const idle = { status: "done", statusAt: 100 } as const;
  test("まだ読んでいなければすぐ読む", () => {
    expect(shouldReload(idle, null, NOW)).toBe(true);
  });
  test("働いている Task は 60 秒ごと、それまでは読まない", () => {
    expect(shouldReload(working, { at: NOW - RELOAD_MS + 1, statusAt: 100 }, NOW)).toBe(false);
    expect(shouldReload(working, { at: NOW - RELOAD_MS, statusAt: 100 }, NOW)).toBe(true);
  });
  test("状態が変わったらすぐ読み、働いていない Task は時間では読み直さない", () => {
    expect(shouldReload(idle, { at: NOW - 1, statusAt: 99 }, NOW)).toBe(true);
    expect(shouldReload(idle, { at: NOW - 10 * RELOAD_MS, statusAt: 100 }, NOW)).toBe(false);
    // a turn that just ended: its summary is saved after the change of state, so the tab keeps reading a while
    const ended = { ...idle, statusAt: NOW - RELOAD_MS };
    expect(shouldReload(ended, { at: NOW - RELOAD_MS, statusAt: ended.statusAt }, NOW)).toBe(true);
    expect(shouldReload({ ...idle, statusAt: NOW - SETTLE_MS }, { at: NOW - RELOAD_MS, statusAt: NOW - SETTLE_MS }, NOW)).toBe(false);
  });
});

describe("読み直す時機（読み込みの数え方）", () => {
  const done = { status: "done" as const, statusAt: 1 };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const fake = () => {
    const calls: Array<{ resolve: (o: TaskOverview) => void; reject: (e: unknown) => void }> = [];
    const reader = new OverviewReader(() => new Promise((resolve, reject) => calls.push({ resolve, reject })));
    return { calls, reader };
  };

  test("タブを隠して捨てた読み込みは数えず、戻ったときに読み直す", async () => {
    const { calls, reader } = fake();
    const took: TaskOverview[] = [];
    reader.read(done, NOW, (o) => took.push(o), () => {});
    reader.drop();
    calls[0]!.resolve(base());
    await flush();
    expect(took).toEqual([]);
    reader.read(done, NOW + 1, (o) => took.push(o), () => {});
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(base());
    await flush();
    expect(took).toHaveLength(1);
    reader.read(done, NOW + 2, (o) => took.push(o), () => {});
    expect(calls).toHaveLength(2);
  });

  test("失敗した読み込みは数えず、次の呼び出しで読み直す。読んでいる間は重ねない", async () => {
    const { calls, reader } = fake();
    const failed: unknown[] = [];
    reader.read(done, NOW, () => {}, (e) => failed.push(e));
    reader.read(done, NOW, () => {}, (e) => failed.push(e));
    expect(calls).toHaveLength(1);
    calls[0]!.reject(new Error("down"));
    await flush();
    expect(failed).toHaveLength(1);
    reader.read(done, NOW + 1, () => {}, () => {});
    expect(calls).toHaveLength(2);
  });
});

test("受け入れ条件を開くと Issue の順に並ぶ", () => {
  const criteria = [crit(1, true), crit(2, false), crit(3, true), crit(4, false), crit(5, false), crit(6, false), crit(7, true)];
  const r = overviewRows(base({ what: { ...base().what, backlog: { number: 1, kind: "pbi", aim: "", criteria, children: [], fetchedAt: NOW } } }), NOW);
  expect(r.what.criteria!.all.map((x) => x.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

const stored = (over: Partial<NonNullable<TaskOverview["summary"]>> = {}): NonNullable<TaskOverview["summary"]> => ({
  summary: { now: "テストを直している", next: "PR を出す", done: ["型を足した"], changes: [{ at: "11:30", text: "案 A をやめて B にした" }, { at: "", text: "時刻なしの切り替え" }] },
  seq: 10,
  at: NOW,
  by: { runner: "claude", model: "claude-haiku-5-5" },
  error: null,
  errorAt: null,
  ...over,
});

describe("要約の欄と印", () => {
  test("the summary's fields come through as text, and the changes are mixed into the record's list by time, each with its source", () => {
    const o = base({ summary: stored(), notable: [{ seq: 5, ts: NOW - 3_600_000, kind: "stop", text: "止まった" }, { seq: 6, ts: NOW - 30 * 60_000, kind: "error", text: "落ちた" }] });
    const r = overviewRows(o, NOW);
    expect(r.summary.body).toMatchObject({ now: "テストを直している", next: "PR を出す", done: ["型を足した"] });
    // the summary is of 12:00 JST (03:00 UTC): its 11:30 comes after the record line of 11:30 (a tie keeps the record first), and the timeless one last
    expect(r.notable.map((n) => [n.from, n.text])).toEqual([["record", "止まった"], ["record", "落ちた"], ["summary", "案 A をやめて B にした"], ["summary", "時刻なしの切り替え"]]);
    expect(r.notable[2]).toMatchObject({ kind: "switch", kindWord: "方針の切り替え", fromWord: "要約", time: "11:30" });
    expect(r.notable[0]!.fromWord).toBe("記録から");
  });
  test("no summary: the record's lines stay and the summary body is empty", () => {
    const r = overviewRows(base({ notable: [{ seq: 1, ts: NOW, kind: "user", text: "返信" }] }), NOW);
    expect(r.summary).toEqual({ body: null, stamp: null, failure: null });
    expect(r.notable).toHaveLength(1);
  });
  test("an HH:MM resolves to the latest such time not after the summary; a day back when it would be later", () => {
    expect(clockToTs("12:00", NOW)).toBe(NOW);
    expect(clockToTs("23:50", NOW)).toBe(NOW - 12 * 3_600_000 - 10 * 60_000);
    expect(clockToTs("", NOW)).toBeNull();
    expect(clockToTs("25:00", NOW)).toBeNull();
  });
});

describe("古さの表示", () => {
  test("the model and the time of the summary, and how far the record went since", () => {
    expect(summaryStamp(stored(), 12, NOW)).toEqual({ by: "claude-haiku-5-5 · 12:00 時点", since: "このあと 12 回進んでいます" });
    expect(summaryStamp(stored(), 0, NOW).since).toBeNull();
    expect(overviewRows(base({ summary: stored(), sinceSummary: 3 }), NOW).summary.stamp?.since).toBe("このあと 3 回進んでいます");
  });
});

describe("失敗の表示", () => {
  test("a failure says why and still shows the summary before it", () => {
    const s = stored({ error: "時間切れ", errorAt: NOW });
    expect(summaryFailure(s)).toBe("要約を作れませんでした（時間切れ）");
    expect(summaryFailure(stored())).toBeNull();
    const r = overviewRows(base({ summary: s }), NOW);
    expect(r.summary.failure).toBe("要約を作れませんでした（時間切れ）");
    expect(r.summary.body?.now).toBe("テストを直している");
  });
  test("a refused refresh: 409 says one is being made; a 502 hands back the situation it carried", () => {
    expect(refreshOutcome(Object.assign(new Error("x"), { status: 409 })).message).toContain("作っています");
    const o = base();
    const out = refreshOutcome(Object.assign(new Error("x"), { status: 502, body: { ...o, error: "上限" } }));
    expect(out.overview?.lastSeq).toBe(10);
    expect(out.message).toBe("要約を作れませんでした（上限）");
    expect(refreshOutcome(new Error("network")).overview).toBeNull();
  });
  test("a refresh that made nothing says the summary is unchanged; one that made it says nothing", () => {
    expect(unchangedMessage({ unchanged: true })).toBe("新しい記録が無いので要約は変わりません");
    expect(unchangedMessage({})).toBeNull();
  });
});
