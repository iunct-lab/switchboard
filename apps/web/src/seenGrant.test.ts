import { describe, expect, test } from "bun:test";
import { AskAnswerInput } from "@switchboard/protocol";
import { seenGrantOf } from "./api/asks.ts";

const task = { id: "t1", title: "t" } as never;
describe("seenGrantOf", () => {
  test("a Task's stop and a Task's check send the grant they showed, null when none", () => {
    expect(seenGrantOf({ kind: "stop", task, issue: null, grant: "git push を許可します" })).toBe("git push を許可します");
    expect(seenGrantOf({ kind: "stop", task, issue: null, grant: null })).toBeNull();
    expect(seenGrantOf({ kind: "check", task, issue: null, grant: "x" })).toBe("x");
  });
  test("other questions send none", () => {
    expect(seenGrantOf({ kind: "approval", task, issue: null, grant: null })).toBeUndefined();
    expect(seenGrantOf({ kind: "check", task, issue: { number: 3 } as never, grant: null })).toBeUndefined();
    expect(seenGrantOf({ kind: "decision", task: null, issue: { number: 3 } as never, grant: null })).toBeUndefined();
  });
  test("an empty grant goes as it is", () => {
    expect(seenGrantOf({ kind: "stop", task, issue: null, grant: "" })).toBe("");
    expect(AskAnswerInput.safeParse({ id: "stop:x@1", answer: { kind: "text", text: "続けて" }, seenGrant: "" }).success).toBe(true);
  });
});
