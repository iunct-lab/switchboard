/**
 * `bun scripts/local-change-e2e.ts`: a workspace without GitHub goes from a request to a merge on a fake-runner daemon,
 * with no call to GitHub. Two stages, both on the same daemon:
 *
 * 1. `main`: a workspace without a remote. A request, a PBI and its Task are made through the API; the PBI's 実装 is
 *    started and its first prompt must choose local changes; the Task's branch gets two commits and a change with a
 *    `[claude] review` summary and a triage table; the change's local CI runs as a job of the daemon (as a Task asks
 *    it), the review is the app's record of a passing main review (a review job's runner cannot start here, so the
 *    record is written as the app writes it); then `scripts/merge-gate.ts --change` and `scripts/local-merge.ts` run as
 *    child processes with BACKLOG_URL / BACKLOG_WORKSPACE, with a `gh` first on PATH that records any call and fails.
 *    Checked: main has the two commits in order and no merge commit, the branch is gone, the change is closed with its
 *    merge commit, the Task is closed and the PBI's done count is 1.
 * 2. `origin` (`--no-origin` leaves it out): a workspace whose checkout has an origin (a bare repository in the
 *    temporary directory) and whose setting `localChanges` is on. Its process prompt must send main with
 *    `local-merge.ts --push` and name no `gh stack` command. Four changes: (a) merged and sent, the work branch
 *    leaves origin; (b) origin made unreachable: the merge stays and is unsent (exit 3, the Backlog's
 *    `syncs[].unsent.commits` is 1), origin restored and `local-merge.ts --push` sends the same sha; (d) a change with
 *    no review: `local-merge.ts` exits 1 and neither main nor origin's main moves; (c) origin's main
 *    got another commit: the merge is refused with both shas (exit 1) and origin's main does not change.
 * Checked throughout: `gh` was never called. Prints each stage and `ok`.
 * SCREENSHOT=<file.png> (after `bun run --cwd apps/web build`, with Chrome: CHROME_BIN) also saves the first change's
 * page (`/backlog/<workspace>/changes/<n>`) as opened from its URL. Its temporary directory is removed at the end.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backlog, BacklogIssueDetail, Job, RunnerAdapter, Workspace } from "@switchboard/protocol";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";

const W = mkdtempSync(join(tmpdir(), "switchboard.e2e."));
const repoRoot = join(import.meta.dir, "..");
const assert = (ok: unknown, message: string) => {
  if (!ok) throw new Error(message);
};
const step = (s: string) => console.log(`✓ ${s}`);
const withOrigin = !process.argv.includes("--no-origin");

// a gh that is never to be called: it writes down its arguments and fails
const bin = join(W, "bin");
mkdirSync(bin);
const ghCalls = join(W, "gh-calls");
writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${ghCalls}'\nexit 1\n`);
chmodSync(join(bin, "gh"), 0o755);

const gitIn = (dir: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgSign=false", ...a]);
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")} (${dir}): ${r.stderr}`);
  return r.stdout.toString().trim();
};
/** A checkout with one commit (a.txt) and its CI as one step; its branch is main. */
const initRepo = (dir: string) => {
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/ci.yml"), "jobs:\n  check:\n    steps:\n      - run: test -f a.txt\n");
  writeFileSync(join(dir, "a.txt"), "a\n");
  gitIn(dir, "init", "-q", "-b", "main");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "init");
};

// the first checkout: no remote
const repo = join(W, "repo");
mkdirSync(repo);
initRepo(repo);

