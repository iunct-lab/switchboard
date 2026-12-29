import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choicePatch } from "@switchboard/protocol";
import type { AgentEvent, Ask, AskAnswerResult, AskChanged, AskList, AskQuestion, BacklogSource, RunnerAdapter, StartOptions, Task, TaskGrantHeads } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// A permission question shows the PR and head it is for, and a grant is recorded only for the PR and head shown. The daemon
// is the real one; GitHub alone is faked (the head its remote has, `remote`, and the head the app stored of the PR).
const SRC: BacklogSource = { service: "github", host: "github.com", repository: "acme/heads", project: { owner: "acme", number: 1 } };
const [OLD, NEW] = ["1".repeat(40), "2".repeat(40)];
// each test that pushes has a PR of its own: the head read at an answer is kept for the PR while the stored one stands
const [PR, PR2, UNSTORED, PUSHED] = [41, 42, 43, 44];
const sentence = (pr: number) => `PR #${pr} をマージしてよい`;
const START: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-h", cwd: "/tmp" };
const END: AgentEvent = { t: "session.end", status: "ok", summary: "許可を求めて止まった" };

let home: string;
let core: Awaited<ReturnType<typeof startServer>>;
let base: string;
let wsId: string;
let remote: string | null = OLD;
const sends: string[] = [];
const QUESTION: AskQuestion = { header: null, question: "進めるか", options: [{ label: "A: マージする", description: `マージする — 許可: ${sentence(PR)}` }, { label: "B: 待つ", description: null }], multiSelect: false };

const OPEN_QUESTIONS: AskQuestion[] = [
  { header: null, question: `PR #${PR} をどうしますか`, options: [{ label: "進めてよい", description: null }, { label: "待つ", description: null }], multiSelect: false },
  { header: null, question: "ほかに", options: [], multiSelect: false },
];

/** As the screen sends it: this origin and Sec-Fetch-Site. */
const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
const asks = async () => ((await fetch(`${base}/api/asks`).then(j)) as AskList).asks;
const cardOf = async (t: Task) => (await asks()).find((a) => a.task?.id === t.id && a.needs === "person" && a.state === "open")!;
const rows = (t: Task) => core.db.sqlite.query("SELECT kind, target, head, by, source FROM task_grants WHERE task_id = ? ORDER BY target").all(t.id);
const granted = async (t: Task, head: string, pr = PR) => ((await fetch(`${base}/api/merge-grants?taskId=${t.id}&repo=acme%2Fheads&kind=answer&target=${pr}&head=${head}`).then(j)) as { granted: boolean }).granted;
const press = (card: Ask, seenHeads: Ask["grantHeads"] | undefined = card.grantHeads) => post("/api/asks/answer", { id: card.id, answer: { kind: "grant", grant: card.grant }, seenHeads });
const storeHeads = (head: string) => {
  const pull = (number: number) => ({ number, state: "OPEN", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: new Date().toISOString(), files: null, closedAt: null, mergedAt: null, head, headCommittedAt: "2026-12-02T00:00:00Z" });
  core.db.putBacklogSnapshot(SRC, { cursor: null, syncedAt: Date.now(), records: [PR, PR2, PUSHED].map((n) => ({ objectKind: "pull-request", externalId: `PR_${n}`, remote: pull(n) as never, fetchState: "fetched" })) });
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "switchboard-grant-heads-"));
  const task = fakeAdapter([START, END], { sends, lingers: true });
  const asking = fakeAdapter([START, { t: "question.ask", id: "q1", questions: [QUESTION] }, END], { sends, lingers: true });
  // one whose last reply names a PR, with no permission sentence on its question
  const replying = fakeAdapter([START, { t: "session.end", status: "ok", summary: `PR #${PR} をどうしますか` }], { sends, lingers: true });
  // ones that ask a question tool's questions with no permission sentence: the second also has a reply that names other PRs, and a long question with its number in the middle
  const toolAsking = fakeAdapter([START, { t: "question.ask", id: "q1", questions: OPEN_QUESTIONS }, END], { sends, lingers: true });
  const crowded = fakeAdapter([START, { t: "question.ask", id: "q1", questions: [{ header: null, question: `${"長い説明 ".repeat(1500)}PR #${PR} をマージしてよいですか${"長い説明 ".repeat(1500)}`, options: [44, 45, 46, 47].map((n) => ({ label: `#${n} も`, description: null })), multiSelect: false }] }, { t: "session.end", status: "ok", summary: "PR #51 と PR #52 と PR #53 を見ました" }], { sends, lingers: true });
  const scripted: Record<string, RunnerAdapter> = { question: asking, reply: replying, tool: toolAsking, crowded };
  const claude: RunnerAdapter = { ...task, start: (o: StartOptions, emit) => (scripted[o.prompt] ?? task).start(o, emit) };
  // the reader of the person's own words: it reads a consent for PR in whatever it is asked
  const reader = fakeAdapter([{ t: "session.start", runner: "codex", runnerSessionId: "reader", cwd: "/tmp" }, { t: "message.delta", role: "assistant", text: JSON.stringify({ grants: [{ kind: "answer", target: PR }] }) }, { t: "session.end", status: "ok" }], { id: "codex" });
  const gh = async () => ({ code: 1, stdout: "", stderr: "no gh in this test" });
  core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [claude, reader], { port: 0, selfdevChecks: false, dryRunRestart: true, gh, remoteHead: async () => remote } as never);
  base = `http://127.0.0.1:${core.server.port}`;
  expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(choicePatch("judge", { runner: "codex" })) })).status).toBe(200);
  const path = join(home, "heads-ws");
  mkdirSync(path);
  wsId = core.db.upsertWorkspace({ path, name: "heads", kind: "repo" }).id;
  core.db.setWorkspaceBacklogSource(wsId, SRC);
  storeHeads(OLD);
});
afterAll(async () => {
  await core.stop();
  rmSync(home, { recursive: true, force: true });
});

