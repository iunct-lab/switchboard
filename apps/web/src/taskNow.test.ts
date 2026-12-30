import { describe, expect, test } from "bun:test";
import type { Ask, ChainStep, WaitRecord, Task, TaskOutcome, TaskOverview, TaskStatus, WaitChain } from "@switchboard/protocol";
import { askJobRows, chainRows, firstTab, holdingRows, jobTail, nowRows, oddWaits, pbiHoldRows } from "./taskNow.ts";
import { issueLinkTarget } from "./issueLink.ts";
import { waitsOf } from "../../../packages/core/src/waits.ts";

const NOW = Date.UTC(2026, 11, 3, 3, 0, 0);
const WS = "ws_a";
const task = (status: TaskStatus, outcome: TaskOutcome, over: Partial<Task> = {}) => ({ status, outcome, reviewedAt: null, queuedAt: null, resumeAt: null, executionMode: "local" as const, ...over });
const overview = (summary: TaskOverview["summary"], sinceSummary = 0): TaskOverview => ({
  what: { firstRequest: "最初の依頼", stage: null, runner: "claude", model: null, backlog: null, backlogMissing: false },
  now: null,
  counts: { turns: 3, tools: 120, toolFailures: 4, elapsedMs: 3_725_000, waitedMs: 90_000, stops: 2, denials: 1 },
  notable: [],
  turns: [],
  lastSeq: 10,
  summary,
  sinceSummary,
  chains: [],
  jobs: [],
  holding: null,
  stopUnread: null,
});
const stored = (over: Partial<NonNullable<TaskOverview["summary"]>> = {}): NonNullable<TaskOverview["summary"]> => ({
  summary: { now: "レビューの返事を待っている", next: "返事が来たら直す", done: ["型を足した", "テストを書いた"], changes: [] },
  seq: 10,
  at: NOW,
  by: { runner: "claude", model: "claude-haiku-5-5" },
  error: null,
  errorAt: null,
  ...over,
});

describe("最初のタブ", () => {
  test("a Task that needs the person or is on hold opens on 「いま」; one that runs or has ended opens on the conversation", () => {
    expect(firstTab(task("done", "needs_action"))).toBe("now"); // 要対応
    expect(firstTab(task("waiting", "finished"))).toBe("now"); // an open approval
    expect(firstTab(task("done", "failed"))).toBe("now");
    expect(firstTab(task("done", "waits"))).toBe("now"); // 待機中
    expect(firstTab(task("running", "needs_action"))).toBe("chat"); // 実行中
    expect(firstTab(task("done", "finished"))).toBe("chat"); // 終了
    expect(firstTab(task("done", "needs_action", { reviewedAt: 5 }))).toBe("chat"); // 確認済み = 終了
    expect(firstTab(task("aborted", "needs_action"))).toBe("chat");
  });

  test("an ended Task whose PBI still waits opens on 「いま」; with no hold, or the PBI closed (the API says null), the conversation", () => {
    expect(firstTab(task("done", "finished"), { keys: ["pr#9"] })).toBe("now");
    expect(firstTab(task("done", "finished"), null)).toBe("chat");
    expect(firstTab(task("done", "finished"), undefined)).toBe("chat");
    expect(firstTab(task("done", "finished"), { keys: [] })).toBe("chat");
    expect(firstTab(task("running", "needs_action"), { keys: ["pr#9"] })).toBe("now"); // a hold never takes 「いま」 away from a Task that has it
    expect(firstTab(task("done", "finished", { executionMode: "cloud" }), { keys: ["pr#9"] })).toBe("chat");
  });

  test("a Cloud Task has no records to make the situation from: the conversation", () => {
    expect(firstTab(task("done", "needs_action", { executionMode: "cloud" }))).toBe("chat");
  });
});

