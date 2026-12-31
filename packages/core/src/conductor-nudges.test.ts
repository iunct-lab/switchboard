import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ask, ServerMessage, Task } from "@switchboard/protocol";
import { noticeAsks, type NoticeRecord } from "./asks-notices.ts";
import { movedOf, nudgesDue, shownOf } from "./conductor-nudges.ts";
import { Db } from "./db.ts";
import type { NudgeRow } from "./db/nudges.ts";
import { doneNudges, lookForNudges, nudgeList, raiseQuiet, readNudges, shownNudges } from "./server/conductor-nudges.ts";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const ask = (id: string, over: Partial<Ask> = {}, taskId: string | null = null) =>
  ({ id, kind: "stop", needs: "person", state: "open", deferred: null, at: 5, question: "どちら？", reason: "decision: 決める", task: taskId ? { id: taskId, title: taskId } : null, pbi: null, workspace: null, source: { label: "停止記録", url: null, taskId }, ...over }) as unknown as Ask;
const task = (id: string, over: Partial<Task> = {}) =>
  ({ id, title: `題 ${id}`, origin: "switchboard", shadowOf: null, archivedAt: null, reviewedAt: null, status: "done", outcome: "finished", judgingAt: null, scheduleId: null, stage: null, workspaceId: "ws", statusAt: 10, ...over }) as unknown as Task;
const due = (input: { asks?: Ask[]; tasks?: Task[]; all?: Task[]; recorded?: NudgeRow[]; first?: boolean }) => {
  const all = [...(input.all ?? []), ...(input.tasks ?? [])];
  return nudgesDue({ asks: input.asks ?? [], tasks: (input.tasks ?? []).map((t) => ({ task: t, text: `${"あ".repeat(60)}\n\n${"い".repeat(100)}` })), taskOf: (id) => all.find((t) => t.id === id) ?? null, recorded: input.recorded ?? [], first: input.first, now: 100 });
};
const row = (id: string, over: Partial<NudgeRow> = {}): NudgeRow => ({ id, kind: "turn", taskId: null, askId: null, scheduleId: null, workspaceId: null, title: id, detail: "", auto: false, at: 10, raisedAt: 100, raises: 1, readAt: null, doneAt: null, mark: "", goneAt: null, ...over });

test("the person's new questions become turn, stalled or queue nudges; those put off and automatic ones none; those of the first look are never told", () => {
  const add = due({
    asks: [
      ask("check:a@1"),
      ask("waitover:t:pr#1@9", { kind: "wait" }),
      ask("stop:task:t|stalled-resume||unknown|x@3"),
      ask("notice:queue-stall@7", { kind: "notice" }),
      ask("later", { deferred: "later" }),
      ask("auto", { needs: "auto" }),
    ],
  });
  expect(add.map((n) => [n.kind, n.askId])).toEqual([["turn", "check:a@1"], ["stalled", "waitover:t:pr#1@9"], ["stalled", "stop:task:t|stalled-resume||unknown|x@3"], ["queue", "notice:queue-stall@7"]]);
  expect(add[0]).toMatchObject({ id: "turn:check:a@1", detail: "どちら？", at: 5, raisedAt: 100, raises: 1, readAt: null, doneAt: null, auto: false });
  const seen = due({ asks: [ask("old", { kind: "wait" }, "t"), ask("other")], first: true });
  expect(seen.map((n) => [n.id, n.raises])).toEqual([["stalled:old", 0], ["turn:other", 0]]);
  // and keep nothing else of their Task back
  expect(shownOf([...seen, row("turn:new", { taskId: "t", askId: "new" })]).map((n) => n.id)).toEqual(["turn:new"]);
});

test("an ended Task is failed or done; one not judged, waiting, asking, hidden, reviewed, a shadow or the conductor is not told", () => {
  const add = due({
    tasks: [
      task("ok", { scheduleId: "sch" }),
      task("stage", { stage: { issue: 1, action: "implement", auto: true } } as unknown as Partial<Task>),
      task("err", { status: "error", outcome: "failed" }),
      task("judging", { judgingAt: 9 }),
      task("waits", { outcome: "waits" }),
      task("asks", { outcome: "needs_action" }),
      task("running", { status: "running", outcome: "unknown" }),
      task("archived", { archivedAt: 1 }),
      task("reviewed", { reviewedAt: 1 }),
      task("shadow", { shadowOf: "ok" }),
      task("conductor", { origin: "conductor" }),
    ],
  });
  expect(add.map((n) => [n.id, n.auto])).toEqual([["done:ok@10", true], ["done:stage@10", true], ["failed:err@10", false]]);
  expect(add[0]!.detail).toBe(`${"あ".repeat(60)} ${"い".repeat(59)}`);
});

