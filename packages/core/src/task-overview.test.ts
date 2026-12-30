import { describe, expect, test } from "bun:test";
import type { AgentEvent, BacklogIssueDetail, EventEnvelope, Task } from "@switchboard/protocol";
import { backlogOf, overviewOf } from "./task-overview.ts";

const task = (over: Partial<Task> = {}): Task => ({ id: "t1", status: "done", runner: "claude", model: "opus", stage: null, title: "t", ...over }) as unknown as Task;
let seq = 0;
const at = (ts: number, ev: AgentEvent): EventEnvelope => ({ taskId: "t1", seq: ++seq, ts, ev });
const user = (ts: number, text: string) => at(ts, { t: "message.delta", role: "user", text });
const said = (ts: number, text: string) => at(ts, { t: "message.delta", role: "assistant", text });
const call = (ts: number, summary: string, name = "Bash") => at(ts, { t: "tool.call", id: `c${ts}`, name, summary });
const result = (ts: number, ok: boolean) => at(ts, { t: "tool.result", id: `c${ts}`, ok, summary: "" });
const end = (ts: number, summary = "", status: "ok" | "error" | "aborted" = "ok") => at(ts, { t: "session.end", status, summary });

const BODY = [
  "## ユーザーストーリー", "利用者として、状況を読みたい。", "二段落目ではない続き。", "", "別の段落。", "",
  "## 到達点 / 受け入れ条件", "- [x] 1. 済み", "- [ ] 2. 未", "- [ ] 3. まだ", "", "## 背景", "- [ ] 数えない",
].join("\n");
const issue = (body = BODY, labels = ["type:pbi"]) => ({ issue: { number: 7131, body, labels }, fetchedAt: 1234 }) as unknown as BacklogIssueDetail;
const kids = [
  { number: 7133, title: "core", closed: false, pulls: [{ number: 7140, state: "OPEN" as const }] },
  { number: 7134, title: "web", closed: false, pulls: [] },
  { number: 7112, title: "古い子", closed: true, pulls: [] },
];

describe("Backlog の中身", () => {
  test("ねらいは節の文のまま、受け入れ条件は行とチェック、保存した時刻つき", () => {
    const b = backlogOf(issue(), kids, []);
    expect(b.kind).toBe("pbi");
    expect(b.aim).toBe("利用者として、状況を読みたい。\n二段落目ではない続き。");
    expect(b.criteria).toEqual([{ n: 1, checked: true, text: "1. 済み" }, { n: 2, checked: false, text: "2. 未" }, { n: 3, checked: false, text: "3. まだ" }]);
    expect(b.fetchedAt).toBe(1234);
    expect(b.children.map((c) => [c.number, c.closed, c.pulls.length])).toEqual([[7133, false, 1], [7134, false, 0], [7112, true, 0]]);
  });
  test("Task は「やること」の 1 段落目、要望は「要望」のフェンスの中の頭（400 字まで）", () => {
    expect(backlogOf(issue("## やること\n触る場所を書く。\n\n## 手順\n1. x", ["type:task"]), [], []).aim).toBe("触る場所を書く。");
    const req = backlogOf(issue(`## 要望\n\`\`\`\n${"あ".repeat(500)}\n\`\`\`\n\n## 解釈メモ\n別`, ["type:request"]), [], []);
    expect(req.kind).toBe("request");
    expect(req.aim).toBe(`${"あ".repeat(400)}…`);
  });
});

describe("Issue に紐づかない Task", () => {
  test("最初の依頼の頭（300 字まで）が出て、Backlog は無く、保存値が無いとは言わない", () => {
    const o = overviewOf(task(), [user(1, `${"い".repeat(400)}\n2 行目`), end(2)], null);
    expect(o.what.firstRequest).toBe(`${"い".repeat(300)}…`);
    expect(o.what).toMatchObject({ backlog: null, backlogMissing: false, kind: null, runner: "claude", model: "opus" });
  });
  test("Issue に紐づく Task の保存値が無いときは backlogMissing", () => {
    expect(overviewOf(task({ stage: { issue: 7133, action: "complete" } }), [user(1, "x")], null).what).toMatchObject({ backlog: null, backlogMissing: true, kind: { kind: "stage", issue: 7133, action: "complete" } });
  });
});

