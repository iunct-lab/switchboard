import { describe, expect, test } from "bun:test";
import type { Ask, AskBatch, StopRecord, Task, TaskStatus } from "@switchboard/protocol";
import { approvalBatches, awsStillWaiting, batchKindOf, BatchAnswers } from "./approval-batch.ts";
import { resumeAwsSession } from "./aws-session.ts";
import { parseAskBlock, stopAskId } from "./asks.ts";
import { stopKey } from "./stops.ts";

describe("batchKindOf", () => {
  test("batchKindOf tells sso and deploy", () => {
    expect(batchKindOf({ id: "t1/stop", work: { workspaceId: null, issue: null, taskId: "t1" }, reason: "auth", op: "aws sso login", target: "profile", state: "waiting" })).toBe("sso");
    expect(batchKindOf({ id: "t1/stop", work: { workspaceId: null, issue: null, taskId: "t1" }, reason: "permission", op: "POST /api/daemon/promote", target: "main", state: "waiting" })).toBe("deploy");
    expect(batchKindOf({ id: "t1/stop", work: { workspaceId: null, issue: null, taskId: "t1" }, reason: "permission", op: "aws cloudformation deploy", target: "stack", state: "exhausted" })).toBe("deploy");
    expect(batchKindOf({ id: "t1/stop", work: { workspaceId: null, issue: null, taskId: "t1" }, reason: "permission", op: "gh stack merge", target: "PR #12", state: "waiting" })).toBeNull();
    // a resolved stop waits on nothing; a deploy word with another reason is not a refused deploy
    expect(batchKindOf({ id: "t1/stop", work: { workspaceId: null, issue: null, taskId: "t1" }, reason: "auth", op: "aws sso login", target: "profile", state: "resolved" })).toBeNull();
    expect(batchKindOf({ id: "t1/stop", work: { workspaceId: null, issue: null, taskId: "t1" }, reason: "decision", op: "sam deploy", target: "stack", state: "waiting" })).toBeNull();
  });
});

describe("BatchAnswers.turnEnded", () => {
  const task = (status: TaskStatus) => ({ id: "t1", status }) as Task;
  const run = async (...statuses: TaskStatus[]) => {
    const sent: string[] = [];
    let status = statuses[0]!;
    const batch = { id: "batch:sso", kind: "sso", asks: [{ taskId: "t2" }], loggingIn: null, deviceAuth: null } as unknown as AskBatch;
    const b = new BatchAnswers({ send: async (id) => void sent.push(id), task: () => task(status), stopRecords: () => [], batches: async () => [batch], deviceAuth: () => null, arm: () => undefined });
    b.pendingSso = { first: "t1", rest: ["t2"], at: 0 };
    const waits: boolean[] = [];
    for (const s of statuses) {
      status = s;
      await b.turnEnded("t1");
      waits.push(b.pendingSso !== null);
    }
    return { sent, waits };
  };

  test("the rest are sent on when the first Task is done; not when it errored", async () => {
    expect(await run("done")).toEqual({ sent: ["t2"], waits: [false] });
    expect(await run("error")).toEqual({ sent: [], waits: [false] });
    expect(await run("aborted")).toEqual({ sent: [], waits: [false] });
  });

  test("a background process left (or its notification running the next turn) keeps the wait; the rest go once it is done", async () => {
    expect(await run("background", "running", "background", "done")).toEqual({ sent: ["t2"], waits: [true, true, true, false] });
    expect(await run("background", "error")).toEqual({ sent: [], waits: [true, false] });
  });

  test("background processes lost with the runner end the wait without sending the rest on", async () => {
    const sent: string[] = [];
    const batch = { id: "batch:sso", kind: "sso", asks: [{ taskId: "t2" }], loggingIn: null, deviceAuth: null } as unknown as AskBatch;
    const b = new BatchAnswers({ send: async (id) => void sent.push(id), task: () => task("done"), stopRecords: () => [], batches: async () => [batch], deviceAuth: () => null, arm: () => undefined });
    b.pendingSso = { first: "t1", rest: ["t2"], at: 0 };
    expect(await b.turnEnded("t1", true)).toEqual([]);
    expect(sent).toEqual([]);
    expect(b.pendingSso).toBeNull();
  });
});