test("one Task is told once, the first of stalled, failed, turn, done; what the person closed is not told again in other words", () => {
  const of = (kind: NudgeRow["kind"], over: Partial<NudgeRow> = {}) => row(`${kind}:t`, { kind, taskId: "t", askId: kind === "turn" || kind === "stalled" ? kind : null, mark: "10", ...over });
  const shown = (...rows: NudgeRow[]) => shownOf(rows).map((n) => n.kind);
  expect(shown(of("done"), of("turn"), of("failed"), of("stalled"))).toEqual(["stalled"]);
  expect(shown(of("turn"), of("failed"))).toEqual(["failed"]);
  expect(shown(of("done"), of("turn"))).toEqual(["turn"]);
  // closed by the person: nothing below it until the Task moves on
  expect(shown(of("turn"), of("failed", { doneAt: 50 }))).toEqual([]);
  expect(shown(of("turn", { mark: "20" }), of("failed", { doneAt: 50 }))).toEqual(["turn"]);
  // its question went away: the next question is told, the end the question was about is not
  expect(shown(of("turn"), of("stalled", { goneAt: 50 }))).toEqual(["turn"]);
  expect(shown(of("turn"), of("stalled", { doneAt: 50, goneAt: 60 }))).toEqual(["turn"]);
  expect(shown(of("done"), of("turn", { goneAt: 50 }))).toEqual([]);
  // those of no Task are each their own
  expect(shownOf([row("a"), row("b")]).map((n) => n.id)).toEqual(["a", "b"]);
});

test("a nudge closes once its question is no longer the person's, or its ended Task moved on, was reviewed or archived", () => {
  const tasks: Record<string, Task> = { same: task("same"), moved: task("moved", { statusAt: 11 }), reviewed: task("reviewed", { reviewedAt: 1 }), archived: task("archived", { archivedAt: 1 }) };
  const kept = [row("here", { askId: "here", at: 5 }), row("later", { askId: "later", at: 4, doneAt: 20 }), row("gone", { askId: "gone", doneAt: 20 }), row("put-off", { askId: "put-off" }), row("back", { askId: "back", at: 5, goneAt: 20 }), row("anew", { askId: "anew", at: 4, goneAt: 20 }), row("still-gone", { askId: "still-gone", goneAt: 20 }), ...["same", "moved", "reviewed", "archived", "missing"].map((id) => row(id, { kind: "done", taskId: id }))];
  expect(movedOf(kept, { asks: [ask("here"), ask("later"), ask("put-off", { deferred: "later" }), ask("back"), ask("anew")], taskOf: (id) => tasks[id] ?? null })).toEqual({
    placed: [{ id: "later", at: 5 }, { id: "gone", at: null }, { id: "put-off", at: null }, { id: "back", at: 5 }],
    close: ["moved", "reviewed", "archived", "missing"],
  });
});

function store() {
  dir = mkdtempSync(join(tmpdir(), "switchboard-nudges-"));
  const db = new Db(join(dir, "sb.db"));
  const sent: ServerMessage[] = [];
  return { db, sent, sc: { db, broadcast: (m: ServerMessage) => sent.push(m) } };
}
const newTask = (db: Db, id: string) => db.insertTask({ ...task(id), runner: "claude", cwd: "/x", scope: [], status: "idle", outcome: "unknown", executionMode: "local", cloudSession: null, sourceCloudTaskId: null, workspaceId: null, runnerSessionId: null, model: null, routing: null, budgetUsd: null, permissionMode: null, effort: null, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, titlePending: false, judgedResult: null, judgedReason: null, judgedBy: null, createdAt: 1, updatedAt: 1, statusAt: 1 } as Task);