const prompts: string[] = [];
const runner: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  start(opts, emit) {
    prompts.push(opts.prompt);
    queueMicrotask(() => emit({ t: "session.end", status: "ok" }));
    return { send() {}, respondPermission() {}, async abort() {}, async close() {}, exited: new Promise(() => {}) };
  },
};
const home = join(W, "home");
const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_CANDIDATE: "1" });
// the daemon's gh: recorded with where it ran, and refused (its PATH also has the recording gh first, for a direct
// spawn). The daemon still reads its own meta workspace from GitHub (its checkout, the API budget): that is not this
// run's workspace, and only calls for this run's checkouts are counted
const daemonGh: Array<{ args: string[]; cwd: string | undefined }> = [];
process.env.PATH = `${bin}:${process.env.PATH}`;
const core = await startServer(cfg, [runner], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: async (args, cwd) => { daemonGh.push({ args, cwd }); throw new Error("gh called"); } });
const base = `http://127.0.0.1:${core.server.port}`;
const api = `${base}/api/backlog`;
let failed = false;
try {
  const send = async (method: string, path: string, body?: object) => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const json = (await r.json()) as any;
    assert(r.ok, `${method} ${path}: ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const ws = (await send("POST", "/api/workspaces", { path: repo, backlog: "switchboard" })) as Workspace;
  const create = async (wsId: string, input: object) => ((await send("POST", "/api/backlog", { workspaceId: wsId, ...input })).number as number);
  const view = async (wsId: string, n: number) => (await (await fetch(`${api}/${n}?workspaceId=${wsId}`)).json()) as BacklogIssueDetail;
  /** The Task the app started in a checkout (the job's Task: the daemon asks for it on the Task's behalf). */
  const taskIn = (root: string) => core.db.listTasks().filter((t) => t.cwd === root).at(-1)!.id;
  /** On a new branch of `root` from main, one commit per file; pushed to origin when `origin`. Leaves `root` on main. */
  const commitBranch = (root: string, branch: string, files: string[], origin: boolean) => {
    gitIn(root, "checkout", "-q", "-b", branch);
    for (const file of files) {
      writeFileSync(join(root, file), `${file}\n`);
      gitIn(root, "add", "-A");
      gitIn(root, "commit", "-q", "-m", `add ${file}`);
    }
    if (origin) gitIn(root, "push", "-q", "origin", branch);
    gitIn(root, "checkout", "-q", "main");
    return gitIn(root, "rev-parse", branch);
  };
  /** The change's review summary and triage, as the reviewer and the Task post them. */
  const reviewChange = async (wsId: string, change: number) => {
    await send("POST", `/api/backlog/${change}/comment`, { workspaceId: wsId, text: "[claude] review\n\n### Intent and design\n足すだけ。\n### Security / License / Personal data\n- security: none\n- license: none\n- personal data: none" });
    await send("POST", `/api/backlog/${change}/comment`, { workspaceId: wsId, text: "## レビュー対応\n| 指摘（引用） | 振り分け | 返信 |\n|---|---|---|\n| なし | — | — |" });
  };
  /**
   * As a Task runs the scripts: in the checkout, with the app's address, the workspace's key and workspace, gh first on PATH.
   * Not the Task that runs this script: the scripts judge and merge in their own process against this run's daemon (a Task's
   * id would send them to the real one).
   */
  const run = async (wsId: string, root: string, args: string[]) => {
    const env: Record<string, string | undefined> = { ...process.env, BACKLOG_URL: api, BACKLOG_TOKEN_FILE: cfg.tokenPath, BACKLOG_WORKSPACE: wsId, SWITCHBOARD_HOME: home, SWITCHBOARD_SUPERVISED: "" };
    delete env.SWITCHBOARD_TASK_ID;
    delete env.OPS_KIT_TASK_ID;
    const p = Bun.spawn(["bun", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: `${out}${err}` };
  };
  /** The app runs `local-ci --change <n>` for the change as a job of the Task, and the job's result is what the gate reads. */
  const localCi = async (wsId: string, root: string, change: number) => {
    const started = (await send("POST", "/api/jobs", { kind: "local-ci", taskId: taskIn(root), cwd: root, pr: change, change: true })) as Job;
    let job = started;
    for (let i = 0; job.status === "running" && i < 3000; i++) {
      await Bun.sleep(100);
      job = ((await send("GET", `/api/jobs/${started.id}`)) as { job: Job }).job;
    }
    assert(job.status === "pass" && job.result?.ci?.outcome === "pass", `local-ci job#${started.id}: ${job.status} ${job.summary ?? ""} ${JSON.stringify(job.result)}`);
    const head = gitIn(root, "rev-parse", String((await view(wsId, change)).changeRefs?.head));
    assert((await view(wsId, change)).comments.some((c) => c.body.startsWith(`[local-ci] pass ${head} base=`)), "no local-ci pass mark on the change");
  };
  /** The app's record of the passing main review of the change's head (a review job's runner cannot start here, so it is written as the app writes it). */
  const recordReview = (root: string, change: number, wsId: string, head: string) => {
    const at = Date.now();
    const job = core.db.insertJob({ kind: "review", taskId: taskIn(root), pr: change, runner: "claude", cwd: root, startedAt: at, repo: `local:${wsId}`.toLowerCase(), head, as: null, kinds: [] });
    core.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "", endedAt: at });
    core.db.setJobResult(job.id, { head, result: { review: { findings: [], firstLine: "[claude] review" } } });
  };
  /** The gate judges the change as a child process (no Task: its verdict reads the records above). */
  const judge = async (wsId: string, root: string, change: number) => {
    const gate = await run(wsId, root, [join(repoRoot, "scripts/merge-gate.ts"), "--change", String(change)]);
    assert(gate.code === 0 && gate.out.includes('"verdict": "merge"'), `merge-gate exit ${gate.code}:\n${gate.out}`);
  };

  // stage 1: a workspace without a remote
  {
    const req = await create(ws.id, { title: "要望: e2e", labels: ["type:request"], body: "## 原文\n\nローカルでマージしたい" });
    const pbi = await create(ws.id, { title: "PBI: e2e", labels: ["type:pbi"], body: `## 元要望\n#${req}`, fields: { Status: "Ready" } });
    const task = await create(ws.id, { title: "Task: e2e", labels: ["type:task"], parent: pbi, body: "## 親 PBI\n#" + pbi });
    step(`要望 #${req} → PBI #${pbi} → Task #${task}`);

    // the PBI's 実装: its first prompt chooses local changes
    const before = prompts.length;
    await send("POST", `/api/backlog/${pbi}/start`, { workspaceId: ws.id, action: "complete" });
    for (let i = 0; prompts.length === before && i < 400; i++) await Bun.sleep(10);
    const prompt = prompts.at(-1) ?? "";
    assert(prompt.includes("この workspace の変更はアプリに置く") && prompt.includes("scripts/local-merge.ts <変更>"), "the stage prompt does not choose local changes");
    // what the stage Task does first (pbi-complete's 2): the fake runner does nothing, so the E2E stands in for it
    await send("PATCH", `/api/backlog/${pbi}`, { workspaceId: ws.id, fields: { Status: "In progress" } });
    step("実装の指示はローカルの変更（localForge）");

    // the Task's branch, two commits, and its change
    const branch = `sb/${task}-e2e`;
    const head = commitBranch(repo, branch, ["b.txt", "c.txt"], false);
    const change = await create(ws.id, { title: "Task e2e の変更", body: `Backlog-Task: ${task}\n\nb と c を足す`, change: { head: branch, base: "main" } });
    await send("POST", `/api/backlog/${task}/comment`, { workspaceId: ws.id, text: `変更: #${change}` });
    await reviewChange(ws.id, change);
    step(`変更 #${change}（${branch} → main）とレビューの要約・振り分け`);

    await localCi(ws.id, repo, change);
    recordReview(repo, change, ws.id, head);
    step("local-ci --change（アプリの仕事）: pass の印が変更に付いた。主レビューの記録");
    if (process.env.SCREENSHOT) {
      await screenshot(`${base}/backlog/${ws.id}/changes/${change}`, process.env.SCREENSHOT);
      step(`画面: ${process.env.SCREENSHOT}`);
    }

    await judge(ws.id, repo, change);
    step("merge-gate --change: merge");

    const merge = await run(ws.id, repo, [join(repoRoot, "scripts/local-merge.ts"), String(change)]);
    assert(merge.code === 0, `local-merge exit ${merge.code}:\n${merge.out}`);
    const subjects = gitIn(repo, "log", "--format=%s", "main").split("\n");
    assert(JSON.stringify(subjects) === JSON.stringify(["add c.txt", "add b.txt", "init"]), `main: ${subjects.join(", ")}`);
    assert(gitIn(repo, "rev-list", "--merges", "main") === "", "a merge commit on main");
    assert(!gitIn(repo, "branch", "--format=%(refname:short)").split("\n").includes(branch), "the branch is still there");
    const merged = await view(ws.id, change);
    assert(merged.issue.state === "CLOSED" && merged.issue.change?.mergeCommit === gitIn(repo, "rev-parse", "main"), `change: ${JSON.stringify(merged.issue)}`);
    assert((await view(ws.id, task)).issue.state === "CLOSED", "the Task is open");
    const item = ((await (await fetch(api)).json()) as Backlog).items.find((i) => i.workspaceId === ws.id && i.number === pbi);
    assert(item?.tasks?.done === 1, `PBI tasks: ${JSON.stringify(item?.tasks)}`);
    step(`local-merge: main ${subjects.length - 1} コミット（マージコミットなし）、枝なし、変更 CLOSED（${merged.issue.change!.mergeCommit!.slice(0, 7)}）、Task #${task} CLOSED、PBI の Task ${item!.tasks!.done}/${item!.tasks!.total}`);
  }

  if (withOrigin) {
    // stage 2: a checkout with an origin, whose setting keeps its changes here
    const bare = join(W, "origin.git");
    gitIn(W, "init", "-q", "--bare", "-b", "main", bare);
    const oc = join(W, "origin-repo");
    mkdirSync(oc);
    initRepo(oc);
    gitIn(oc, "remote", "add", "origin", bare);
    gitIn(oc, "push", "-q", "origin", "main");
    const ows = (await send("POST", "/api/workspaces", { path: oc, backlog: "switchboard" })) as Workspace;
    await send("PATCH", `/api/workspaces/${ows.id}`, { localChanges: true });
    const originMain = () => gitIn(W, "--git-dir", bare, "rev-parse", "refs/heads/main");
    const onOrigin = (branch: string) => Bun.spawnSync(["git", "--git-dir", bare, "show-ref", "--verify", "-q", `refs/heads/${branch}`]).exitCode === 0;
    step("origin のある workspace で変更の設定（localChanges）を入れた");

    // the process prompt (`complete`) of this workspace: main goes to origin through local-merge.ts --push
    const req = await create(ows.id, { title: "要望: origin e2e", labels: ["type:request"], body: "## 原文\n\norigin へ送りたい" });
    const pbi = await create(ows.id, { title: "PBI: origin e2e", labels: ["type:pbi"], body: `## 元要望\n#${req}`, fields: { Status: "Ready" } });
    const before = prompts.length;
    await send("POST", `/api/backlog/${pbi}/start`, { workspaceId: ows.id, action: "complete" });
    for (let i = 0; prompts.length === before && i < 400; i++) await Bun.sleep(10);
    const prompt = prompts.at(-1) ?? "";
    assert(prompt.includes("local-merge.ts") && prompt.includes("--push"), "the origin prompt does not send main with local-merge.ts --push");
    assert(!/gh stack (init|submit|add)/.test(prompt), "the origin prompt asks for a gh stack command");
    step("実装の指示は origin への送信（local-merge.ts --push）。gh stack の指示は無い");

    const makeChange = async (name: string, file: string) => {
      const task = await create(ows.id, { title: `Task origin ${name}`, labels: ["type:task"], parent: pbi, body: `## 親 PBI\n#${pbi}` });
      const branch = `sb/${task}-origin-${name}`;
      const head = commitBranch(oc, branch, [file], true);
      assert(onOrigin(branch), `the branch ${branch} is not on origin`);
      const change = await create(ows.id, { title: `origin ${name}`, body: `Backlog-Task: ${task}\n\n${file} を足す`, change: { head: branch, base: "main" } });
      await reviewChange(ows.id, change);
      await localCi(ows.id, oc, change);
      recordReview(oc, change, ows.id, head);
      await judge(ows.id, oc, change);
      return { change, branch };
    };
    const mainHere = () => gitIn(oc, "rev-parse", "main");

    // (a) merged and sent; the work branch leaves origin with it
    const a = await makeChange("a", "a1.txt");
    let merge = await run(ows.id, oc, [join(repoRoot, "scripts/local-merge.ts"), String(a.change)]);
    assert(merge.code === 0, `(a) local-merge exit ${merge.code}:\n${merge.out}`);
    assert(originMain() === mainHere(), `(a) origin's main ${originMain()} is not main ${mainHere()}`);
    assert(!onOrigin(a.branch), "(a) the work branch is still on origin");
    step(`(a) マージ → origin の main がマシンの main と同じ（${mainHere().slice(0, 7)}）、作業の枝は origin から消えた`);

    // (b) origin unreachable: the merge stays and is unsent; sent again once origin answers
    const b = await makeChange("b", "b1.txt");
    const reachable = gitIn(oc, "remote", "get-url", "origin");
    gitIn(oc, "remote", "set-url", "origin", join(W, "unreachable.git"));
    merge = await run(ows.id, oc, [join(repoRoot, "scripts/local-merge.ts"), String(b.change)]);
    assert(merge.code === 3, `(b) local-merge exit ${merge.code}, not 3:\n${merge.out}`);
    const unsent = ((await (await fetch(api)).json()) as Backlog).syncs.find((s) => s.workspaceId === ows.id)?.unsent;
    assert(unsent?.commits === 1, `(b) unsent: ${JSON.stringify(unsent)}`);
    const mainB = mainHere();
    assert(mainB !== originMain(), "(b) origin moved though it was unreachable");
    step(`(b) origin に届かない → マージは残り、未送信 ${unsent?.commits}（exit 3）`);
    gitIn(oc, "remote", "set-url", "origin", reachable);
    merge = await run(ows.id, oc, [join(repoRoot, "scripts/local-merge.ts"), "--push"]);
    assert(merge.code === 0, `(b) local-merge --push exit ${merge.code}:\n${merge.out}`);
    assert(originMain() === mainB, `(b) origin's main ${originMain()} is not ${mainB}`);
    step(`(b) origin を戻して local-merge.ts --push → origin の main が同じ sha（${mainB.slice(0, 7)}）`);

    // (d) a change with no review is not judged mergeable: nothing merges, origin's main stays
    const taskD = await create(ows.id, { title: "Task origin d", labels: ["type:task"], parent: pbi, body: `## 親 PBI\n#${pbi}` });
    const branchD = `sb/${taskD}-origin-d`;
    commitBranch(oc, branchD, ["d1.txt"], true);
    const changeD = await create(ows.id, { title: "origin d", body: `Backlog-Task: ${taskD}\n\nd1.txt を足す`, change: { head: branchD, base: "main" } });
    merge = await run(ows.id, oc, [join(repoRoot, "scripts/local-merge.ts"), String(changeD)]);
    assert(merge.code === 1, `(d) local-merge of an unreviewed change exit ${merge.code}, not 1:\n${merge.out}`);
    assert(mainHere() === mainB && originMain() === mainB, `(d) main ${mainHere()} / origin ${originMain()} moved from ${mainB}`);
    step(`(d) レビューの無い変更 → exit 1、main も origin の main も ${mainB.slice(0, 7)} のまま`);

    // (c) origin's main moved on (a commit made elsewhere): nothing is pushed, both shas are said
    const other = join(W, "other");
    gitIn(W, "clone", "-q", bare, other);
    writeFileSync(join(other, "x.txt"), "x\n");
    gitIn(other, "add", "-A");
    gitIn(other, "commit", "-q", "-m", "direct");
    gitIn(other, "push", "-q", "origin", "main");
    const direct = originMain();
    const c = await makeChange("c", "c1.txt");
    const judged = mainHere();
    merge = await run(ows.id, oc, [join(repoRoot, "scripts/local-merge.ts"), String(c.change)]);
    assert(merge.code === 1, `(c) local-merge exit ${merge.code}, not 1:\n${merge.out}`);
    assert(merge.out.includes(direct) && merge.out.includes(judged), `(c) the output does not name both shas:\n${merge.out}`);
    assert(originMain() === direct, `(c) origin's main changed: ${originMain()}`);
    step(`(c) origin の main が外で進んだ → exit 1、両方の sha（${direct.slice(0, 7)} / ${judged.slice(0, 7)}）、origin は動かない`);
  }

  // no call of gh: not by the scripts (the recording gh on PATH), not by the daemon for this run's checkouts
  assert(!existsSync(ghCalls), `gh was called: ${existsSync(ghCalls) ? readFileSync(ghCalls, "utf8") : ""}`);
  const forThis = daemonGh.filter((c) => c.cwd === repo || c.cwd?.startsWith(join(W, "origin-repo")));
  assert(forThis.length === 0, `the daemon called gh for this run's checkouts: ${JSON.stringify(forThis)}`);
  step(`gh の呼び出し 0 回（この実行の checkout。デーモンが自分のメタの workspace に ${daemonGh.length} 回）`);
  console.log("ok");
} catch (e) {
  failed = true;
  console.error(`✗ ${(e as Error).message}`);
} finally {
  await core.stop();
  rmSync(W, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

/** The change's page at `url`, by headless Chrome (CDP), saved to `file`. */
async function screenshot(url: string, file: string) {
  const profile = join(W, "chrome");
  const chrome = Bun.spawn([process.env.CHROME_BIN ?? "chromium", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", "--window-size=1280,1400", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });
  const until = async <T>(fn: () => T | Promise<T>, label: string): Promise<NonNullable<T>> => {
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v as NonNullable<T>;
      await Bun.sleep(100);
    }
    throw new Error(`Timeout: ${label}`);
  };
  try {
    const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; } }, "Chrome port");
    const page = await until(async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((t) => t.type === "page"), "Chrome page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("CDP socket failed")); });
    let seq = 0;
    const pending = new Map<number, (v: any) => void>();
    ws.onmessage = (event) => {
      const m = JSON.parse(String(event.data));
      if (m.id) pending.get(m.id)?.(m.result), pending.delete(m.id);
    };
    const call = (method: string, params: object = {}) => new Promise<any>((resolve) => { const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression: string) => (await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
    await call("Page.navigate", { url });
    await until(() => evaluate(`!!document.querySelector('.change-page .change-marks') && document.querySelectorAll('.change-page .issue-comment').length >= 3`), "the change's page");
    const marks = await evaluate(`document.querySelector('.change-page .change-marks').textContent`);
    assert(String(marks).includes("最新のレビュー: claude") && String(marks).includes("local-ci 合格"), `marks: ${marks}`);
    await Bun.write(file, Buffer.from((await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).data, "base64"));
    ws.close();
  } finally {
    chrome.kill();
  }
}