describe("BatchAnswers: the wait stays only while the login can still finish", () => {
  const batch = (...ids: string[]) => ({ id: "batch:sso", kind: "sso", asks: ids.map((taskId) => ({ taskId })), loggingIn: null, deviceAuth: null }) as unknown as AskBatch;
  const make = (status: () => TaskStatus, onBatches: () => void = () => {}, statusAt = 10) => {
    const sent: string[] = [];
    const b = new BatchAnswers({
      send: async (id) => void sent.push(id),
      task: (id) => ({ id, title: id, status: id === "t1" ? status() : "waiting", statusAt }) as Task,
      stopRecords: () => [],
      batches: async () => (onBatches(), [batch("t2")]),
      deviceAuth: (id) => (id === "t1" ? ({ url: "u", code: "c" } as never) : null),
      arm: () => undefined,
    });
    b.pendingSso = { first: "t1", rest: ["t2"], at: 5 };
    return { b, sent };
  };

  test("a background mark that comes after the turn's end, while the rest are being read, keeps the wait; the empty background sends them", async () => {
    let status: TaskStatus = "done";
    const { b, sent } = make(() => status, () => (status = "background"));
    expect(await b.turnEnded("t1")).toEqual([]);
    expect(sent).toEqual([]);
    expect(b.pendingSso).not.toBeNull();
    // the card still shows who logs in and the device code
    expect(b.decorate([batch("t1", "t2")])[0]).toMatchObject({ loggingIn: { taskId: "t1" }, deviceAuth: { code: "c" } });
    const again = make(() => "done");
    again.b.pendingSso = b.pendingSso;
    expect(await again.b.turnEnded("t1")).toEqual(["t2"]);
  });

  test("the Task sent to log in was aborted without a turn's end: the wait is dropped, and the batch can be pressed again", async () => {
    const { b, sent } = make(() => "aborted");
    expect(b.decorate([batch("t1", "t2")])[0]).toMatchObject({ loggingIn: null });
    expect(b.pendingSso).toBeNull();
    b.pendingSso = { first: "t1", rest: ["t2"], at: 5 };
    const r = await b.answer("batch:sso", undefined, undefined, undefined);
    expect(r.body).toMatchObject({ already: false });
    expect(sent).toEqual(["t2"]);
  });

  test("a Task that had failed before the click is the one being sent on: its status does not drop the wait", async () => {
    const { b } = make(() => "error", () => {}, 1);
    expect(b.decorate([batch("t1", "t2")])[0]).toMatchObject({ loggingIn: { taskId: "t1" } });
    expect((await b.answer("batch:sso", undefined, undefined, undefined)).body).toMatchObject({ already: true });
  });

  test("a turn that ended failed drops the wait even when the next turn already runs: nothing is sent when that one ends done", async () => {
    let status: TaskStatus = "running";
    const { b, sent } = make(() => status);
    expect(await b.turnEnded("t1", true)).toEqual([]);
    expect(b.pendingSso).toBeNull();
    status = "done";
    expect(await b.turnEnded("t1")).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a turn's end and an empty background together send the rest once; a lost background while the rest are read sends none", async () => {
    const both = make(() => "done");
    const [x, y] = await Promise.all([both.b.turnEnded("t1"), both.b.turnEnded("t1")]);
    expect([...x, ...y]).toEqual(["t2"]);
    expect(both.sent).toEqual(["t2"]);
    let lost!: BatchAnswers;
    const cut = make(() => "done", () => void lost.turnEnded("t1", true));
    lost = cut.b;
    expect(await cut.b.turnEnded("t1")).toEqual([]);
    expect(cut.sent).toEqual([]);
  });
});