describe("「いま」の行", () => {
  test("the state's word, and the summary's conclusion, what is done, what comes next, who wrote it and how far the record went since", () => {
    const r = nowRows(task("done", "waits"), overview(stored(), 7), NOW);
    expect(r.state).toBe("待機中");
    expect(r.headline).toBe("レビューの返事を待っている");
    expect(r.done).toEqual(["型を足した", "テストを書いた"]);
    expect(r.next).toBe("返事が来たら直す");
    expect(r.stamp).toEqual({ by: "claude-haiku-5-5 · 12:00 時点", since: "このあと 7 回進んでいます" });
    expect(r.failure).toBeNull();
    expect(nowRows(task("done", "needs_action"), overview(stored()), NOW).state).toBe("要対応");
  });

  test("with no summary — not read yet, none made — only the state's word stands and nothing throws", () => {
    for (const o of [null, overview(null)]) {
      expect(nowRows(task("done", "needs_action"), o, NOW)).toEqual({ state: "要対応", headline: null, done: [], next: null, stamp: null, failure: null, stopUnread: null });
    }
  });

  test("a summary that failed says why, and a failed first try (no sentences) still gives the state", () => {
    const failed = nowRows(task("done", "waits"), overview(stored({ error: "時間切れ", errorAt: NOW })), NOW);
    expect(failed.failure).toBe("要約を作れませんでした（時間切れ）");
    expect(failed.headline).toBe("レビューの返事を待っている");
    const none = nowRows(task("done", "waits"), overview({ ...stored({ error: "時間切れ", errorAt: NOW }), summary: null }), NOW);
    expect(none).toMatchObject({ state: "待機中", headline: null, done: [], next: null, failure: "要約を作れませんでした（時間切れ）" });
  });
});

test("a Task whose wait is past its limit is 要対応 in the lists, and 「いま」 says the same", () => {
  const now = 1_000_000;
  const t = { status: "done" as const, outcome: "waits" as const, reviewedAt: null, queuedAt: null, resumeAt: null, waits: [{ kind: "depends" as const, key: "pr#1", label: "PR #1", since: 0, until: now - 1 }] };
  expect(nowRows(t, null, now).state).toBe("要対応");
});

const HOUR = 3_600_000;
const wait = (key: string, label = key, url: string | null = null): ChainStep => ({ kind: "wait", wait: { kind: "depends", key, label, since: NOW - 2 * HOUR }, url });
const chain = (key: string, steps: ChainStep[], from: WaitChain["from"] = "task"): WaitChain => ({ from, key, steps });
const peer = (taskId: string, title: string, state: "needs" | "active" | "waits" | "ended" = "waits"): ChainStep => ({ kind: "task", taskId, title, state, since: NOW - 3 * HOUR });