test("raiseQuiet raises again what nothing moved on for the time; an ended one, a moved one and a closed one stay", () => {
  const { db, sc, sent } = store();
  newTask(db, "still");
  newTask(db, "moved");
  db.sqlite.query("UPDATE tasks SET status_at = 900 WHERE id = 'moved'").run();
  db.addNudge(row("still", { kind: "stalled", taskId: "still", mark: "1", readAt: 200 }));
  db.addNudge(row("queue", { kind: "queue", readAt: 200 }));
  db.addNudge(row("moved", { kind: "failed", taskId: "moved", mark: "1", readAt: 200 }));
  db.addNudge(row("done", { kind: "done", readAt: 200 }));
  db.addNudge(row("closed", { doneAt: 200 }));
  expect(raiseQuiet(sc, 1_000, 500, []).sort()).toEqual(["queue", "still"]);
  const by = Object.fromEntries(db.nudgesSince(0).map((n) => [n.id, [n.raises, n.readAt]]));
  expect(by).toEqual({ still: [2, null], queue: [2, null], moved: [1, 200], done: [1, 200], closed: [1, null] });
  expect(sent).toEqual([{ type: "nudges.updated", unread: 2 }]);
  // quiet since it moved for long enough now
  expect(raiseQuiet(sc, 1_400, 500, [])).toEqual(["moved"]);
});

test("raiseQuiet leaves a hands one that holds nothing and one with no question; the rest, and what names no question listed, are raised", () => {
  const { db, sc } = store();
  const hold = [{ number: 12, title: "t", url: "u" }];
  const asks = [
    ask("hands", { tier: "hands", holds: [] }),
    ask("none", { tier: "none", holds: [] }),
    ask("none-holding", { tier: "none", holds: hold }),
    ask("holding", { tier: "hands", holds: hold }),
    ask("now", { tier: "now", holds: [] }),
    ask("approval", { kind: "approval", tier: "now", holds: [] }),
    ask("permission", { reason: "permission: 実行してよいか", tier: "now", holds: [] }),
    ask("untiered", { tier: null, holds: [] }),
  ];
  for (const a of asks) db.addNudge(row(a.id, { askId: a.id, readAt: 200 }));
  db.addNudge(row("gone", { askId: "not-listed", readAt: 200 }));
  db.addNudge(row("end", { kind: "failed", readAt: 200 }));
  for (const now of [1_000, 2_000]) expect(raiseQuiet(sc, now, 500, asks).sort()).toEqual(["approval", "end", "gone", "holding", "now", "permission", "untiered"]);
  expect(db.nudgesSince(0).filter((n) => n.raises === 1).map((n) => n.id).sort()).toEqual(["hands", "none", "none-holding"]);
});

test("unread counts the ends that ran by themselves as one, and not an end already told in the conductor's conversation", () => {
  const { db, sc, sent } = store();
  newTask(db, "conductor");
  db.sqlite.query("UPDATE tasks SET origin = 'conductor' WHERE id = 'conductor'").run();
  db.appendEvent("conductor", { t: "conduct.return", taskId: "told", title: "t", status: "ok", asks: false, text: "", cut: false, endedAt: 1 });
  db.addNudge(row("a1", { kind: "done", taskId: "a", auto: true }));
  db.addNudge(row("a2", { kind: "done", taskId: "b", auto: true }));
  db.addNudge(row("mine", { kind: "done", taskId: "c" }));
  db.addNudge(row("told", { kind: "done", taskId: "told", at: 10 }));
  db.addNudge(row("turn", { auto: true }));
  expect(nudgeList(sc).unread).toBe(3);
  // it failed, or asks, and that is told too; what is raised again is news
  for (const kind of ["failed", "turn"] as const) {
    db.addNudge(row(kind + ":told", { kind, taskId: "told", at: 10 }));
    expect(nudgeList(sc).unread).toBe(3);
    db.raiseNudge(kind + ":told", 30, kind);
    expect(nudgeList(sc).unread).toBe(4);
    db.closeNudge(kind + ":told", 40);
  }
  // an end of the same Task after what was told is counted
  db.closeNudge("told", 20);
  db.addNudge(row("told-later", { kind: "done", taskId: "told", at: Date.now() + 60_000 }));
  expect(nudgeList(sc).unread).toBe(4);
  expect(readNudges(sc, ["a1", "turn"]).unread).toBe(3);
  expect(doneNudges(sc, ["a2", "mine"]).unread).toBe(1);
  expect(nudgeList(sc).nudges.map((n) => n.id).sort()).toEqual(["a1", "told-later", "turn"]);
  expect(nudgeList(sc).nudges[0]).not.toHaveProperty("mark");
  expect(sent).toEqual([{ type: "nudges.updated", unread: 3 }, { type: "nudges.updated", unread: 1 }]);
  // those gone or ended go after their time, but the record of a question still there stays
  db.addNudge(row("turn:q", { askId: "q", doneAt: 1 }));
  db.addNudge(row("turn:r", { askId: "r", doneAt: 1, goneAt: 1 }));
  db.pruneNudges(2);
  expect(db.nudgesSince(0).filter((n) => n.askId).map((n) => n.id)).toEqual(["turn:q"]);
});

