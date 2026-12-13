/**
 * The drive process (`ops-kit/processes/p4-drive.md`): the daemon carries a Task's PR forward after the Task has put it
 * out. The progress is read from the Task's jobs (the kind and result of the last one); nothing else is stored.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { DriveInput, DriveStarted, Job, Task } from "@switchboard/protocol";
import { childEnv } from "@switchboard/adapter-claude";
import { dependsWaits, STOP_WAITS_MS } from "../depends-resume.ts";
import { JobError, requestJob } from "../jobs.ts";
import { workPhase } from "../task-status.ts";
import { releaseBody } from "../../../../scripts/parallel-guard.ts";
import { commentStoredIssue, editStoredIssue } from "../backlog-edit.ts";
import { buildStartPrompt } from "../backlog-prompt.ts";
import { changesInApp } from "../backlog-local.ts";
import { confirmationsOf, criteria, postMergeOf } from "../backlog-item.ts";
import { readStoredIssue } from "../backlog-stored.ts";
import { loadProcess } from "../process-defs.ts";
import { StopReport, issueOf } from "../stops.ts";
import { savedConfigFile } from "../workspace-config.ts";
import { otherRepo } from "./helpers.ts";
import { TASK_MARK } from "../detached.ts";
import { decidesNothing } from "../machine.ts";
import { workspaceConfigEnv } from "../workspace-config.ts";
import type { ServerContext, ServerContextInit } from "./context.ts";

/** The process id of the drive process, as written in a Task's provenance when the daemon created it. */
const DRIVE_PROCESS = "p4-drive";

/** Whether the Task was started under the drive process (its provenance is written by the daemon; a Task cannot write it). */
export function driveOf(sc: Pick<ServerContext, "db">, taskId: string): boolean {
  return sc.db.getTaskProvenance(taskId)?.process?.id === DRIVE_PROCESS;
}

/** Ask for the first job of the drive under the Task's name: the local CI, or (`from: "gate"`) the merge verdict that merges at a merge. */
export function startDrive(sc: Pick<ServerContext, "db" | "jobDeps" | "tasks">, input: DriveInput): DriveStarted {
  if (!driveOf(sc, input.taskId)) throw new JobError("この Task は進行型（p4-drive）で始めていません", 409);
  // a Task handed back goes on in the current process: the drive would not carry what it asks here
  if (handedBack(sc, input.taskId)) throw new JobError("この Task は進行型から今の工程に戻しました。今の工程の手順で続けてください", 409);
  const { taskId, pr, cwd } = input;
  if (input.from === "gate") {
    // the Task's own call: the consent it was given (the record of its merge consent) is what `allowLarge` counts on
    const job = requestJob(sc.jobDeps, { kind: "gate", taskId, pr, cwd, allowLarge: true, merge: "merge" });
    return { jobId: job.id, step: "gate" };
  }
  const job = requestJob(sc.jobDeps, { kind: "local-ci", taskId, pr, cwd });
  return { jobId: job.id, step: "local-ci" };
}

/** A child process the drive runs (`ops-kit review-prep`, `ops-kit pr post-review`): its argv, folder and environment, and what it answered. Tests put a fake in its place (`driveChild`). */
export type DriveChild = (argv: string[], o: { cwd: string; env: Record<string, string | undefined> }) => Promise<{ code: number; stdout: string; stderr: string }>;

const CHILD_TIMEOUT_MS = 20 * 60_000;

const spawnChild: DriveChild = async (argv, o) => {
  const [cmd, ...rest] = argv;
  const p = Bun.spawn([Bun.which(cmd!, { PATH: o.env.PATH ?? "" }) ?? cmd!, ...rest], { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHILD_TIMEOUT_MS });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
};

const running = new WeakMap<object, Set<number>>();

/** A Task in a turn or waiting for an approval has not stopped yet: the drive takes no step for it until that turn ends (`setupDrive`). */
const inTurn = (t: Task): boolean => ["turn", "approval"].includes(workPhase(t));