describe("何の Task か（kind）", () => {
  const kind = (t: Task, reason: string | null, stored = false) => overviewOf(t, [user(1, "x")], stored ? backlogOf(issue(), [], []) : null, {}, null, reason).what.kind;
  test("工程の記録 → stage、番号の Issue が写しにある → about、指揮の start → plain、ほかは null", () => {
    expect(kind(task({ stage: { issue: 7131, action: "check" } }), "conductor", true)).toEqual({ kind: "stage", issue: 7131, action: "check" });
    expect(kind(task({ title: "#7131 見直す" }), "conductor start", true)).toEqual({ kind: "about", issue: 7131 });
    expect(kind(task(), "conductor start")).toEqual({ kind: "plain" });
    expect(kind(task(), "schedule s1")).toBeNull();
    expect(kind(task(), null)).toBeNull();
  });
});

describe("子 Task と記録の突き合わせ", () => {
  test("番号の名指しの最初と最後の時刻。「# と番号」の形と URL の形を拾い、長い番号の頭は拾わない。今の印は開いた子の最新だけ", () => {
    const events = [
      call(10, "gh issue view 71120"), said(11, "#71120 の話"), said(12, "see #71120 and v#7133"), // not 7133 / 7112
      said(20, "着手 #7133"), call(30, "ops-kit backlog view 7134 https://github.com/o/r/issues/7134"), call(40, "echo #7112"), said(50, "#7133 の PR"),
    ];
    const c = backlogOf(issue(), kids, events).children;
    expect(c.map((x) => [x.number, x.firstAt, x.lastAt, x.current])).toEqual([[7133, 20, 50, true], [7134, 30, 30, false], [7112, 40, 40, false]]);
  });
  test("まだ触れていない子は null で、今の印は付かない", () => {
    const c = backlogOf(issue(), kids, [call(1, "ls")]).children;
    expect(c.every((x) => x.firstAt === null && x.lastAt === null && !x.current)).toBe(true);
  });
});