/** Looks one after the other, each at the questions given, with one Task whose status never changes. */
function looks() {
  const { db } = store();
  newTask(db, "t");
  let now = 1_000;
  const look = async (...asks: Ask[]) => {
    now += 1_000;
    const lastAsks = { at: now, asks };
    await lookForNudges({ db, broadcast: () => {}, opts: { backlogAutoImport: true }, judgeStop: new AbortController(), lastAsks, currentAsks: async () => {} } as unknown as Parameters<typeof lookForNudges>[0], now);
    return shownNudges(db).map((n) => n.askId);
  };
  return { look, db, done: (id: string) => db.closeNudge(id, now) };
}

test("a look started over while the questions are read is the first look: what is already there is not told", async () => {
  const { look, db } = looks();
  await look();
  const lastAsks = { at: 2_500, asks: [ask("approval:t:1", { kind: "approval" }, "t")] };
  const currentAsks = async () => {
    await Bun.sleep(1);
    db.sqlite.query("DELETE FROM settings WHERE key = 'conductor.nudgeLook'").run();
  };
  await lookForNudges({ db, broadcast: () => {}, opts: { backlogAutoImport: true, afterCheckMs: 1 }, judgeStop: new AbortController(), lastAsks, currentAsks } as unknown as Parameters<typeof lookForNudges>[0], 3_000);
  expect(db.getSetting<unknown>("conductor.nudgeLook", null)).toEqual({ at: 2_500, since: 3_000 });
  expect(shownNudges(db)).toEqual([]);
});

test("while the Task's status stays, its next question is told once the one before is answered", async () => {
  const { look, done } = looks();
  await look();
  const [a, b, c] = ["1", "2", "3"].map((n) => ask(`approval:t:${n}`, { kind: "approval" }, "t")) as [Ask, Ask, Ask];
  expect(await look(a, b)).toEqual(["approval:t:1"]);
  expect(await look(b)).toEqual(["approval:t:2"]);
  // closed by the person: another question of the Task is not the same one
  done("turn:approval:t:2");
  expect(await look(b, c)).toEqual(["approval:t:3"]);
  await look();
  expect(await look(ask("waitover:t:pr#1@10", { kind: "wait" }, "t"))).toEqual(["waitover:t:pr#1@10"]);
  await look();
  expect(await look(ask("waitover:t:pr#1@20", { kind: "wait" }, "t"))).toEqual(["waitover:t:pr#1@20"]);
});

test("a question that came up anew under the same id is told again; one only missing for a moment is the same one", async () => {
  const { look, done } = looks();
  await look();
  const n = (at: number) => ask("notice:workspace:ws", { kind: "notice", at });
  expect(await look(n(5))).toEqual(["notice:workspace:ws"]);
  expect(await look()).toEqual([]);
  // the same one: open again as it was
  expect(await look(n(5))).toEqual(["notice:workspace:ws"]);
  done("turn:notice:workspace:ws");
  expect(await look(n(5))).toEqual([]);
  expect(await look()).toEqual([]);
  expect(await look(n(5))).toEqual([]);
  // settled, and came up anew: told though the person had closed the one before
  expect(await look()).toEqual([]);
  expect(await look(n(6))).toEqual(["notice:workspace:ws"]);
});

