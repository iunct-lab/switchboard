import { expect, test } from "bun:test";
import type { Nudge, NotifyRule } from "@switchboard/protocol";
import { shownOf } from "./conductor-nudges.ts";
import { hiddenBy } from "./conductor-rules.ts";
import type { NudgeRow } from "./db/nudges.ts";

const row = (id: string, over: Partial<NudgeRow> = {}): NudgeRow => ({ id, kind: "failed", taskId: null, askId: null, scheduleId: null, workspaceId: null, title: id, detail: "", auto: false, at: 10, raisedAt: 100, raises: 1, readAt: null, doneAt: null, mark: "", goneAt: null, ...over });
const rule = (when: NotifyRule["when"]): NotifyRule => ({ id: "r", text: "知らせ方", when, at: 1 });

const hidden = (when: NotifyRule["when"], n: Partial<Nudge> = {}, streak = 0, morning = false) => hiddenBy([rule(when)], row("n", n), () => streak, morning);

test("a rule hides only what its kinds, workspace and schedule name, and only with a count or the morning", () => {
  expect(hidden(null)).toBe(false);
  expect(hidden({ kinds: ["failed"] })).toBe(false);
  expect(hidden({ workspaceId: "ws_1" }, { workspaceId: "ws_1" })).toBe(false);
  expect(hidden({ only: "morning" })).toBe(true);
  expect(hidden({ only: "morning", kinds: ["done"] })).toBe(false);
  expect(hidden({ only: "morning", workspaceId: "ws_1" }, { workspaceId: "ws_1" })).toBe(true);
  expect(hidden({ only: "morning", workspaceId: "ws_1" }, { workspaceId: "ws_2" })).toBe(false);
  expect(hidden({ only: "morning", schedule: true }, { scheduleId: null })).toBe(false);
  expect(hidden({ only: "morning", schedule: true }, { scheduleId: "s" })).toBe(true);
  // the morning's view: the rules that keep something for the morning hide nothing
  expect(hidden({ only: "morning" }, {}, 0, true)).toBe(false);
});

test("a count hides a schedule's failures until that many in a row, and nothing else", () => {
  const when: NotifyRule["when"] = { streak: 3 };
  expect(hidden(when, { scheduleId: "s" }, 2)).toBe(true);
  expect(hidden(when, { scheduleId: "s", kind: "stalled" }, 2)).toBe(true);
  // a failed run that was sent on counts as none, and its failure stays kept back
  expect(hidden(when, { scheduleId: "s", kind: "failed" }, 0)).toBe(true);
  // a run that waits has not failed: no third failure would bring it out
  expect(hidden(when, { scheduleId: "s", kind: "stalled" }, 0)).toBe(false);
  expect(hidden(when, { scheduleId: "s" }, 3)).toBe(false);
  // nothing fails in a row where no schedule ran it, and an end or a question is no failure
  expect(hidden(when, { scheduleId: null }, 0)).toBe(false);
  expect(hidden(when, { scheduleId: "s", kind: "done" }, 0)).toBe(false);
  expect(hidden(when, { scheduleId: "s", kind: "turn" }, 0)).toBe(false);
  expect(hidden({ streak: 3, only: "morning" }, { scheduleId: "s" }, 2, true)).toBe(true);
  expect(hidden({ streak: 3, only: "morning" }, { scheduleId: "s" }, 3, true)).toBe(false);
});

test("a hidden nudge holds no other of its Task back, unless the person closed it before", () => {
  const failed = row("failed", { taskId: "t", mark: "1" });
  const turn = row("turn", { kind: "turn", taskId: "t", askId: "q", mark: "1" });
  const done = row("done", { kind: "done", taskId: "t", mark: "1" });
  const hide = (...ids: string[]) => (n: NudgeRow) => ids.includes(n.id);
  const told = (rows: NudgeRow[], h: (n: NudgeRow) => boolean) => shownOf(rows, h).map((n) => n.id);
  expect(told([failed, turn], hide())).toEqual(["failed"]);
  expect(told([failed, turn], hide("failed"))).toEqual(["turn"]);
  // a question never told keeps no end of its Task from being news, there or gone
  expect(told([turn, done], hide("turn"))).toEqual(["done"]);
  expect(told([{ ...turn, goneAt: 5 }, done], hide("turn"))).toEqual(["done"]);
  expect(told([{ ...failed, doneAt: 5 }, turn], hide("failed"))).toEqual([]);
});