describe("止めている元までの道筋", () => {
  test("the source is on top and the Task itself is the line under them; a question opens the Task that holds it", () => {
    const [b] = chainRows([chain("pr#9", [wait("pr#9", "PR #9", "https://example.test/pull/9"), peer("t2", "別の実装", "needs"), { kind: "ask", taskId: "t2", url: null }])], NOW, WS);
    expect(b!.rows.map((r) => r.text)).toEqual(["利用者への問い", "Task「別の実装」（要対応・3 時間前から）", "PR #9 のマージ · 2 時間 待っている"]);
    expect(b!.rows[0]).toMatchObject({ link: { taskId: "t2" }, linkLabel: "問いへ移る" });
    expect(b!.rows[2]).toMatchObject({ link: { issue: { url: "https://example.test/pull/9" } }, linkLabel: "開く" });
    expect(b!.self).toBe("この Task — PR #9 のマージ を待って止まっている");
  });

  test("a Task that is running is a line that opens its screen", () => {
    const [b] = chainRows([chain("pr#9", [wait("pr#9"), peer("t2", "動いている実装", "active")])], NOW, WS);
    expect(b!.rows[0]).toMatchObject({ text: "Task「動いている実装」（実行中・3 時間前から）", link: { taskId: "t2" } });
  });

  test("the PBI's ways are only the ones from the PBI: the owner's line has its state and since when, and a question opens", () => {
    const own = chain("pr#1", [wait("pr#1"), peer("t3", "自分の待ち", "active")]);
    const held = chain("pr#9", [wait("pr#9", "PR #9", "https://example.test/pull/9"), peer("t2", "持ち主の実装", "needs"), { kind: "ask", taskId: "t2", url: null }], "pbi");
    const blocks = pbiHoldRows([own, held], NOW, WS);
    expect(blocks.map((b) => b.key)).toEqual(["pr#9"]);
    expect(blocks[0]!.rows.map((r) => r.text)).toEqual(["利用者への問い", "Task「持ち主の実装」（要対応・3 時間前から）", "PR #9 のマージ · 2 時間 待っている"]);
    expect(blocks[0]!.rows[0]).toMatchObject({ link: { taskId: "t2" }, linkLabel: "問いへ移る" });
    expect(pbiHoldRows([own], NOW, WS)).toEqual([]);
  });

  test("a date the PBI waits for is one line, in the words of the list's wait", () => {
    const key = "after:2026-12-06T00:00:00+09:00";
    const step: ChainStep = { kind: "wait", wait: { kind: "date", key, label: key, since: NOW - 2 * HOUR }, url: null };
    const [b] = pbiHoldRows([chain(key, [step], "pbi")], NOW, WS);
    expect(b!.rows.map((r) => r.text)).toEqual(["12/6 00:00 まで · 2 時間 待っている"]);
    expect(b!.rows[0]).toMatchObject({ link: null, linkLabel: null });
    expect(b!.self).toBe("この Task — 12/6 00:00 まで を待って止まっている");
  });

  test("a job in line says its place, and the runs using the slots follow: one in line + two running = three lines", () => {
    const [b] = chainRows([
      chain("job#3", [
        { kind: "job", id: 3, jobKind: "review", pr: 12, status: "running", position: 2, since: NOW - HOUR, endedAt: null, verdict: "none" },
        { kind: "holder", name: "local-ci", taskId: "t5", title: "CI を回す Task", since: NOW - HOUR },
        { kind: "holder", name: "typecheck", taskId: null, title: null, since: NOW - HOUR },
      ]),
    ], NOW, WS);
    expect(b!.rows.map((r) => r.text)).toEqual(["使っている: typecheck", "使っている: local-ci（CI を回す Task）", "頼んだ仕事（見直し PR #12） · 順番待ち（2 番目） · 開始から 1 時間"]);
    expect(b!.rows[1]!.link).toEqual({ taskId: "t5" });
    expect(b!.rows[0]!.link).toBeNull();
  });

  test("a pbi step is worded with its Status and unchecked count, opens its page in the Task's workspace, and leaves the Status out when there is none", () => {
    const pbi = (status: string | null, url: string | null, workspaceId: string | null = WS) => chainRows([chain("pr#9", [{ kind: "pbi", number: 7240, title: "道筋", url, status, unchecked: 3 }])], NOW, workspaceId)[0]!.rows[0]!;
    expect(pbi("In review", "https://github.com/o/r/issues/7240")).toMatchObject({ text: "PBI #7240 道筋（In review・未チェック 3 件）", link: { issue: { workspaceId: WS, number: 7240, url: "https://github.com/o/r/issues/7240" } }, linkLabel: "PBI へ移る" });
    expect(pbi(null, null)).toMatchObject({ text: "PBI #7240 道筋（未チェック 3 件）", link: { issue: { workspaceId: WS, number: 7240, url: "" } }, linkLabel: "PBI へ移る" });
    // a javascript: address is never opened, but the page in the app still is
    expect(pbi("Done", "javascript:alert(1)").link).toEqual({ issue: { workspaceId: WS, number: 7240, url: "" } });
    // no workspace and no address: nowhere to open
    expect(pbi(null, null, null)).toMatchObject({ link: null, linkLabel: null });
  });

  test("an Issue step opens its page in the app (the Task's workspace, the number from the step or the url); a PR stays on GitHub", () => {
    const [b] = chainRows([chain("issue#7", [
      wait("issue#7", "Issue #7", "https://github.com/o/r/issues/7"),
      { kind: "ask", taskId: null, url: "https://github.com/o/r/issues/8" },
      wait("pr#9", "PR #9", "https://github.com/o/r/pull/9"),
    ])], NOW, WS);
    // the source is on top: the PR wait, then the ask, then the Issue wait
    const [pr, ask, issue] = [b!.rows[0]!, b!.rows[1]!, b!.rows[2]!];
    expect(issue.link).toEqual({ issue: { workspaceId: WS, number: 7, url: "https://github.com/o/r/issues/7" } });
    expect(issueLinkTarget(issue.link!.issue as never)).toEqual({ kind: "app", path: "/backlog/ws_a/7", workspaceId: WS, number: 7 });
    expect(issueLinkTarget(ask.link!.issue as never)).toEqual({ kind: "app", path: "/backlog/ws_a/8", workspaceId: WS, number: 8 });
    expect(issueLinkTarget(pr.link!.issue as never)).toEqual({ kind: "github", href: "https://github.com/o/r/pull/9" });
    // with no workspace the Issue has no page here: it is the GitHub address, and no address means no link
    const [none] = chainRows([chain("issue#7", [wait("issue#7", "Issue #7", null)])], NOW, null);
    expect(none!.rows[0]!.link).toBeNull();
    // a backlog kept here: the Issue has no url, the wait's key names it, and it opens its page by that number
    const [kept] = chainRows([chain("issue#7", [wait("issue#7", "Issue #7", null)])], NOW, WS);
    expect(kept!.rows[0]!.link).toEqual({ issue: { workspaceId: WS, number: 7, url: "" } });
    expect(issueLinkTarget(kept!.rows[0]!.link!.issue as never)).toMatchObject({ kind: "app", path: "/backlog/ws_a/7" });
  });

  test("a job not in line says what it is doing", () => {
    const row = (status: "running" | "pass" | "fail" | "aborted") => chainRows([chain("job#3", [{ kind: "job", id: 3, jobKind: "local-ci", pr: 1, status, position: null, since: NOW, endedAt: null, verdict: "none" }])], NOW, WS)[0]!.rows[0]!.text;
    expect(row("running")).toContain("動いている");
    expect(row("fail")).toContain("失敗で終わっている");
  });

  test("a chain job step shows the time since its start (開始から) or how long it took, and 普段の 2 倍より長い when its verdict is long", () => {
    const step = (over: { status: "running" | "pass"; endedAt: number | null; verdict: "none" | "normal" | "long" }) => chainRows([chain("job#3", [{ kind: "job", id: 3, jobKind: "local-ci", pr: 4, position: null, since: NOW - 7 * 60_000, ...over }])], NOW, WS)[0]!.rows[0]!.text;
    expect(step({ status: "running", endedAt: null, verdict: "long" })).toBe("頼んだ仕事（ローカル CI PR #4） · 動いている · 開始から 7 分 · 普段の 2 倍より長い");
    expect(step({ status: "running", endedAt: null, verdict: "normal" })).toBe("頼んだ仕事（ローカル CI PR #4） · 動いている · 開始から 7 分");
    expect(step({ status: "pass", endedAt: NOW - 3 * 60_000, verdict: "none" })).toBe("頼んだ仕事（ローカル CI PR #4） · 通った · 4 分かかった");
  });

  test("no owner, a circle and the steps' limit end in their own words, and open nowhere", () => {
    const end = (why: "unknown" | "loop" | "depth") => chainRows([chain("pr#9", [wait("pr#9"), { kind: "end", why }])], NOW, WS)[0]!.rows[0]!;
    expect(end("unknown")).toMatchObject({ text: "ここから先は分からない", link: null });
    expect(end("loop").text).toBe("待ちが輪になっている");
    expect(end("depth").text).toBe("ここから先は辿っていない");
  });

  test("a way of four Tasks is four lines under its end, source first; a wait's address that is not a web address is not opened (the Issue's page here is)", () => {
    const [b] = chainRows([chain("issue#1", [wait("issue#1", "Issue #1", "javascript:alert(1)"), peer("a", "A"), peer("b", "B"), peer("c", "C"), peer("d", "D"), { kind: "end", why: "depth" }])], NOW, WS);
    expect(b!.rows.map((r) => r.text)).toEqual(["ここから先は辿っていない", "Task「D」（待機中・3 時間前から）", "Task「C」（待機中・3 時間前から）", "Task「B」（待機中・3 時間前から）", "Task「A」（待機中・3 時間前から）", "Issue #1 が閉じる · 2 時間 待っている"]);
    expect(b!.rows[5]!.link).toEqual({ issue: { workspaceId: WS, number: 1, url: "" } });
  });

  test("a date and a promotion are worded as the list words them", () => {
    const [d, p] = chainRows([chain("after:2026-12-06T00:00:00Z", [wait("after:2026-12-06T00:00:00Z")]), chain("stop1:promoted#abc", [wait("stop1:promoted#abc")])], NOW, WS);
    expect(d!.self).toContain("まで を待って");
    expect(p!.self).toBe("この Task — 昇格 を待って止まっている");
  });
});

