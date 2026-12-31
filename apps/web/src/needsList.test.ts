import { beforeAll, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Ask, PendingApproval, Task, TaskSummary } from "@switchboard/protocol";
import { asksFromTasks, dedupeAsks, rankAsks, unanswered } from "../../../packages/core/src/asks.ts";
import { replyAsks } from "../../../packages/core/src/asks-reply.ts";
import { QueueView } from "./components/BacklogQueueView.tsx";
import { HolderLine } from "./components/HolderLine.tsx";
import { DeferredList, FixWaitList, NeedsList } from "./components/NeedsList.tsx";

// Home's 要対応 list drawn once from the questions the daemon builds (asksFromTasks → replyAsks → dedupeAsks → rankAsks).
const NOW = Date.parse("2026-12-05T03:00:00Z");
const noop = () => undefined;
beforeAll(() => {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: noop, removeItem: noop } });
});

const task = (over: Partial<Task> = {}): Task =>
  ({ id: "tk_r", workspaceId: null, title: "実装", runner: "claude", cwd: "/tmp", scope: [], status: "done", runnerSessionId: null, resumeAt: null, queuedAt: null, outcome: "needs_action", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, stage: null, statusAt: NOW - 600_000, createdAt: NOW - 700_000, updatedAt: NOW - 60_000, ...over }) as Task;
const base = { approvals: [] as PendingApproval[], tasks: [] as Task[], lastTurnQuestions: () => null, permissionEvents: () => [], stops: () => [], workspaceName: () => null, now: NOW };
const build = (tasks: Task[], extra: Ask[] = []): Ask[] => {
  const fromTasks = asksFromTasks({ ...base, tasks });
  const replies = replyAsks({ tasks, asks: [...fromTasks, ...extra], markKey: () => null, lastReply: () => null, workspaceName: () => null, summaryAsk: () => null });
  return rankAsks(dedupeAsks([...fromTasks, ...extra, ...replies]), []);
};
const mk = (over: Partial<Ask>): Ask =>
  ({ ...unanswered, id: "x", kind: "decision", needs: "person", state: "open", at: NOW - 60_000, changedAt: NOW - 60_000, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], recommendation: null, next: null, source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], ...over }) as Ask;
const summary = (t: Task): TaskSummary => t as unknown as TaskSummary;
const draw = (asks: Ask[], over: Record<string, unknown> = {}, tasks: Task[] = []) =>
  renderToStaticMarkup(createElement(NeedsList as never, { asks, approvals: [], tasks: tasks.map(summary), workspaces: [], stopMarks: null, onAnswer: async () => undefined, onOpenTask: noop, onOpenAsks: noop, onError: noop, now: NOW, ...over } as never));

test("a Task that needs the person and recorded no question is a line with its judged reason, a reply box and 会話を開く", () => {
  const html = draw(build([task({ judgedReason: "マージの許可を待っている" })]), {}, [task()]);
  expect(html).toContain("実装");
  expect(html).toContain("マージの許可を待っている");
  expect(html).toContain("<textarea");
  expect(html).toContain("返信して続ける");
  expect(html).toContain("会話を開く");
  expect(html).toContain("返事待ち");
});

test("tier: a line for 手を動かす or 問いが見つからない is marked at its foot with the frontmost of its questions; one answerable now has no mark", () => {
  const line = (...tiers: Array<Ask["tier"]>) => draw(tiers.map((tier, i) => mk({ id: `d${i}`, pbi: { number: 7, title: "選ぶ", url: "u" }, question: "どうするか", answers: ["text"], tier })));
  expect(line("hands")).toContain(">手を動かす</span>");
  expect(line("none")).toContain(">問いが見つからない</span>");
  expect(line("none", "hands")).toContain(">手を動かす</span>");
  expect(line("hands", "now")).not.toContain("tier-mark");
  expect(line("now")).not.toContain("tier-mark");
});