test("a held tag the person was done with is not told again after a restart, whose first look knows no hold", async () => {
  const { look, done } = looks();
  let record: NoticeRecord = {};
  const held = (note: { tag: string; title: string; body: string; at: number } | null) => {
    const r = noticeAsks({ unusable: [], tagCi: { note }, now: 1_000 }, record);
    record = r.record;
    return r.asks;
  };
  const note = { tag: "v1", title: "v1 を止めています", body: "b", at: 500 };
  await look();
  expect(await look(...held(note))).toEqual(["notice:promotion-tag-ci:v1"]);
  done("turn:notice:promotion-tag-ci:v1");
  expect(await look(...held(null))).toEqual([]);
  expect(await look(...held(note))).toEqual([]);
});

test("a question held back while another of its Task is told is told, unread and as of then, once that one is over", async () => {
  const { look, db } = looks();
  await look();
  const turn = ask("approval:t:1", { kind: "approval" }, "t");
  const wait = ask("waitover:t:pr#1@10", { kind: "wait", at: 10 }, "t");
  expect(await look(turn)).toEqual([turn.id]);
  expect(await look(turn, wait)).toEqual([wait.id]);
  // put off and there again next to the other one: still one line
  expect(await look({ ...turn, deferred: "blocked" }, wait)).toEqual([wait.id]);
  expect(await look(turn, wait)).toEqual([wait.id]);
  const held = db.nudgesSince(0).find((n) => n.askId === wait.id)!;
  expect(await look(turn)).toEqual([turn.id]);
  expect(shownNudges(db)[0]).toMatchObject({ readAt: null, raises: 1 });
  expect(shownNudges(db)[0]!.raisedAt).toBeGreaterThan(held.raisedAt);
  expect(raiseQuiet({ db, broadcast: () => 0 }, 1_000_000, 1, [])).toEqual([`turn:${turn.id}`]);
});

test("a question of the first look, and one the person closed long ago, stay untold over a moment's absence; its time moving while it is there changes nothing", async () => {
  const { look, db, done } = looks();
  const old = ask("old");
  const tag = (at: number) => ask("tag", { at });
  await look(old);
  expect(await look(old, tag(5))).toEqual(["tag"]);
  done("turn:tag");
  await look(old, tag(6));
  db.pruneNudges(Number.MAX_SAFE_INTEGER);
  expect(await look()).toEqual([]);
  expect(await look(old, tag(6))).toEqual([]);
  // 済み pressed on a line whose question is missing at that moment
  expect(await look(old, tag(7))).toEqual([]);
  const next = ask("next");
  expect(await look(old, tag(7), next)).toEqual(["next"]);
  await look(old, tag(7));
  done("turn:next");
  expect(await look(old, tag(7), next)).toEqual([]);
});

test("of two questions alike on a Task the one raised again stays the one told; the other counts from when it takes the place", async () => {
  const { look, db } = looks();
  await look();
  const [a, b, c] = [1, 2, 3].map((n) => ask(`approval:t:${n}`, { kind: "approval" }, "t")) as [Ask, Ask, Ask];
  const at = (x: Ask) => db.nudgesSince(0).find((n) => n.askId === x.id)!.raisedAt;
  await look(a);
  expect(await look(a, b, c)).toEqual([a.id]);
  raiseQuiet({ db, broadcast: () => 0 }, at(b) + 1, 0, []);
  expect(shownNudges(db).map((n) => [n.askId, n.raises])).toEqual([[a.id, 2]]);
  expect(await look(a, b, c)).toEqual([a.id]);
  const last = at(b);
  expect(await look(b, c)).toEqual([b.id]);
  expect(at(b)).toBeGreaterThan(last);
});

test("an end not told because of a question of that end is not told when the question is long gone", async () => {
  const { look, db } = looks();
  await look();
  const n = { taskId: "t", scheduleId: null, workspaceId: null, title: "t", detail: "", auto: false, at: 1, raisedAt: 1, raises: 1, readAt: null, doneAt: null, mark: "1" };
  db.addNudge({ ...n, id: "done:t@1", kind: "done", askId: null, goneAt: null });
  db.addNudge({ ...n, id: "turn:q", kind: "turn", askId: "q", goneAt: 2 });
  db.pruneNudges(Number.MAX_SAFE_INTEGER);
  expect(shownNudges(db)).toEqual([]);
  db.closeNudge("done:t@1", 3);
  db.pruneNudges(Number.MAX_SAFE_INTEGER);
  db.pruneNudges(Number.MAX_SAFE_INTEGER);
  expect(db.nudgesSince(0)).toEqual([]);
});
