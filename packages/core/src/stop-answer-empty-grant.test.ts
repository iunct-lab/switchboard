// A stop reported with an empty grant shows none on its card; words to the check it folds into have to answer it.
import { describe, expect, test } from "bun:test";
import type { StopRecord } from "@switchboard/protocol";
import { answersOf, stopAskId } from "./asks.ts";
import { stopsAnswered } from "./stop-answer.ts";
import { reduceStops } from "./stops.ts";

const rec: StopRecord = { id: "t1/s1", work: { workspaceId: null, issue: null, taskId: "t1" }, op: "choose", target: "name", reason: "input", evidence: "asked", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant: "", at: 1000 };
const words = { kind: "questions" as const, answers: [{ choices: ["A"] }] };

describe("words to a check, a stop with an empty grant", () => {
  test("the stop offers no grant, so the check it folds into shows none", () => {
    const [s] = reduceStops([rec]);
    expect(answersOf({ kind: "stop", needs: "person", state: "open", grant: s!.grant, choices: [], questions: [], blockers: [], proceeding: false })).toEqual(["text"]);
  });
  test("is answered by words to that check (seen grant: none)", () => {
    const answers = stopsAnswered({ id: "check:t1:1", kind: "check", grant: null }, words, [rec], new Set([rec.id]), null)!;
    expect(answers).not.toBeNull();
    expect(answers(rec)).toBe(true);
  });
  test("is answered by words to another stop's card of the Task (the card shows no grant)", () => {
    const own = { ...rec, id: "t1/s0", op: "pick", target: "file", grant: null, at: 500 };
    const records = [own, rec];
    const card = reduceStops(records).find((x) => x.op === "pick")!;
    const answers = stopsAnswered({ id: stopAskId(card), kind: "stop", grant: null }, { kind: "text", text: "a.md" }, records, new Set([own.id, rec.id]), null)!;
    expect(answers).not.toBeNull();
    expect([own, rec].map(answers)).toEqual([true, true]);
  });
});