describe("想定外の印", () => {
  const ask = (id: string, over: Partial<Ask> = {}) => ({ id, kind: "wait", state: "open", needs: "person", task: { id: "t1", title: "T" }, ...over }) as unknown as Ask;
  const odd = (cause: string, key = "job#3") => ask(`waitodd:t1:${key}@1`, { wait: { kind: "job", key, unexpected: { cause, word: "見直し" } } });
  const t1 = { id: "t1", waits: [{ kind: "job" as const, key: "job#3", label: "頼んだ仕事", since: NOW - 3 * HOUR, until: NOW + HOUR }] };
  const usual = { usual: [{ key: "job#3", medianMs: 30 * 60_000, slowAt: NOW - 1, n: 20 }] };
  const chains = [chain("job#3", [{ kind: "job", id: 3, jobKind: "review", pr: 4, status: "running", position: 1, since: NOW, endedAt: null, verdict: "none" }, { kind: "holder", name: "x", taskId: "t9", title: null, since: NOW }])];

  test("each mark has its words, what holds it, how long it has waited and how long it usually takes, and where the source is", () => {
    const slow = oddWaits([odd("slow")], t1, NOW, usual, chains)[0]!;
    expect(slow).toMatchObject({ mark: "想定外の待ち", cause: "いつもより長い", source: "見直し", time: "3 時間 待っている（ふつうは 30 分）", origin: { link: { taskId: "t9" } } });
    expect(oddWaits([odd("idle-other")], t1, NOW, null)[0]!.cause).toBe("相手が動いていない");
    expect(oddWaits([odd("lost")], t1, NOW, null)[0]).toMatchObject({ cause: "通知が来ない", time: "3 時間 待っている", origin: null });
  });

  test("a wait past its limit and a wait whose conditions are met have their own marks, with no cause", () => {
    expect(oddWaits([ask("waitover:t1:job#3@1", { wait: { kind: "job", key: "job#3" } })], t1, NOW)[0]).toMatchObject({ mark: "上限を過ぎた", cause: null, source: null });
    // a met wait's question names its conditions, not a wait: the Task's record of the wait those conditions name gives the time
    expect(oddWaits([ask("waitmet:t1:k@1", { conditions: [{ key: "job#3", value: "done", met: true }] })], t1, NOW)[0]).toMatchObject({ mark: "条件は済んだのに再開していない", time: "3 時間 待っている", what: expect.stringContaining("頼んだ仕事") });
    // as the daemon keeps it: a stop whose conditions all met has one wait keyed by the stop's id, which the question does not name
    const metTask = { id: "t1", waits: [{ kind: "stop" as const, key: "s1", label: "s1", since: NOW - 5 * HOUR, until: NOW + HOUR }] };
    expect(oddWaits([ask("waitmet:t1:k@1", { at: NOW - HOUR, conditions: [{ key: "pr#1", value: "merged", met: true }] })], metTask, NOW)[0]).toMatchObject({ time: "1 時間 待っている", what: expect.stringContaining("PR #1"), origin: null });
  });

  test("each marked wait has its own line, naming its wait; the source never opens the Task being viewed", () => {
    const two = { id: "t1", waits: [...t1.waits, { kind: "depends" as const, key: "pr#5", label: "PR #5", since: NOW - HOUR, until: NOW - 1 }] };
    const self = [chain("pr#5", [wait("pr#5", "PR #5"), peer("t1", "T"), { kind: "end", why: "loop" }])];
    const lines = oddWaits([odd("slow"), ask("waitover:t1:pr#5@1", { wait: { kind: "depends", key: "pr#5" } })], two, NOW, null, self);
    expect(lines.map((x) => x.mark)).toEqual(["想定外の待ち", "上限を過ぎた"]);
    expect(lines.map((x) => x.time)).toEqual(["3 時間 待っている", "1 時間 待っている"]);
    expect(lines[1]!.what).toContain("PR #5");
    expect(lines[1]!.origin?.link).not.toEqual({ taskId: "t1" });
  });

  test("no mark when the Task's questions are not such a wait: another Task's, an answered one, an ordinary question", () => {
    expect(oddWaits([], t1, NOW)).toEqual([]);
    expect(oddWaits([ask("stop:x", { kind: "stop" })], t1, NOW)).toEqual([]);
    expect(oddWaits([{ ...odd("slow"), state: "answered" } as Ask], t1, NOW)).toEqual([]);
    expect(oddWaits([{ ...odd("slow"), task: { id: "t2", title: "U" } } as Ask], t1, NOW)).toEqual([]);
  });
});