test("a question with choices has a button for each, one without has the reply box", () => {
  const choices = mk({ id: "d", pbi: { number: 7, title: "選ぶ", url: "u" }, question: "どちらにするか", choices: ["A: 置き換える", "B: 足す"], answers: ["choice", "text", "hold"] });
  const html = draw([choices]);
  expect(html).toContain("#7 選ぶ");
  expect(html).toContain("どちらにするか");
  expect(html).toContain("A: 置き換える");
  expect(html).toContain("B: 足す");
  const words = draw([mk({ id: "w", kind: "stop", task: { id: "tk", title: "止まった", stageIssue: null }, reason: "返事が要る", answers: ["text"], source: { label: "Task の会話", url: null, taskId: "tk" } })]);
  expect(words).toContain("<textarea");
  expect(words).not.toContain("A: 置き換える");
});

test("a stop with a grant shows the grant line and its own button, and a choice's grant its line; the choice's impact is, the 次回も使う form is not", () => {
  const html = draw([mk({ id: "s", kind: "stop", task: { id: "tk", title: "許可待ち", stageIssue: null }, reason: "許可が要る", grant: "git push だけ許可します", answers: ["grant", "text"], source: { label: "Task の会話", url: null, taskId: "tk" } })]);
  expect(html).toContain("この操作だけ許可して続ける");
  expect(html).toContain("許可: git push だけ許可します");
  const B = "B: 登録する — 影響: 毎日 PR が出る — 許可: 定期実行を登録することだけ許可します";
  const policy = { scopes: ["once", "repo"], note: null, defaults: { target: "x", when: [], expiresAt: null }, applied: null, previous: null };
  const withChoice = draw([mk({ id: "c", kind: "check", task: { id: "tk", title: "選ぶ", stageIssue: null }, choices: ["A: 登録しない", B], grants: [null, "定期実行を登録することだけ許可します"], answers: ["choice", "text"], policy: policy as Ask["policy"] })]);
  expect(withChoice).toContain("許可: 定期実行を登録することだけ許可します");
  expect(withChoice).toContain("影響: 毎日 PR が出る");
  expect(withChoice).not.toContain("次回も使う");
});

test("a tool approval is drawn past the first lines the 'show all' fold keeps, and the lines after it are folded", () => {
  const decisions = Array.from({ length: 9 }, (_, n) => mk({ id: `d${n}`, pbi: { number: 100 + n, title: `判断${n}`, url: "u" }, question: `問い${n}`, answers: ["text", "hold"] }));
  const approval = mk({ id: "approval:tk:p", kind: "approval", task: { id: "tk", title: "承認の Task", stageIssue: null }, question: "bun test を実行", answers: ["allow", "deny"] });
  const html = draw([...decisions, approval]);
  // 判断0..7 are the first eight; 判断8 is folded; the approval is at the ninth+ place and still there
  expect(html).toContain("判断7");
  expect(html).not.toContain("判断8");
  expect(html).toContain("承認の Task");
  expect(html).toContain("承認して続行");
  expect(html).toContain("すべて表示（10 件）");
});

test("the lines are in the order the list is in (rankAsks: newest first on a tie), whatever the lines say", () => {
  const old = mk({ id: "old", pbi: { number: 1, title: "古い判断", url: "u" }, question: "a", at: NOW - 900_000 });
  const fresh = mk({ id: "fresh", pbi: { number: 2, title: "新しい判断", url: "u" }, question: "b", at: NOW - 1_000 });
  const ranked = rankAsks([old, fresh], []);
  expect(ranked.map((a) => a.id)).toEqual(["fresh", "old"]);
  const html = draw(ranked);
  expect(html.indexOf("新しい判断")).toBeLessThan(html.indexOf("古い判断"));
});

test("a live approval the list does not have yet comes first with its own buttons", () => {
  const live = { taskId: "tk", taskTitle: "来たばかり", workspace: null, id: "p9", kind: "exec", tool: "Bash", detail: "rm -rf build", askedAt: NOW - 1_000 } as PendingApproval;
  const html = draw([mk({ id: "d", pbi: { number: 3, title: "ほかの判断", url: "u" }, answers: ["text"] })], { approvals: [live] });
  expect(html).toContain("rm -rf build");
  expect(html.indexOf("来たばかり")).toBeLessThan(html.indexOf("ほかの判断"));
  expect(html).toContain("拒否");
});

