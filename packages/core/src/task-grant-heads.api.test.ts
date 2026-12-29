import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choicePatch } from "@switchboard/protocol";
import type { AgentEvent, BacklogSource, GrantHeadsChanged, Task, TaskGrantHeads } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// A reply in a task's conversation that gives a permission is checked against the heads the screen showed. The daemon is
// the real one; GitHub (the head its remote has, `remote`, and the records the app stored of it) and the runners are faked.
const SRC: BacklogSource = { service: "github", host: "github.com", repository: "acme/heads", project: { owner: "acme", number: 1 } };
const [OLD, NEW] = ["1".repeat(40), "2".repeat(40)];
// the last reply names an open PR, an Issue and a closed PR
const [PR, ISSUE, CLOSED] = [41, 45, 46];
const SENTENCE = `PR #${PR} をマージしてよい`;
const WORDS = "進めてよい";
const REPLY = `#${CLOSED} は閉じました。#${ISSUE} の件で、PR #${PR} をマージしてよいですか`;

let home: string;
let core: Awaited<ReturnType<typeof startServer>>;
let base: string;
let wsId: string;
let remote = OLD;
const sends: string[] = [];
const starts: Array<{ prompt: string }> = [];

/** As the screen sends it: this origin and Sec-Fetch-Site. */
const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
const grantHeads = async (t: Task) => ((await fetch(`${base}/api/tasks/${t.id}/grant-heads`).then(j)) as TaskGrantHeads).heads;
const rows = (t: Task) => core.db.sqlite.query("SELECT kind, target, head, by FROM task_grants WHERE task_id = ?").all(t.id);
const lines = (t: Task) => core.db.listEvents(t.id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : []));
/** What reached the runner: the messages to a live session and the prompts it was started or resumed with. */
const reached = (text: string) => [...sends, ...starts.map((s) => s.prompt)].filter((x) => x.includes(text)).length;
/** The check in front of `gh`; it waits for a read of the person's words. */
const granted = async (t: Task, head: string) => ((await fetch(`${base}/api/merge-grants?taskId=${t.id}&repo=acme%2Fheads&kind=answer&target=${PR}&head=${head}`).then(j)) as { granted: boolean }).granted;
const done = (t: Task) => waitFor(async () => core.db.getTask(t.id)!.status === "done");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "switchboard-task-grant-heads-"));
  const script: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-h", cwd: "/tmp" }, { t: "session.end", status: "ok", summary: REPLY }];
  const claude = fakeAdapter(script, { sends, starts: starts as never });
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
  const at = new Date().toISOString();
  const pull = (number: number, state: string) => ({ objectKind: "pull-request" as const, externalId: `PR_${number}`, fetchState: "fetched" as const, remote: { number, state, isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: at, files: null, closedAt: null, mergedAt: null, head: OLD, headCommittedAt: at } as never });
  const issue = { objectKind: "issue" as const, externalId: "I_45", fetchState: "fetched" as const, remote: { number: ISSUE, title: "i", body: "", state: "OPEN", labels: [], updatedAt: at } as never };
  core.db.putBacklogSnapshot(SRC, { cursor: null, syncedAt: Date.now(), records: [pull(PR, "OPEN"), pull(CLOSED, "CLOSED"), issue] });
});
afterAll(async () => {
  await core.stop();
  rmSync(home, { recursive: true, force: true });
});

/** A finished Task of the workspace whose last reply is `REPLY`. */
async function finished(title: string, asked?: string): Promise<Task> {
  const t = core.tasks.create({ cwd: join(home, "heads-ws"), title, prompt: asked ?? "進めて", runner: "claude" });
  await done(t);
  // the real adapters record the prompt as this event
  if (asked) core.tasks.record(t.id, { t: "message.delta", role: "user", text: asked });
  core.db.sqlite.query("UPDATE tasks SET workspace_id = ? WHERE id = ?").run(wsId, t.id);
  return core.db.getTask(t.id)!;
}

test("the PR the reply asks about is among the heads whatever the last message names, and words sent with them are granted", async () => {
  remote = OLD;
  // three numbers the app does not know: they stay candidates of their own and take no place of the reply's
  const t = await finished("crowded", "#47 #48 #49 を進めて");
  const heads = await grantHeads(t);
  expect(heads[0]).toEqual({ repo: "acme/heads", pr: PR, head: OLD });
  expect((await post(`/api/tasks/${t.id}/send`, { text: WORDS, seenHeads: heads })).status).toBe(200);
  expect(await granted(t, OLD)).toBe(true);
});

test("the heads of a reply are the open PRs it could be for: an Issue's number and a closed PR are left out", async () => {
  remote = OLD;
  const t = await finished("read");
  expect(await grantHeads(t)).toEqual([{ repo: "acme/heads", pr: PR, head: OLD }]);
  expect((await fetch(`${base}/api/tasks/task_none/grant-heads`)).status).toBe(404);
});