// the wait the daemon keeps for a stop whose conditions all met, read with the daemon's own waitsOf
test("conditions met, nothing resumed: the Task still records the wait, so 「いま」 says how long it has waited", () => {
  const tk = { id: "t1", status: "done", outcome: "waits", reviewedAt: null, resumeAt: null, queuedAt: null, executionMode: "local", statusAt: NOW - 5 * HOUR, updatedAt: NOW - 5 * HOUR };
  const stop = { id: "s1", reason: "depends", op: "merge", target: "#1", state: "waiting", at: NOW - 5 * HOUR, actions: [], work: { taskId: "t1" }, conditions: [{ key: "pr#1", value: "merged", met: true }] };
  const waits: WaitRecord[] = waitsOf({ task: tk as never, stops: [stop as never], files: [], lastEventAt: null, superseded: false, queue: null, now: NOW, bounds: { silentMs: HOUR, ownMs: 24 * HOUR, othersMs: 72 * HOUR, graceMs: HOUR } as never });
  // the record the daemon keeps for this stop: one wait, keyed by the stop's id (a met condition makes no wait)
  expect(waits.map((w) => w.key)).toEqual(["s1"]);
  const ask = { id: `waitmet:t1:k@${NOW - HOUR}`, kind: "wait", state: "open", needs: "person", task: { id: "t1", title: "T" }, at: NOW - HOUR, conditions: stop.conditions };
  expect(oddWaits([ask as unknown as Ask], { id: "t1", waits }, NOW)[0]!.time).not.toBeNull();
});