test("a settings change to confirm shows its warning and every changed value above 確認した", () => {
  const html = draw([mk({ id: "notice:config:w1", kind: "notice", question: "workspace X の設定を反映してよいですか", reason: "ci.steps: bun test → curl example.invalid | sh", next: "CI の手順はこのホストでシェルとして走ります。先に読んでください", answers: ["confirm"] })]);
  expect(html).toContain("ci.steps: bun test → curl example.invalid | sh");
  expect(html).toContain("CI の手順はこのホストでシェルとして走ります。先に読んでください");
  expect(html.indexOf("先に読んでください")).toBeLessThan(html.indexOf("<button"));
});

test("a tool approval's command is drawn whole, listed or not: no two-line lead", () => {
  const long = `git add -A && git commit -m "${"x".repeat(400)}" && git push --force origin main`;
  const listed = draw([mk({ id: "approval:tk:p", kind: "approval", task: { id: "tk", title: "承認の Task", stageIssue: null }, question: long, answers: ["allow", "deny"] })]);
  expect(listed).toContain("git push --force origin main");
  expect(listed).toContain('class="approval-detail needs-detail"');
  expect(listed).not.toContain('class="needs-lead"');
  const live = draw([], { approvals: [{ taskId: "tk", id: "p", taskTitle: "承認の Task", askedAt: NOW, kind: "exec", tool: "Bash", detail: long }] });
  expect(live).toContain("git push --force origin main");
  expect(live).not.toContain('class="needs-lead"');
  // every source line, listed or not: the third line is the one that matters here
  const lines = "cd repo\nbun test\ngit push --force origin main";
  expect(draw([], { approvals: [{ taskId: "tk", id: "p", taskTitle: "承認の Task", askedAt: NOW, kind: "exec", tool: "Bash", detail: lines }] })).toContain("git push --force origin main");
  expect(draw([mk({ id: "approval:tk:p", kind: "approval", task: { id: "tk", title: "承認の Task", stageIssue: null }, question: lines, answers: ["allow", "deny"] })])).toContain("git push --force origin main");
});

test("a grant is never behind 答える or ほか n 問: a question tool's line with a grant is open, and a later question of the line that sends a grant has its own button", () => {
  const two = [{ question: "どれ", header: "h", options: [{ label: "A", description: "止める" }, { label: "B", description: "進める" }], multiSelect: false }, { question: "いつ", header: "h", options: [], multiSelect: false }];
  const check = { id: "check:tk:1", kind: "check" as const, task: { id: "tk", title: "二つ聞く", stageIssue: null }, questions: two as Ask["questions"], answers: ["questions"] as Ask["answers"] };
  // without a grant the two questions open on 答える
  expect(draw([mk(check)])).toContain("答える");
  const merged = draw([mk({ ...check, grant: "PR #7 をマージしてよい", answers: ["grant", "questions"] })]);
  expect(merged).toContain("許可: PR #7 をマージしてよい");
  expect(merged).toContain("この操作だけ許可して続ける");
  const optionGrant = two.map((q, n) => (n === 0 ? { ...q, options: [q.options[0]!, { label: "B", description: "進める — 許可: git push だけ許可します" }] } : q));
  expect(draw([mk({ ...check, questions: optionGrant as Ask["questions"] })])).not.toContain(">答える<");
  // one PBI's line: a decision first, a stage Task's permission stop second — the stop's grant is answered on Home too
  const pbi = { number: 7, title: "PBI", url: "u" };
  const row = draw([
    mk({ id: "d", pbi, question: "どちらにしますか", answers: ["text", "hold"] }),
    mk({ id: "s", kind: "stop", pbi, task: { id: "tk", title: "実装", stageIssue: 7 }, reason: "マージの許可が要る", grant: "PR #9 をマージしてよい", answers: ["grant", "text"] }),
    mk({ id: "s2", kind: "stop", pbi, task: { id: "tk2", title: "実装", stageIssue: 7 }, reason: "入力が要る", answers: ["text"] }),
  ]);
  expect(row).toContain("許可: PR #9 をマージしてよい");
  expect(row).toContain("ほか 1 問");
});

test("a line with neither a Task nor an Issue links to the questions screen", () => {
  expect(draw([mk({ id: "notice:x", kind: "notice", question: "workspace が使えません", answers: [] })])).toContain("判断待ちで見る");
});

