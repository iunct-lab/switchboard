/**
 * Run after `bun run --cwd apps/web build`: bun scripts/conductor-watch-e2e.ts. Requires Chrome (CHROME_BIN overrides);
 * SHOTS=<dir> keeps screenshots at a PC's and a phone's width.
 * 「次にあなたがすること」 at the top of Home, with a fake runner, a real daemon and an empty database. Two Tasks end while no
 * page is open: the Home tab says 2 on another screen; opening one and being done with the other takes the number away.
 * Then, with more than ninety questions waiting, each kind of row has its buttons: a result opens its Task, the ends of
 * Tasks that ran by themselves are one row, a turn outside the first ten is answered in its row, a question among the
 * first ten marks its card, a stalled one is asked how it goes (a send) or stopped (a stop of the Task, or the answer of
 * the waiting question), and the stalled queue leads to the Backlog. Drawing, opening, folding and being done send nothing
 * to a Task or a question, the count and the first ten are those of `GET /api/asks`, and an answer given on a card is
 * recorded as one given to the API.
 * Then 「指揮が見ているもの」 and 「知らせ方」: opening `/` spends nothing and draws them within a second, each line's numbers are
 * those of `GET /api/conductor/watch`, each row opens its Task or PBI with one press, the screen reads again when something
 * moves, and a way of telling shows as it is added and is gone once removed. Last, the settings' patrol interval, morning
 * time and quiet time are saved, read again after a reload, and put back by 既定に戻す.
 * Then the patrol's words and cards in the conversation: the fake runner's morning patrol arrives on the open screen and
 * starts nothing; a press sends the whole text to the Task once, however often it is pressed, and the card says so after
 * a reload. A long text is cut and cannot be pressed until opened, an unknown workspace or Task is said to be unknown, a
 * refused press says why, the unread line stands before a patrol, and a patrol is copied with its proposals.
 * Then what cannot start: the judgement of the patrol keeps the operations it can offer, and the rest become cards with no
 * button, what holds them and what the person does as words. A request of a workspace this setup cannot file in, and a stage
 * whose question is the person's: its question opens in its card with one press, and its Issue opens. A refused press says
 * what to do next; the refusal's next proposal is drawn under it and starts one Task when pressed once. That next is recorded
 * by hand, since this setup has no meta workspace to read a stage's skills from, so no stage can start instead here.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";
import { stalledStop } from "../packages/core/src/stalled-resume.ts";
import type { AgentEvent, AskList, ConductorWatchReply, NotifyRuleList, NudgeList, RunnerAdapter, Settings, Task } from "@switchboard/protocol";

const home = mkdtempSync(join(tmpdir(), "sb-conductor-watch-e2e-"));
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const decision = `\`\`\`switchboard-stop\n${JSON.stringify({ id: "pick", op: "choose", target: "db", reason: "decision", safety: "read-only", evidence: "どちらの表にするか", state: "waiting", conditions: [], actions: [] }, null, 1)}\n\`\`\`\n`;

// what reached the runner after a Task's start, and the stops asked of it
const sends: Array<{ cwd: string; text: string }> = [];
let aborts = 0;
let sessions = 0;
// what the conductor's next turn replies
let conductorSays = "はい。";
const adapter: RunnerAdapter = {
  id: "claude",
  permissionModes: ["auto", "plan"].map((value) => ({ value, label: value, description: value })),
  defaultPermissionMode: "auto",
  detect: async () => ({ available: true }),
  start(opts, emit) {
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    const end = (text: string, status: "ok" | "error" = "ok") => {
      emit({ t: "message.delta", role: "assistant", text });
      emit({ t: "session.end", status, summary: text });
      exit(0);
    };
    if (opts.resumeSessionId) sends.push({ cwd: opts.cwd, text: opts.prompt });
    queueMicrotask(() => {
      emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `s-${++sessions}`, cwd: opts.cwd });
      emit({ t: "message.delta", role: "user", text: opts.prompt });
      if (opts.cwd === join(home, "conductor")) return end(conductorSays);
      if (opts.prompt.includes("動いたまま")) return;
      if (opts.prompt.includes("承認")) return void emit({ t: "permission.ask", id: "p1", kind: "write", tool: "Write", input: { file_path: "src/a.ts" }, detail: "write src/a.ts" });
      if (opts.prompt.includes("決めて")) return end(`どちらの表にするか決めてください。\n${decision}`);
      if (opts.prompt.includes("落ちる")) return end("依存の検査が途中で落ちました", "error");
      end(opts.resumeSessionId ? "了解しました。" : "調べました。結論: 二重には数えていません。");
    });
    return {
      send(text) {
        sends.push({ cwd: opts.cwd, text });
        emit({ t: "message.delta", role: "user", text });
      },
      respondPermission: () => {},
      async abort() {
        aborts++;
        emit({ t: "session.end", status: "aborted" });
        exit(null);
      },
      async close() {
        exit(0);
      },
      exited,
    };
  },
};

const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
// the clock of the looks and the patrol, ahead of the real one while a patrol is made to be due
let ahead = 0;
const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, afterCheckMs: 300, backlogAutoImport: true, patrolNow: () => Date.now() + ahead });
const base = `http://127.0.0.1:${core.server.port}`;
core.db.setSetting("settings", { judge: { enabled: false }, evals: { judge: { enabled: false } }, titles: { auto: false }, maxRunners: 8 });
const assert = (ok: unknown, message: string) => {
  if (!ok) throw new Error(message);
};
async function until<T>(fn: () => T | Promise<T>, label: string, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(50);
  }
  throw new Error(`Timeout: ${label}`);
}
const get = async <T>(path: string) => (await (await fetch(`${base}${path}`)).json()) as T;
const post = async <T>(path: string, body: object): Promise<T> => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  assert(res.ok, `POST ${path}: ${await res.clone().text()}`);
  return (await res.json()) as T;
};
const list = () => get<NudgeList>("/api/conductor/nudges");
const asks = async () => (await get<AskList>("/api/asks")).asks;
const mine = async () => (await asks()).filter((a) => a.needs === "person" && (a.state === "open" || a.state === "held") && !a.deferred);
/** The rows of the database the screen's marks must leave as they are. */
const untouched = () => JSON.stringify(["task_grants", "ask_answers", "ledger"].map((t) => core.db.sqlite.query(`SELECT * FROM ${t}`).all()).concat([core.db.sqlite.query("SELECT id, status, status_at, reviewed_at, outcome FROM tasks ORDER BY id").all()]));
const statusOf = (id: string) => core.db.getTask(id)!.status;

const demo = join(home, "demo");
mkdirSync(demo);
const workspaceId = (await post<{ id: string }>("/api/workspaces", { path: demo, backlog: "switchboard" })).id;
// the checkout the daemon runs from is registered by itself: its name is not made-up data for a screenshot
core.db.sqlite.query("DELETE FROM workspaces WHERE id != ?").run(workspaceId);