/**
 * The Task's open wait on the PR (a `depends` stop on `pr#<n>`): the drive goes on only while the Task still waits on it. A stop the Task
 * wrote under another id does not close this one, so a Task the person talked to may still have it open.
 */
const waitOf = (sc: Pick<ServerContext, "db">, taskId: string, pr: number) => dependsWaits(sc.db.listStopRecords([taskId])).find((w) => w.stop.work.taskId === taskId && w.numbers.includes(pr))?.stop ?? null;

/** The last line of a child's error output, or its exit when it wrote none. */
const lastLine = (r: { code: number; stderr: string }): string => r.stderr.trim().split("\n").at(-1) || `exit ${r.code}`;

/** The mark a wake for a job ends with: the record of that step having been sent (or queued) to the Task, read by the looks of `setupDrive`. */
const wakeMark = (job: Pick<Job, "id">): string => `（進行型 job#${job.id}）`;

/**
 * Sends the Task a turn, marked with its job. A refused send is only logged: nothing is recorded, so the next look (the end of the
 * Task's turn, the daemon's start) takes the step again.
 */
async function wake(sc: Pick<ServerContext, "tasks" | "db">, job: Job, text: string): Promise<void> {
  // 中断 means the Task does not come back on its own: no turn is started or queued for an aborted Task; the look at the end of the turn
  // the person sends it takes the step again (the steps that only ask the next job go on)
  if (sc.db.getTask(job.taskId)?.status === "aborted") return;
  // a reply held in memory for background jobs under the admission hold can be dropped (中断, a dying runner, the daemon stopping):
  // the drive does not send one; the look when the hold lifts or the background work empties sends it, handed over or stored
  if (sc.tasks.wouldHold(job.taskId)) return;
  try {
    await sc.tasks.send(job.taskId, `${text}\n\n${wakeMark(job)}`, { daemon: true });
  } catch (e) {
    console.error(`[drive] ${job.taskId}: could not wake the Task: ${String((e as Error)?.message ?? e)}`);
  }
}

/** The environment of the drive's children: a job's (no Task mark), the workspace's own settings, and the records at the daemon's own address as a Task has them. */
function driveEnv(sc: Pick<ServerContext, "jobDeps" | "cfg" | "localUrl">, ws: { id: string; backlog?: string } | null): Record<string, string | undefined> {
  const env = childEnv(sc.jobDeps.env);
  delete env[TASK_MARK];
  delete env.SWITCHBOARD_SUPERVISED;
  Object.assign(env, workspaceConfigEnv(ws), { BACKLOG_URL: `${sc.localUrl()}/api/backlog`, BACKLOG_TOKEN_FILE: sc.cfg.tokenPath });
  if (ws?.backlog === "switchboard") env.BACKLOG_WORKSPACE = ws.id;
  return env;
}

/** What a Task is woken with: what the result is, the things to fix, and how to go on. Nothing else (no rule text). */
function fixPrompt(pr: number, what: string, items: string[]): string {
  return [`PR #${pr}: ${what}`, ...items.map((i) => `- ${i}`), "直して push し、指摘のスレッドに返信してから `ops-kit drive " + pr + "` で止まってください。"].join("\n");
}

/**
 * The words that take a Task back to the current process: the pipeline's resume entry for its PBI, rendered the way a stage start renders it
 * (the meta checkout's definition, like the skills). null = there is no PBI, workspace or definition to render it from.
 */
function pipelineEntry(sc: Pick<ServerContext, "db" | "metaWorkspace" | "settings" | "completeTaskModelFor">, task: Task): string | null {
  const pbi = issueOf(task);
  const ws = task.workspaceId ? sc.db.getWorkspace(task.workspaceId) : undefined;
  const meta = sc.metaWorkspace();
  if (pbi === null || !ws || !meta) return null;
  const local = ws.backlog === "switchboard";
  const changes = changesInApp(ws, savedConfigFile(ws.id));
  const taskModel = sc.completeTaskModelFor(task.runner);
  try {
    return buildStartPrompt({ number: pbi }, "complete", { resume: true, review: sc.settings().reviewRunner, other: otherRepo(meta, ws), local, localForge: changes.local, push: changes.push, runner: task.runner, taskAlias: taskModel && "alias" in taskModel ? taskModel.alias : undefined }, loadProcess("p0-pipeline", meta.path));
  } catch (e) {
    console.error(`[drive] ${task.id}: the pipeline entry could not be rendered: ${String((e as Error)?.message ?? e)}`);
    return null;
  }
}

