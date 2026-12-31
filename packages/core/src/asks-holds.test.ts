import { describe, expect, test } from "bun:test";
import type { Ask, BacklogItem, BacklogPrereq } from "@switchboard/protocol";
import { rankAsks, unanswered } from "./asks.ts";
import { holdsOf } from "./asks-holds.ts";
import { toItem } from "./backlog-item.ts";
import { withConfirmDecisions } from "./backlog-waits.ts";

const CHECK = "- [ ] 実機で見る（利用者確認: PC で見る）";
const url = (n: number) => `https://github.com/o/r/issues/${n}`;
const pre = (number: number, state: BacklogPrereq["state"] = "pending"): BacklogPrereq => ({ number, kind: "issue", need: "done", state, via: [], confirming: false });
/** A PBI as the store builds it, from its body, Status and Tasks, with the prerequisites read onto it. */
const pbi = (number: number, over: { check?: boolean | string; status?: string; tasks?: [number, number]; prereqs?: BacklogPrereq[] } = {}): BacklogItem => {
  const [total, done] = over.tasks ?? [1, 1];
  const raw = { number, title: `PBI ${number}`, url: url(number), createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z", body: `## 到達点 / 受け入れ条件\n${over.check ? (over.check === true ? CHECK : over.check) : "- [ ] テストが通る"}\n`, labels: { nodes: [{ name: "type:pbi" }] }, subIssuesSummary: { total, completed: done, doneAt: null }, projectItems: { nodes: [{ project: { number: 1 }, fieldValues: { nodes: [{ name: over.status ?? "In progress", field: { name: "Status" } }] } }] } };
  return { ...toItem(raw, 1, { id: "w", name: "w" }), prereqs: over.prereqs ?? [] };
};
/** The question of PBI `number`, whose answer does not close it. */
const askOf = (number: number): Ask => ({ ...unanswered, id: `stop:${number}`, kind: "stop", needs: "person", state: "open", tier: "hands", at: 1, changedAt: 1, workspace: { id: "w", name: "w" }, pbi: { number, title: "t", url: url(number) }, issue: null, task: null, reason: "auth", question: null, choices: [], recommendation: null, next: null, source: { label: "", url: null, taskId: null }, route: "task", conditions: [] });
const holds = (items: BacklogItem[], number = 6881) => rankAsks([askOf(number)], items)[0]!.holds.map((p) => p.number);

describe("holds: the PBIs that go on with no hand of the person once the question's work is done", () => {
  test("a PBI with no user check left that waits for it directly counts, with its title and page", () => {
    const [a] = rankAsks([askOf(6881)], [pbi(10, { status: "Ready", tasks: [2, 0], prereqs: [pre(6881)] })]);
    expect(a!.holds).toEqual([{ number: 10, title: "PBI 10", url: url(10) }]);
  });

  test("none counts in the shape of the five PBIs seen: each has a user check left, or waits only for one that is not counted", () => {
    const items = [
      pbi(6881, { tasks: [10, 10], check: true }),
      // checks alone left, so it is met as a prerequisite
      pbi(6306, { status: "In review", tasks: [4, 4], check: true, prereqs: [pre(6881)] }),
      // a Task is still open: its check is not asked yet, and is left all the same
      pbi(4043, { tasks: [6, 5], check: true, prereqs: [pre(6306, "met"), pre(6881)] }),
      pbi(4044, { tasks: [9, 9], check: true, prereqs: [pre(4043)] }),
      // no user check of its own: it waits only for one that is not counted
      pbi(4046, { tasks: [6, 6], prereqs: [pre(4043)] }),
    ];
    expect(items[2]!.confirmations).toEqual([]);
    expect(holds(items)).toEqual([]);
  });

  test("a PBI that waits for one that is not counted is not counted: only those naming the question's numbers are", () => {
    const items = [pbi(10, { check: true, prereqs: [pre(6881)] }), pbi(11, { prereqs: [pre(10)] })];
    expect(holds(items)).toEqual([]);
  });

  test("a PBI with another prerequisite or wait unmet does not start yet; a met one is no matter", () => {
    const other = pbi(10, { prereqs: [pre(6881), pre(7000)] });
    const waited = { ...pbi(11, { prereqs: [pre(6881)] }), waits: [{ number: 7001, kind: "pr" as const, open: true, state: "pending" as const, reason: "prerequisite" as const, pbi: null }] };
    const met = pbi(12, { prereqs: [pre(6881), pre(7000, "met")] });
    expect(holds([other, waited, met])).toEqual([12]);
  });

  test("a PBI on hold, with a decision open or whose date has not come does not start by itself; one whose date came does", () => {
    const of = (number: number, more: Partial<BacklogItem>) => ({ ...pbi(number, { prereqs: [pre(6881)] }), ...more });
    const date = (met: boolean) => ({ waitsUntil: { at: "2026-10-01T00:00:00Z", met } });
    expect(holds([of(10, { onHold: true }), of(11, { stage: "needs-decision" }), of(12, date(false)), of(13, date(true))])).toEqual([13]);
  });

  test("a PBI held by another question's unconfirmed recommendation waits for the person; one held by this question alone does not", () => {
    const of = (number: number, unconfirmed: number[]) => ({ ...pbi(number, { status: "Ready", tasks: [2, 0], prereqs: [pre(6881)] }), unconfirmed });
    expect(holds([of(10, [15]), of(11, [6881]), of(12, [])])).toEqual([11, 12]);
  });

  test("a check line answered by decisions is no hand of the person once they are all made, and is until then", () => {
    const by = (number: number, ...of: number[]) => pbi(number, { status: "Ready", tasks: [2, 0], check: `- [ ] 決めたとおり（利用者確認: 回答で確かめる ${of.map((n) => `#${n}`).join(", ")} — 回答）`, prereqs: [pre(6881)] });
    const items = [by(10, 12), by(11, 13), by(14, 12, 13), by(15, 99), pbi(16, { status: "Ready", tasks: [2, 0], check: true, prereqs: [pre(6881)] })];
    // the first is decided, the second still asks, and one named by no target is not stored
    withConfirmDecisions(items, new Map([[12, { labels: [] }], [13, { labels: ["needs-decision"] }]]) as unknown as Parameters<typeof withConfirmDecisions>[1]);
    expect(holds(items)).toEqual([10]);
  });

  test("a PBI whose last stage Task waits for a reply, or stopped the same way again, does not go on by itself", () => {
    const at = Date.parse("2026-10-01T00:00:00Z");
    const later = "2026-10-02T00:00:00Z";
    const last = (outcome: "needs_action" | null) => ({ id: "task_x", title: "実装", status: "done", outcome, action: "complete", reviewedAt: null, updatedAt: at, started: true, resumeAt: null }) as unknown as NonNullable<BacklogItem["lastTask"]>;
    const stop = (condition: string) => [{ work: { taskId: "task_x" }, state: "waiting", count: 2, lastAt: at, changes: [], conditions: [{ key: condition, value: "open", met: false }], actions: [] }] as unknown as BacklogItem["stopSummary"];
    const of = (number: number, more: Partial<BacklogItem>) => ({ ...pbi(number, { tasks: [2, 1], prereqs: [pre(6881)] }), ...more });
    const items = [
      of(10, { lastTask: last("needs_action") }),
      of(11, { lastTask: last("needs_action"), answeredAt: later }),
      of(12, { lastTask: last("needs_action"), waitsAt: later }),
      of(13, { lastTask: last(null), stopSummary: stop("other") }),
      of(14, { lastTask: last(null), stopSummary: stop("issue#6881") }),
      // the gate holds it for now: the prerequisite's end is what lets it go
      of(15, { lastTask: last(null), autoHeld: { previousTaskId: "task_x" } as unknown as BacklogItem["autoHeld"] }),
    ];
    // answered since, let go by its waits, stopped for this very work, or held by the gate alone: these go on
    expect(holds(items)).toEqual([11, 12, 14, 15]);
  });

  test("holdsOf keeps only what unblocks and waiting name", () => {
    const items = [pbi(10, { prereqs: [pre(6881)] }), pbi(11, { prereqs: [pre(6881)] })];
    const a = askOf(6881);
    expect(holdsOf({ ...a, unblocks: [{ number: 10, title: "t", url: "u" }] }, items).map((p) => p.number)).toEqual([10]);
    expect(holdsOf(a, items)).toEqual([]);
  });
});
