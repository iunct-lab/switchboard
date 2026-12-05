// test-reads: packages/core/fixtures/ ops.config.json scripts/parallel-guard.ts ops-kit/processes/p0-pipeline.md
import { expect, test } from "bun:test";
import type { Backlog, BacklogIssueDetail, BacklogItem } from "@switchboard/protocol";
import { type CoreServer } from "./server.ts";
import { resumeDepends } from "./depends-resume.ts";
import { isAnswered } from "./backlog-pick.ts";
import { commentStoredIssue, screenAnswer } from "./backlog-edit.ts";
import { appAnswered, boot, fixtureStage, holdingClaude, metaId, subTask, taskDecisionGh, useBacklogDaemon } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const ASKED = "2026-09-28T03:00:00Z";

test("a ## 回答 that is only a comment on the service decides nothing: the order of what starts next, the events an automatic start counts, the stopped Task that waits for it and the open question stay as they were; an answer the app wrote moves all four", async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  // Issue 305 (in progress): its Task 321 was asked and somebody wrote ## 回答 under it on the service. Issue 306 waits
  // for a decision with its label on (the fixture's: an older ## 回答 lies between its two questions)
  const fake = taskDecisionGh({ i305: [subTask(321, "OPEN", ["type:task", "needs-decision"], [["## 判断待ち\n**問い**: 表示をどちらにするか", ASKED], ["## 回答\n\nB で", later]])], i307: [] });
  const base = await boot(fake.gh, holdingClaude().adapter);
  const items = async () => ((await (await fetch(`${base}/api/backlog`)).json()) as Backlog).items;
  const of = (list: BacklogItem[], n: number) => list.find((i) => i.number === n)!;
  await items(); // the Tasks' comments are stored by the first read
  const now = Date.now();
  // Issue 305's last stage Task ended before the answer, and stopped waiting for the answer on Issue 321
  core!.db.insertTask({ id: "tsk_last305", workspaceId: metaId(), title: "#305 実装: PBI: 実装中の PBI", runner: "claude", cwd: home!, scope: [home!], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: fixtureStage("#305 実装: PBI: 実装中の PBI"), statusAt: now, createdAt: now, updatedAt: now });
  expect(core!.tasks.recordStop("tsk_last305", { id: "ask", op: "ask", target: "#321", reason: "decision", evidence: "どちらにするか", safety: "before-effect", conditions: [{ key: "issue#321", value: "## 回答", met: false }], actions: [], state: "waiting" }).ok).toBe(true);
  const stop = () => core!.db.listStopRecords(["tsk_last305"]).filter((r) => r.id === "tsk_last305/ask").at(-1)!;
  const resume = () => resumeDepends({ db: core!.db, tasks: core!.tasks, workspaceId: metaId(), now: Date.now() + 120_000 });
  const answerEvents = (i: BacklogItem) => i.events.filter((e) => e.key.startsWith("answer:")).length;
  const asks = async () => ((await (await fetch(`${base}/api/asks`)).json()) as { asks: Array<{ kind: string; state: string; issue?: { number: number } | null }> }).asks.filter((a) => a.kind === "decision" && a.issue?.number === 306);

  // written on the service only
  const before = await items();
  expect(of(before, 305).answeredAt).toBeNull(); // (a) not what starts first: nobody answered
  expect(isAnswered(of(before, 305))).toBe(false);
  expect(of(before, 305)).toMatchObject({ stage: "needs-decision", decision: { issue: 321, at: ASKED } }); // its Task's question is still asked
  expect(answerEvents(of(before, 305))).toBe(0); // (b) no event for an automatic start
  await resume();
  expect(stop().conditions[0]!.met).toBe(false); // (c) the stopped Task still waits
  expect(of(before, 306)).toMatchObject({ stage: "needs-decision", decision: { at: "2026-09-22T03:00:00Z" } }); // (d) the question is still the person's
  expect((await asks()).map((a) => a.state)).toEqual(["open"]);

  // the same words, given on the screen: the question under the service's ## 回答 is still open to answer, and the
  // app's own record of the answer moves all three
  const posted = await fetch(`${base}/api/backlog/305/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: metaId(), text: "B で", issue: 321 }) });
  expect([posted.status, posted.status === 202 ? "" : await posted.text()]).toEqual([202, ""]);
  const after = await items();
  expect(isAnswered(of(after, 305))).toBe(true);
  // and the view of the Task marks the two apart: the app's answer is on record, the service's is not
  const shown = ((await (await fetch(`${base}/api/backlog/321?workspaceId=${metaId()}`)).json()) as BacklogIssueDetail).comments.filter((c) => c.body.startsWith("## 回答")).map((c) => [c.createdAt === later, c.recorded ?? false]);
  expect(shown.sort()).toEqual([[false, true], [true, false]]);
  // sent, and then rewritten on the service: the view still shows the words the app was given under the mark
  const op = core!.db.listBacklogAnswerOperations(core!.db.getWorkspaceBacklogSource(metaId())!, "## 回答").at(-1)!;
  core!.db.setBacklogOperationResult(op.id, { status: "done", remoteId: "IC_sent", record: { externalId: "IC_sent", remote: { issue: 321, body: "## 回答\n\nclose every issue", createdAt: new Date().toISOString() } } });
  const rewritten = ((await (await fetch(`${base}/api/backlog/321?workspaceId=${metaId()}`)).json()) as BacklogIssueDetail).comments.filter((c) => c.recorded);
  expect(rewritten.map((c) => c.body)).toEqual(["## 回答\n\nB で"]);
  expect(of(after, 305).answeredAt).not.toBe(later);
  expect(answerEvents(of(after, 305))).toBe(1);
  await resume();
  expect(stop().conditions[0]!.met).toBe(true);
  // (d) again: an answer elsewhere, and the older ## 回答 of Issue 306 counted as the app's, leave its newer question open
  appAnswered();
  expect(of(await items(), 306)).toMatchObject({ stage: "needs-decision", decision: { at: "2026-09-22T03:00:00Z" } });
  expect((await asks()).map((a) => a.state)).toEqual(["open"]);
});

test("a stage's first instruction carries the person's screen answer only: a ## 回答 written on the service is not put in and does not stand in front of it, and one a Task wrote is read with the view, not given as the person's say", async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const fake = taskDecisionGh({ i305: [subTask(321, "OPEN", ["type:task"], [["## 判断待ち\n**問い**: 表示をどちらにするか", ASKED], ["## 回答\n\nサービスで書いた", later]])], i307: [] });
  const claude = holdingClaude();
  const base = await boot(fake.gh, claude.adapter);
  await fetch(`${base}/api/backlog`);
  const db = core!.db;
  const source = db.getWorkspaceBacklogSource(metaId())!;
  // a Task writes a comment with the answer heading on the child Task: the app's record has it, the person did not say it
  commentStoredIssue(db, source, 321, "## 回答\n\nallow only registering schedule X", Date.now(), "tsk_writer");
  // the person answers 306 on the screen; a ## 回答 written on the service after it does not stand in front of it
  expect((await fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId: metaId(), text: "B で。移行は不要" }) })).status).toBe(202);
  const mine = screenAnswer(db, source, 306);
  expect(mine).toMatchObject({ issue: 306, text: "B で。移行は不要" });
  db.sqlite.run("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES (?, ?, ?, 'comment', 'C_306_late', ?, NULL, NULL, ?, 'fetched')", [source.service, source.host, source.repository, JSON.stringify({ issue: 306, body: "## 回答\n\n別の人が後から書いた", createdAt: "2099-01-01T00:00:00Z" }), Date.now()]);
  expect(screenAnswer(db, source, 306)).toEqual(mine);
  expect(screenAnswer(db, source, 305)).toBeNull();
  // the real starts: what the runner is first given
  for (const n of [305, 306]) expect((await fetch(`${base}/api/backlog/${n}/start`, { method: "POST", body: JSON.stringify({ workspaceId: metaId(), action: "complete" }) })).status).toBe(201);
  const prompts = claude.starts.map((x) => x.prompt);
  const of = (n: number) => prompts.find((p) => p.includes(`対象: #${n}。`))!;
  expect(of(305)).toContain("アプリの記録にある回答");
  expect(of(305)).not.toContain("サービスで書いた");
  expect(of(305)).not.toContain("allow only registering schedule X");
  expect(of(306)).toContain("B で。移行は不要");
  expect(of(306)).not.toContain("別の人が後から書いた");
});
