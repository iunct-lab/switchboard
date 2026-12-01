import { describe, expect, test } from "bun:test";
import type { Ask, StopRecord } from "@switchboard/protocol";
import { stopAskId } from "./asks.ts";
import { stopsAnswered } from "./stop-answer.ts";
import { reduceStops } from "./stops.ts";

const A = "PR #12 を判定の外でマージしてよい";
const rec = (over: Partial<StopRecord>): StopRecord => ({ id: "t1/s1", op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", safety: "before-effect", state: "waiting", conditions: [], actions: [], grant: A, answer: null, at: 1000, work: { workspaceId: null, issue: null, taskId: "t1" }, ...over }) as StopRecord;

/** The records after the borrowed grant is pressed on the input stop's card, the two stops at one op and target. */
const pressed = () => {
  const grantStop = rec({});
  const own = rec({ id: "t1/s2", reason: "input", grant: null, at: 2000 });
  const seen = [grantStop, own];
  const ask = { id: stopAskId(reduceStops(seen).find((s) => s.reason === "input")!), kind: "stop", grant: A } as Pick<Ask, "id" | "kind" | "grant">;
  const answers = stopsAnswered(ask, { kind: "grant", grant: A }, seen)!;
  // what tasks.send's markAnswered writes for the stops the reply answers
  return [...seen, ...seen.filter(answers).map((s) => ({ ...s, answer: { ref: "seq:9", at: 3000 }, at: 3000 }))];
};
const show = (records: StopRecord[]) => reduceStops(records).map((s) => ({ reason: s.reason, answered: s.answered, next: s.next }));
const by = (records: StopRecord[], reason: string) => reduceStops(records).find((s) => s.reason === reason)!;

describe("borrowed grant at the same op and target as the card's own stop", () => {
  test("after the press, the grant's stop reads as answered and the card's own stop stays open", () => {
    const after = pressed();
    expect(by(after, "input").answered).toBe(false);
    expect(by(after, "permission").answered).toBe(true);
  });

  test("the card's own question reported again under a new id is still asked", () => {
    // recordStop copies the newest answer at the same op and target onto the first record of a new id
    const after = [...pressed(), rec({ id: "t1/s3", reason: "input", grant: null, answer: { ref: "seq:9", at: 3000 }, at: 4000 })];
    expect(by(after, "input").next).toBe("decide");
  });
});