/** A finished Task of the workspace that needs the person. */
async function finished(title: string, prompt = "進めて"): Promise<Task> {
  const t = core.tasks.create({ cwd: join(home, "heads-ws"), title, prompt, runner: "claude" });
  await waitFor(async () => core.db.getTask(t.id)!.status === "done");
  core.db.updateTask(t.id, { outcome: "needs_action" });
  core.db.sqlite.query("UPDATE tasks SET workspace_id = ? WHERE id = ?").run(wsId, t.id);
  return core.db.getTask(t.id)!;
}
/** One stopped on a permission it asks for with `grant`. */
async function stopped(title: string, grant: string): Promise<Task> {
  const t = await finished(title);
  core.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: wsId, issue: null, taskId: t.id }, op: "gh pr merge", target: title, reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() - 30_000 } });
  return t;
}

test("the question shows the PR and the stored head, and an answer to it records the person's grant of that head", async () => {
  remote = OLD;
  storeHeads(OLD);
  const t = await stopped("same head", sentence(PR));
  const card = await cardOf(t);
  expect(card.grantHeads).toEqual([{ repo: "acme/heads", pr: PR, head: OLD }]);
  const res = await press(card);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ask: { state: "answered" } });
  expect(rows(t)).toEqual([{ kind: "answer", target: PR, head: OLD, by: "owner", source: "" }]);
  expect(await granted(t, OLD)).toBe(true);
});

test("a head pushed after the question was shown: 409, nothing sent or recorded, and the question shows the new head until it is answered", async () => {
  remote = OLD;
  storeHeads(OLD);
  const t = await stopped("pushed", sentence(PUSHED));
  const card = await cardOf(t);
  remote = NEW; // the stored read lags behind the push
  const before = sends.length;
  const res = await press(card);
  expect(res.status).toBe(409);
  const body = (await res.json()) as AskChanged;
  expect(body.error).toBe("PR に新しい push がありました");
  expect(body.changes).toContain(`PR #${PUSHED}: head ${OLD.slice(0, 9)} → ${NEW.slice(0, 9)}`);
  expect(body.current!.grantHeads).toEqual([{ repo: "acme/heads", pr: PUSHED, head: NEW }]);
  expect(rows(t)).toEqual([]);
  expect(sends.length).toBe(before);
  const again = await cardOf(t);
  expect(again.grantHeads).toEqual([{ repo: "acme/heads", pr: PUSHED, head: NEW }]);
  expect((await press(again)).status).toBe(200);
  expect(rows(t)).toEqual([{ kind: "answer", target: PUSHED, head: NEW, by: "owner", source: "" }]);
  expect([await granted(t, NEW, PUSHED), await granted(t, OLD, PUSHED)]).toEqual([true, false]);
});