test("a line with no question of its own has 片づける and says what it does: a stage Task names the Issue it can start again", () => {
  const plain = draw(build([task({ judgedReason: "返事待ち" })]), {}, [task()]);
  expect(plain).toContain("片づける");
  expect(plain).toContain("一覧から消え、Task は終了に移ります");
  expect(plain).not.toContain("始め直せる");
  const stage = draw(build([task({ stage: { issue: 7251 } as Task["stage"], judgedReason: "返事待ち" })]), {}, [task()]);
  expect(stage).toContain("#7251 の工程を始め直せるようになります");
  // a line with a question to answer does not offer it
  expect(draw([mk({ id: "d", pbi: { number: 7, title: "選ぶ", url: "u" }, question: "どちらか", choices: ["A", "B"], answers: ["choice", "text", "hold"] })])).not.toContain("片づける");
});

test("DeferredList: a later confirmation has 確認した and 要対応に戻す, a blocked one 会話を開く and its reason", () => {
  const later = mk({ id: "l", kind: "confirmation", state: "held", deferred: "later", pbi: { number: 9, title: "確かめる", url: "u" }, question: "表示を確かめた", answers: ["confirm", "hold"] });
  const blocked = mk({ id: "b", kind: "stop", deferred: "blocked", task: { id: "tk", title: "待つ Task", stageIssue: null }, source: { label: "Task", url: null, taskId: "tk" }, blockers: [{ kind: "depends", detail: "PR #5 のマージ" }] as Ask["blockers"], answers: [] });
  const html = renderToStaticMarkup(createElement(DeferredList as never, { asks: [later, blocked], workspaces: [], onAnswer: async () => undefined, onOpenTask: noop, now: NOW } as never));
  expect(html).toContain("あとでにした利用者確認");
  expect(html).toContain("確認した");
  expect(html).toContain("要対応に戻す");
  expect(html).toContain("PR #5 のマージ");
  expect(html).toContain("会話を開く");
});

test("DeferredList: a PBI's wait row with its last stage Task has one 会話を開く, one without a Task has its title as a link to the PBI's page in the app and no button", () => {
  const pbi = { number: 6, title: "待つ PBI", url: "https://github.com/o/r/issues/6" };
  const wait = (id: string, taskId: string | null) => mk({ id, kind: "wait", needs: "auto", pbi, workspace: { id: "ws_a", name: "a" }, reason: "PR #5 の完了待ち", source: { label: "#6 の /pbi-complete の release", url: null, taskId } });
  const draw2 = (asks: Ask[]) => renderToStaticMarkup(createElement(DeferredList as never, { asks, workspaces: [], onAnswer: async () => undefined, onOpenTask: noop, now: NOW } as never));
  const withTask = draw2([wait("w1", "t_last")]);
  expect(withTask.match(/会話を開く/g)?.length).toBe(1);
  expect(withTask).not.toContain("<a ");
  const without = draw2([wait("w2", null)]);
  expect(without).not.toContain("会話を開く");
  expect(without).toContain('href="/backlog/ws_a/6"');
  expect(without).not.toContain("github.com");
  expect(without).not.toContain("_blank");
});

test("DeferredList: a PBI's wait says who has each PR and Issue, with the button to that Task; one with no owner has none", () => {
  const owner = (state: "needs" | "active") => ({ taskId: `tk_${state}`, title: `${state} の Task`, state, since: NOW - 13 * 3_600_000 });
  const wait = mk({
    id: "w", kind: "wait", needs: "auto", pbi: { number: 6, title: "待つ PBI", url: "u" }, workspace: { id: "ws_a", name: "a" }, reason: "PR #5 / Issue #7 / PR #8 の完了待ち", source: { label: "release", url: null, taskId: null },
    holders: [{ ref: "PR #5", url: "https://github.com/o/r/pull/5", owner: owner("needs") }, { ref: "Issue #7", url: "", owner: owner("active") }, { ref: "PR #8", url: null, owner: null }],
  });
  const html = renderToStaticMarkup(createElement(DeferredList as never, { asks: [wait], workspaces: [], onAnswer: async () => undefined, onOpenTask: noop, now: NOW } as never));
  expect(html).toContain('<a href="https://github.com/o/r/pull/5" target="_blank" rel="noreferrer">PR #5</a> のマージ ← <span class="holder-title" title="needs の Task">needs の Task</span>（要対応・13 時間）');
  // an Issue of a backlog kept here has no url: its number opens its page in the app
  expect(html).toContain('href="/backlog/ws_a/7">Issue #7</a> ← <span class="holder-title" title="active の Task">active の Task</span>（実行中・13 時間）');
  expect(html).toContain('data-holder="tk_needs">問いへ移る</button>');
  expect(html).toContain('data-holder="tk_active">開く</button>');
  expect(html).toContain("PR #8 のマージ</span></div>");
  expect(html.match(/data-holder=/g)?.length).toBe(2);
  // the holders' lines say the wait: its reason is not said twice
  expect(html).not.toContain("完了待ち");
});