/**
 * The drive left its path (a job that did not end, material that could not be made, a result that cannot be read, a verdict that is not
 * the person's to answer): the Task is woken with why and the current process's resume entry, and goes on in that process. Nothing is mended here.
 */
async function offPath(sc: Pick<ServerContext, "tasks" | "db" | "metaWorkspace" | "settings" | "completeTaskModelFor">, job: Job, why: string): Promise<void> {
  const task = sc.db.getTask(job.taskId);
  const entry = task ? pipelineEntry(sc, task) : null;
  await wake(sc, job, entry ? `進行型から今の工程に戻しました。理由: ${why}\n\n${entry}` : `進行型から外れました。理由: ${why}`);
  // the hand-back is the daemon's own record once its turn reached the Task or its stored queue (the drive sends nothing that would only be
  // held); a refused send records nothing, and the next look sends it again
  if (sc.db.hasMessageWith(job.taskId, wakeMark(job))) sc.tasks.recordStop(job.taskId, StopReport.parse({ id: HANDED_BACK, op: "drive hand-back", target: `PR #${job.pr}`, reason: "depends", evidence: `job#${job.id} で今の工程に戻した`, safety: "unknown", state: "resolved", conditions: [] }));
}

/** The id of the stop the daemon records on a Task it handed back to the current process (`offPath`): once there, the drive leaves the Task alone. */
const HANDED_BACK = "drive-handed-back";
/** Whether the Task was handed back: the daemon's record. */
const handedBack = (sc: Pick<ServerContext, "db">, taskId: string): boolean => sc.db.listStopRecords([taskId]).some((r) => r.id === `${taskId}/${HANDED_BACK}`);

/** A job of the same Task and PR that was asked after this one: the step this job leads to was already taken. */
const laterJob = (sc: Pick<ServerContext, "db">, job: Job): boolean => sc.db.jobsOf(job.repo, [job.pr]).some((j) => j.taskId === job.taskId && j.id > job.id);

/**
 * A job of the Task ended (`jobDeps.onFinish`, also from `recoverJobs` after a restart, and the looks of `setupDrive`): the next step of
 * the drive is taken from what it was and how it ended. A Task not started under `p4-drive`, a job with a later one of the Task's for the
 * PR (the step is taken), and a Task with no open wait on the PR are left alone; while the Task is in a turn, the end of that turn takes it.
 * The Task is woken only for what it has to fix, or when the drive leaves its path; nothing else is sent to it.
 */
