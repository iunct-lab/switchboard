// test-reads: ops-kit/fixtures/config-with-phase.json
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Task } from "@switchboard/protocol";
import { boot, detailOf, fakeGh, importedAs, refreshed, useBacklogDaemon, type BacklogDaemonState } from "./api-test-harness.ts";
import type { CoreServer } from "./server.ts";
import { loadConfig as loadOpsConfig } from "../../../ops-kit/src/config.ts";
import { fakeGh as fakeKitGh } from "../../../ops-kit/src/gh.ts";
import { lint, formatLint } from "../../../ops-kit/src/lint.ts";
import { readRecords } from "../../../ops-kit/src/backlog-client.ts";
import { runPbiConfirmApply } from "../../../ops-kit/src/pbi-confirm-apply.ts";

// `ops-kit pbi-confirm apply` against the real daemon. The confirm is the app's own review job (`as: confirm`) whose command
// is fake: it copies a written answer into the job's output. PBI 304 is the Ready PBI of the fake GitHub; its body is set
// here with a valid shape, so `ops-kit lint --issue` reads it.

let root: string;
let repo: string;
let task: string;
let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } } as BacklogDaemonState);

const PBI = 304;
const CRITERIA = [
  "## ユーザーストーリー",
  "",
  "確認の結果を PBI に反映したい。",
  "",
  "## 到達点 / 受け入れ条件",
  "- [ ] one（検証: `ops-kit/src/a.test.ts`）",
  "- [ ] two（検証: 画面で見る）",
  "- [ ] three（検証: 観測の値）",
  "- [ ] four（利用者確認: 見て答える）",
  "- [ ] six（検証: `x` の E2E）",
  "- [x] seven（検証: `y.test.ts`）",
  "",
  "## スコープ外",
  "- なし",
  "",
  "## 元要望",
  "なし（API テストの PBI）",
  "",
  "**Story Points**: 2",
].join("\n");

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "switchboard-pbi-confirm-api-"));
  repo = join(root, "repo");
  task = join(root, "task");
  mkdirSync(repo);
  const sh = (...argv: string[]) => {
    const r = Bun.spawnSync(argv, { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
  };
  sh("git", "init", "-q");
  sh("git", "remote", "add", "origin", "https://github.com/acme/app.git");
  sh("git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root");
  sh("git", "worktree", "add", "-q", "--detach", task);
  writeFileSync(join(repo, "prompt.md"), "confirm");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const claudeTask = (id: string): Task => {
  const at = Date.now();
  return { id, workspaceId: null, title: "t", stage: null, runner: "claude", cwd: task, scope: [task], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};

/** The answer the fake confirm command copies into its output. */
function answer(lines: string[]): string {
  const file = join(root, `answer-${Math.random().toString(36).slice(2)}.md`);
  writeFileSync(file, ["### Lines", ...lines, "", "### Verdict", "one sentence", ""].join("\n"));
  return file;
}

/** Boots the daemon with the PBI 304 body set, and a Task the confirm job can name. */
async function boots() {
  const fake = fakeGh();
  // a created Issue gets its number and node id from GitHub's answer (`gh api … POST …/issues`)
  let next = 900;
  const gh: typeof fake.gh = async (args, cwd) => {
    if (args[0] === "api" && args.includes("POST") && args.some((x) => /\/issues$/.test(x))) {
      const number = next++;
      const at = "2026-12-10T00:00:00Z";
      const field = (k: string) => args.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1) ?? "";
      return { code: 0, stdout: JSON.stringify({ node_id: `I_${number}`, number, html_url: `https://github.com/acme/app/issues/${number}`, title: field("title"), body: field("body"), state: "open", created_at: at, updated_at: at }), stderr: "" };
    }
    return fake.gh(args, cwd);
  };
  const answers = { file: "" };
  const base = await boot(gh, undefined, {}, undefined, undefined, {
    jobCommand: () => ({ argv: ["sh", "-c", `cp '${answers.file}' "$JOB_OUT"`], tail: "" }),
  });
  importedAs(PBI, { body: CRITERIA });
  await refreshed(base, false);
  core!.db.insertTask(claudeTask("t-confirm"));
  // the kit reads the app's address and key together (passRecords); the test daemon takes any key
  const token = join(root, "client-token");
  writeFileSync(token, "k\n");
  return { base, answers, env: { BACKLOG_URL: `${base}/api/backlog`, BACKLOG_TOKEN_FILE: token, GH_REPO: "acme/app" } };
}

/** Asks the daemon for a confirm of `pr` with `file` as its answer, and waits until it ends. */
async function confirmJob(base: string, pr: number): Promise<Job> {
  const r = await fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify({ kind: "review", taskId: "t-confirm", pr, as: "confirm", cwd: repo, promptFile: "prompt.md", outFile: "out.md" }) });
  expect(r.status).toBe(202);
  const job = (await r.json()) as Job;
  for (let i = 0; i < 300 && core!.db.getJob(job.id)!.status === "running"; i++) await Bun.sleep(20);
  return core!.db.getJob(job.id)!;
}

