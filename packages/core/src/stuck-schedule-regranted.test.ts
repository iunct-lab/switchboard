// The person answers grant G on a schedule's latest stop, then the same stop is reported again with grant H. The question
// reads as unanswered (reduceStops), so the schedule's hold (stuckSchedule) should still stand, as it does with no answer.
import { describe, expect, test } from "bun:test";
import { StopRecord } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import { reduceStops, stuckSchedule } from "./stops.ts";

const G = "git push を origin の sb/x にすることだけ許可します";
const H = "git push を origin の sb/y にすることだけ許可します";

const rec = (taskId: string, at: number, grant: string, answer: StopRecord["answer"] = null) =>
  StopRecord.parse({ id: `${taskId}/s`, work: { workspaceId: "w", issue: null, taskId, scheduleId: "sc" }, op: "git push", target: "origin", reason: "permission", evidence: "refused", state: "waiting", grant, answer, at });

function read(records: StopRecord[]) {
  const db = { recentScheduleTaskIds: () => ["t2", "t1"], listStopRecords: () => records } as unknown as Db;
  const s = reduceStops(records)[0]!;
  return { next: s.next, answered: s.answered, held: stuckSchedule(db, { id: "sc", lastTaskId: "t2" }) !== null };
}

const UNANSWERED = { next: "decide" as const, answered: false, held: true };
const ANSWER = { ref: "seq:5", at: 300 };

describe("a schedule's stop reported again with another grant after an answer", () => {
  test("control: never answered", () => {
    expect(read([rec("t1", 100, G), rec("t2", 200, G), rec("t2", 400, H)])).toEqual(UNANSWERED);
  });

  test("grant G answered, then the stop asks for grant H", () => {
    expect(read([rec("t1", 100, G), rec("t2", 200, G), rec("t2", 300, G, ANSWER), rec("t2", 400, H, ANSWER)])).toEqual(UNANSWERED);
  });
});