describe("approvalBatches", () => {
  const task = (id: string, createdAt: number) => ({ id, title: id, status: "done", outcome: "needs_action", shadowOf: null, workspaceId: null, createdAt }) as Task;
  const refused = (taskId: string): StopRecord => ({ id: `${taskId}/p`, work: { workspaceId: null, issue: null, taskId }, op: "sam deploy", target: "stack", reason: "permission", evidence: "denied", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", at: 1000 }) as StopRecord;
  const listed = (over: Partial<Ask>) => ({ kind: "stop", state: "open", ...over }) as Ask;

  test("batch ask id is a listed one: a Task's question id is the listed question's own, and a Task tied to no listed question is in no batch", () => {
    const entries = ["t1", "t2", "t3"].map((id, n) => ({ task: task(id, n), records: [refused(id)] }));
    // t1's stop is listed as its own question (with the time its content took its form); t2's folded into its check; t3 has none listed
    const stopId = stopAskId({ key: stopKey(refused("t1")), contentAt: 777 });
    const asks = [listed({ id: stopId, task: { id: "t1", title: null } }), listed({ id: "check:t2", kind: "check", task: { id: "t2", title: null } }), listed({ id: "check:t3", kind: "check", state: "answered", task: { id: "t3", title: null } })];
    const [batch, ...rest] = approvalBatches(entries, asks);
    expect(rest).toEqual([]);
    // `stopId` is the stop's own version, also for t2 whose listed question is a check that does not move with the stop
    const own = (id: string) => stopAskId({ key: stopKey(refused(id)), contentAt: 1000 });
    expect(batch).toMatchObject({ id: "batch:deploy", asks: [{ taskId: "t1", askId: stopId, stopId: own("t1") }, { taskId: "t2", askId: "check:t2", stopId: own("t2") }] });
    expect(stopId).toMatch(/@777$/);
    // every id of the batch is an id of the list
    for (const a of batch!.asks) expect(asks.map((q) => q.id)).toContain(a.askId);
    // none listed at all: no batch
    expect(approvalBatches(entries, [])).toEqual([]);
    // a login waits for no version of a question: a Task whose stop is tied to no listed question stays in the sso batch
    const login = (id: string): StopRecord => ({ ...refused(id), op: "aws sso login", reason: "auth" });
    const sso = approvalBatches([{ task: task("t4", 4), records: [login("t4")] }], []);
    expect(sso).toMatchObject([{ id: "batch:sso", asks: [{ taskId: "t4" }] }]);
  });
});

describe("BatchAnswers: a chosen Task that left the batch", () => {
  test("a chosen Task that left the batch is 409 with the batch now, and send is not called", async () => {
    const sent: string[] = [];
    const batch = { id: "batch:deploy", kind: "deploy", asks: [{ askId: "stop:a@1", stopId: "stop:a@1", taskId: "t1", op: "sam deploy" }], loggingIn: null, deviceAuth: null } as unknown as AskBatch;
    const b = new BatchAnswers({ send: async (id) => void sent.push(id), task: () => null, stopRecords: () => [], batches: async () => [batch], deviceAuth: () => null, arm: () => undefined });
    // t2 was answered elsewhere since the card was drawn
    const r = await b.answer("batch:deploy", ["t1", "t2"], ["stop:a@1", "stop:b@1"], ["stop:a@1", "stop:b@1"]);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "問いが新しくなりました", batch });
    expect(sent).toEqual([]);
    // without the stop ids nothing is approved
    expect((await b.answer("batch:deploy", ["t1"], ["stop:a@1"], undefined)).status).toBe(400);
  });
});

describe("parseAskBlock", () => {
  test("parseAskBlock reads reasons and diff under 止めた場所", () => {
    const text = "**確認**: マージしてよいか\n**止めた場所**: PR #12 のマージ判定\n[聞く] セキュリティ: security:github（+40/-3）\n- [再チェック security] 未実施\n[聞く] rescue\n説明の行\n**選択肢**:\n- A: マージする";
    expect(parseAskBlock(text).place).toEqual({ text: "PR #12 のマージ判定", pr: 12, reasons: ["[聞く] セキュリティ: security:github（+40/-3）", "[再チェック security] 未実施", "[聞く] rescue"], diff: "+40/-3" });
    expect(parseAskBlock(text).choices).toEqual(["A: マージする"]);
    // reasons outside the place are not read
    expect(parseAskBlock("**確認**: x\n[聞く] セキュリティ\n**止めた場所**: PR #3").place?.reasons).toEqual([]);
    // a standalone diff summary under the place is read and does not end the reasons after it
    expect(parseAskBlock("**確認**: x\n**止めた場所**: PR #12\n+40/-3\n[聞く] セキュリティ: security:github").place).toEqual({ text: "PR #12", pr: 12, reasons: ["[聞く] セキュリティ: security:github"], diff: "+40/-3" });
  });
});