test("a PR with no stored head is shown as not read; the answer reads it, shows it, and grants on the next press", async () => {
  remote = OLD;
  const t = await stopped("unstored", sentence(UNSTORED));
  const card = await cardOf(t);
  expect(card.grantHeads).toEqual([{ repo: "acme/heads", pr: UNSTORED, head: null }]);
  const res = await press(card);
  expect(res.status).toBe(409);
  expect(((await res.json()) as AskChanged).error).toBe("PR の head を読みました。確かめて、もう一度押してください");
  expect(rows(t)).toEqual([]);
  const again = await cardOf(t);
  expect(again.grantHeads).toEqual([{ repo: "acme/heads", pr: UNSTORED, head: OLD }]);
  expect((await press(again)).status).toBe(200);
  expect(await granted(t, OLD, UNSTORED)).toBe(true);
});

test("several PRs on one question: one that was not shown refuses the whole answer", async () => {
  remote = OLD;
  storeHeads(OLD);
  const t = await stopped("two", `${sentence(PR)}\n${sentence(PR2)}`);
  const card = await cardOf(t);
  expect(card.grantHeads.map((h) => h.pr)).toEqual([PR, PR2]);
  expect((await press(card, card.grantHeads.slice(0, 1))).status).toBe(409);
  expect(rows(t)).toEqual([]);
  expect((await press(card)).status).toBe(200);
  expect([await granted(t, OLD, PR), await granted(t, OLD, PR2)]).toEqual([true, true]);
});

test("an answer that does not say what was shown, or whose PR cannot be read now, is sent on and grants nothing", async () => {
  storeHeads(OLD);
  for (const [title, head, send] of [["no seenHeads", OLD, false], ["unreadable", null, true]] as const) {
    remote = head;
    const t = await stopped(title, sentence(PR));
    const card = await cardOf(t);
    const before = sends.length;
    const res = await post("/api/asks/answer", { id: card.id, answer: { kind: "grant", grant: card.grant }, ...(send ? { seenHeads: card.grantHeads } : {}) });
    expect([title, res.status]).toEqual([title, 200]);
    await waitFor(async () => sends.length > before);
    expect([title, await granted(t, OLD)]).toEqual([title, false]);
  }
});

test("words read for a grant on a permission question grant only the head it showed", async () => {
  const words = async (title: string, seen: string) => {
    remote = OLD;
    storeHeads(OLD);
    const t = await stopped(title, sentence(PR));
    const card = await cardOf(t);
    expect((await post("/api/asks/answer", { id: card.id, answer: { kind: "text", text: `#${PR} は進めてよい` }, seenHeads: [{ ...card.grantHeads[0]!, head: seen }] })).status).toBe(200);
    return granted(t, OLD); // the check waits for the read
  };
  expect(await words("words, the head shown", OLD)).toBe(true);
  expect(await words("words, another head shown", NEW)).toBe(false);
});

test("a question tool's option that carries the sentence shows its PR and head", async () => {
  storeHeads(OLD);
  const t = await finished("question", "question");
  expect((await cardOf(t)).grantHeads).toEqual([{ repo: "acme/heads", pr: PR, head: OLD }]);
});