/** A Task of the demo workspace; `scheduled` marks it as one a schedule began. Returns its id once its turn is where the words put it. */
async function made(title: string, words: string, o: { scheduled?: boolean } = {}): Promise<string> {
  const id = core.tasks.create({ cwd: demo, workspaceId, title, prompt: words, runner: "claude" }, null, o.scheduled ? (t) => void core.db.sqlite.query("UPDATE tasks SET schedule_id = 'sch_e2e' WHERE id = ?").run(t.id) : undefined).id;
  await until(() => (words.includes("動いたまま") ? statusOf(id) === "running" : words.includes("承認") ? statusOf(id) === "waiting" : statusOf(id) === "done" || statusOf(id) === "error"), `the turn of ${title}`);
  return id;
}
/** Waits until no turn of the Task is under way. */
const statusSettled = (id: string) => until(() => statusOf(id) === "done" || statusOf(id) === "error", `the end of ${id}`);
const nudgeOf = async (taskId: string, kind: string) => until(async () => (await list()).nudges.find((n) => n.taskId === taskId && n.kind === kind), `the ${kind} nudge of ${taskId}`);
/** Starts the look over, so that what is there now is not told. */
async function lookAnew() {
  core.db.sqlite.query("DELETE FROM settings WHERE key = 'conductor.nudgeLook'").run();
  core.db.sqlite.query("DELETE FROM nudges").run();
  await until(() => core.db.getSetting("conductor.nudgeLook", null) !== null, "the first look", 90_000);
}