export async function advanceDrive(sc: ServerContext, job: Job): Promise<void> {
  if (!driveOf(sc, job.taskId) || job.status === "running") return;
  const mine = running.get(sc) ?? running.set(sc, new Set()).get(sc)!;
  if (mine.has(job.id)) return;
  const task = sc.db.getTask(job.taskId);
  // handed back: the jobs the Task asks from now on (its own local CI, review, `--scope` material) are the current process's, not the drive's
  if (!task || handedBack(sc, task.id)) return;
  mine.add(job.id);
  try {
    // a finished main review goes to the PR once, when it ends and whatever the Task is doing: posting wakes nobody, and the record
    // written before it (postOnce) keeps every later look from posting it again
    if (job.kind === "review" && job.as === null && job.status === "pass" && job.runner && job.result?.review) await postOnce(sc, task, job);
    if (laterJob(sc, job)) return;
    // in a turn: the end of that turn takes it; on background jobs under the admission hold (a wake would only be held): the hold lifting
    // or the background work emptying takes it
    if (inTurn(task) || sc.tasks.wouldHold(task.id) || !waitOf(sc, task.id, job.pr)) return;
    if (job.kind === "local-ci") await afterCi(sc, job);
    else if (job.kind === "review" && job.as === null) await afterReview(sc, job);
    else if (job.kind === "gate") await afterGate(sc, job);
  } catch (e) {
    await offPath(sc, job, `進行の途中で失敗しました: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  } finally {
    mine.delete(job.id);
  }
}

const place = (sc: Pick<ServerContext, "jobDeps">, repo: string, fallback: string, pr: number): string => {
  const env = sc.jobDeps.env;
  const root = env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache");
  return join(root, "ops-kit", "review", `${repo.split("/")[1] || basename(fallback)}.review${pr}`);
};

async function afterCi(sc: ServerContext, job: Job): Promise<void> {
  const task = sc.db.getTask(job.taskId);
  if (!task) return;
  if (job.status === "aborted") return offPath(sc, job, `ローカル CI の仕事が途中で終わりました（job#${job.id}）`);
  // only a run that judged the change and failed has something to fix; one that judged nothing (it could not run, or could not post
  // its result) leaves the drive's path. Exit 0 with no result is a pass the run reused (an earlier pass of the same change)
  if (job.result?.ci?.outcome === "fail") {
    const lines = (job.summary ?? "").split("\n").filter((l) => l.trim() !== "");
    return wake(sc, job, fixPrompt(job.pr, `ローカル CI が失敗しました（job#${job.id}）`, lines));
  }
  if (job.status !== "pass") return offPath(sc, job, `ローカル CI が判定せずに終わりました（job#${job.id}、exit ${job.exitCode ?? "?"}）`);
  // the material is made in the review's place by the command; the review is asked for once it is there (the reviewer is the app's to choose)
  const ws = task.workspaceId ? sc.db.getWorkspace(task.workspaceId) : null;
  const cwd = ws?.path ?? task.cwd;
  const out = place(sc, job.repo, cwd, job.pr);
  mkdirSync(dirname(out), { recursive: true });
  const r = await (sc.opts.driveChild ?? spawnChild)(["ops-kit", "review-prep", String(job.pr), "--out", out], { cwd, env: driveEnv(sc, ws) });
  if (r.code !== 0) return offPath(sc, job, `主レビューの材料を作れませんでした: ${lastLine(r)}`);
  if (laterJob(sc, job)) return;
  requestJob(sc.jobDeps, { kind: "review", taskId: task.id, pr: job.pr, cwd: out, promptFile: "_review/prompt.md", outFile: "_review/out.md" });
}

/** The id of the daemon's record that a review job's posting was started, then how it ended (`postOnce`). */
const postedId = (job: Pick<Job, "id">): string => `drive-posted-${job.id}`;

/**
 * Posts a finished main review to the PR at most once: the record is written before the child runs (a daemon stopped during it does not
 * post again), then updated with how it ended. Returns null when it was posted (now or before), or the reason it could not be.
 */
async function postOnce(sc: ServerContext, task: Task, job: Job): Promise<string | null> {
  const id = postedId(job);
  const prev = sc.db.listStopRecords([task.id]).filter((r) => r.id === `${task.id}/${id}`).at(-1);
  if (prev) return prev.evidence.startsWith("failed: ") ? prev.evidence.slice("failed: ".length) : null;
  const mark = (evidence: string) => sc.tasks.recordStop(task.id, StopReport.parse({ id, op: "drive post-review", target: `PR #${job.pr}`, reason: "depends", evidence: evidence.slice(0, 300), safety: "unknown", state: "resolved", conditions: [] }));
  mark("posting");
  const ws = task.workspaceId ? sc.db.getWorkspace(task.workspaceId) : null;
  const cwd = ws?.path ?? task.cwd;
  // the job's own copy of the output (the reviewer cannot write there), the one the record was read from
  const out = join(sc.jobDeps.dir, String(job.id), "out.md");
  const r = await (sc.opts.driveChild ?? spawnChild)(["ops-kit", "pr", "post-review", String(job.pr), "--who", job.runner!, "--file", out, "--job", String(job.id)], { cwd, env: driveEnv(sc, ws) });
  mark(r.code === 0 ? "posted" : `failed: ${lastLine(r)}`);
  return r.code === 0 ? null : lastLine(r);
}

async function afterReview(sc: ServerContext, job: Job): Promise<void> {
  const task = sc.db.getTask(job.taskId);
  if (!task) return;
  if (job.status !== "pass" || !job.runner) return offPath(sc, job, `主レビューの仕事が終わりませんでした（job#${job.id}、${job.status}）`);
  const review = job.result?.review;
  if (!review) return offPath(sc, job, `主レビューの出力を読めませんでした（job#${job.id}）`);
  const blocking = review.findings.filter((f) => f.severity === "blocker" || f.severity === "should-fix");
  const failed = await postOnce(sc, task, job);
  if (failed !== null) return offPath(sc, job, `主レビューを PR に転記できませんでした: ${failed}`);
  const out = join(sc.jobDeps.dir, String(job.id), "out.md");
  // the finding lines as the reviewer wrote them (a finding outside the diff has no thread; its text is only here and in the summary comment)
  const written = findingLines(out);
  const items = written.length ? written : blocking.map((f) => `[${f.severity}] ${f.path ? `${f.path}:${f.line}` : "（場所を読めない）"}`);
  if (review.unreadable) items.push(`形を読めなかった blocker・should-fix の行が ${review.unreadable} 件あります（PR のレビューのコメントで読む）`);
  if (blocking.length || review.unreadable) return wake(sc, job, fixPrompt(job.pr, `主レビューの指摘です。全文は PR のレビュー（行のスレッドと要約のコメント）にあります（job#${job.id}）`, items));
  requestJob(sc.jobDeps, { kind: "gate", taskId: task.id, pr: job.pr, cwd: task.cwd, merge: "merge" });
}

/**
 * The merge verdict ended. The merge is the verdict job's own (`merge-gate.ts --merge` merges only on its merge verdict), so the drive only
 * reads what it says: merged, the person's to answer (only `[聞く]` reasons, asked for the first time), or off the path. No other way to merge is here.
 */
async function afterGate(sc: ServerContext, job: Job): Promise<void> {
  const task = sc.db.getTask(job.taskId);
  if (!task) return;
  if (job.status === "aborted") return offPath(sc, job, `マージ判定の仕事が途中で終わりました（job#${job.id}）`);
  const gate = job.result?.gate;
  if (!gate) return offPath(sc, job, `マージ判定の結果を読めませんでした（job#${job.id}。判定できなかった）`);
  if (gate.verdict === "merge" && gate.merged) return closeDrive(sc, task, job);
  if (gate.verdict === "merge") return offPath(sc, job, `判定は merge でしたがマージされていません（job#${job.id}）`);
  const askOnly = !gate.allowLarge && gate.ask.length > 0 && gate.recheck.length === 0 && gate.reasons.length > 0 && gate.reasons.every((r) => r.startsWith("[聞く]"));
  if (askOnly) return askMerge(sc, task, job);
  const why = gate.recheck.length ? `再チェックが要ります（${gate.recheck.join(", ")}）` : `マージ判定が止めました`;
  return offPath(sc, job, `${why}（job#${job.id}）: ${gate.reasons.slice(0, 5).join(" / ")}`.slice(0, 900));
}

/** Every open wait of the Task on the PR is closed with `what`: the record that the drive's step for it was taken (the looks skip a closed wait). */
function giveWay(sc: Pick<ServerContext, "db" | "tasks">, taskId: string, pr: number, what: string): void {
  for (const w of dependsWaits(sc.db.listStopRecords([taskId])).filter((x) => x.stop.work.taskId === taskId && x.numbers.includes(pr))) {
    const { id: wid, work: _work, at: _at, answer: _answer, ...rest } = w.stop;
    sc.tasks.recordStop(taskId, { ...rest, id: wid.slice(taskId.length + 1), state: "resolved", conditions: w.stop.conditions.map((c) => ({ ...c, met: true })), actions: [...w.stop.actions, { attempt: w.stop.actions.length + 1, at: Date.now(), what, ok: true }].slice(-20) });
  }
}

/** The reason the person must answer goes to them as the decision stop of the Task, with the fixed grant sentence; nothing is asked of the gate and nothing is merged. */
async function askMerge(sc: ServerContext, task: Task, job: Job): Promise<void> {
  const gate = job.result!.gate!;
  const reasons = gate.reasons.map((r) => r.replace(/^\[聞く\]\s*/, ""));
  // the kinds first, so every reason is named even when the text is cut at the record's limit; the full text is the verdict job's
  const evidence = `聞く理由: ${gate.ask.join(", ")}（全文は job#${job.id} の判定）。${reasons.join(" / ")}`;
  // no condition on the stop: it waits for the person's answer, and only for that. Each verdict is its own question (the op names the job),
  // so an answer the person gave to an earlier one does not answer this one
  const id = `merge-ask-${job.pr}-${job.id}`;
  sc.tasks.recordStop(task.id, StopReport.parse({ id, op: `merge-gate job#${job.id}`, target: `PR #${job.pr}`, reason: "decision", evidence: evidence.slice(0, 300), safety: "unknown", grant: `PR #${job.pr} をマージしてよい`, state: "waiting" }));
  // every open wait of the Task on the PR gives way to the question (one left open would keep the question from the person); the answer
  // wakes the Task, which asks the verdict again and waits on the PR again
  giveWay(sc, task.id, job.pr, `マージの許可の問い（${id}）に替えた`);

}

/**
 * The PR is merged: the Task Issue (the PBI's only sub-issue) gets its result comment and is closed, the PBI gets its `## 結果` and is closed (or,
 * with a line still waiting for the person or for after the merge, stays open at In review), and the PBI's claim is released as the guard's release writes it.
 */
async function closeDrive(sc: ServerContext, task: Task, job: Job): Promise<void> {
  const pbi = issueOf(task);
  const ws = task.workspaceId ? sc.db.getWorkspace(task.workspaceId) : undefined;
  const source = ws ? sc.db.getWorkspaceBacklogSource(ws.id) : null;
  const detail = ws && pbi !== null ? readStoredIssue(sc.db, ws, pbi) : null;
  if (!ws || !source || pbi === null || !detail) throw new Error(`PR #${job.pr} はマージされましたが、PBI を保存から読めませんでした`);
  const subs = detail.issue.subIssues ?? [];
  if (subs.length !== 1) throw new Error(`PR #${job.pr} はマージされましたが、PBI #${pbi} の Task が 1 件ではありません（${subs.length} 件）`);
  const [taskNo] = subs as [number];
  const head = job.head ?? job.result?.gate?.head ?? "";
  const verdict = `マージ判定 job#${job.id}: merge（head ${head.slice(0, 7) || "不明"}）`;
  commentStoredIssue(sc.db, source, taskNo, `PR #${job.pr} がマージされました。${verdict}。進行型（p4-drive）が結果を記録して閉じました。`);
  editStoredIssue(sc.db, source, taskNo, { state: "CLOSED", stateReason: "COMPLETED", fields: { Status: "Done" } });
  const body = detail.issue.body;
  const waiting = [...confirmationsOf(body), ...postMergeOf(body)];
  const lines = body.split("\n");
  const criteriaLines = criteria(body).map((c) => lines[c.line]!);
  const result = ["## 結果", "", `PR #${job.pr} がマージされました。${verdict}。進行型（p4-drive）が書きました。`, "", "受け入れ条件（本文の行のまま。検証は PR 本文の対応表）:", "", ...criteriaLines, ...(waiting.length ? ["", `残っている行（閉じずに In review にします）: ${waiting.map((w) => `${w.n}`).join(", ")}`] : [])];
  const next = /^## 結果$/m.test(body) ? body : `${body.replace(/\s+$/, "")}\n\n${result.join("\n")}\n`;
  editStoredIssue(sc.db, source, pbi, { body: next, expectedBodyRevision: detail.bodyRevision, ...(waiting.length ? { fields: { Status: "In review" } } : { state: "CLOSED", stateReason: "COMPLETED", fields: { Status: "Done" } }) });
  // the claim is given back as `parallel-guard release` writes it, and the lease with it where the repository has one
  commentStoredIssue(sc.db, source, pbi, releaseBody(waiting.length ? "進行型がマージまで進めた（確認待ちの行が残る）" : "進行型がマージして閉じた"));
  // the close is taken: the Task's waits on the PR are closed, so a later look (a turn's end, a restart) does not close it again over what came after
  giveWay(sc, task.id, job.pr, `PR #${job.pr} のマージを記録して閉じた`);
  const repository = sc.leaseRepository(ws);
  if (repository) await sc.leases!.release(repository, pbi);
}


/** The blocker and should-fix lines of a review's `### Findings` section, as written; none when the file cannot be read. */
function findingLines(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const section = text.split(/^### Findings\s*$/m)[1]?.split(/^### /m)[0] ?? "";
  return section.split("\n").map((l) => l.replace(/^- /, "").trim()).filter((l) => /^\[(blocker|should-fix)\]/.test(l));
}

/**
 * The looks that take a step the drive could not take when its job ended (the Task was in a turn, a send was refused, the daemon stopped):
 * at the end of each turn of a drive Task, when its background work empties and when the admission hold lifts (`setupDrive`), and once
 * at the daemon's start, after
 * the turns a stopped daemon left are marked aborted (`setupDriveAfterListen`). For each PR the Task waits on, its last job goes on when it
 * has ended and its wake was neither handed over nor stored in the Task's reply queue (a step already taken left a later job, the job's mark,
 * or a closed wait). A wake that would only be held for background jobs under the admission hold is not sent until a later look. A review
 * whose posting was cut by a restart may be posted again.
 */
const look = (sc: Pick<ServerContextInit, "db" | "tasks" | "advanceDrive">, taskId: string): void => {
  if (!driveOf(sc, taskId)) return;
  const jobs = sc.db.listJobs(Date.now() - STOP_WAITS_MS).filter((j) => j.taskId === taskId);
  for (const w of dependsWaits(sc.db.listStopRecords([taskId])).filter((x) => x.stop.work.taskId === taskId)) {
    for (const pr of w.numbers) {
      const last = jobs.filter((j) => j.pr === pr).sort((a, b) => b.id - a.id)[0];
      // taken: a message handed to the Task or a stored reply carries its mark (the drive sends no reply that would only be held)
      if (!last || sc.db.hasMessageWith(taskId, wakeMark(last)) || last.status === "running") continue;
      sc.advanceDrive(last).catch((e) => console.error(`[drive] job#${last.id}: ${String((e as Error)?.message ?? e)}`));
    }
  }
};

export function setupDrive(sc: Pick<ServerContextInit, "db" | "cfg" | "tasks" | "advanceDrive">): void {
  if (decidesNothing(sc.cfg)) return;
  sc.tasks.onTurnEnd((taskId) => look(sc, taskId));
  // a wake that would have been held is sent when the hold lifts or the background work empties
  sc.tasks.onBackgroundEmpty((taskId) => look(sc, taskId));
  sc.tasks.onAdmissionResumed(() => {
    for (const task of sc.db.listTasksUpdatedSince(Date.now() - STOP_WAITS_MS)) look(sc, task.id);
  });
}

/** At the daemon's start, after the turns a stopped daemon left are marked aborted: every drive Task is looked at once. */
export function setupDriveAfterListen(sc: Pick<ServerContextInit, "db" | "cfg" | "tasks" | "advanceDrive">): void {
  if (decidesNothing(sc.cfg)) return;
  for (const task of sc.db.listTasksUpdatedSince(Date.now() - STOP_WAITS_MS)) look(sc, task.id);
}
