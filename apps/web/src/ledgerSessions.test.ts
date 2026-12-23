import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LedgerSessionCompare, LedgerSessionRow, LedgerTokens } from "@switchboard/protocol";
import { LedgerSessions, LedgerSessionsBody } from "./components/LedgerSessions.tsx";
import { picked, readSessions, short } from "./ledgerSessions.ts";

const tokens = (input = 0, output = 0, cacheRead = 0, cacheWrite = 0): LedgerTokens => ({ input, output, cacheRead, cacheWrite });
const row = (over: Partial<LedgerSessionRow>): LedgerSessionRow => ({ runner: "claude", session: "0123456789abcdef", taskId: "t1", title: "a task", job: false, live: tokens(), log: tokens(), pickedTokens: 0, lastTs: 1, ...over });
const compare = (rows: LedgerSessionRow[]): LedgerSessionCompare => ({ rows, compared: rows.length, differing: rows.length, skipped: { noRecord: 4, pending: 2, partial: 1 } });
const html = (read: LedgerSessionCompare | "failed" | null) => renderToStaticMarkup(createElement(LedgerSessionsBody, { read, onOpenTask: () => undefined }));

const moreLive = row({ session: "live-more", live: tokens(8600, 500, 512_000, 0), log: tokens(1102, 500, 512_000, 0) });
const moreLog = row({ session: "log-more", live: tokens(0, 0, 0, 0), log: tokens(14, 2410, 88_120, 21_006) });
const same = row({ session: "same-one", live: tokens(8, 4500, 104_000, 75_500), log: tokens(8, 4500, 104_000, 75_500) });
const LIVE_REASON = "記録に載らない付随の呼び出し";
const LOG_REASON = "即時の書き込みの漏れ";

describe("the reason of each direction", () => {
  test.each([
    ["only the app wrote more", [moreLive], true, false],
    ["only the records hold more", [moreLog], false, true],
    ["one of each", [moreLive, moreLog], true, true],
    ["one session in both directions", [row({ live: tokens(10, 0), log: tokens(0, 10) })], true, true],
    ["no difference", [same], false, false],
  ])("%s", (_name, rows, live, log) => {
    const h = html(compare(rows));
    expect(h.includes(LIVE_REASON)).toBe(live);
    expect(h.includes(LOG_REASON)).toBe(log);
  });
});

describe("the open section", () => {
  test("each of the four counts has its signed difference over live / records", () => {
    const h = html(compare([row({ live: tokens(8600, 0, 70_300_000, 4_800_000), log: tokens(1102, 2410, 69_575_699, 4_800_000) })]));
    const cells = [...h.matchAll(/<td><span class="(d[^"]*)">([^<]*)<\/span><span class="sides">([^<]*)<\/span><\/td>/g)].map((c) => c.slice(1));
    expect(cells).toEqual([
      ["d warn", "+7,498", "8.6k / 1.1k"],
      ["d warn", "−2,410", "0 / 2.4k"],
      ["d warn", "+724,301", "70.3M / 69.6M"],
      ["d", "0", "4.8M / 4.8M"],
    ]);
    expect(h).toContain("01234567<");
    expect(h).not.toContain("012345678");
  });

  test("a row is in the order the API gave, and only a named Task's title can be pressed", () => {
    const h = html(compare([row({ session: "zz", title: "first" }), row({ session: "aa", taskId: null, title: null })]));
    expect(h.indexOf("first")).toBeLessThan(h.indexOf("アプリが名指せない起動"));
    expect(h.match(/<button/g)).toHaveLength(1);
  });

  test("marks of a job and of usage picked up from the records", () => {
    expect(html(compare([{ ...moreLog, job: true, pickedTokens: 111_550 }]))).toContain("仕事");
    expect(html(compare([{ ...moreLog, pickedTokens: 111_550 }]))).toContain("拾い済み");
    expect(html(compare([{ ...moreLog, pickedTokens: 111_549 }]))).not.toContain("拾い済み");
    // nothing more in the records: nothing to pick up
    expect(picked(same)).toBe(false);
  });

  test("the counts compared and not compared, and the states without rows", () => {
    const h = html({ ...compare([moreLive]), compared: 214, differing: 3 });
    expect(h).toContain("比べた 214 セッションのうち、差あり 3");
    expect(h).toContain("記録が無い 4・読み取り待ち 2・記録を途中から読んだ 1");
    // none compared yet, but the period has sessions: the counts say so, not "no records"
    expect(html(compare([]))).toContain("比べた 0 セッションのうち、差あり 0");
    expect(html(compare([]))).not.toContain("この期間の記録はありません");
    expect(html({ ...compare([]), skipped: { noRecord: 0, pending: 0, partial: 0 } })).toContain("この期間の記録はありません");
    expect(html(compare([]))).not.toContain("<table");
    expect(html(null)).toContain("読み込み中");
    expect(html("failed")).toContain("読み込めませんでした");
  });

  test("short totals", () => {
    expect([0, 999, 1000, 99_949, 99_950, 999_499, 999_500].map(short)).toEqual(["0", "999", "1.0k", "99.9k", "100k", "999k", "1.0M"]);
  });
});

describe("when the API is read", () => {
  const reader = () => {
    const asked: number[] = [];
    return { asked, read: (days: number) => (asked.push(days), Promise.resolve(compare([]))) };
  };

  test("a folded section reads nothing and shows its heading only", () => {
    const { asked, read } = reader();
    expect(readSessions(false, 7, read, () => undefined)).toBeUndefined();
    expect(asked).toEqual([]);
    const h = renderToStaticMarkup(createElement(LedgerSessions, { days: 7, onOpenTask: () => undefined }));
    expect(h).toContain("即時の書き込みとランナーの記録の差");
    expect(h).not.toContain("読み込み中");
  });

  test("an open one reads its period, and an answer that comes after it was dropped is not shown", async () => {
    const { asked, read } = reader();
    const kept: unknown[] = [];
    readSessions(true, 14, read, (r) => kept.push(r));
    const dropped: unknown[] = [];
    readSessions(true, 30, read, (r) => dropped.push(r))!();
    await Bun.sleep(0);
    expect(asked).toEqual([14, 30]);
    expect(kept).toEqual([null, compare([])]);
    expect(dropped).toEqual([null]);
  });
});