for (const route of ["send", "resume"] as const) {
  test(`/${route}: a permission sentence for a head pushed after it was shown is 409 with nothing sent or recorded; with the head returned it is recorded and said`, async () => {
    remote = OLD;
    const t = await finished(`${route} sentence`);
    const seen = await grantHeads(t);
    remote = NEW;
    const before = reached(SENTENCE);
    const res = await post(`/api/tasks/${t.id}/${route}`, { text: SENTENCE, seenHeads: seen });
    expect(res.status).toBe(409);
    const body = (await res.json()) as GrantHeadsChanged;
    expect(body.error).toBe("PR に新しい push がありました");
    expect(body.changes).toContain(`PR #${PR}: head ${OLD.slice(0, 9)} → ${NEW.slice(0, 9)}`);
    expect(body.grantHeads).toEqual([{ repo: "acme/heads", pr: PR, head: NEW }]);
    expect(rows(t)).toEqual([]);
    expect(reached(SENTENCE)).toBe(before);
    // nothing shown at all is refused the same way
    expect((await post(`/api/tasks/${t.id}/${route}`, { text: SENTENCE, seenHeads: [] })).status).toBe(409);
    expect(rows(t)).toEqual([]);
    expect((await post(`/api/tasks/${t.id}/${route}`, { text: SENTENCE, seenHeads: body.grantHeads })).status).toBe(200);
    await done(t);
    expect(reached(SENTENCE)).toBeGreaterThan(before);
    expect(rows(t)).toEqual([{ kind: "answer", target: PR, head: NEW, by: "owner" }]);
    expect(lines(t)).toContain(`許可を記録しました: PR #${PR} をマージ（head ${NEW.slice(0, 7)}）`);
  });

  test(`/${route}: words for a head pushed after it was shown are delivered and grant nothing, and the line shows the head to send again with`, async () => {
    remote = OLD;
    const t = await finished(`${route} words`);
    const seen = await grantHeads(t);
    remote = NEW;
    const before = reached(WORDS);
    expect((await post(`/api/tasks/${t.id}/${route}`, { text: WORDS, seenHeads: seen })).status).toBe(200);
    expect(await granted(t, NEW)).toBe(false);
    await done(t);
    expect(reached(WORDS)).toBeGreaterThan(before);
    expect(rows(t)).toEqual([]);
    expect(lines(t)).toContain(`返信から許可を読みましたが、記録していません: PR #${PR} をマージ（見せた head ${OLD.slice(0, 7)}、今の head ${NEW.slice(0, 7)} なので、まだ通りません）。もう一度返信すれば許可できます`);
    expect((await post(`/api/tasks/${t.id}/${route}`, { text: WORDS, seenHeads: await grantHeads(t) })).status).toBe(200);
    expect(await granted(t, NEW)).toBe(true);
    expect(rows(t)).toEqual([{ kind: "answer", target: PR, head: NEW, by: "owner" }]);
    await done(t);
  });

  test(`/${route}: a screen request that does not say what was shown has shown nothing: a sentence is 409 and words grant nothing`, async () => {
    remote = OLD;
    const t = await finished(`${route} unshown`);
    const before = reached(SENTENCE);
    const res = await post(`/api/tasks/${t.id}/${route}`, { text: SENTENCE });
    expect(res.status).toBe(409);
    expect(((await res.json()) as GrantHeadsChanged).grantHeads).toEqual([{ repo: "acme/heads", pr: PR, head: OLD }]);
    // another PR's head shown is not this PR's
    expect((await post(`/api/tasks/${t.id}/${route}`, { text: SENTENCE, seenHeads: [{ repo: "acme/heads", pr: CLOSED, head: OLD }] })).status).toBe(409);
    expect(rows(t)).toEqual([]);
    expect(reached(SENTENCE)).toBe(before);
    for (const seenHeads of [undefined, [{ repo: "acme/heads", pr: CLOSED, head: OLD }]]) {
      expect((await post(`/api/tasks/${t.id}/${route}`, { text: WORDS, seenHeads })).status).toBe(200);
      expect(await granted(t, OLD)).toBe(false);
      await done(t);
      expect(rows(t)).toEqual([]);
    }
  });
}

test("a call that is not the screen's has no card to show: its sentence is sent and kept as a call's, without seenHeads", async () => {
  remote = OLD;
  const t = await finished("bare call");
  expect((await fetch(`${base}/api/tasks/${t.id}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: SENTENCE }) })).status).toBe(200);
  await done(t);
  expect(rows(t)).toEqual([{ kind: "answer", target: PR, head: "", by: "api" }]);
});