describe("BatchAnswers: the press arms only the oldest Task", () => {
  test("arms: the SSO press arms the oldest Task only, and the rest sent on after its turn are not armed", async () => {
    const armed: string[] = [];
    const sent: string[] = [];
    let status: TaskStatus = "waiting";
    const batch = { id: "batch:sso", kind: "sso", asks: [{ taskId: "t1" }, { taskId: "t2" }, { taskId: "t3" }], loggingIn: null, deviceAuth: null } as unknown as AskBatch;
    const b = new BatchAnswers({
      send: async (id) => void sent.push(id),
      task: (id) => ({ id, title: id, status: id === "t1" ? status : "waiting", statusAt: 0 }) as Task,
      stopRecords: () => [],
      batches: async () => [batch],
      deviceAuth: () => null,
      arm: (id) => void armed.push(id),
    });
    expect((await b.answer("batch:sso", undefined, undefined, undefined, true)).status).toBe(200);
    expect(armed).toEqual(["t1"]);
    expect(sent).toEqual(["t1"]);
    // the login ends with its turn: the rest are sent on, and none of them is armed
    status = "done";
    await b.turnEnded("t1");
    expect(sent).toEqual(["t1", "t2", "t3"]);
    expect(armed).toEqual(["t1"]);
  });

  test("arms: a press that did not come in as the screen's arms nothing", async () => {
    const armed: string[] = [];
    const batch = { id: "batch:sso", kind: "sso", asks: [{ taskId: "t1" }], loggingIn: null, deviceAuth: null } as unknown as AskBatch;
    const b = new BatchAnswers({ send: async () => undefined, task: (id) => ({ id, title: id, status: "waiting", statusAt: 0 }) as Task, stopRecords: () => [], batches: async () => [batch], deviceAuth: () => null, arm: (id) => void armed.push(id) });
    expect((await b.answer("batch:sso", undefined, undefined, undefined)).status).toBe(200);
    expect(armed).toEqual([]);
  });

  test("arms: the deploy press from the screen arms each Task the person chose", async () => {
    const armed: string[] = [];
    const batch = { id: "batch:deploy", kind: "deploy", asks: [{ taskId: "t1", askId: "stop:a@1", stopId: "stop:a@1", op: "deploy a" }, { taskId: "t2", askId: "stop:b@1", stopId: "stop:b@1", op: "deploy b" }], loggingIn: null, deviceAuth: null } as unknown as AskBatch;
    const b = new BatchAnswers({ send: async () => undefined, task: (id) => ({ id, title: id, status: "waiting", statusAt: 0 }) as Task, stopRecords: () => [], batches: async () => [batch], deviceAuth: () => null, arm: (id) => void armed.push(id) });
    expect((await b.answer("batch:deploy", ["t2"], ["stop:b@1"], ["stop:b@1"], true)).status).toBe(200);
    expect(armed).toEqual(["t2"]);
  });
});

