import { beforeAll, expect, test } from "bun:test";
import type { ConductorWatch, WatchQueueWorkspace } from "@switchboard/protocol";
import { patrolText, watchAsOf, watchLines } from "./conductorWatch.ts";

beforeAll(() => {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
});

const workspace = (over: Partial<WatchQueueWorkspace> = {}): WatchQueueWorkspace => ({ workspaceId: "ws", name: "demo", running: { count: 0, tasks: [] }, next: null, stopped: { count: 0, items: [] }, asks: 0, ...over });
const watch = (over: Partial<ConductorWatch> = {}): ConductorWatch => ({
  at: 1,
  queue: { enabled: true, stalledSince: null, workspaces: [] },
  working: { count: 0, tasks: [] },
  stalled: { count: 0, tasks: [] },
  schedules: { count: 0, failed: [] },
  asked: { count: 0, tasks: [] },
  ...over,
});
const said = (w: ConductorWatch) => watchLines(w).map((l) => [l.key, l.title, l.parts.map((p) => p.text).join(" ")]);
const pbi = (number: number) => ({ workspaceId: "ws", number, title: `PBI ${number}` });

test("a line for each queue's workspace and each section, with what it holds and where each row leads", () => {
  const lines = watchLines(
    watch({
      queue: {
        enabled: true,
        stalledSince: null,
        workspaces: [workspace({ running: { count: 2, tasks: [{ ...pbi(7), action: "complete", taskId: "tk_7" }, { ...pbi(8), action: "to-tasks", taskId: "tk_8" }] }, next: { ...pbi(9), action: "complete" }, stopped: { count: 2, items: [{ ...pbi(5), why: "前提待ち: #5（#4）" }, { ...pbi(6), why: "まだ Ready でない: #6（判断待ち）" }] }, asks: 3 })],
      },
      stalled: { count: 1, tasks: [{ taskId: "tk_s", title: "状況タブの調査", workspaceId: "ws", detail: "応答がありません", at: 2 }] },
      schedules: { count: 1, failed: [{ scheduleId: "sch", title: "依存の検査", workspaceId: "ws", taskId: "tk_f", streak: 2, why: "最後の回が失敗しました", at: 3 }] },
      working: { count: 25, tasks: [{ taskId: "tk_w", title: "長い集計", workspaceId: null, status: "running", since: 4 }] },
      asked: { count: 2, tasks: [{ taskId: "tk_a", title: "頼んだ調べ", workspaceId: "ws", status: "running", ended: false, at: 5 }, { taskId: "tk_b", title: "終わった調べ", workspaceId: "ws", status: "done", ended: true, at: 6 }] },
    }),
  );
  expect(lines.map((l) => [l.key, l.title, l.parts.map((p) => p.text).join(" ")])).toEqual([
    ["queue:ws", "バックログ demo", "進行 #7・#8 次 #9 止まり 2: #5 前提待ち ほか 1 件 あなた待ち 3"],
    ["stalled", "止まったままの Task 1", ""],
    ["schedules", "定期実行の失敗 1", ""],
    ["work", "動いている Task 25・指揮を通して頼んだ仕事 2", ""],
  ]);
  const [queue, stalled, schedules, work] = lines;
  expect(queue!.items.map((i) => [i.pbi?.number, i.taskId])).toEqual([[7, "tk_7"], [8, "tk_8"], [9, null], [5, null], [6, null]]);
  expect(queue!.items[3]!.sub).toContain("前提待ち: #5（#4）");
  expect(stalled!.items).toMatchObject([{ taskId: "tk_s", text: "状況タブの調査", sub: "応答がありません" }]);
  expect(schedules!.items).toMatchObject([{ taskId: "tk_f", text: "依存の検査", sub: "2 回続けて・最後の回が失敗しました" }]);
  expect(work!.items.map((i) => i.taskId)).toEqual(["tk_w", "tk_a", "tk_b"]);
  // only the first ones are listed: the rest are said as a number
  expect([queue!.more, stalled!.more, work!.more]).toEqual([0, 0, 24]);
});

test("a section with nothing says 0, and a queue with nothing queued or turned off says so", () => {
  expect(said(watch())).toEqual([
    ["queue", "バックログ", "キューに項目はありません"],
    ["stalled", "止まったままの Task 0", ""],
    ["schedules", "定期実行の失敗 0", ""],
    ["work", "動いている Task 0・指揮を通して頼んだ仕事 0", ""],
  ]);
  expect(said(watch({ queue: { enabled: false, stalledSince: null, workspaces: [workspace()] } }))[0]).toEqual(["queue:ws", "バックログ demo", "進行 0 次 なし 止まり 0 あなた待ち 0 キューは止めてあります"]);
  // starts nothing new, though no item says why
  const stuck = watch({ at: 5 * 60_000, queue: { enabled: true, stalledSince: 60_000, workspaces: [workspace({ next: { ...pbi(9), action: "complete" } })] } });
  expect(watchLines(stuck)[0]).toMatchObject({ dot: "ok", parts: [{}, {}, {}, {}, { text: "新しく始められていない（4 分前から）" }] });
});

test("with no kept read yet, the queue and the stalled Tasks are being gathered and are not said as 0", () => {
  const w = watch({ at: null, schedules: { count: 0, failed: [] } });
  expect(said(w).slice(0, 2)).toEqual([
    ["queue", "バックログ", "集めています"],
    ["stalled", "止まったままの Task", "集めています"],
  ]);
  expect(said(w)[2]).toEqual(["schedules", "定期実行の失敗 0", ""]);
  expect(watchAsOf(null, 10)).toBe("集めています");
});

test("the head says how old the kept read is, and the patrol line when it last looked, looks next and why it failed", () => {
  const now = Date.parse("2026-01-10T12:00:00+09:00");
  expect(watchAsOf(now - 3 * 60_000, now)).toBe("3 分前の時点");
  expect(watchAsOf(now - 2 * 3_600_000, now)).toBe("2 時間前の時点");
  expect(patrolText({ lastAt: now - 3_600_000, nextAt: now + 2 * 3_600_000, error: null }, now)).toBe("見回り: 最後 11:00・次 14:00");
  expect(patrolText({ lastAt: null, nextAt: null, error: null }, now)).toBe("見回り: 最後 まだ・次 予定なし");
});