describe("切り替え・想定外", () => {
  test("止まり・拒否・自動承認の block・エラー・2 ターン目以降の利用者の発言を、順に 1 行ずつ", () => {
    seq = 0;
    const o = overviewOf(task(), [
      user(1, "最初"), at(2, { t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", detail: "rm -rf x" }), at(3, { t: "permission.resolved", id: "p1", decision: "deny", by: "user" }),
      at(4, { t: "classifier.decision", verdict: "block", category: "destructive", mode: null, tool: "Bash", callId: null }), at(5, { t: "classifier.decision", verdict: "allow", category: null, mode: null, tool: "Bash", callId: null }),
      at(6, { t: "error", message: "boom" }), end(7),
      user(8, "方針を変えて\n二行目"),
    ], null);
    expect(o.notable.map((n) => [n.kind, n.text])).toEqual([
      ["denied", "承認を拒否（user）: Bash: rm -rf x"], ["denied", "自動承認が拒否: Bash（destructive）"], ["error", "エラー: boom"], ["user", "利用者の発言: 方針を変えて"],
    ]);
    expect(o.counts).toMatchObject({ denials: 2, stops: 0 });
  });
  test("止まりは理由つきで 1 行（同じ id の更新は 1 件）、止まりのあったターンはその理由で終わる", () => {
    seq = 0;
    const stop = (ts: number) => at(ts, { t: "stop.record", stop: { id: "s1", work: { workspaceId: null, issue: null, taskId: "t1" }, op: "x", target: "", reason: "auth", evidence: "期限切れ", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: ts } } as never);
    const o = overviewOf(task(), [user(1, "a"), stop(2), stop(3), end(4, "終わり")], null);
    expect(o.notable).toHaveLength(1);
    expect(o.notable[0]).toMatchObject({ kind: "stop", text: "止まり: auth — 期限切れ" });
    expect(o.turns[0]).toMatchObject({ endedBy: "stop", result: "止まり: auth — 期限切れ" });
    expect(o.counts.stops).toBe(1);
  });
  test("ツールの失敗は 3 回続いたら 1 行、2 回なら出さない。失敗の数は全部数える", () => {
    seq = 0;
    const o = overviewOf(task({ status: "running" }), [user(1, "a"), call(2, "x"), result(3, false), result(4, false), result(5, true), result(6, false), result(7, false), result(8, false), result(9, false)], null);
    expect(o.notable.map((n) => n.text)).toEqual(["ツールの失敗が 4 回続いた（今も続いている）"]);
    expect(o.counts.toolFailures).toBe(6);
  });
  test("何も無ければ notable は空", () => {
    seq = 0;
    expect(overviewOf(task(), [user(1, "a"), end(2)], null).notable).toEqual([]);
  });
  test("上限を超えたら新しい側を残し、数は全部のまま", () => {
    seq = 0;
    const evs = [user(1, "a"), ...Array.from({ length: 5 }, (_, i) => at(10 + i, { t: "error", message: `e${i}` }))];
    const o = overviewOf(task(), evs, null, { notable: 2, turns: 100, lineChars: 200 });
    expect(o.notable.map((n) => n.text)).toEqual(["エラー: e3", "エラー: e4"]);
  });
});

describe("ターン", () => {
  test("ターンごとの開始・終わり・ツール数・依頼と結果の頭 1 行。走っているターンは endedAt が null", () => {
    seq = 0;
    const o = overviewOf(task({ status: "running" }), [
      user(100, "一つ目の依頼\n詳細"), call(110, "a"), call(120, "b"), end(130, "一つ目の結果\n続き"),
      user(200, "二つ目"), call(210, "c", "Read"), said(220, "いま実装している\n続き"),
    ], null);
    expect(o.turns).toEqual([
      { n: 1, startedAt: 100, endedAt: 130, tools: 2, request: "一つ目の依頼", result: "一つ目の結果", endedBy: "ok" },
      { n: 2, startedAt: 200, endedAt: null, tools: 1, request: "二つ目", result: "", endedBy: null },
    ]);
    expect(o.counts).toMatchObject({ turns: 2, tools: 3, elapsedMs: 120, waitedMs: 70 });
    expect(o.now).toEqual({ turn: 2, lastTool: { name: "Read", summary: "c", ts: 210 }, lastSaid: { text: "いま実装している", ts: 220 } });
    expect(o.lastSeq).toBe(seq);
  });
  test("働いていない Task には now が無い", () => {
    seq = 0;
    expect(overviewOf(task({ status: "done" }), [user(1, "a"), end(2)], null).now).toBeNull();
  });
  test("ターンは上限を超えたら新しい側を残す", () => {
    seq = 0;
    const evs = [1, 2, 3].flatMap((i) => [user(i * 10, `r${i}`), end(i * 10 + 1)]);
    const o = overviewOf(task(), evs, null, { notable: 100, turns: 2, lineChars: 200 });
    expect(o.turns.map((t) => t.n)).toEqual([2, 3]);
    expect(o.counts.turns).toBe(3);
  });
});

describe("レビューの指摘の回帰", () => {
  const msg = (ts: number, text: string, messageId = "m1") => at(ts, { t: "message.delta", role: "assistant", text, messageId });
  const stop = (ts: number, id: string, state: string, evidence: string) => at(ts, { t: "stop.record", stop: { id, work: { workspaceId: null, issue: null, taskId: "t1" }, op: "x", target: "", reason: "disk-full", evidence, safety: "unknown", conditions: [], answer: null, actions: [], state, at: ts } } as never);
  const endNoSummary = (ts: number) => at(ts, { t: "session.end", status: "ok" });

  test("ストリームの 2 つの断片に分かれた番号も 1 つとして拾い、長い番号の頭とは取り違えない", () => {
    const one = [{ number: 7133, title: "a", closed: false, pulls: [] }];
    expect(backlogOf(issue(), one, [msg(1, "着手 #71"), msg(2, "33 を")]).children[0]).toMatchObject({ firstAt: 1, lastAt: 2 });
    const longer = [{ number: 7112, title: "a", closed: false, pulls: [] }];
    expect(backlogOf(issue(), longer, [msg(1, "#7112"), msg(2, "0 の話")]).children[0]!.firstAt).toBeNull();
  });

  test("デーモンの自動再開の文は利用者の発言に出さない", () => {
    const o = overviewOf(task(), [user(1, "依頼"), end(2, "a"), user(3, "[Switchboard 自動再開] 続けてください。"), end(4, "b")], null);
    expect(o.notable.filter((n) => n.kind === "user")).toEqual([]);
  });

  test("要約の無いターンの結果は最後の返答の頭", () => {
    const o = overviewOf(task(), [user(1, "依頼"), msg(2, "できました"), endNoSummary(3)], null);
    expect(o.turns[0]!.result).toBe("できました");
  });

  test("ターンが ok で終わった後の resolved の印は、そのターンを止まりにしない。ターンの中で resolved になった止まりも", () => {
    const after = overviewOf(task(), [user(1, "依頼"), end(2, "完了しました"), stop(3, "t1/drive-handed-back", "resolved", "戻した")], null);
    expect(after.turns[0]).toMatchObject({ endedBy: "ok", result: "完了しました" });
    const retried = overviewOf(task(), [user(1, "依頼"), stop(2, "t1/exec", "retrying", "一時"), stop(3, "t1/exec", "resolved", "一時"), end(4, "済んだ")], null);
    expect(retried.turns[0]).toMatchObject({ endedBy: "ok", result: "済んだ" });
  });

  test("resolved の後に同じ id でまた止まったら、後のターンの止まりとして数えて出す", () => {
    const o = overviewOf(task(), [user(1, "a"), stop(2, "t1/disk-full", "waiting", "一度目"), end(3), stop(4, "t1/disk-full", "resolved", "一度目"), user(5, "b"), stop(6, "t1/disk-full", "waiting", "二度目"), end(7)], null);
    expect(o.turns[1]!.endedBy).toBe("stop");
    expect(o.counts.stops).toBe(2);
    expect(o.notable.filter((n) => n.kind === "stop")).toHaveLength(2);
  });

  test("長い日本語の行で一覧が上限まで埋まっても、応答は 100 KB 以内", () => {
    const evs: EventEnvelope[] = [];
    for (let i = 0; i < 100; i++) evs.push(user(i * 3 + 1, "依".repeat(300)), at(i * 3 + 2, { t: "error", message: "誤".repeat(300) }), end(i * 3 + 3, "結".repeat(300)));
    const o = overviewOf(task(), evs, null);
    expect(Buffer.byteLength(JSON.stringify(o))).toBeLessThanOrEqual(100_000);
    expect(o.counts.turns).toBe(100);
    expect(o.turns.at(-1)!.n).toBe(100);
  });

  test("ターンをまたぐツールの失敗は続いたと数えず、終わった Task の失敗は「今も続いている」と言わない", () => {
    const o = overviewOf(task(), [user(1, "a"), result(2, false), result(3, false), end(4), user(5, "b"), result(6, false), end(7)], null);
    expect(o.notable.filter((n) => n.kind === "tool-failures")).toEqual([]);
    const done = overviewOf(task(), [user(1, "a"), result(2, false), result(3, false), result(4, false)], null);
    expect(done.notable.find((n) => n.kind === "tool-failures")!.text).not.toContain("今も");
  });

  test("ねらいに Switchboard の操作の印は出さない", () => {
    const b = backlogOf(issue("## 要望\n```\n頼みたいこと\n```\n\n<!-- switchboard-op:0f0e0d0c-0000-4000-8000-000000000001 -->", ["type:request"]), [], []);
    expect(b.aim).not.toContain("switchboard-op");
  });

  const answered = (ts: number, id: string, answerAt: number, ref = "seq:1") => at(ts, { t: "stop.record", stop: { id, work: { workspaceId: null, issue: null, taskId: "t1" }, op: "x", target: "", reason: "decision", evidence: "聞いた", safety: "unknown", conditions: [], answer: { ref, at: answerAt }, actions: [], state: "waiting", at: ts } } as never);

  test("ok で終わったターンの後に記録された止まり（ディスクの満杯）はそのターンの止まり", () => {
    const o = overviewOf(task(), [user(1, "依頼"), end(2, "済んだ"), stop(3, "t1/disk-full", "waiting", "満杯")], null);
    expect(o.turns[0]).toMatchObject({ endedBy: "stop", result: "止まり: disk-full — 満杯" });
  });

  test("回答で閉じた止まりと同じ id でまた止まったら数え直す。持ち越した回答では閉じない", () => {
    const o = overviewOf(task(), [user(1, "a"), stop(2, "t1/daemon-stop", "waiting", "一度目"), end(3), answered(4, "t1/daemon-stop", 4), user(5, "はい"), stop(6, "t1/daemon-stop", "waiting", "二度目"), end(7)], null);
    expect(o.counts.stops).toBe(2);
    expect(o.turns[1]!.endedBy).toBe("stop");
    const carried = overviewOf(task(), [user(1, "a"), answered(2, "t1/x", 1), answered(3, "t1/x", 1)], null);
    expect(carried.counts.stops).toBe(1);
  });

  test("続けて送った利用者の発言はそれぞれ 1 行。自動再開の直後の発言も出す", () => {
    const o = overviewOf(task(), [user(1, "a"), end(2), user(3, "一つ目"), user(4, "二つ目"), end(5), user(6, "[Switchboard 自動再開] 続けて"), user(7, "方針を変えて")], null);
    expect(o.notable.filter((n) => n.kind === "user").map((n) => n.text)).toEqual(["利用者の発言: 一つ目", "利用者の発言: 二つ目", "利用者の発言: 方針を変えて"]);
  });

  test("同じターンの別の止まりが解けても、まだ開いている止まりでターンが終わる", () => {
    const o = overviewOf(task(), [user(1, "a"), stop(2, "t1/a", "waiting", "A"), stop(3, "t1/b", "retrying", "B"), stop(4, "t1/b", "resolved", "B"), end(5, "返答")], null);
    expect(o.turns[0]).toMatchObject({ endedBy: "stop", result: "止まり: disk-full — A" });
  });

  test("続けて届いた利用者の発言は繋がず、番号を拾う", () => {
    const one = [{ number: 7134, title: "a", closed: false, pulls: [] }];
    expect(backlogOf(issue(), one, [user(1, "ok"), user(2, "#7134 も")]).children[0]!.firstAt).toBe(2);
  });

  test("回答を持ってきた記録は、回答の時刻が記録より古くても止まりを閉じる（デーモンは回答の後に記録を書く）", () => {
    const o = overviewOf(task(), [user(1, "a"), stop(20, "t1/daemon-stop", "waiting", "一度目"), end(30), user(100, "はい"), answered(105, "t1/daemon-stop", 100, "seq:9"), end(150), user(160, "b"), stop(200, "t1/daemon-stop", "waiting", "二度目"), end(210)], null);
    expect(o.counts.stops).toBe(2);
    expect(o.turns[1]!.endedBy).toBe("ok");
    expect(o.turns[2]!.endedBy).toBe("stop");
  });

  test("読めなかった停止の報告は最後のターンの中だけ出る（利用者の次の発言で始まるターンでは出ない）", () => {
    const unread = { at: 50, why: "JSON として読めません" };
    const events = [user(1, "a"), said(40, "止まります"), end(60)];
    expect(overviewOf(task(), events, null, {}, unread).stopUnread).toEqual(unread);
    expect(overviewOf(task(), events, null).stopUnread).toBeNull();
    expect(overviewOf(task(), [...events, user(100, "続けて"), end(120)], null, {}, unread).stopUnread).toBeNull();
  });
});