test("a met date wait is named with its date", () => {
  const ask = { id: `waitmet:t1:k@${NOW - HOUR}`, kind: "wait", state: "open", needs: "person", task: { id: "t1", title: "T" }, at: NOW - HOUR, conditions: [{ key: "after", value: "2026-12-04T00:00:00Z", met: true }] };
  const [line] = oddWaits([ask as unknown as Ask], { id: "t1", waits: [{ kind: "stop", key: "s1", label: "s1", since: NOW - 2 * HOUR, until: NOW }] }, NOW);
  expect(line!.what).toMatch(/12\D+0?4/);
});

describe("停止の報告を読めなかった行", () => {
  test("says why while the overview keeps a stop report that could not be read; none when it was read", () => {
    const o = { ...overview(stored()), stopUnread: { at: NOW, why: "JSON として読めません" } };
    expect(nowRows(task("done", "needs_action"), o, NOW).stopUnread).toBe("停止の報告を読めませんでした（JSON として読めません）");
    expect(nowRows(task("done", "needs_action"), overview(stored()), NOW).stopUnread).toBeNull();
    expect(nowRows(task("done", "needs_action"), null, NOW).stopUnread).toBeNull();
  });
});

describe("問いの下の仕事の状態", () => {
  const jobs: TaskOverview["jobs"] = [
    { id: 7, kind: "review", pr: 4, status: "pass", startedAt: NOW - 3 * 60_000, endedAt: NOW, position: null, verdict: "none" },
    { id: 8, kind: "local-ci", pr: 4, status: "running", startedAt: NOW - 7 * 60_000, endedAt: null, position: null, verdict: "normal" },
    { id: 9, kind: "gate", pr: 5, status: "aborted", startedAt: NOW - 2 * 60_000, endedAt: NOW, position: null, verdict: "none" },
    { id: 10, kind: "local-ci", pr: 4, status: "running", startedAt: NOW - 12 * 60_000, endedAt: null, position: 2, verdict: "normal" },
    { id: 11, kind: "review", pr: 4, status: "running", startedAt: NOW - 12 * 60_000, endedAt: null, position: null, verdict: "long" },
  ];
  const stopAsk = (conditions: { key: string; value: string; met: boolean }[], next = "job#7 で進行中") => ({ id: "stop:x", kind: "stop", next, conditions }) as unknown as Ask;

  test("a condition job#7 whose job passed reads 通った and how long it took, whatever the stop's own sentence says", () => {
    expect(askJobRows(stopAsk([{ key: "job#7", value: "done", met: false }]), jobs, NOW)).toEqual([{ key: "job#7", text: "頼んだ仕事（見直し PR #4） · 通った · 3 分かかった" }]);
  });

  test("each job has its own state word and time, in the order of the conditions; a duplicate condition makes one line", () => {
    const rows = askJobRows(stopAsk([{ key: "job#8", value: "done", met: false }, { key: "job#9", value: "done", met: false }, { key: "job#8", value: "done", met: false }]), jobs, NOW);
    expect(rows.map((r) => r.text)).toEqual(["頼んだ仕事（ローカル CI PR #4） · 動いている · 開始から 7 分", "頼んだ仕事（マージ判定 PR #5） · 失敗で終わっている · 2 分かかった"]);
  });

  test("the 2nd job queued for a slot shows its place (2 番目) and the elapsed time", () => {
    expect(askJobRows(stopAsk([{ key: "job#10", value: "done", met: false }]), jobs, NOW)).toEqual([{ key: "job#10", text: "頼んだ仕事（ローカル CI PR #4） · 順番待ち（2 番目） · 開始から 12 分" }]);
  });

  test("a running job past twice its kind's usual time says 普段の 2 倍より長い at the end of its line; normal and none add nothing", () => {
    const rows = askJobRows(stopAsk([{ key: "job#11", value: "done", met: false }, { key: "job#8", value: "done", met: false }, { key: "job#10", value: "done", met: false }]), jobs, NOW);
    expect(rows.map((r) => r.text)).toEqual([
      "頼んだ仕事（見直し PR #4） · 動いている · 開始から 12 分 · 普段の 2 倍より長い",
      "頼んだ仕事（ローカル CI PR #4） · 動いている · 開始から 7 分",
      "頼んだ仕事（ローカル CI PR #4） · 順番待ち（2 番目） · 開始から 12 分",
    ]);
  });

  test("a question with no job condition, or whose job the record does not have, has no line", () => {
    expect(askJobRows(stopAsk([{ key: "pr#4", value: "merged", met: false }]), jobs, NOW)).toEqual([]);
    expect(askJobRows(stopAsk([{ key: "job#99", value: "done", met: false }]), jobs, NOW)).toEqual([]);
    expect(askJobRows(stopAsk([]), jobs, NOW)).toEqual([]);
  });
});

describe("これが止めているもの", () => {
  test("the count, the held PBIs' numbers, what holds them and how long ago the queue counted; nothing held = no box", () => {
    expect(holdingRows({ pbis: [1195, 1171], refs: ["PR #1237", "PR #1239"], at: NOW - 3 * 60_000 }, NOW)).toEqual({
      title: "これが止めているもの — 2 件",
      pbis: [1195, 1171],
      refs: "待ち・重なりの対象: PR #1237・PR #1239",
      counted: "キューが 3 分前に数えた",
    });
    expect(holdingRows(null, NOW)).toBeNull();
    expect(holdingRows(undefined, NOW)).toBeNull();
  });
});