const profile = join(home, "chrome");
const chrome = Bun.spawn([process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });
let ws: WebSocket | undefined;
try {
  const port = await until(() => {
    try {
      return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    } catch {
      return null;
    }
  }, "Chrome port");
  const page = await until(async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((t) => t.type === "page"), "Chrome page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws!.onopen = () => resolve();
    ws!.onerror = () => reject(new Error("CDP socket failed"));
  });
  let seq = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const errors: unknown[] = [];
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data));
    if (m.id) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p?.reject(new Error(JSON.stringify(m.error))) : p?.resolve(m.result);
    }
    if (m.method === "Runtime.exceptionThrown" || (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")) errors.push(m);
  };
  const call = (method: string, params: object = {}): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws!.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async <T = any>(expression: string): Promise<T> => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await call("Runtime.enable");
  await call("Page.enable");
  // the banner about a temporary data directory is this run's own, not what a person sees
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `addEventListener('DOMContentLoaded', () => document.head.insertAdjacentHTML('beforeend', '<style>.banner, .statusbar { display: none !important }</style>'))` });
  const size = (width: number, height: number, mobile: boolean) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  const shot = async (name: string) => {
    if (shots) await Bun.write(join(shots, `${name}.png`), Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64"));
  };
  const open = (path = "/") => call("Page.navigate", { url: `${base}${path}` });
  const click = (js: string, label: string) => until(() => evaluate(`(() => { const el = ${js}; if (!el || el.disabled) return false; el.click(); return true; })()`), label);
  const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
  const row = (id: string) => `[data-next="${id}"]`;
  const press = (id: string, what: string, label: string) => click(q(`${row(id)} [data-do="${what}"]`), label);
  const buttons = (id: string) => evaluate<string[]>(`[...document.querySelectorAll(${JSON.stringify(`${row(id)} .next-buttons button`)})].map((b) => b.dataset.do)`);
  const text = (selector: string) => evaluate<string>(`${q(selector)}?.textContent ?? ''`);
  const badge = () => evaluate<string>(`[...document.querySelectorAll('.chrome .tabs button')].find((b) => b.firstChild.textContent === 'Home')?.querySelector('.badge')?.textContent ?? ''`);
  const path = () => evaluate<string>(`location.pathname`);
  const drawnRows = () => evaluate<string[]>(`[...document.querySelectorAll('.next-row')].map((n) => n.dataset.next)`);
  const unfold = async (label: string) => {
    await until(() => evaluate(`!!document.querySelector('.next-row')`), `${label}: rows`);
    await evaluate(`(() => { const b = document.querySelector('.next-fold'); if (b && document.querySelectorAll('.next-row').length <= 8 && !b.textContent.includes('折りたたむ')) b.click(); })()`);
  };
  const home_ = async (id: string, label: string) => {
    await open();
    await unfold(label);
    await until(() => evaluate(`!!${q(row(id))}`), `${label}: the row`);
  };
  await size(1280, 900, false);

  // ---- two Tasks end while no page is open
  await lookAnew();
  await call("Page.navigate", { url: "about:blank" });
  const first = await made("Ledger の費用の調査", "費用を調べる");
  const second = await made("依存の検査", "落ちる");
  const a = await nudgeOf(first, "done");
  const b = await nudgeOf(second, "failed");
  await open("/backlog");
  await until(async () => (await badge()) === "2", "the Home tab says 2 on the Backlog screen");
  await shot("pc-badge-on-backlog");

  await open();
  await until(async () => (await drawnRows()).length === 2, "the two rows");
  assert(JSON.stringify(await drawnRows()) === JSON.stringify([b.id, a.id]), "the failed one is first");
  assert((await text(".next-head")).includes("未読 2・あなた待ち"), `the head ${await text(".next-head")}`);
  assert(JSON.stringify(await buttons(a.id)) === '["result","done"]' && JSON.stringify(await buttons(b.id)) === '["open","ask","done"]', `buttons ${await buttons(a.id)} / ${await buttons(b.id)}`);
  // being drawn marks nothing read
  await Bun.sleep(600);
  assert((await list()).unread === 2 && (await badge()) === "2", "drawing the rows read them");
  const before = untouched();
  await press(a.id, "result", "read the result");
  await until(async () => (await path()) === `/task/${first}`, "the result's Task");
  await until(async () => (await badge()) === "1", "one opened");
  await home_(b.id, "back home");
  await press(b.id, "done", "done with the other");
  await until(async () => (await badge()) === "" && !(await drawnRows()).includes(b.id), "the number goes");
  assert(untouched() === before, "opening and 済み sent something");
  assert(!(await drawnRows()).includes(b.id) && (await drawnRows()).includes(a.id), "an opened one stays until done");
  await press(a.id, "done", "done with the first");
  await until(async () => (await drawnRows()).length === 0 && !(await evaluate(`!!document.querySelector('.next-for-you')`)), "with no row, the cards alone");

  // an end that reaches the conversation is counted once, though no nudges.updated says so
  const third = await made("費用の内訳の調査", "調べる");
  const c = await nudgeOf(third, "done");
  await open("/backlog");
  await until(async () => (await badge()) === "1", "the third end");
  const conductor = await post<Task>("/api/conductor/send", { text: "状況は" });
  await until(async () => (await badge()) === "2", "the conductor's reply adds to the same number");
  await until(() => statusOf(conductor.id) === "done", "the conductor's turn");
  core.tasks.record(conductor.id, { t: "conduct.return", taskId: third, title: "費用の内訳の調査", workspaceId, status: "ok", asks: false, text: "調べました。", cut: false, endedAt: Date.now() });
  await until(async () => (await list()).unread === 0, "the end is in the conversation");
  await Bun.sleep(600);
  assert((await badge()) === "2", `an end told in the conversation is counted twice: ${await badge()}`);
  await home_(c.id, "the told end");
  await press(c.id, "done", "done with the told end");
  await until(async () => (await drawnRows()).length === 0, "no row left");

  // ---- more than ninety questions, told of none of them
  for (let i = 0; i < 92; i++) await made(`前からの判断 ${i}`, "決めて");
  await lookAnew();
  assert((await mine()).length >= 92 && (await list()).nudges.length === 0, `the questions before the look ${(await list()).nudges.length}`);

  // ---- the five kinds
  const done = await made("体重のグラフの目標線の調査", "調べる");
  const auto1 = await made("定期の棚卸し 1", "調べる", { scheduled: true });
  const auto2 = await made("定期の棚卸し 2", "調べる", { scheduled: true });
  const failed = await made("夜間の依存の更新", "落ちる");
  const turn = await made("表の作り直し", "決めて");
  // ten newer questions push that one past the first ten
  for (let i = 0; i < 10; i++) await made(`新しい判断 ${i}`, "決めて");
  const approved = await made("設定の書き換え", "承認して書く");
  // a stalled one the app woke once: its own question, which has no stop choice
  const stalled = await made("状況タブの調査", "調べる");
  core.tasks.recordStop(stalled, stalledStop(Date.now()));
  // one at work, stalled
  const working = await made("長い集計", "動いたまま");
  // one waiting past its limit: the stop is four days old
  const waited = await made("公開の準備", "調べる");
  const dependsStop = { id: `${waited}/dep`, op: "merge", target: "pr#12", reason: "depends" as const, evidence: "PR #12 のマージを待っている", safety: "unknown" as const, state: "waiting" as const, conditions: [{ key: "pr#12", value: "open", met: false }], actions: [] };
  core.tasks.recordStop(waited, dependsStop);
  core.db.sqlite.query(`UPDATE events SET json = json_set(json, '$.stop.at', ?) WHERE task_id = ? AND substr(json, 1, 19) = '{"t":"stop.record",'`).run(Date.now() - 4 * 86_400_000, waited);
  core.tasks.recordStop(waited, dependsStop);
  core.db.setSetting("backlogQueue", { enabled: true, concurrency: 1, items: [], ended: [], lastNote: null, lastNoteAt: null, stall: { since: Date.now() - 2 * 3_600_000, holders: [] } });

  const n = {
    done: await nudgeOf(done, "done"),
    auto1: await nudgeOf(auto1, "done"),
    auto2: await nudgeOf(auto2, "done"),
    failed: await nudgeOf(failed, "failed"),
    turn: await nudgeOf(turn, "turn"),
    approved: await nudgeOf(approved, "turn"),
    stalled: await nudgeOf(stalled, "stalled"),
    waited: await nudgeOf(waited, "stalled"),
    queue: await until(async () => (await list()).nudges.find((x) => x.kind === "queue"), "the queue nudge"),
  };
  const workingNudge = await (async () => {
    // a wait past its limit on a Task at work has no answer of its own: the app's record of it is written as it would be
    core.db.addNudge({ id: `stalled:e2e-${working}`, kind: "stalled", taskId: working, askId: null, scheduleId: null, workspaceId, title: "長い集計", detail: "応答がありません", auto: false, at: core.db.getTask(working)!.statusAt, raisedAt: Date.now(), raises: 2, mark: String(core.db.getTask(working)!.statusAt), readAt: null, doneAt: null, goneAt: null });
    core.tasks.create({ cwd: demo, workspaceId, title: "画面の更新のきっかけ", prompt: "調べる", runner: "claude" });
    return nudgeOf(working, "stalled");
  })();

  const rank = async (askId: string) => (await mine()).findIndex((x) => x.id === askId);
  assert((await rank(n.turn.askId!)) >= 10 && (await rank(n.approved.askId!)) < 10, `ranks ${await rank(n.turn.askId!)} ${await rank(n.approved.askId!)}`);
  await open();
  await unfold("the five kinds");
  await until(async () => (await drawnRows()).includes(n.turn.id), "the turn's row");
  const rows = await drawnRows();
  assert(!rows.includes(n.approved.id), "a question among the first ten has a row too");
  assert(rows[0] === workingNudge.id, `raised again is first ${rows}`);
  assert((await text(`${row(workingNudge.id)} .next-quiet`)).includes("2 回目"), "what says it was told again");
  const at = (id: string) => rows.indexOf(id);
  assert(at(n.queue.id) < at(n.failed.id) && at(n.failed.id) < at(n.turn.id) && at(n.turn.id) < at(n.done.id), `order ${rows}`);
  assert((await text(`${row("auto")} .next-title`)) === "自動で動いた Task が 2 件終わりました", `group ${await text(`${row("auto")} .next-title`)}`);
  assert(JSON.stringify(await buttons(n.done.id)) === '["result","done"]', "done");
  assert(JSON.stringify(await buttons("auto")) === '["list","doneAll"]', "auto");
  assert(JSON.stringify(await buttons(n.turn.id)) === '["answer","open"]', `turn ${await buttons(n.turn.id)}`);
  assert(JSON.stringify(await buttons(n.failed.id)) === '["open","ask","done"]', "failed");
  assert(JSON.stringify(await buttons(n.stalled.id)) === '["ask","open","done"]', `stalled ${await buttons(n.stalled.id)}`);
  assert(JSON.stringify(await buttons(n.waited.id)) === '["ask","stop","open","done"]', `waited ${await buttons(n.waited.id)}`);
  assert(JSON.stringify(await buttons(workingNudge.id)) === '["ask","stop","open","done"]', `working ${await buttons(workingNudge.id)}`);
  assert(JSON.stringify(await buttons(n.queue.id)) === '["backlog","done"]', "queue");

  // the count and the first ten are the app's, and the approval is on its card with the mark of a new one
  const shownCards = () => evaluate<string[]>(`[...document.querySelectorAll('.conductor-asks > .needs-row')].map((n) => n.getAttribute('data-ask'))`);
  const want = await mine();
  await until(async () => (await text(".conductor-count")) === `あなたを待っている問い ${want.length} 件`, "the count");
  assert(JSON.stringify(await shownCards()) === JSON.stringify(want.slice(0, 10).map((x) => x.id)), `first ten ${await shownCards()}`);
  assert(await evaluate(`document.querySelector('.conductor-asks > .needs-row[data-ask="${n.approved.askId}"]').previousElementSibling?.className === 'next-new'`), "the new mark on the card");
  // the Home tab: one for each unread, the ends by themselves as one
  const unread = (await list()).unread;
  assert(unread === (await list()).nudges.length - 1, `unread ${unread} of ${(await list()).nudges.length}`);
  await until(async () => (await badge()) === String(unread + (await get<{ unread: number }>("/api/conductor")).unread), `badge ${await badge()} of ${unread}`);

  // the screenshots, before anything is pressed
  await shot("pc-home");
  const marked = () => evaluate(`document.querySelector('.next-new').scrollIntoView({ block: 'center' })`);
  await marked();
  await shot("pc-home-card");
  // a phone held upright: the rows and the questions are behind the strip, and each question is a line until pressed
  const openStrip = () => until(() => evaluate(`(() => { const s = document.querySelector('.conductor-strip'); if (!s) return false; if (s.getAttribute('aria-expanded') === 'true') return true; s.click(); return false; })()`), "the strip opens");
  const openLines = () => until(() => evaluate(`(() => { const shut = [...document.querySelectorAll('.conductor-asks > .ask-line[aria-expanded="false"]')]; shut.forEach((b) => b.click()); return !shut.length && !!document.querySelector('.conductor-asks > .needs-row')?.checkVisibility(); })()`), "the questions' cards open");
  const fit = () => evaluate<{ wide: number; small: number; header: number }>(`(() => { const main = document.querySelector('.main.home'); const card = document.querySelector('.conductor-asks').getBoundingClientRect();
    return { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('.next-for-you *')].map((n) => n.getBoundingClientRect()).filter((r) => r.width).map((r) => Math.round(r.right - card.right))),
      small: [...document.querySelectorAll('.conductor-asks button')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44).length, header: Math.round(document.querySelector('.chrome').getBoundingClientRect().height) }; })()`);
  await size(390, 844, true);
  await open();
  await openStrip();
  await unfold("phone");
  await until(async () => (await badge()) !== "", "the phone's badge");
  await openLines();
  const phone = await fit();
  await shot("phone-home");
  assert(phone.wide <= 0 && phone.small === 0, `phone ${JSON.stringify(phone)}`);
  await evaluate(`document.querySelector('.next-row[data-kind="turn"]').scrollIntoView({ block: 'start' })`);
  await shot("phone-home-rows");
  await evaluate(`document.querySelector('.ask-line-new').scrollIntoView({ block: 'center' })`);
  await shot("phone-home-card");
  // the number on the tab adds no row to the header
  await evaluate(`document.querySelector('.chrome .tabs .badge').remove()`);
  assert((await fit()).header === phone.header, `the badge made the header taller: ${phone.header} → ${(await fit()).header}`);
  await size(1280, 900, false);

  // folding: five rows and the rest behind one line
  await open();
  await until(async () => (await drawnRows()).length === 5, "five rows");
  await evaluate(`document.querySelector('.next-fold').scrollIntoView({ block: 'center' })`);
  await shot("pc-home-folded");
  const quiet = untouched();
  await click(`document.querySelector('.next-fold')`, "unfold");
  await until(async () => (await drawnRows()).length > 5, "the rest");
  await click(`document.querySelector('.next-fold')`, "fold");
  await until(async () => (await drawnRows()).length === 5, "folded again");
  await click(`document.querySelector('.next-fold')`, "unfold again");

  // the group: its list opens each Task, and all are done with at once
  await press("auto", "list", "the list");
  await until(async () => (await evaluate(`document.querySelectorAll('${row("auto")} .next-list button').length`)) === 2, "two in the list");
  await until(async () => (await list()).nudges.filter((x) => x.auto && x.readAt !== null).length === 2, "the group is read");
  const into = (selector: string) => evaluate(`${q(selector)}.scrollIntoView({ block: 'center' })`);
  await into(row("auto"));
  await shot("pc-home-group");
  await click(`[...document.querySelectorAll('${row("auto")} .next-list button')].find((x) => x.textContent === '定期の棚卸し 1')`, "a title of the group");
  await until(async () => (await path()) === `/task/${auto1}`, "the Task of the group");
  await home_("auto", "back to the group");
  await press("auto", "doneAll", "all done");
  await until(async () => !(await drawnRows()).includes("auto") && !(await list()).nudges.some((x) => x.auto), "the group is gone");
  assert(untouched() === quiet, "opening, folding and 済み sent something");

  await press(n.done.id, "result", "the result");
  await until(async () => (await path()) === `/task/${done}`, "the Task of the done one");
  await home_(n.failed.id, "failed");
  await press(n.failed.id, "open", "open the failed one");
  await until(async () => (await path()) === `/task/${failed}`, "the failed Task");

  // asking how it goes is a send to the Task
  await home_(n.stalled.id, "ask");
  const asked = sends.length;
  // refused: the reason is on the row, and nothing reaches the Task
  await evaluate(`(() => { const real = window.fetch; window.fetch = (url, init) => String(url).includes('/send') ? (window.fetch = real, Promise.resolve(new Response(JSON.stringify({ error: 'この Task には今は送れません' }), { status: 409, headers: { 'content-type': 'application/json' } }))) : real(url, init); })()`);
  await press(n.stalled.id, "ask", "a refused ask");
  await until(async () => (await text(`${row(n.stalled.id)} .note`)).includes("この Task には今は送れません"), "the reason on the row");
  assert(sends.length === asked, "a refused ask reached the Task");
  // the row goes once the app sees the Task moved, so what it said is noted as it appears
  await evaluate(`new MutationObserver(() => { const h = document.querySelector('${row(n.stalled.id)} .hint'); if (h) window.askedSaid = h.textContent; }).observe(document.body, { subtree: true, childList: true, characterData: true })`);
  await press(n.stalled.id, "ask", "ask how it goes");
  await until(async () => (await evaluate(`window.askedSaid`)) === "聞きました", "asked");
  await until(() => sends.length === asked + 1, "the send");
  assert(sends.at(-1)!.text.includes("状況を教えてください。いま何を待っていて、次に何をしますか。"), `sent ${sends.at(-1)!.text}`);

  // stopping a Task at work: once to ask, once to do it
  await home_(workingNudge.id, "stop");
  await press(workingNudge.id, "stop", "stop");
  assert(aborts === 0 && statusOf(working) === "running", "one press stopped it");
  await press(workingNudge.id, "stopSure", "stop for sure");
  await until(() => aborts === 1 && statusOf(working) === "aborted", "the Task is stopped");

  // stopping a waiting one answers its own question
  await home_(n.waited.id, "stop the wait");
  await press(n.waited.id, "stop", "stop the wait");
  await press(n.waited.id, "stopSure", "stop the wait for sure");
  await until(() => core.db.sqlite.query("SELECT 1 FROM ask_answers WHERE id = ?").get(n.waited.askId!), "the answer of the wait");
  await until(async () => core.db.listStopRecords([waited]).at(-1)?.state === "resolved", "the wait is stopped");
  assert(aborts === 1, "a waiting one was aborted");

  // the queue leads to the Backlog
  await home_(n.queue.id, "queue");
  await press(n.queue.id, "backlog", "open the Backlog");
  await until(async () => (await path()) === "/backlog", "the Backlog");

  // pressing a button of a marked card reads its nudge; until then the card stays new
  await open();
  const card = `.conductor-asks > .needs-row[data-ask="${n.approved.askId}"]`;
  const isRead = async () => (await list()).nudges.find((x) => x.id === n.approved.id)!.readAt !== null;
  await until(() => evaluate(`${q(card)}?.previousElementSibling?.className === 'next-new'`), "the marked card");
  assert(!(await isRead()), "the card was read before a press");
  await click(`[...document.querySelectorAll(${JSON.stringify(`${card} button`)})].find((x) => x.textContent === '会話を開く')`, "open from the card");
  await until(() => isRead(), "the card's nudge is read", 5_000);

  // a turn outside the first ten is answered in its row; the card of the same kind records the same
  await home_(n.turn.id, "answer");
  await press(n.turn.id, "answer", "answer here");
  await until(() => evaluate(`!!document.querySelector('${row(n.turn.id)} .needs-row textarea')`), "the answer box in the row");
  await into(row(n.turn.id));
  await shot("pc-home-answer");
  const reply = async (scope: string, words: string) => {
    await until(() => evaluate(`(() => { const a = document.querySelector(${JSON.stringify(`${scope} textarea`)}); if (!a) return false;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, ${JSON.stringify(words)}); a.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`), "type the reply");
    await click(`[...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].find((x) => x.textContent === '返信して続ける' || x.textContent === '回答する')`, "reply");
  };
  const answerRow = (id: string) => until(() => core.db.sqlite.query("SELECT * FROM ask_answers WHERE id = ?").get(id) as { id: string; at: number; result: string | null; failure: string | null } | null, `the answer of ${id}`);
  await reply(`${row(n.turn.id)} .needs-row`, "新しい表にしてください");
  await answerRow(n.turn.askId!);

  // an answer on a card is recorded as the same answer given to the API, which is what the screen's call was before
  const cards = (await mine()).filter((x) => x.kind === "stop" && x.answers.includes("text"));
  const [onCard, byApi] = [cards[0]!, cards[1]!];
  await open();
  await reply(`.conductor-asks > .needs-row[data-ask="${onCard.id}"]`, "前者で");
  const screenRow = await answerRow(onCard.id);
  await post("/api/asks/answer", { id: byApi.id, answer: { kind: "text", text: "前者で" }, seenHeads: byApi.grantHeads });
  const apiRow = await answerRow(byApi.id);
  const shape = (r: typeof screenRow) => ({ failure: r.failure, result: r.result && Object.keys(JSON.parse(r.result)).sort() });
  assert(JSON.stringify(shape(screenRow)) === JSON.stringify(shape(apiRow)), `answers ${JSON.stringify([screenRow, apiRow])}`);

  // ---- what the conductor watches, and how the person is told
  const pbi = async (title: string, labels: string[]) => (await post<{ number: number }>("/api/backlog", { workspaceId, title, labels: ["type:pbi", ...labels], fields: { Status: "Ready" } })).number;
  const running = await pbi("動いたまま: 一覧を速くする", []);
  const next = await pbi("表の列を足す", []);
  const held = await pbi("料金表の直し", ["needs-decision"]);
  const queued = await fetch(`${base}/api/backlog/queue`, { method: "PUT", body: JSON.stringify({ enabled: false, items: [running, next, held].map((number) => ({ workspaceId, number })) }) });
  assert(queued.ok, `queue ${await queued.clone().text()}`);
  // a stage Task of the first one: starting it would need the meta workspace's skills, so the row alone says its stage
  const stage = { id: await made("一覧の実装", "動いたまま") };
  core.db.sqlite.query("UPDATE tasks SET stage_issue = ?, stage_action = 'complete' WHERE id = ?").run(running, stage.id);
  const schedule = await post<{ id: string }>("/api/schedules", { title: "依存の検査の定期実行", cron: "0 0 1 1 *", workspaceId, runner: "claude", prompt: "調べて", enabled: true });
  const nightly: string[] = [];
  for (const i of [1, 2]) nightly.push(await made(`定期の検査 ${i}`, "落ちる"));
  for (const [i, id] of nightly.entries()) core.db.sqlite.query("UPDATE tasks SET schedule_id = ?, created_at = ? WHERE id = ?").run(schedule.id, i + 1, id);
  core.db.updateSchedule(schedule.id, { lastTaskId: nightly[1]! });
  const told = async (words: string, op: object) => {
    conductorSays = `\`\`\`switchboard-conduct\n${JSON.stringify(op)}\n\`\`\`\n`;
    const task = await post<Task>("/api/conductor/send", { text: words });
    await until(() => statusOf(task.id) === "done", `the conductor's turn: ${words}`);
    conductorSays = "はい。";
  };
  core.tasks.recordStop(await made("取り込みの調査", "調べる"), stalledStop(Date.now()));
  await told("調べを頼む", { op: "start", workspaceId, text: "動いたまま 頼まれた調べ" });
  const watched = () => get<ConductorWatchReply>("/api/conductor/watch");
  const rules = async () => (await get<NotifyRuleList>("/api/conductor/rules")).rules;
  await until(async () => {
    const w = await watched();
    const q = w.queue.workspaces[0];
    return q && q.running.count === 1 && q.next && q.stopped.count === 1 && w.stalled.count > 0 && w.schedules.count === 1 && w.asked.count === 1;
  }, "what is watched");

  const spent = () => JSON.stringify([core.db.sqlite.query("SELECT count(*) AS n FROM ledger").get(), core.db.sqlite.query("SELECT count(*) AS n FROM tasks").get(), sends.length]);
  const sectionTitle = (key: string) => text(`[data-watch="${key}"] .watch-title`);
  const drawnWatch = () => evaluate<number>(`document.querySelector('[data-watch="work"]') && document.querySelector('.conductor-rules') ? performance.now() : 0`);
  const unspent = spent();
  // the middle of three opens: a machine busy with other work stretches a single one
  const draws: number[] = [];
  for (let i = 0; i < 3; i++) {
    await call("Page.navigate", { url: "about:blank" });
    await until(async () => (await path()) === "blank", "a blank page");
    await open();
    draws.push(Math.round(await until(drawnWatch, "the watched sections", 5_000)));
  }
  const drawMs = [...draws].sort((a, b) => a - b)[1]!;
  assert(drawMs < 1000, `drawn after ${draws} ms`);
  // the sections do not wait for the questions; what stands around them is looked at once those are there too
  const cardsDrawn = () => until(() => evaluate(`!!document.querySelector('.conductor-count')`), "the questions' cards");
  await cardsDrawn();
  await Bun.sleep(600);
  assert(spent() === unspent, `opening spent something ${unspent} → ${spent()}`);
  const api = await watched();
  assert((await sectionTitle(`queue:${workspaceId}`)) === "バックログ demo", `queue ${await sectionTitle(`queue:${workspaceId}`)}`);
  const queueLine = await text(`[data-watch="queue:${workspaceId}"] .watch-said`);
  for (const part of [`進行 #${running}`, `次 #${next}`, `止まり 1: #${held}`, `あなた待ち ${api.queue.workspaces[0]!.asks}`, "キューは止めてあります"]) assert(queueLine.includes(part), `the queue's line lacks ${part}: ${queueLine}`);
  assert((await sectionTitle("stalled")) === `止まったままの Task ${api.stalled.count}`, `stalled ${await sectionTitle("stalled")}`);
  assert((await sectionTitle("schedules")) === `定期実行の失敗 ${api.schedules.count}`, `schedules ${await sectionTitle("schedules")}`);
  assert((await sectionTitle("work")) === `動いている Task ${api.working.count}・指揮を通して頼んだ仕事 ${api.asked.count}`, `work ${await sectionTitle("work")}`);
  assert((await text(".watch-at")).endsWith("の時点") && (await text(".watch-patrol")).startsWith("見回り: 最後 "), "how old, and the patrol");
  assert((await text(".conductor-rules")).includes("のように言うと足せます"), "no way of telling yet");
  assert(!(await evaluate(`!!document.querySelector('.conductor-watch .next-list')`)), "a section starts open");
  // it stands between what the person does next and the conversation
  assert(await evaluate(`[...document.querySelector('.conductor').children].map((n) => n.classList[n.classList.contains('card') ? 1 : 0]).join(' ').includes('conductor-asks conductor-watch conductor-rules conductor-log')`), "where the sections stand");
  await into(".conductor-watch");
  await shot("pc-watch");

  // one press from a row to its PBI or Task
  const opening = async (key: string, find: string, want: string, label: string) => {
    await open();
    await click(q(`[data-watch="${key}"] button.watch-sum`), `${label}: the line`);
    await click(find, `${label}: the row`);
    await until(async () => (await path()) === want, `${label}: ${want}`);
  };
  const inItem = (item: string, selector: string) => q(`[data-item="${item}"] ${selector}`);
  await opening(`queue:${workspaceId}`, inItem(`running:${running}`, "a"), `/backlog/${workspaceId}/${running}`, "the running PBI");
  await opening(`queue:${workspaceId}`, inItem(`running:${running}`, "button"), `/task/${stage.id}`, "its stage Task");
  await opening(`queue:${workspaceId}`, inItem(`next:${next}`, "a"), `/backlog/${workspaceId}/${next}`, "the next PBI");
  await opening(`queue:${workspaceId}`, inItem(`stopped:${held}`, "a"), `/backlog/${workspaceId}/${held}`, "the stopped PBI");
  const stalledTask = api.stalled.tasks[0]!.taskId;
  await opening("stalled", inItem(`stalled:${stalledTask}`, "button"), `/task/${stalledTask}`, "a stalled Task");
  await opening("schedules", inItem(`schedule:${schedule.id}`, "button"), `/task/${nightly[1]}`, "a failed schedule");
  await opening("work", inItem(`working:${stage.id}`, "button"), `/task/${stage.id}`, "a Task at work");
  const askedTask = api.asked.tasks[0]!.taskId;
  await opening("work", inItem(`asked:${askedTask}`, "button"), `/task/${askedTask}`, "a Task asked for");

  // read again when something moves, and a way of telling shows as the conversation records it
  await open();
  await until(drawnWatch, "the sections again");
  await cardsDrawn();
  await made("もう 1 つの長い集計", "動いたまま");
  await made("夜の取り込み", "落ちる");
  await until(async () => (await sectionTitle("work")).startsWith(`動いている Task ${(await watched()).working.count}・`) && (await watched()).working.count === api.working.count + 1, "read again on a change");
  await told("定期実行の失敗は 2 回続いたら", { op: "notify", text: "定期実行の失敗は 2 回続いたら知らせる", when: { kinds: ["failed"], schedule: true, streak: 2 } });
  await until(async () => (await text(".conductor-rules li")).startsWith("定期実行の失敗は 2 回続いたら知らせる"), "the way of telling shows");
  await click(`document.querySelector('[data-watch="schedules"] button.watch-sum')`, "open the schedules");
  await into(".conductor-watch");
  await shot("pc-watch-open");

  // the phone: a line a section, nothing past the card, 44px to press, and how much further down the conversation's end is
  await size(390, 844, true);
  await open();
  await until(drawnWatch, "the phone's sections");
  await cardsDrawn();
  // closed, the strip holds them and they take no height from the conversation
  assert(await evaluate(`![...document.querySelectorAll('.conductor-watch, .conductor-rules')].some((n) => n.checkVisibility())`), "the sections are drawn over the phone's conversation");
  await openStrip();
  const sizes = () => evaluate<{ wide: number; small: number }>(`(() => { const cards = [...document.querySelectorAll('.conductor-watch, .conductor-rules')];
    return { wide: Math.max(document.documentElement.scrollWidth - innerWidth, ...cards.flatMap((c) => [...c.querySelectorAll('*')].map((n) => Math.round(n.getBoundingClientRect().right - c.getBoundingClientRect().right)))),
      small: cards.flatMap((c) => [...c.querySelectorAll('button, a')]).filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44).length }; })()`);
  const closed = await sizes();
  await into(".conductor-watch");
  await shot("phone-watch");
  for (const key of [`queue:${workspaceId}`, "work"]) await click(q(`[data-watch="${key}"] button.watch-sum`), `open ${key}`);
  const openedSizes = await sizes();
  await into(".conductor-watch");
  await shot("phone-watch-open");
  assert(closed.wide <= 0 && closed.small === 0 && openedSizes.wide <= 0 && openedSizes.small === 0, `phone ${JSON.stringify([closed, openedSizes])}`);
  await size(1280, 900, false);

  // removing a way of telling: from the screen and from the app
  await open();
  const [rule] = await rules();
  await click(q(`[data-rule="${rule!.id}"] button`), "remove the way of telling");
  await until(async () => !(await evaluate(`!!${q(`[data-rule="${rule!.id}"]`)}`)), "gone from the list");
  assert((await rules()).length === 0, "still there in the app");

  // ---- the settings
  const settingsCard = `[...document.querySelectorAll('.settings details.card')].find((d) => d.querySelector('h5')?.textContent === '指揮の会話')`;
  const box = (label: string) => `${settingsCard}.querySelector('input[aria-label="${label}"]')`;
  const boxes = ["見回りの間隔", "朝のまとめの時刻（日本時間）", "動きが無いとみなす時間"];
  const openSettings = async () => {
    await open("/settings");
    await until(() => evaluate(`!!(${settingsCard})`), "the conductor's card");
    await evaluate(`(() => { const d = ${settingsCard}; d.open = true; d.scrollIntoView({ block: 'start' }); })()`);
  };
  const values = () => evaluate<string[]>(`${JSON.stringify(boxes)}.map((label) => ${settingsCard}.querySelector('input[aria-label="' + label + '"]')?.value)`);
  const typed = (label: string, value: string) => evaluate(`(() => { const el = ${box(label)}; el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  const conductorSettings = async () => (await get<Settings>("/api/settings")).conductor;
  await openSettings();
  assert(JSON.stringify(await values()) === '["3","07:00","24"]', `the defaults ${await values()}`);
  await typed(boxes[0]!, "2");
  await until(async () => (await conductorSettings()).patrolEveryMs === 2 * 3_600_000, "the interval is saved");
  await typed(boxes[1]!, "06:30");
  await until(async () => (await conductorSettings()).morningAt === "06:30", "the morning time is saved");
  await typed(boxes[2]!, "48");
  await until(async () => (await conductorSettings()).quietMs === 48 * 3_600_000, "the quiet time is saved");
  await openSettings();
  assert(JSON.stringify(await values()) === '["2","06:30","48"]', `after a reload ${await values()}`);
  await shot("pc-settings");
  await size(390, 844, true);
  await openSettings();
  assert(await evaluate(`document.documentElement.scrollWidth <= innerWidth && (${settingsCard}).scrollWidth <= (${settingsCard}).clientWidth`), "the settings are wider than the phone");
  await shot("phone-settings");
  await size(1280, 900, false);
  await openSettings();
  await click(`[...(${settingsCard}).querySelectorAll('button')].find((b) => b.textContent === '既定に戻す')`, "back to the defaults");
  await until(async () => (await conductorSettings()).patrolEveryMs === 3 * 3_600_000 && (await conductorSettings()).morningAt === "07:00" && (await conductorSettings()).quietMs === 86_400_000, "the three are the defaults again");

  // ---- the patrol's words and proposals in the conversation
  const target = await made("巡回の相手の調査", "調べる");
  await open();
  await until(drawnWatch, "Home before the patrol");
  await cardsDrawn();
  const conductorId = core.db.conductorTask()!.id;
  const patrols = () => core.db.listEvents(conductorId, 0).filter((e) => e.ev.t === "conduct.patrol");
  const taskCount = () => (core.db.sqlite.query("SELECT count(*) AS n FROM tasks").get() as { n: number }).n;
  const telling = "何を待っているかを確かめ、進められるなら続けてください。";
  const filing = "キャッシュの書き込みが多い定期実行 3 つを見直す";
  // the held PBI has a question of the person on it (its decision): the patrol cannot start its stage, and says what stops it by that question
  const holding = "料金表の直しを進めてください。";
  conductorSays = JSON.stringify({ say: "夜の間に終わったのは **Task 12 件** です。急ぎは巡回の相手の調査の確認です。", proposals: [{ op: "send", taskId: target, text: telling }, { op: "request", workspaceId, text: filing }, { op: "stage", workspaceId, issue: held, do: "advance", text: holding }] });
  const [tasksBefore, sentBefore] = [taskCount(), sends.length];
  // noon of the next day in Japan: that day's morning summary is due
  const japan = new Date(Date.now() + 9 * 3_600_000);
  ahead = Date.UTC(japan.getUTCFullYear(), japan.getUTCMonth(), japan.getUTCDate() + 1, 3) - Date.now();
  const morning = await until(() => patrols()[0], "the fake runner's morning patrol", 90_000);
  ahead = 0;
  conductorSays = "はい。";
  const card_ = (seq: number, i: number) => `[data-proposal="${seq}:${i}"]`;
  const [toTask] = [card_(morning.seq, 0)];
  // what cannot start is a card with no button: the request of a workspace this setup cannot file in, and the held PBI's stage
  const blocked = (op: string) => `.conduct-patrol .conduct-blocked[data-blocked="${op}"]`;
  const [blockedFile, blockedStage] = [blocked("request"), blocked("stage")];
  await until(() => evaluate(`!!${q(toTask)} && !!${q(blockedFile)} && !!${q(blockedStage)}`), "the cards arrive on the open screen");
  assert((await text(".conduct-patrol .who")).startsWith("指揮（朝のまとめ）"), `the head ${await text(".conduct-patrol .who")}`);
  assert((await text(".conduct-patrol .tx strong")) === "Task 12 件", "the words are drawn like a reply");
  for (const part of ["案: Task に渡す", "行き先: 巡回の相手の調査", "渡す文（全文）", telling]) assert((await text(toTask)).includes(part), `the card lacks ${part}: ${await text(toTask)}`);
  for (const part of ["いまは始められません: demo", "止めているもの", "あなたがすること"]) assert((await text(blockedFile)).includes(part), `the blocked request lacks ${part}: ${await text(blockedFile)}`);
  assert(!(await evaluate(`!!${q(blockedFile)}.querySelector('[data-do="run"]')`)), "a blocked request has a button to run");
  for (const part of [`いまは始められません: demo #${held}`, "止めているもの", "あなたがすること"]) assert((await text(blockedStage)).includes(part), `the blocked stage lacks ${part}: ${await text(blockedStage)}`);
  assert(!(await evaluate(`!!${q(blockedStage)}.querySelector('[data-do="run"]')`)), "a blocked stage has a button to run");
  assert(await evaluate(`!!${q(blockedStage)}.querySelector('a[href="/backlog/${workspaceId}/${held}"]')`), "the blocked stage has no link to its Issue");
  // one press opens the question of the blocked stage in its card, and nothing is sent
  const question = (await asks()).find((a) => a.kind === "decision" && a.issue?.number === held && a.workspace?.id === workspaceId)!;
  assert(question?.state === "open", `the question of the blocked stage: ${JSON.stringify((await asks()).filter((a) => a.kind === "decision").map((a) => [a.id, a.issue, a.workspace?.id, a.state]))}`);
  await click(`${q(blockedStage)}.querySelector('[data-do="asks"]')`, "open the question of the blocked stage");
  await until(() => evaluate(`!!${q(blockedStage)}.querySelector('[data-shown="${question.id}"]')`), "the question opens in its card");
  await into(blockedStage);
  await shot("pc-blocked");
  await click(`${q(blockedStage)}.querySelector('[data-do="asks"]')`, "close the question of the blocked stage");
  await until(() => evaluate(`!${q(blockedStage)}.querySelector('[data-shown]')`), "the question closes again");
  await Bun.sleep(600);
  assert(taskCount() === tasksBefore && sends.length === sentBefore, "a patrol started or told something");
  await into(toTask);
  await shot("pc-patrol");

  // the copy holds the words and each proposal
  await evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (s) => { window.copied = s; } } })`);
  await click(q(".conduct-patrol .who .copy"), "copy the patrol");
  const copied = await until(() => evaluate<string>(`window.copied ?? ''`), "the copied words");
  for (const part of ["指揮（朝のまとめ）", "急ぎは巡回の相手の調査", telling, "いまは始められません: demo", `いまは始められません: demo #${held}`]) assert(copied.includes(part), `the copy lacks ${part}: ${copied}`);

  // two presses at once are one send, of the whole text
  const run = (card: string) => `${card} [data-do="run"]`;
  assert((await text(run(toTask))) === "渡す", `the button ${await text(run(toTask))}`);
  await evaluate(`(() => { const b = ${q(run(toTask))}; b.click(); b.click(); })()`);
  await until(async () => (await text(toTask)).includes("実行しました"), "carried out");
  await until(() => sends.length === sentBefore + 1, "the send");
  assert(sends.at(-1)!.text.includes(telling), `sent ${sends.at(-1)!.text}`);
  await until(async () => (await text(".conductor-log")).includes("Task に渡しました: 巡回の相手の調査"), "the result's row");
  await open();
  await until(async () => (await text(toTask)).includes("実行しました"), "carried out after a reload");
  assert(!(await evaluate(`!!${q(run(toTask))}`)) && sends.length === sentBefore + 1, "it can be pressed again");
  await into(toTask);
  await shot("pc-patrol-ran");

  // a patrol recorded while no conversation is on screen is unread, and the line stands before it
  await statusSettled(target);
  // read = the end of the conversation in view: the cards above are taller now, so the view is brought to the end first
  await evaluate(`(() => { const m = document.querySelector('.main'); if (m) m.scrollTop = m.scrollHeight; })()`);
  await until(async () => (await get<{ unread: number }>("/api/conductor")).unread === 0, "the conversation is read");
  await open("/backlog");
  await until(() => evaluate(`!!document.querySelector('.chrome .tabs button')`), "the Backlog screen");
  const gone = "task_0123456789ab";
  const archived = await made("片付けた調査", "調べる");
  await post(`/api/tasks/${archived}/archive`, { archived: true });
  const long = `${"長い指示の文。".repeat(142)}終わりの目印`;
  const word = "x".repeat(200);
  core.tasks.record(conductorId, {
    t: "conduct.patrol",
    morning: false,
    text: `止まっている件があります。${word}`,
    proposals: [
      { op: "send", taskId: target, text: long },
      { op: "request", workspaceId: "ws_gone", text: word },
      { op: "send", taskId: gone, text: "続けてください" },
      { op: "send", taskId: archived, text: "結果をまとめてください" },
      { op: "stage", workspaceId, issue: next, do: "close", text: "満たしたので閉じる" },
    ],
    blocked: [{ op: { op: "send", taskId: archived, text: "続けてください" }, why: `返事を待っています: ${word}`, todo: "ありません", askIds: [] }],
  });
  const record = patrols().at(-1)!.seq;
  const [cutCard, unknownWs, goneCard, archivedCard, stageCard] = [0, 1, 2, 3, 4].map((i) => card_(record, i)) as [string, string, string, string, string];
  await open();
  await until(() => evaluate(`!!${q(stageCard)}`), "the second patrol");
  assert(await evaluate(`!!(${q(".conductor-unread")}?.compareDocumentPosition(${q(cutCard)}) & Node.DOCUMENT_POSITION_FOLLOWING)`), "the unread line stands before the patrol");
  assert((await text(`.conduct-patrol:has(${cutCard}) .who`)).startsWith("指揮（見回り）"), "the head of a patrol");
  // 1,000 characters: cut, said to be cut, and pressable only once opened
  assert([...long].length >= 1000, "the long text is long");
  assert((await text(cutCard)).includes("冒頭だけ") && !(await text(cutCard)).includes("終わりの目印"), `cut ${await text(cutCard)}`);
  const disabled = (card: string) => evaluate<boolean>(`${q(run(card))}.disabled`);
  assert(await disabled(cutCard), "a cut text can be pressed");
  await evaluate(`${q(run(cutCard))}.click()`);
  await Bun.sleep(300);
  assert(sends.length === sentBefore + 1, "a press of a cut card sent");
  await into(cutCard);
  await shot("pc-patrol-cut");
  await click(q(`${cutCard} [data-do="more"]`), "open the whole text");
  await until(async () => (await text(`${cutCard} .conduct-proposal-text`)) === long, "the whole text");
  assert(!(await disabled(cutCard)) && (await text(cutCard)).includes("渡す文（全文）"), "an opened one is pressable");

  assert((await text(unknownWs)).includes("行き先: 知らない workspace（ws_gone）"), `unknown ${await text(unknownWs)}`);
  await until(async () => (await text(goneCard)).includes(`行き先: 見つからない Task（${gone}）`), "a Task that is gone");
  assert(!(await evaluate(`!!${q(`${goneCard} [data-do="open"]`)}`)), "a gone Task can be opened");
  await until(async () => (await text(archivedCard)).includes("行き先: 片付けた調査"), "an archived Task is named");
  for (const part of ["案: 工程を始める（閉じる）", `行き先: demo #${next}`]) assert((await text(stageCard)).includes(part), `stage ${await text(stageCard)}`);
  assert((await text(run(stageCard))) === "閉じる工程を始める", "the stage's button");
  // a press the judgement refuses now: the result says why and what to do next, as words; no stage can start instead here
  // (this setup has no meta workspace to read the stages' skills from), so the result has no card under it
  await click(q(run(stageCard)), "press the stage that is refused now");
  const refusedSeq = await until(() => core.db.listEvents(conductorId, 0).filter((e) => e.ev.t === "conduct.result" && !e.ev.ok).at(-1)?.seq, "the refusal");
  const lastRefused = () => evaluate<string>(`[...document.querySelectorAll('.conduct-result.ng')].at(-1)?.textContent ?? ''`);
  await until(async () => (await lastRefused()).includes("次にできること"), "what to do next is said under the refusal");
  assert((await lastRefused()).includes("止めているもの: meta workspace がありません"), `the refusal says what stops it: ${await lastRefused()}`);
  assert(!(await evaluate(`!!document.querySelector('[data-proposal="${refusedSeq}:0"]')`)), "a refusal with no next has a card under it");
  // a refusal with a next proposal, recorded as the judgement writes one (the app's own record): the card is the proposal's, pressed once
  const startWords = "続きの Task を始めてください。";
  core.tasks.record(conductorId, { t: "conduct.result", op: "stage", ok: false, text: "工程は始めていません（次の案を出す記録）", next: { op: "start", workspaceId, text: startWords } });
  const withNext = core.db.listEvents(conductorId, 0).filter((e) => e.ev.t === "conduct.result").at(-1)!.seq;
  const nextCard = card_(withNext, 0);
  await until(() => evaluate(`!!${q(nextCard)}`), "the next proposal under the refusal");
  assert((await text(nextCard)).includes("Task を始める") && (await text(`${nextCard} [data-do="run"]`)) === "Task を始める", `next ${await text(nextCard)}`);
  const tasksBeforeNext = taskCount();
  await into(nextCard);
  await shot("pc-next-before");
  await click(q(`${nextCard} [data-do="run"]`), "press the next proposal");
  await until(async () => (await text(nextCard)).includes("実行しました"), "the next proposal carried out");
  await Bun.sleep(600);
  assert(taskCount() === tasksBeforeNext + 1, `the next proposal started ${taskCount() - tasksBeforeNext} Tasks`);
  assert(!(await evaluate(`!!${q(`${nextCard} [data-do="run"]`)}`)), "the next proposal can be pressed again");
  await into(nextCard);
  await shot("pc-next");
  // once it ran, the line over it no longer asks for a press
  await until(() => evaluate(`[...document.querySelectorAll('.conduct-result.ng')].at(-1).textContent.includes('下の案を実行しました')`), "the line over a next proposal that ran");
  // the longest unbroken words a refusal can hold, for the phone's widths below
  core.tasks.record(conductorId, { t: "conduct.result", op: "stage", ok: false, text: `重なりがあります: ${word}`, todo: `止めているもの: ${word}` });
  core.tasks.record(conductorId, { t: "conduct.result", op: "stage", ok: false, text: "重なりがあります", next: { op: "start", workspaceId, text: word } });
  // a refused press says why, and may be pressed again
  await click(q(run(unknownWs)), "press the unknown workspace's");
  await until(async () => (await text(`${unknownWs} .note`)).includes("その workspace はありません"), "why it was refused");
  assert(!(await disabled(unknownWs)) && !(await text(unknownWs)).includes("実行しました"), "a refused one cannot be pressed again");

  await size(390, 844, true);
  // the first read of the archived Task fails on both of its cards: it is not called gone, nothing is pressed, and it is read again
  const failOnce = await call("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const real = window.fetch; window.failedReads = 0; window.fetch = (u, o) => String(u).startsWith('/api/tasks/${archived}?') && window.failedReads++ < 2 ? Promise.reject(new TypeError('offline')) : real(u, o); })()` });
  await open();
  await until(async () => (await text(archivedCard)).includes("Task を読めませんでした: offline"), "a read that failed is said");
  await until(async () => (await text(blocked("send"))).includes("Task を読めませんでした: offline"), "a read that failed is said on a blocked card");
  assert(!(await text(archivedCard)).includes("見つからない") && (await disabled(archivedCard)), `unread ${await text(archivedCard)}`);
  await until(async () => (await text(archivedCard)).includes("行き先: 片付けた調査"), "the phone's cards");
  assert(!(await disabled(archivedCard)), "a Task read again can be given to");
  await call("Page.removeScriptToEvaluateOnNewDocument", { identifier: failOnce.identifier });
  await until(async () => (await text(goneCard)).includes("見つからない Task"), "the phone's gone card");
  await until(async () => (await text(blocked("send"))).includes("いまは始められません: 片付けた調査"), "the phone's blocked card");
  // wide: an element past its card, or words past their own box; small: a button, or a blocked card's link, under 44px
  const cardFit = () => evaluate<{ wide: number; small: number }>(`(() => { const all = [...document.querySelectorAll('.conduct-patrol, .conduct-result, .conduct-proposal')];
    return { wide: Math.max(document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('.conduct-says dd, .conduct-proposal-text, .conduct-result > div')].map((n) => n.scrollWidth - n.clientWidth), ...all.flatMap((c) => [...c.querySelectorAll('*')].map((n) => Math.round(n.getBoundingClientRect().right - c.getBoundingClientRect().right)))),
      small: all.flatMap((c) => [...c.querySelectorAll('button, .conduct-blocked a')]).filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44).length }; })()`);
  const phoneCards = await cardFit();
  assert(phoneCards.wide <= 0 && phoneCards.small === 0, `phone cards ${JSON.stringify(phoneCards)}`);
  const atTop = (selector: string) => evaluate(`${q(selector)}.scrollIntoView({ block: 'start' })`);
  await atTop(`.conduct-patrol:has(${toTask})`);
  await shot("phone-patrol");
  await atTop(cutCard);
  await shot("phone-patrol-cut");
  await atTop(goneCard);
  await shot("phone-patrol-unknown");
  await atTop(blockedFile);
  await shot("phone-blocked-request");
  await atTop(blockedStage);
  await shot("phone-blocked-stage");
  await atTop(nextCard);
  await shot("phone-next");
  await size(1280, 900, false);

  assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ ok: true, questions: want.length, unread, sends: sends.length, aborts, phone, drawMs, consoleErrors: errors.length }));
} finally {
  ws?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rmSync(home, { recursive: true, force: true });
}