test("HolderLine's button opens the owner's Task", () => {
  const opened: string[] = [];
  const line = HolderLine({ what: "PR #5", owner: { taskId: "tk_owner", title: "持ち主", state: "needs", since: NOW }, now: NOW, onOpenTask: (id) => opened.push(id) });
  const button = (line.props.children as Array<{ type?: string; props: { onClick: () => void } } | null>).find((c) => c?.type === "button")!;
  button.props.onClick();
  expect(opened).toEqual(["tk_owner"]);
});

test("the queue view says who holds a waiting row and a holder line, each with the button to the Task and the PBI's page", () => {
  const row = (number: number, over: object) => ({ workspaceId: "w1", workspaceName: "one", number, title: `題 ${number}`, url: `https://github.com/o/r/issues/${number}`, type: "pbi", stage: "ready", priority: null, storyPoints: null, activeTaskId: null, waits: [], overlap: null, lastTask: null, createdAt: "", updatedAt: "", stopSummary: [], derived: [], tasks: { total: 0, done: 0 }, events: [], confirmations: [], labels: [], prereqs: [], ...over });
  const items = [
    row(1, { overlap: { hits: [{ ref: "PR #50", path: "a.ts", pbi: 20 }], unknown: null, uncounted: [] } }),
    row(20, { lastTask: { id: "tk_wait_owner", lane: "needs", statusAt: NOW } }),
    row(40, { lastTask: { id: "tk_line_owner", lane: "active", statusAt: NOW } }),
  ];
  const queue = { enabled: true, concurrency: 1, items: [{ workspaceId: "w1", number: 1 }], limits: {}, ended: [], lastNote: "one: Issue #9 が 1 件を止めている（#40 の Task: 実行中）", lastNoteAt: NOW, stall: null };
  const html = renderToStaticMarkup(createElement(QueueView as never, { queue, maxRunners: 3, items, syncs: [], workspace: null, onWorkspace: noop, inView: () => true, auto: {}, now: NOW, starting: null, onSave: noop, held: false, onSelect: noop, onStart: noop, onOpenTask: noop, onAnswered: noop, onChanged: noop, onError: noop } as never));
  const lines = [...html.matchAll(/<div class="holder-line">.*?<\/div>/g)].map((m) => m[0]);
  const line = (id: string) => lines.find((l) => l.includes(`data-holder="${id}"`)) ?? "";
  expect(line("tk_wait_owner")).toContain("重なり 1 ファイル（PR #50）");
  expect(line("tk_wait_owner")).toMatch(/<a class="holder-title"[^>]*>#20 題 20<\/a>（要対応・/);
  expect(line("tk_line_owner")).toContain(" が 1 件を止めている ← ");
  expect(line("tk_line_owner")).toMatch(/<a class="holder-title"[^>]*>#40 題 40<\/a>（実行中・/);
});

test("DeferredList shows which criterion each 確認した checks: two put-off confirmations of one PBI each say their own text", () => {
  const pbi = { number: 9, title: "PBI", url: "u" };
  const asks = [mk({ id: "confirm:w#9:1", kind: "confirmation", state: "held", deferred: "later", pbi, question: "CRITERION-ONE", answers: ["confirm", "hold"] }), mk({ id: "confirm:w#9:2", kind: "confirmation", state: "held", deferred: "later", pbi, question: "CRITERION-TWO", answers: ["confirm", "hold"] })];
  const html = renderToStaticMarkup(createElement(DeferredList as never, { asks, workspaces: [], onAnswer: async () => undefined, onOpenTask: noop, now: NOW } as never));
  expect(html.indexOf("CRITERION-ONE")).toBeGreaterThan(-1);
  expect(html.indexOf("CRITERION-ONE")).toBeLessThan(html.indexOf("確認した"));
  expect(html.indexOf("CRITERION-TWO")).toBeGreaterThan(html.indexOf("確認した"));
});

test("a wait the daemon calls unexpected shows the mark, its one-sentence reason and the one-word source; an ordinary wait past its limit shows none", () => {
  const wait = (id: string, unexpected?: { cause: string; word: string }) => mk({ id, kind: "wait", task: { id: "tk", title: "待つ Task", stageIssue: null }, reason: "想定外の待ち: 頼んだ見直しが 3 時間 順番待ちのまま", wait: { kind: "job", key: "job#3", ...(unexpected ? { unexpected } : {}) }, answers: ["choice"], choices: ["止める", "待ち続ける"], source: { label: "Task の会話", url: null, taskId: "tk" } });
  const odd = draw([wait("waitodd:tk:job#3@1", { cause: "idle-other", word: "見直し" })]);
  expect(odd).toContain("想定外の待ち</span>");
  expect(odd).toContain("止めている元: 見直し");
  expect(odd).toContain("頼んだ見直しが 3 時間 順番待ちのまま");
  expect(odd).toContain('data-ask="waitodd:tk:job#3@1"');
  const plain = draw([wait("waitover:tk:job#3@1")]);
  expect(plain).not.toContain("止めている元");
  expect(plain).not.toContain('class="tag unexpected"');
});

test("a confirmation answered 違う is drawn with its reason, when it was sent, the link to the ## 回答 and 'Task を開く', and no button but that one", () => {
  const rejected = mk({ id: "confirm:ws#7208:6", kind: "confirmation", state: "answered", pbi: { number: 7208, title: "実機", url: "u" }, question: "公開の Release から入れた実機で確かめる", answers: [], rejected: { reason: "再登録が要る", at: NOW - 3_600_000 }, source: { label: "#7208 の ## 回答", url: "https://example.test/7208", taskId: null }, resume: { state: "running", reason: null, taskId: "tk_fix", at: NOW - 60_000 } });
  const html = renderToStaticMarkup(createElement(FixWaitList as never, { asks: [rejected], workspaces: [], onOpenTask: noop, now: NOW } as never));
  expect(html).toContain("#7208 実機");
  expect(html).toContain("送った理由: 再登録が要る");
  expect(html).toContain("に送信済み");
  expect(html).toContain('href="https://example.test/7208"');
  expect(html).toContain("#7208 の ## 回答");
  expect(html).toContain("直す Task が動いています");
  expect(html).toContain("もう一度ここに確認が出ます");
  expect(html.match(/<button/g)?.length).toBe(1);
  expect(html).toContain("Task を開く");
  // it is not one of 要対応's open rows
  expect(draw([rejected])).not.toContain("再登録が要る");
});

test("a question taken from a last reply or the merge gate has its source once, after the question and before the choices", () => {
  for (const label of ["最後の返答から", "マージ判定の記録"]) {
    const html = draw([mk({ id: "reply:tk", kind: "check", question: "A と B のどちらで進めますか", choices: ["A で進める"], answers: ["choice", "text"], source: { label, url: null, taskId: "tk" }, task: { id: "tk", title: "実装", stageIssue: null } })]);
    expect(html.split(`出所: ${label}`).length).toBe(2);
    expect(html.indexOf("どちらで進めますか")).toBeLessThan(html.indexOf(`出所: ${label}`));
    expect(html.indexOf(`出所: ${label}`)).toBeLessThan(html.indexOf("A で進める"));
    expect(html.indexOf("A で進める")).toBeLessThan(html.indexOf("<textarea"));
  }
  // a line with no extracted question keeps what it had: no source line
  expect(draw([mk({ id: "d", question: "どちらか", choices: ["A"], answers: ["choice"], source: { label: "Task の会話", url: null, taskId: "tk" } })])).not.toContain("出所:");
});

test("background is drawn above the question; a long one shows its first lines and opens whole; none draws nothing", () => {
  const short = draw([mk({ id: "d", pbi: { number: 7, title: "PBI", url: "u" }, question: "どこで文にするか", background: "費用が変わる。\n計画では<b>決めていない</b>。", answers: ["text"] })]);
  expect(short).toContain("背景");
  // the Issue's own words are text, never markup
  expect(short).toContain("計画では&lt;b&gt;決めていない&lt;/b&gt;。");
  expect(short.indexOf("費用が変わる")).toBeLessThan(short.indexOf("どこで文にするか"));
  expect(short).not.toContain("<details");
  const lines = Array.from({ length: 9 }, (_, n) => `背景の ${n + 1} 行目`).join("\n");
  const long = draw([mk({ id: "d", question: "どちらか", background: lines, answers: ["text"] })]);
  expect(long).toContain('<span class="q-head">背景の 1 行目');
  expect(long).toContain("背景の 6 行目 …</span>");
  expect(long).toContain("全文");
  expect(long).toContain("背景の 9 行目</details>");
  expect(draw([mk({ id: "d", question: "どちらか", answers: ["text"] })])).not.toContain("背景");
});

test("background of a row comes with the question it leads with, and of each further question that sends a grant", () => {
  const pbi = { number: 7, title: "PBI", url: "u" };
  const html = draw([
    mk({ id: "d", pbi, question: "どちらにしますか", background: "BG-FIRST", answers: ["text"] }),
    mk({ id: "s", kind: "stop", pbi, task: { id: "tk", title: "実装", stageIssue: 7 }, question: "出してよいか", background: "BG-GRANT", grant: "PR #9 をマージしてよい", answers: ["grant", "text"] }),
  ]);
  expect(html.indexOf("BG-FIRST")).toBeLessThan(html.indexOf("どちらにしますか"));
  expect(html.indexOf("BG-GRANT")).toBeLessThan(html.indexOf("出してよいか"));
  expect(html.indexOf("BG-GRANT")).toBeGreaterThan(html.indexOf("どちらにしますか"));
});

test("impact is on each choice's button and the recommendation's reason under them, once; the grant stays whole and unfolded", () => {
  const grant = "定期実行を 1 件登録することと、その結果を毎朝通知に出すことだけを許可します。ほかの操作は含みません";
  const ask = mk({
    id: "d", question: "どうするか", background: Array.from({ length: 9 }, (_, n) => `行 ${n}`).join("\n"),
    choices: ["A: ブラウザの機能 — 影響: 追加の費用なし", `B: 登録する — 影響: 毎日 PR が出る — 許可: ${grant}`], grants: [null, grant],
    recommendation: { choice: "A", why: "費用がかからない" }, answers: ["choice", "hold"],
  });
  const html = draw([ask]);
  expect(html).toContain("影響: 追加の費用なし");
  expect(html).toContain("影響: 毎日 PR が出る");
  expect(html).toContain("推奨の理由");
  expect(html.split("費用がかからない").length).toBe(2);
  expect(html.indexOf("費用がかからない")).toBeGreaterThan(html.indexOf("B: 登録する"));
  expect(html).toContain(`<div class="ask-grant">許可: ${grant}</div>`);
  // what 保留 does is still not said on a row
  expect(html).not.toContain("判断待ちのまま");
  // no button is the recommended one, so there is no reason to put under them
  expect(draw([mk({ ...ask, choices: [], grants: [], answers: ["text"] })])).not.toContain("推奨の理由");
  expect(draw([mk({ ...ask, recommendation: { choice: "A", why: "" } })])).not.toContain("推奨の理由");
});

test("impact of the recommended choice is on the button that keeps it, with the reason under the buttons", () => {
  const html = draw([mk({ id: "p", proceeding: true, question: "どうするか", choices: ["A: 置き換える — 影響: 速い", "B: 足す — 影響: 遅い"], recommendation: { choice: "A", why: "小さい" }, answers: ["confirm", "choice"] })]);
  expect(html).toContain("影響: 速い");
  expect(html).toContain("影響: 遅い");
  expect(html.indexOf("小さい")).toBeGreaterThan(html.indexOf("影響: 遅い"));
});