/** The writes `apply` sent to the daemon, in order (a GET is not one). */
interface Sent {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

/** Runs `apply` through the kit against the daemon; `sent` records the writes it makes. */
const apply = (env: Record<string, string>, argv: string[], sent: Sent[] = []) => {
  const out: string[] = [];
  const err: string[] = [];
  const spy = (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") sent.push({ method, path: new URL(url).pathname, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
    return fetch(url, init);
  };
  return runPbiConfirmApply(argv, env, { out: (s) => out.push(s), err: (s) => err.push(s) }, { fetch: spy }).then((code) => ({ code, out, err }));
};

test("apply writes the confirm job's results into the PBI and opens a Task for an unmet line; the PBI goes back to In progress", async () => {
  const { base, answers, env } = await boots();
  answers.file = answer([
    "- 1: confirmed — テストの名前がある",
    "- 2: unmet — スマホ縦で 4 行に折り返した",
    "- 3: met — 値を見た",
    "- 5: met — E2E が通った",
    "- 6: met — y のテストを見た",
  ]);
  const job = await confirmJob(base, PBI);
  expect([job.status, job.as, job.pr]).toEqual(["pass", "confirm", PBI]);
  expect(core!.db.getJob(job.id)!.result?.confirm?.lines.map((l) => l.n)).toEqual([1, 2, 3, 5, 6]);

  const sent: Sent[] = [];
  const r = await apply(env, [String(PBI), "--job", String(job.id)], sent);
  expect(r.err).toEqual([]);
  expect(r.code).toBe(1);
  expect(sent.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /api/backlog/${PBI}`, `POST /api/backlog/${PBI}/comment`, "POST /api/backlog", `PATCH /api/backlog/${PBI}`]);
  const task = sent.find((c) => c.method === "POST" && c.path === "/api/backlog")!.body!;
  expect(task).toMatchObject({ title: "Task: 受け入れ条件 2 を満たす — two（検証: 画面で見る）", parent: PBI, labels: ["type:task"] });
  const body = (await detailOf(base, PBI)).issue.body;
  expect(body.split("\n")).toContain("- [ ] two（検証: 画面で見る）");
  expect(body.split("\n")).toContain(`- [x] one（検証: \`ops-kit/src/a.test.ts\`） — 確認: job#${job.id}（テストの名前がある）`);
  // the person's line is not touched
  expect(body.split("\n")).toContain("- [ ] four（利用者確認: 見て答える）");
  const records = await readRecords(env, { fresh: false });
  expect(records.comments.some((c) => c.issue === PBI && c.body.startsWith("## 確認の結果"))).toBe(true);
  expect(records.issues.some((i) => i.title === "Task: 受け入れ条件 2 を満たす — two（検証: 画面で見る）")).toBe(true);
  expect((await detailOf(base, PBI)).fields).toMatchObject({ Status: "In progress" });
}, 30000);

test("apply marks a screen line the check cannot run for after the merge, exits 3, and the rewritten PBI passes ops-kit lint", async () => {
  const { base, answers, env } = await boots();
  answers.file = answer([
    "- 1: confirmed — テストの名前がある",
    "- 2: met — 画面を撮って見た",
    "- 3: cannot — [画面] 撮った画面を見る",
    "- 5: met — E2E が通った",
    "- 6: met — y のテストを見た",
  ]);
  const job = await confirmJob(base, PBI);
  const r = await apply(env, [String(PBI), "--job", String(job.id)]);
  expect(r.err).toEqual([]);
  expect(r.code).toBe(3);
  const body = (await detailOf(base, PBI)).issue.body;
  expect(body.split("\n")).toContain("- [ ] three（検証: 観測の値）（マージの後: 画面）");
  expect(body.split("\n")).toContain("- [x] two（検証: 画面で見る） — 確認: job#" + job.id + "（画面を撮って見た）");
  // the rewritten PBI reads as a valid one to the kit's lint
  const cfg = loadOpsConfig(join(import.meta.dir, "../../../ops-kit/fixtures/config-with-phase.json"));
  const records = await readRecords(env, { fresh: false });
  const checked = await lint(fakeKitGh([]), cfg, { records, withProject: false, scope: PBI });
  expect(checked.violations).toEqual([]);
}, 30000);

test("apply with a job of another PBI, or none, writes nothing and exits 2", async () => {
  const { base, answers, env } = await boots();
  answers.file = answer(["- 1: met — ran", "- 2: met — ran", "- 3: met — ran", "- 5: met — ran", "- 6: met — ran"]);
  // a confirm of PBI 305 (not this PBI): the job names another PBI, so `apply` must refuse it
  const other = await confirmJob(base, 305);
  const before = (await detailOf(base, PBI)).issue.body;
  expect((await apply(env, [String(PBI), "--job", String(other.id)])).code).toBe(2);
  expect((await detailOf(base, PBI)).issue.body).toBe(before);
  expect((await readRecords(env, { fresh: false })).comments.some((c) => c.issue === PBI && c.body.startsWith("## 確認の結果"))).toBe(false);
  // no confirm job of this PBI at all
  expect((await apply(env, [String(PBI)])).code).toBe(2);
  expect((await detailOf(base, PBI)).issue.body).toBe(before);
}, 30000);