describe("the AWS batch: a Bedrock Task whose AWS session is lost", () => {
  const awsStop = (taskId: string, target: string, state: StopRecord["state"] = "waiting", id = `${taskId}/aws-session`): StopRecord => ({ id, work: { workspaceId: null, issue: null, taskId }, op: "aws.login", target, reason: "auth", evidence: "fixed", safety: "before-effect", conditions: [], answer: null, actions: [], state, at: 1000 }) as StopRecord;
  // the turn ended on an error: the outcome is failed, not needs_action
  const errored = (id: string, createdAt: number, status: TaskStatus = "error") => ({ id, title: id, status, outcome: "failed", shadowOf: null, workspaceId: null, createdAt }) as Task;

  test("batchKindOf: the AWS session's stop is aws, a runner's own SSO stop is still sso, a resolved one is in no batch", () => {
    expect(batchKindOf(awsStop("t1", "claude"))).toBe("aws");
    expect(batchKindOf(awsStop("t1", "claude", "resolved"))).toBeNull();
    expect(batchKindOf(awsStop("t1", "claude", "waiting", "t1/sso"))).toBe("sso");
  });

  test("one batch per runner, the error Tasks included, and never in the SSO batch", () => {
    const entries = [
      { task: errored("a1", 1), records: [awsStop("a1", "claude")] },
      { task: errored("c1", 2), records: [awsStop("c1", "codex")] },
      { task: errored("a2", 3), records: [awsStop("a2", "claude")] },
      { task: errored("s1", 4), records: [awsStop("s1", "claude", "waiting", "s1/sso")] },
    ];
    const batches = approvalBatches(entries, []);
    expect(batches.map((b) => b.id)).toEqual(["batch:aws:claude", "batch:aws:codex"]);
    expect(batches[0]).toMatchObject({ kind: "aws", runner: "claude", asks: [{ taskId: "a1" }, { taskId: "a2" }] });
    expect(batches[1]).toMatchObject({ kind: "aws", runner: "codex", asks: [{ taskId: "c1" }] });
  });

  test("a Task running, stopped by the person, or whose AWS stop is resolved is in no batch", () => {
    const entries = [
      { task: errored("r1", 1, "running"), records: [awsStop("r1", "claude")] },
      { task: errored("x1", 2, "aborted"), records: [awsStop("x1", "claude")] },
      { task: errored("v1", 3), records: [awsStop("v1", "claude", "resolved")] },
    ];
    expect(approvalBatches(entries, [])).toEqual([]);
  });

  test("a runner's SSO stop on an error Task is still left out (its outcome is failed)", () => {
    const sso = { ...awsStop("e1", "claude", "waiting", "e1/sso") };
    expect(approvalBatches([{ task: errored("e1", 1), records: [sso] }], [])).toEqual([]);
  });

  test("resume: a Task that started running or was answered after the list was read is not sent on, the others are", async () => {
    const tasks = new Map([["a1", errored("a1", 1)], ["a2", errored("a2", 2)], ["a3", errored("a3", 3)]]);
    const records = new Map([["a1", [awsStop("a1", "claude")]], ["a2", [awsStop("a2", "claude")]], ["a3", [awsStop("a3", "claude")]]]);
    const handed: string[] = [];
    const stops: [string, string][] = [];
    const sent = await resumeAwsSession({
      waiting: async () => ["a1", "a2", "a3"],
      send: async (taskId, _text, opts) => {
        // while a1 was being sent, the person replied to a2 (it runs) and a3's stop was answered
        if (taskId === "a2") tasks.set("a2", errored("a2", 2, "running"));
        if (taskId === "a3") records.set("a3", [awsStop("a3", "claude", "resolved")]);
        opts.going();
        handed.push(taskId);
        opts.sent();
      },
      stillWaiting: (taskId, runner) => awsStillWaiting(tasks.get(taskId), records.get(taskId) ?? [], runner),
      stopOf: () => undefined,
      recordStop: (taskId, report) => void stops.push([taskId, report.state]),
    }, "claude");
    expect(handed).toEqual(["a1"]);
    expect(sent).toEqual(["a1"]);
    expect(stops).toEqual([["a1", "resolved"]]);
  });

  test("resume: a reply held for the Task's background processes leaves its stop open until it is handed over", async () => {
    const stops: [string, string][] = [];
    // held: send returns without handing over (neither going nor sent runs yet)
    await resumeAwsSession({ waiting: async () => ["b1"], send: async () => undefined, stillWaiting: () => true, stopOf: () => undefined, recordStop: (taskId, report) => void stops.push([taskId, report.state]) }, "claude");
    expect(stops).toEqual([]);
  });
});