test("a reply in words to a question with no permission sentence grants only a head the card showed, and the card can read what was recorded", async () => {
  storeHeads(OLD);
  remote = OLD;
  const heads = async (t: Task, since?: number) => (await fetch(`${base}/api/tasks/${t.id}/grant-heads${since === undefined ? "" : `?since=${since}`}`).then(j)) as TaskGrantHeads;
  const reply = async (title: string, seenHeads?: TaskGrantHeads["heads"]) => {
    const t = await finished(title, "reply");
    core.db.appendEvent(t.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: wsId, issue: null, taskId: t.id }, op: "ask", target: "", reason: "input", evidence: "返信が要る", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: Date.now() - 30_000 } });
    const card = await cardOf(t);
    expect([card.grant, card.grantHeads, card.answers.includes("text")]).toEqual([null, [], true]);
    expect(await heads(t)).toEqual({ heads: [{ repo: "acme/heads", pr: PR, head: OLD }], said: null });
    const res = await post("/api/asks/answer", { id: card.id, answer: { kind: "text", text: "進めてよい" }, ...(seenHeads ? { seenHeads } : {}) });
    expect(res.status).toBe(200);
    const since = ((await res.json()) as AskAnswerResult).ask!.changedAt;
    return { t, since, said: (await heads(t, since)).said };
  };
  const shownAt = (head: string) => [{ repo: "acme/heads", pr: PR, head }];

  const unshown = await reply("words, nothing shown");
  expect(unshown.said).toBe(`返信から許可を読みましたが、記録していません: PR #${PR} をマージ（画面で見せていない head ${OLD.slice(0, 7)} なので、まだ通りません）。もう一度返信すれば許可できます`);
  expect(rows(unshown.t)).toEqual([]);

  const stale = await reply("words, an older head shown", shownAt(NEW));
  expect(stale.said).toContain(`見せた head ${NEW.slice(0, 7)}、今の head ${OLD.slice(0, 7)}`);
  expect(rows(stale.t)).toEqual([]);

  const seen = await reply("words, the head shown again", shownAt(OLD));
  expect(seen.said).toBe(`返信を許可として記録しました: PR #${PR} をマージ（head ${OLD.slice(0, 7)}）`);
  expect(rows(seen.t)).toEqual([{ kind: "answer", target: PR, head: OLD, by: "owner", source: "" }]);
  // a line written before the answer is not its own
  expect((await heads(seen.t, Date.now() + 1)).said).toBeNull();

  // a permission sentence typed there is recorded at once, and its line is the one read
  const typed = await finished("a sentence typed", "reply");
  core.db.appendEvent(typed.id, { t: "stop.record", stop: { id: "s1", work: { workspaceId: wsId, issue: null, taskId: typed.id }, op: "ask", target: "", reason: "input", evidence: "返信が要る", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: Date.now() - 30_000 } });
  const res = await post("/api/asks/answer", { id: (await cardOf(typed)).id, answer: { kind: "text", text: sentence(PR) }, seenHeads: shownAt(OLD) });
  expect((await heads(typed, ((await res.json()) as AskAnswerResult).ask!.changedAt)).said).toBe(`許可を記録しました: PR #${PR} をマージ（head ${OLD.slice(0, 7)}）`);
  expect((await fetch(`${base}/api/tasks/${typed.id}/grant-heads?since=x`)).status).toBe(400);
});

test("what is chosen or written for a question tool's questions grants only a head the card showed", async () => {
  storeHeads(OLD);
  remote = OLD;
  const heads = async (t: Task, since?: number) => (await fetch(`${base}/api/tasks/${t.id}/grant-heads${since === undefined ? "" : `?since=${since}`}`).then(j)) as TaskGrantHeads;
  const answer = { kind: "questions", answers: [{ choices: ["進めてよい"] }, { choices: [], text: "そのまま進めてください" }] };
  const reply = async (title: string, shown: (read: TaskGrantHeads["heads"]) => TaskGrantHeads["heads"] | undefined) => {
    const t = await finished(title, "tool");
    const card = await cardOf(t);
    expect([card.grantHeads, card.answers]).toEqual([[], ["questions"]]);
    // the number is the question's own: the Task's last reply names none
    const read = (await heads(t)).heads;
    expect(read).toEqual([{ repo: "acme/heads", pr: PR, head: OLD }]);
    const seenHeads = shown(read);
    const res = await post("/api/asks/answer", { id: card.id, answer, ...(seenHeads ? { seenHeads } : {}) });
    expect(res.status).toBe(200);
    return { t, said: (await heads(t, ((await res.json()) as AskAnswerResult).ask!.changedAt)).said };
  };

  const unshown = await reply("tool, nothing shown", () => undefined);
  expect(unshown.said).toContain(`画面で見せていない head ${OLD.slice(0, 7)}`);
  expect(rows(unshown.t)).toEqual([]);

  const stale = await reply("tool, an older head shown", (read) => read.map((h) => ({ ...h, head: NEW })));
  expect(stale.said).toContain(`見せた head ${NEW.slice(0, 7)}、今の head ${OLD.slice(0, 7)}`);
  expect(rows(stale.t)).toEqual([]);

  const seen = await reply("tool, the head shown", (read) => read);
  expect(seen.said).toBe(`返信を許可として記録しました: PR #${PR} をマージ（head ${OLD.slice(0, 7)}）`);
  expect(rows(seen.t)).toEqual([{ kind: "answer", target: PR, head: OLD, by: "owner", source: "" }]);

  // the reply's numbers do not push the question's out, and a number in the middle of a long question and one of each option's label are there too
  const many = await finished("tool, many numbers", "crowded");
  expect((await heads(many)).heads.map((h) => h.pr).sort()).toEqual([PR, 44, 45, 46, 47, 51, 52, 53]);
});
