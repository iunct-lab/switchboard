/**
 * Run after `bun run --cwd apps/web build`: bun scripts/conductor-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * The copies are read back from the clipboard: on Linux CHROME_BIN has to be a chrome-headless-shell, as for copy-e2e
 * (`--headless=new` of a full Chrome writes to a clipboard it cannot read).
 * The conductor's conversation at the top of Home, with a fake runner and an empty database: opening `/` makes no Task
 * and no turn; twelve questions wait (a tool approval and eleven stops) and the first ten are answered in place; a button
 * answers; a message makes the conductor's Task, its reply is shown without the fences, and what the app carried out
 * leads to its Task; the end of that Task comes as a card that opens the Task and puts its id ahead of the words being
 * written, sending nothing until the person does, and then the words reach that Task; a long, a failed and an asking
 * result fit a phone; the conductor is in neither `GET /api/tasks` nor the list; earlier messages are read on demand; a
 * refusal is said under the box; on a phone held upright (390×664) the box is one line until a finger opens it, stays
 * open over words or a file not sent and closes on a press outside, which still reaches what was pressed; the cards are
 * not drawn until the band is pressed; on a phone held upright the conversation is what Home shows (on the unread line,
 * else at its end) and what waits above it on a PC is behind the strip, one line a question, which reads nothing; the input switches to the form that
 * starts a Task directly, with the same words; and at 390px nothing runs off the side, the band is one line and the box
 * stands above the lower bands. The head of the conversation says since when it goes on and how many messages it holds;
 * after a context over the set size a line says how many exchanges went over to the new session. A reply, a result, a
 * Task's end and a report are each copied as the screen says them, and 「全部コピー」 holds the conversation from the first
 * message while the screen holds the latest page alone. 「新しい話を始める」
 * draws a line, takes no turn, and the next message starts a session that is handed none of the earlier words. Ten PBIs that ended are one closed line, opened to all ten in the order they ended; a
 * report's link of a Task that worked on the PBI opens that Task, and a PBI with none on record says so.
 * What arrived while the page was closed is counted on the Home tab, the view starts on the unread line before it (the
 * pages before the latest read back to it), and it is read once the conversation's end has been in view.
 * A request about a PBI, a request of no stage and a stage of the PBI each say which they are on the result line and at
 * the head of their 状況 tab, with the PBI's content for the first and the last; a refused stage links the Task at work.
 * SHOTS=<dir> saves the screens. `--db <copy>` (`scripts/db-copy.ts`) runs two scenes alone on that database: the head of
 * its conversation, read back to the first message, and the ended PBIs, the last ten of them. It is copied again and read
 * by a daemon that decides and sends nothing. The screens of this run hold what was really said.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../packages/core/src/config.ts";
import { closedBacklogOf } from "../packages/core/src/backlog-closed.ts";
import { startServer } from "../packages/core/src/server.ts";
import { backlogReads } from "../packages/core/src/server/backlog-read.ts";
import { reportDone } from "../packages/core/src/server/conductor-report.ts";
import { copyDbForScreens } from "./db-copy.ts";
import { Settings, type AgentEvent, type AskList, type RunnerAdapter, type StartOptions, type Task, type Workspace } from "@switchboard/protocol";

const home = mkdtempSync(join(tmpdir(), "sb-conductor-e2e-"));
const shots = process.env.SHOTS;
const { values: args } = parseArgs({ options: { db: { type: "string" } } });
if (args.db && !existsSync(args.db)) throw new Error(`no such copy: ${args.db}`);
let workspaceId = "";
let aboutPbi = 0;
let starts = 0;
let turns = 0;
// the head of what each process was started with, to name what ran when a scene that takes no turn took one
const heads: string[] = [];
// what each of the conductor's processes was started with, and the end of a reply held open
const handed: StartOptions[] = [];
let finish: (() => void) | undefined;
// what the fake conductor shows when it is asked to
let showItems: object[] = [];
const CONCLUSION = "**結論: 目標の線は引けます。** グラフの部品に線を 1 本足すだけで済みます。\n\n- 目標の値は設定に置きます\n- 値が無いときは線を描きません";
const conductorReply = (message: string): AgentEvent[] => {
  const say = (text: string): AgentEvent => ({ t: "message.delta", role: "assistant", text, messageId: `m${turns}` });
  // the scene of the parted conversation: a plain reply, after a context over the set size when asked
  if (message.includes("切れ目")) return [say("はい。"), { t: "usage", source: "turn", inputTokens: 100, outputTokens: 100, cacheReadTokens: message.includes("大きい") ? 9000 : 800, cacheWriteTokens: 0 }];
  // many small pieces: the page of the latest 200 events does not reach the message before them
  if (message.includes("長い返答")) return Array.from({ length: 230 }, (_, i) => say(i === 0 ? "長い返答です。\n" : "。"));
  const op = (body: object) => "```switchboard-conduct\n" + JSON.stringify(body) + "\n```\n";
  const named = /task_[0-9a-z]+(?=「)/.exec(message)?.[0];
  if (named) return [say(`その Task に渡します。\n${op({ op: "send", taskId: named, text: message.trim() })}`)];
  if (message.includes("問いを出して")) return [say(`問いを出します。\n${op({ op: "show", items: showItems })}`)];
  if (message.includes("見直して")) return [say(`見直しを頼みます。\n${op({ op: "start", workspaceId, issue: aboutPbi, text: "全体像の文書を見直す" })}`)];
  if (message.includes("調べて")) return [say(`調べます。\n${op({ op: "start", workspaceId, text: "費用が二重に数えられていないか調べる" })}`)];
  if (message.includes("進めて")) return [say(`進めます。\n${op({ op: "stage", workspaceId, issue: aboutPbi, do: "advance", text: "PBI を進める" })}`)];
  return [say(`受け取りました。workspace demo で Task を始めます。\n${op({ op: "start", workspaceId, text: "体重のグラフに目標の線を引く" })}${op({ op: "send", taskId: "tk_none", text: "x" })}`)];
};
const LONG_COMMAND = Array.from({ length: 6 }, (_, i) => `rm -r build/step-${i + 1} --the-${i + 1}th-line-of-the-command`).join("\n");
const adapter: RunnerAdapter = {
  id: "claude",
  permissionModes: ["auto", "plan"].map((value) => ({ value, label: value, description: value })),
  defaultPermissionMode: "auto",
  detect: async () => ({ available: true }),
  start(opts, emit) {
    starts++;
    heads.push(opts.prompt.slice(0, 80));
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    if (opts.cwd === join(home, "conductor")) handed.push(opts);
    queueMicrotask(() => {
      const id = ++turns;
      emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `s-${id}`, cwd: opts.cwd });
      emit({ t: "message.delta", role: "user", text: opts.prompt });
      emit({ t: "quota", runner: "claude", windows: { five_hour: { utilization: 0.87, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
      // a stage Task told to stay at work: its turn does not end
      if (opts.cwd !== join(home, "conductor") && opts.prompt.includes("そのまま実行中にして")) return;
      if (opts.prompt === "ask") return void emit({ t: "permission.ask", id: "p1", kind: "write", tool: "Write", input: { file_path: "src/a.ts" }, detail: "write src/a.ts" });
      // an approval whose words do not fit one line: the phone's line has to open them whole
      if (opts.prompt === "ask-long") return void emit({ t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", input: { command: LONG_COMMAND }, detail: LONG_COMMAND });
      if (opts.cwd === join(home, "conductor") && opts.prompt.includes("長く考える")) return void (finish = () => { emit({ t: "session.end", status: "ok", summary: "ok" }); exit(0); });
      // the Task the conductor starts answers with a conclusion; a turn's summary is its last reply, as a runner's is
      const reply = opts.cwd === join(home, "demo") && opts.prompt.includes("体重のグラフ") ? CONCLUSION : "ok";
      for (const ev of opts.cwd === join(home, "conductor") ? conductorReply(opts.prompt.split("利用者の今回のメッセージ:").at(-1)!) : [{ t: "message.delta", role: "assistant", text: reply } as AgentEvent]) emit(ev);
      emit({ t: "session.end", status: "ok", summary: reply });
      exit(0);
    });
    return { send() {}, respondPermission: (permId, decision) => queueMicrotask(() => { emit({ t: "permission.resolved", id: permId, decision, by: "user" }); emit({ t: "session.end", status: "ok" }); exit(0); }), async abort() { exit(null); }, async close() { exit(0); }, exited };
  },
};
const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0", ...(args.db ? { SWITCHBOARD_CANDIDATE: "1" } : {}) });
if (args.db) copyDbForScreens(args.db, join(home, "switchboard.db"), { eventsDays: 1 });
const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, afterCheckMs: 200 });
const base = `http://127.0.0.1:${core.server.port}`;
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until<T>(fn: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value as NonNullable<T>; await Bun.sleep(50); }
  throw new Error(`Timeout: ${label}`);
}
const get = async <T>(path: string) => (await (await fetch(`${base}${path}`)).json()) as T;
const tasks = () => get<Task[]>("/api/tasks");
const ledger = () => (core.db.sqlite.query("SELECT count(*) AS n FROM ledger").get() as { n: number }).n;

const demo = join(home, "demo");
const post = async <T>(path: string, body: object, method = "POST"): Promise<T> => {
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  assert(res.ok, `${method} ${path}: ${await res.clone().text()}`);
  return (await res.json()) as T;
};
if (!args.db) {
  mkdirSync(demo);
  workspaceId = (await post<{ id: string }>("/api/workspaces", { path: demo, backlog: "switchboard" })).id;
}

const REPORTED = 10;
const SINCE = "conductor.reportSince";
const STAGE_TASK = "task_e2eworkedby";
type Since = Record<string, { since: number; ended: unknown[] }>;
/** Ten PBIs of the demo workspace made and closed, a Task each: the daemon's own look reports them. */
async function endTen(): Promise<void> {
  await until(() => Object.keys(core.db.getSetting<Since>(SINCE, {})).some((k) => k.endsWith(`/${workspaceId}`)), "the first look at the workspace");
  for (let i = 1; i <= REPORTED; i++) {
    const make = (title: string, body: string, type: string, parent?: number) => post<{ number: number }>("/api/backlog", { workspaceId, title, body, labels: [`type:${type}`], ...(parent ? { parent } : {}) });
    const look = i % 3 === 0 ? `\n- [ ] 2. 3 日使って足りる（利用者確認: 昇格の後 3 日）` : "";
    const pbi = (await make(`PBI: 終わった話 ${i} <b>太字</b> ${"abcdefgh".repeat(12)}`, `## 到達点 / 受け入れ条件\n\n- [x] 1. 一覧に出る（検証: API テスト）${look}\n\n## 結果\n\n- 残したもの: なし\n`, "pbi")).number;
    const task = (await make(`Task: 作る ${i}`, "x", "task", pbi)).number;
    // The last one has a stage Task on record; the others have none. It has no runner session, so no turn is run for it: its
    // PBI is still open for a moment here, and the daemon's sweep wakes a stopped stage Task that has a session.
    if (i === REPORTED) core.db.insertTask({ ...core.db.listTasks().find((t) => t.status === "done" && !t.stage)!, id: STAGE_TASK, title: "終わった話を実装した Task", workspaceId, stage: { action: "complete", issue: pbi }, scheduleId: null, runnerSessionId: null });
    for (const n of [task, pbi]) await post(`/api/backlog/${n}`, { workspaceId, state: "CLOSED" }, "PATCH");
  }
}
/** The last ten of the copy to end, put together by the same look: this daemon decides nothing, so the look is called here. */
function endTenOfCopy(): void {
  const { db, tasks } = core;
  const sc = { db, cfg, adapterMap: new Map([[adapter.id, adapter]]), choiceOf: () => ({ runner: "claude" }), backlogReads: (w: Workspace) => backlogReads({ settings: () => Settings.parse(db.getSetting("settings", {})) } as never, w) };
  const look = (since: number, record: typeof tasks.record) => {
    const all = db.getSetting<Since>(SINCE, {});
    db.setSetting(SINCE, Object.fromEntries(Object.entries(all).map(([k, v]) => [k, { ...v, since }])));
    reportDone({ ...sc, tasks: { create: tasks.create.bind(tasks), record } } as never);
  };
  reportDone({ ...sc, tasks } as never); // the first look only marks from when
  const closed = closedBacklogOf(db, db.listWorkspaces().filter(sc.backlogReads)).filter((r) => r.type === "pbi" && !r.dropped);
  assert(closed.length >= REPORTED, `the copy has ${closed.length} closed PBIs`);
  // those being checked end among them, so the tenth from the last is read off a look that records nothing
  const ends: number[] = [];
  look(Date.parse(closed[REPORTED - 1]!.closedAt) - 1, ((_id: string, ev: AgentEvent) => void (ev.t === "conduct.report" && ends.push(ev.endedAt))) as never);
  look(ends.sort((a, b) => b - a)[REPORTED - 1]!, tasks.record.bind(tasks) as never);
  const other = db.listTasks().find((t) => t.status === "done" && !t.stage && t.origin === "switchboard");
  assert(other, "the copy has no finished Task to stop");
  tasks.recordStop(other!.id, { id: "e2e", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちらの方式にするか", state: "waiting", conditions: [], actions: [] }, "runner");
}

const profile = join(home, "chrome");
const chrome = Bun.spawn([process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });
let ws: WebSocket | undefined;
let browser: WebSocket | undefined;
try {
  const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; } }, "Chrome port");
  const page = await until(async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((t) => t.type === "page"), "Chrome page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => { ws!.onopen = () => resolve(); ws!.onerror = () => reject(new Error("CDP socket failed")); });
  let seq = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const errors: unknown[] = [];
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data));
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p?.reject(new Error(JSON.stringify(m.error))) : p?.resolve(m.result); }
    if (m.method === "Runtime.exceptionThrown" || (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")) errors.push(m);
  };
  const call = (method: string, params: object = {}): Promise<any> => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws!.send(JSON.stringify({ id, method, params })); });
  const evaluate = async <T = any>(expression: string): Promise<T> => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const shot = async (name: string) => { if (shots) await Bun.write(join(shots, `${name}.png`), Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64")); };
  const click = (js: string, label: string) => until(() => evaluate(`(() => { const el = ${js}; if (!el || el.disabled) return false; el.click(); return true; })()`), label);
  const write = async (text: string) => {
    await typeWords(text);
    await click(`document.querySelector('.conductor-box button.pri')`, "send");
  };
  const typeWords = (text: string) => type(".conductor-box textarea", text);
  const conversation = () => evaluate<{ head: string; rows: string[]; asks: number; rest: string; log: string; older: boolean }>(`(() => { const c = document.querySelector('.conductor'); return {
    head: c?.querySelector('.conductor-count')?.textContent ?? '', asks: c?.querySelectorAll('.conductor-asks .needs-row').length ?? -1,
    rows: [...(c?.querySelectorAll('.conductor-log > :not(.conductor-span)') ?? [])].map((n) => n.className), rest: c?.querySelector('.conductor-rest')?.textContent ?? '',
    log: c?.querySelector('.conductor-log')?.textContent ?? '', older: !!c?.querySelector('.conductor-log .older') }; })()`);

  const cards = () => evaluate<string[]>(`[...document.querySelectorAll('.main.home .grid2 h5')].map((n) => n.textContent)`);
  const bandText = () => evaluate<string>(`document.querySelector('.home-band').textContent`);
  const pressBand = () => click(`document.querySelector('.home-band')`, "the band");
  const mode = (n: 1 | 2) => click(`document.querySelector('.conductor-mode button:nth-child(${n})')`, `mode ${n}`);
  const type = (selector: string, text: string) => until(() => evaluate(`(() => { const a = document.querySelector(${JSON.stringify(selector)}); if (!a) return false;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, ${JSON.stringify(text)}); a.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`), `type ${selector}`);
  const value = (selector: string) => evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).value`);

  // what the copy buttons write is read back: the permissions are the browser's to give, and last as long as its socket
  const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  browser = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => { browser!.onopen = () => resolve(); browser!.onerror = () => reject(new Error("CDP browser socket failed")); });
  await new Promise<void>((resolve, reject) => { browser!.onmessage = (e) => (JSON.parse(String(e.data)).error ? reject(new Error(String(e.data))) : resolve()); browser!.send(JSON.stringify({ id: 1, method: "Browser.grantPermissions", params: { origin: base, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] } })); });
  await call("Emulation.setFocusEmulationEnabled", { enabled: true });
  const clipboard = () => evaluate<string>(`navigator.clipboard.readText()`);
  /** Presses a copy button and returns what the clipboard holds once the button says it took it. */
  const copied = async (js: string, label: string) => {
    await evaluate(`navigator.clipboard.writeText('')`);
    await click(js, label);
    await until(() => evaluate(`['コピーしました', '途中までコピーしました'].includes((${js})?.textContent)`), `${label}: copied`);
    return clipboard();
  };
  await call("Runtime.enable");
  await call("Page.enable");
  // the banner about a temporary data directory is this run's own, not what a person sees
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `addEventListener('DOMContentLoaded', () => document.head.insertAdjacentHTML('beforeend', '<style>.banner { display: none !important }</style>'))` });
  const size = (width: number, height: number, mobile: boolean) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await size(1280, 900, false);

  // the head of the conversation as the records say it, and as the screen does
  const recorded = () => {
    const events = core.db.listEvents(core.db.conductorTask()!.id);
    const said = events.flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : []));
    const at = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", ...o }).format(events[0]!.ts);
    const [, day, time] = /^(\S+) (.+)$/.exec(at({ month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }))!;
    return { line: `${day}（${at({ weekday: "short" })}）${time} から・全 ${said.length} 往復・全部残っている`, said };
  };
  const headLine = () => evaluate<string>(`document.querySelector('.conductor-span > span')?.textContent ?? ''`);
  const phoneFit = () => evaluate<{ wide: number; small: number }>(`(() => { const main = document.querySelector('.main.home'); const lines = [...document.querySelectorAll('.conductor-cut')];
    return { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth, ...lines.map((n) => n.scrollWidth - n.clientWidth)), small: [...document.querySelectorAll('.conductor button')].filter((b) => b.checkVisibility() && !b.closest('.compose') && b.getBoundingClientRect().height < 44).length }; })()`);
  // the whole of a real conversation: its head matches the records, and reading back reaches the first message
  const readBack = async () => {
    const want = recorded();
    const before = { ledger: ledger(), starts };
    let pages = 0;
    for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
      await size(width, height, mobile);
      await call("Page.navigate", { url: `${base}/` });
      await until(async () => (await headLine()) === want.line, `(k) ${name} the head line ${want.line}`);
      const rows = () => evaluate<number>(`document.querySelectorAll('.conductor-log > *').length`);
      for (pages = 0; await evaluate(`!!document.querySelector('.conductor-log .older')`); pages++) {
        const had = await rows();
        await click(`document.querySelector('.conductor-log .older')`, `(k) ${name} older`);
        await until(async () => (await rows()) > had || !(await evaluate(`!!document.querySelector('.conductor-log .older')`)), `(k) ${name} page ${pages}`);
      }
      const drawn = await evaluate<string[]>(`[...document.querySelectorAll('.conductor-log .msg.user')].map((n) => n.querySelector('.tx')?.textContent ?? '')`);
      assert(drawn.length === want.said.length && drawn[0] === want.said[0], `(k) ${name} ${drawn.length} messages drawn of ${want.said.length}`);
      assert((await headLine()) === want.line, `(k) ${name} the line after reading back`);
      if (mobile) { const fit = await phoneFit(); assert(fit.wide <= 0 && fit.small === 0, `(k) phone ${JSON.stringify(fit)}`); }
      await evaluate(`document.querySelector('.conductor-span').scrollIntoView({ block: 'start' })`);
      await shot(`${name}-real-head`);
    }
    assert(ledger() === before.ledger && starts === before.starts, "(k) reading took a turn");
    return { line: want.line, exchanges: want.said.length, events: core.db.listEvents(core.db.conductorTask()!.id).length, pages };
  };

  // the page is gone before anything is recorded, or it would still mark that read
  const away = async () => { await call("Page.navigate", { url: "about:blank" }); await until(() => evaluate(`location.href === 'about:blank'`), "the page closed"); await Bun.sleep(300); };

  // (h) ten PBIs that ended: one closed line; opened, all of them in the order they ended, four parts each, and no turn
  const ended = async () => {
    await away();
    const before = { ledger: ledger(), starts };
    await (args.db ? endTenOfCopy() : endTen());
    const own = await until(async () => (await get<{ taskId: string | null }>("/api/conductor")).taskId, "(h) the conductor");
    const made = await until(() => { const r = core.db.conductReports(own); return r.length >= REPORTED ? r.sort((x, y) => x.endedAt - y.endedAt) : null; }, "(h) ten reports");
    assert(made.length === REPORTED, `(h) ${made.length} reports`);
    const stopped = (await get<AskList>("/api/asks")).asks.filter((a) => a.needs === "person" && a.state === "open" && a.kind !== "approval");
    assert(stopped.length > 0, "(h) nothing stopped waits for the person");
    const read = () => evaluate<{ groups: number; line: string; open: boolean; height: number; wide: number; small: number; bold: number; none: number; all: Array<{ head: string; title: string; parts: number; links: number }> }>(`(() => {
      const groups = [...document.querySelectorAll('.conductor-log .conduct-reports')]; const g = groups.at(-1); const main = document.querySelector('.main.home');
      if (!main) return { all: [] };
      return { groups: groups.length, line: g?.querySelector('summary')?.textContent ?? '', open: !!g?.open, height: g?.getBoundingClientRect().height ?? 0, bold: g?.querySelectorAll('b b').length ?? 0, none: [...(g?.querySelectorAll('.conduct-report > dl > dt:last-of-type + dd') ?? [])].filter((n) => n.textContent === '記録なし').length,
        wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth, ...[...(g?.querySelectorAll('*') ?? [])].map((n) => n.getBoundingClientRect()).filter((r) => r.width).map((r) => r.right - g.getBoundingClientRect().right)),
        small: [...(g?.querySelectorAll('button, a, summary') ?? [])].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44).length,
        all: [...(g?.querySelectorAll('.conduct-report') ?? [])].map((n) => ({ head: n.querySelector('h6').textContent, title: n.querySelector('dd b').textContent, parts: n.querySelectorAll(':scope > dl > dt').length, links: n.querySelectorAll('dd.needs-foot a, dd.needs-foot button').length })) }; })()`);
    const inView = () => evaluate(`document.querySelector('.conductor-log .conduct-reports').scrollIntoView({ block: 'start' })`);
    for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
      await size(width, height, mobile);
      await call("Page.navigate", { url: `${base}/` });
      const shut = await until(async () => { const s = await read(); return s.all.length === REPORTED ? s : null; }, `(h) ${name} the reports`);
      assert(shut.groups === 1 && !shut.open && shut.line.includes(`終わったこと ${REPORTED} 件`) && shut.height <= 80 && shut.wide <= 0.5, `(h) ${name} closed ${JSON.stringify({ ...shut, all: 0 })}`);
      await until(() => evaluate(`${JSON.stringify(stopped.map((a) => a.id))}.some((id) => !!document.querySelector('.conductor-asks [data-ask="' + id + '"]'))`), `(h) ${name} what stopped is not among the questions`);
      await inView();
      await shot(`${name}-reports-closed`);
      await click(`document.querySelector('.conduct-reports > summary')`, `(h) ${name} open`);
      const open = await until(async () => { const s = await read(); return s.open ? s : null; }, `(h) ${name} opened`);
      assert(JSON.stringify(open.all.map((a) => a.title)) === JSON.stringify(made.map((m) => m.pbi.title)), `(h) ${name} order ${JSON.stringify(open.all)}`);
      assert(open.all.every((a, i) => a.parts === 5 && a.links > 0 && a.head.includes(`#${made[i]!.pbi.number}`)) && open.bold === 0, `(h) ${name} parts ${JSON.stringify(open)}`);
      assert(open.wide <= 0.5 && (!mobile || open.small === 0), `(h) ${name} layout ${JSON.stringify({ ...open, all: 0 })}`);
      await inView();
      await shot(`${name}-reports-open`);
      // each report is copied on its own
      if (!args.db) {
        const got = await copied(`document.querySelectorAll('.conductor-log .conduct-reports:last-of-type .conduct-report button.copy')[1]`, `(h) ${name} copy a report`);
        assert(got.startsWith(`demo #${made[1]!.pbi.number} 閉じた `) && got.includes(`変えたこと: ${made[1]!.pbi.title}\n`) && got.includes(`PBI #${made[1]!.pbi.number}: `) && !got.includes(made[0]!.pbi.title), `(h) ${name} the report's copy ${JSON.stringify(got)}`);
        await evaluate(`document.querySelector('.conductor-log .conduct-reports').scrollIntoView({ block: 'start' })`);
        await shot(`${name}-reports-copied`);
      }
      // a link of a Task that worked on a PBI opens that Task by one press
      const worked = [...made].reverse().find((m) => m.workedBy.length)!;
      assert(worked, `(h) ${name} no report names a Task`);
      const link = `document.querySelectorAll('.conductor-log .conduct-report')[${made.indexOf(worked)}].querySelector('.report-tasks button')`;
      await evaluate(`${link}.scrollIntoView({ block: 'center' })`);
      const pressed = await evaluate<{ height: number; text: string }>(`({ height: ${link}.getBoundingClientRect().height, text: ${link}.textContent })`);
      assert(!mobile || pressed.height >= 44, `(h) ${name} the Task link ${JSON.stringify(pressed)}`);
      if (!args.db) assert(pressed.text === "工程: 実装" && open.none === REPORTED - 1, `(h) ${name} the Tasks ${JSON.stringify({ ...pressed, none: open.none })}`);
      await shot(`${name}-reports-task`);
      await click(link, `(h) ${name} the Task link`);
      await until(() => evaluate(`location.pathname === ${JSON.stringify(`/task/${worked.workedBy[0]!.taskId}`)} && !!document.querySelector('.main.task')`), `(h) ${name} the Task the report names`);
    }
    assert(ledger() === before.ledger && starts === before.starts, `(h) the reports took a turn: started ${JSON.stringify(heads.slice(before.starts))}, ledger rows +${ledger() - before.ledger}`);
    return { reports: made.length, looks: made.filter((m) => m.look.length).length };
  };
  if (args.db) {
    // said on its own line: the scene after it needs a copy whose conversation holds no report yet
    if (core.db.conductorTask()) console.log(JSON.stringify({ head: await readBack(), consoleErrors: errors.length }));
    const result = await ended();
    assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
    console.log(JSON.stringify({ ...result, consoleErrors: errors.length }));
  } else {
  await call("Page.navigate", { url: `${base}/` });

  // (a) an empty database: the box is there, and opening made nothing
  await until(() => evaluate(`!!document.querySelector('.conductor-box textarea') && document.querySelector('.conductor-count')?.textContent === 'あなたを待っている問いはありません'`), "(a) the box on an empty database");
  assert((await tasks()).length === 0 && starts === 0 && ledger() === 0 && (await get<{ taskId: string | null }>("/api/conductor")).taskId === null, "(a) opening made something");
  assert((await cards()).length === 0 && !(await evaluate(`!!document.querySelector('.compose')`)), "(a) cards or the form are drawn on arriving");
  await shot("pc-empty");

  // (b) twelve questions: a tool approval and eleven stops
  const create = async (title: string, prompt: string) => {
    await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: demo, title, prompt, runner: "claude" }) });
    return until(async () => (await tasks()).find((t) => t.title === title && t.status !== "running" && t.status !== "idle"), `${title} stopped`);
  };
  for (let i = 1; i <= 11; i++) {
    const t = await create(`方式を選ぶ Task ${i}`, `p${i}`);
    core.tasks.recordStop(t.id, { id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: `${i} 件目: どちらの方式にするか。とても長い識別子 ${"abcdefgh".repeat(12)} を含む`, state: "waiting", conditions: [], actions: [] }, "runner");
  }
  // made last: the newest, so it is among the first ten
  await create("承認を待つ Task", "ask");
  const mine = async () => (await get<AskList>("/api/asks")).asks.filter((a) => a.needs === "person" && (a.state === "open" || a.state === "held") && !a.deferred);
  await until(async () => (await mine()).length === 12, "(b) twelve questions");
  const before = { ledger: ledger(), starts };
  await call("Page.navigate", { url: `${base}/` });
  const b = await until(async () => { const s = await conversation(); return s.head === "あなたを待っている問い 12 件" && s.asks === 10 ? s : null; }, "(b) count and first ten");
  const drawn = await evaluate<string[]>(`[...document.querySelectorAll('.conductor-asks .needs-row')].map((n) => n.getAttribute('data-ask'))`);
  assert(JSON.stringify(drawn) === JSON.stringify((await mine()).slice(0, 10).map((a) => a.id)), `(b) first ten ${JSON.stringify(drawn)}`);
  assert(b.rest === "ほか 2 件は判断待ちの画面で答える", `(b) rest ${b.rest}`);
  await Bun.sleep(300);
  assert(ledger() === before.ledger && starts === before.starts, "(b) opening took a turn");
  assert((await cards()).length === 0, "(b) cards are drawn on arriving");
  const closed = await bandText();
  assert(closed.includes("claude 5 時間87%") && closed.includes("止まった定期実行 0") && closed.includes("開く"), `(b) band ${closed}`);
  await shot("pc-asks");
  await pressBand();
  await until(async () => (await cards()).some((h) => h.startsWith("要対応")) && (await cards()).includes("今日のコスト"), "(b) the cards open");
  assert(await evaluate(`document.querySelector('.home-band').getAttribute('aria-expanded') === 'true' && document.querySelectorAll('.main.home .grid2 .needs-row').length >= 8`), "(b) 要対応's rows are in the cards");
  await shot("pc-cards");
  await pressBand();
  await until(async () => (await cards()).length === 0, "(b) the cards close");

  // (c) the button answers: the tool approval goes on
  const approval = (await mine()).find((a) => a.kind === "approval")!;
  const approvedOnPc = approval.id;
  await click(`[...document.querySelectorAll('.conductor [data-needs="${approval.id}"] button, .conductor [data-ask="${approval.id}"] button')].find((x) => x.textContent.startsWith('承認して続行'))`, "(c) 承認");
  await until(async () => (await get<AskList>("/api/asks")).asks.every((a) => a.id !== approval.id || a.state === "answered" || a.state === "resolved"), "(c) answered");
  await until(async () => (await conversation()).head === "あなたを待っている問い 11 件", "(c) count moves");

  // (d) a message: the reply without its fences, what the app carried out, a refusal, and the link to the Task
  await write("体重のグラフに目標の線を引けるようにしたい");
  const d = await until(async () => { const s = await conversation(); return s.log.includes("Task を始めました") && s.log.includes("実行していません") && s.log.includes("調べた結果") ? s : null; }, "(d) reply, results and the Task's end");
  assert(!d.log.includes("switchboard-conduct") && !d.log.includes('"op"') && d.log.includes("受け取りました") && !d.log.includes("【指揮】"), `(d) ${d.log}`);
  assert(JSON.stringify(d.rows) === JSON.stringify(["msg user", "msg assistant", "card conduct-result ok", "card conduct-result ng", "card conduct-return"]), `(d) rows ${JSON.stringify(d.rows)}`);
  const conductor = (await get<{ taskId: string }>("/api/conductor")).taskId;
  assert((await tasks()).every((t) => t.id !== conductor && t.origin !== "conductor"), "(d) the conductor is in the Task list");
  assert(!(await evaluate(`[...document.querySelectorAll('.rail-list .it .t')].some((n) => n.textContent === '指揮')`)), "(d) the conductor is in the rail");
  assert(await evaluate(`document.querySelector('.conductor-box textarea').value === ''`), "(d) the box is cleared");
  await evaluate(`navigator.clipboard.writeText("probe")`);
  assert((await clipboard()) === "probe", "this Chrome cannot read its clipboard back: pass CHROME_BIN=<…>/chrome-headless-shell");
  // each row is copied as the screen says it
  const shown = (selector: string) => evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).textContent.trim()`);
  const rowCopy = (selector: string) => `document.querySelector(${JSON.stringify(`${selector} button.copy`)})`;
  const reply = await copied(rowCopy(".conductor .msg.assistant"), "(d) copy the reply");
  assert(reply === (await shown(".conductor .msg.assistant .tx")), `(d) the reply's copy ${JSON.stringify(reply)}`);
  const message = await copied(rowCopy(".conductor .msg.user"), "(d) copy the message");
  assert(message === "体重のグラフに目標の線を引けるようにしたい", `(d) the message's copy ${JSON.stringify(message)}`);
  for (const [kind, mark] of [["ok", "✓"], ["ng", "✕"]] as const) {
    const got = await copied(rowCopy(`.conductor .conduct-result.${kind}`), `(d) copy the ${kind} result`);
    assert(got === `${mark} ${await shown(`.conductor .conduct-result.${kind} > div`)}`, `(d) the ${kind} result's copy ${JSON.stringify(got)}`);
  }
  const ending = await copied(rowCopy(".conductor .conduct-return"), "(d) copy the Task's end");
  assert(ending.startsWith(`調べた結果\n${await shown(".conductor .conduct-return-title")}\n`) && ending.endsWith(CONCLUSION), `(d) the Task end's copy ${JSON.stringify(ending)}`);
  await evaluate(`document.querySelector('.conductor .conduct-result.ok').scrollIntoView({ block: 'center' })`);
  await shot("pc-conversation");
  await click(`[...document.querySelectorAll('.conductor .conduct-result button')].find((x) => x.textContent === 'Task を開く')`, "(d) Task を開く");
  await until(() => evaluate(`location.pathname.startsWith('/task/') && document.querySelector('.main.task .transcript')?.textContent?.includes('指揮が利用者の発言から起こした依頼')`), "(d) the Task it started");
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent.startsWith('Home'))`, "Home");

  // (d2) the card of the Task that ended: it opens the Task; a follow-up only writes in the box, and the person sends
  const returnsOfConductor = () => core.db.listEvents(conductor).flatMap((e) => (e.ev.t === "conduct.return" ? [e.ev] : []));
  const came = returnsOfConductor()[0]!;
  const cardButton = (label: string) => `[...(document.querySelector('.conductor .conduct-return')?.querySelectorAll('button') ?? [])].find((x) => x.textContent === '${label}')`;
  await until(() => evaluate(`!!document.querySelector('.conductor .conduct-return')`), "(d2) the card");
  await evaluate(`document.querySelector('.conductor .conduct-return').scrollIntoView({ block: 'center' })`);
  await shot("pc-return");
  await click(cardButton("Task を開く"), "(d2) Task を開く");
  await until(() => evaluate(`location.pathname === ${JSON.stringify(`/task/${came.taskId}`)} && !!document.querySelector('.main.task')`), "(d2) the Task of the card");
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent.startsWith('Home'))`, "Home");
  await until(() => evaluate(`!!document.querySelector('.conductor .conduct-return')`), "(d2) the card again");
  await typeWords("目盛りも直して");
  await mode(2);
  // the form is brought into view a frame later: the press comes after it
  await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
  const spent = { ledger: ledger(), starts };
  const followed = `${came.taskId}「${came.title}」について: 目盛りも直して`;
  const inBox = () => evaluate<{ value: string; focused: boolean; caret: number; shown: boolean }>(`(() => { const a = document.querySelector('.conductor-box textarea'); return { value: a.value, focused: document.activeElement === a, caret: a.selectionStart, shown: a.checkVisibility() }; })()`);
  for (let press = 1; press <= 2; press++) {
    await click(cardButton("これについて続きを頼む"), "(d2) 続きを頼む");
    const got = await inBox();
    assert(got.value === followed && got.focused && got.caret === followed.length && got.shown, `(d2) press ${press} ${JSON.stringify(got)}`);
  }
  await Bun.sleep(300);
  assert(ledger() === spent.ledger && starts === spent.starts, "(d2) the press sent something");
  await shot("pc-return-followup");
  await write(`${followed}。お願いします`);
  await until(() => core.db.listEvents(conductor).some((e) => e.ev.t === "conduct.result" && e.ev.op === "send" && e.ev.ok && e.ev.taskId === came.taskId), "(d2) sent to the Task");
  await until(() => core.db.listEvents(came.taskId).some((e) => e.ev.t === "message.delta" && e.ev.role === "user" && e.ev.text.includes("目盛りも直して。お願いします")), "(d2) the words reach the Task");
  await until(() => returnsOfConductor().length === 2, "(d2) the next end");

  // (e) earlier messages: the latest page does not reach the first, the button brings it
  await write("長い返答をください");
  await until(async () => (await conversation()).log.includes("長い返答です"), "(e) long reply");
  // its end is followed, so it is read: left unread, opening again would read back to it
  await until(async () => (await get<{ unread: number }>("/api/conductor")).unread === 0, "(e) the long reply read");
  await call("Page.navigate", { url: `${base}/` });
  const e = await until(async () => { const s = await conversation(); return s.log.includes("長い返答です") && s.older ? s : null; }, "(e) latest page only");
  assert(!e.log.includes("体重のグラフ"), "(e) the first message is already drawn");
  // 「全部コピー」 reads the whole record at the press, the pages the screen does not hold included
  const whole = await copied(`document.querySelector('.conductor > .row.head button.copy')`, "(e) copy all");
  const said = recorded().said;
  assert(whole.startsWith(`### YOU\n\n${said[0]}\n\n### 指揮\n\n受け取りました`) && !whole.includes("switchboard-conduct"), `(e) the copy of all starts ${JSON.stringify(whole.slice(0, 200))}`);
  let from = 0;
  for (const words of said) {
    const at = whole.indexOf(`### YOU\n\n${words}\n\n`, from);
    assert(at >= from, `(e) ${words} is not in the copy of all, in order`);
    from = at + 1;
  }
  assert(whole.slice(from).includes("### 指揮\n\n長い返答です。") && whole.includes("\n\n✓ ") && whole.includes("\n\n調べた結果\n"), "(e) the replies, the results and the Task's end in the copy of all");
  assert(!(await conversation()).log.includes("体重のグラフ"), "(e) copying drew the earlier messages");
  await click(`document.querySelector('.conductor-log .older')`, "(e) older");
  await until(async () => { const s = await conversation(); return s.log.includes("体重のグラフに目標の線") && !s.older; }, "(e) earlier messages");
  // the line stays when there is nothing left to read, and says what the records do
  assert((await headLine()) === recorded().line, `(e) head ${await headLine()} / ${recorded().line}`);

  // (e1) a title given in the form goes with the words that went to the conductor: the next Task does not take it, and the Workspace chosen there stays
  const title = `document.querySelector('.compose input[placeholder="空なら本文の先頭から生成"]')`;
  await mode(2);
  await until(() => evaluate(`(() => { const i = ${title}; if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '前の題'); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`), "(e1) title");
  await evaluate(`(() => { const s = document.querySelector('.compose .fields select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(workspaceId)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(() => evaluate(`${title}.value === '前の題'`), "(e1) title kept");
  await mode(1);
  await write("これは指揮に渡す");
  await until(() => evaluate(`${title}?.value === ''`), "(e1) the title is left in the form");

  // (e2) the switch: the same words both ways, a Task started directly, and a visit starts on the conductor again
  await typeWords("直接始めたい体重の記録");
  await mode(2);
  await until(async () => (await evaluate(`!!document.querySelector('.compose textarea')`)) && (await value('.compose textarea')) === "直接始めたい体重の記録", "(e2) the words come to the form");
  assert(!(await evaluate(`document.querySelector('.conductor-box textarea').checkVisibility()`)), "(e2) both boxes are shown");
  await type(".compose textarea", "直接始めたい体重の記録を足す");
  await mode(1);
  await until(async () => (await value('.conductor-box textarea')) === "直接始めたい体重の記録を足す", "(e2) the words come back");
  assert(!(await evaluate(`document.querySelector('.compose textarea').checkVisibility()`)), "(e2) the form is still shown");
  await mode(2);
  assert((await evaluate(`document.querySelector('.compose .fields select').value`)) === workspaceId, "(e2) the Workspace chosen before the message is lost");
  await shot("pc-direct");
  await click(`document.querySelector('.compose [data-compose-start]')`, "(e2) start");
  // the Task's screen opens with those words as its request, and the Task is the one marked in the left column
  await until(() => evaluate(`location.pathname.startsWith('/task/') && document.querySelector('.main.task .transcript')?.textContent?.includes('直接始めたい体重の記録を足す')`), "(e2) the Task");
  const started = (await evaluate<string>(`location.pathname`)).split("/").at(-1)!;
  assert(started !== conductor && (await tasks()).some((t) => t.id === started && t.origin === "switchboard" && t.workspaceId === workspaceId), "(e2) not an ordinary Task of the chosen Workspace");
  await until(() => evaluate(`!!document.querySelector('.rail-list .it.on')`), "(e2) listed on the left");
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent.startsWith('Home'))`, "Home");
  await until(() => evaluate(`document.querySelector('.conductor-mode button:nth-child(1)')?.getAttribute('aria-pressed') === 'true' && !document.querySelector('.compose')`), "(e2) starts on the conductor");

  /** The strip opened or closed on a phone, if it is not already. */
  const digest = (open: boolean) => until(() => evaluate(`(() => { const s = document.querySelector('.conductor-strip'); if (!s) return false; if (s.getAttribute('aria-expanded') === '${open}') return true; s.click(); return false; })()`), `the strip ${open ? "opens" : "closes"}`);
  /** A finger on the middle of what the expression names, where it stands now: the click is the browser's, not the element's own. */
  const tap = async (js: string, label: string) => {
    const at = await until(() => evaluate<{ x: number; y: number } | null>(`(() => { const el = ${js}; if (!el || el.disabled || !el.checkVisibility()) return null; const b = el.getBoundingClientRect(); const x = b.x + b.width / 2, y = b.y + b.height / 2; const on = document.elementFromPoint(x, y); return el === on || el.contains(on) ? { x, y } : null; })()`), `${label}: nothing to press`);
    await call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };

  // (p) a phone held upright: the conversation is what Home shows, and what waits on the person is one press away, behind
  // the strip. Twelve questions (a tool approval among them) and words not read
  {
    const readNow = () => get<{ unread: number }>("/api/conductor");
    const nudged = () => get<{ unread: number }>("/api/conductor/nudges");
    const toEnd = () => evaluate(`(() => { const m = document.querySelector('.main.home'); m.scrollTop = m.scrollHeight; })()`);
    const stop = async (title: string) => {
      const t = await create(title, title);
      core.tasks.recordStop(t.id, { id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: `${title}: どちらの方式にするか。とても長い識別子 ${"abcdefgh".repeat(12)} を含む`, state: "waiting", conditions: [], actions: [] }, "runner");
    };
    assert((await mine()).length === 11, `(p) ${(await mine()).length} questions before the scene`);
    await create("長い命令の承認を待つ Task", "ask-long");
    await until(async () => (await mine()).length === 12, "(p) twelve questions");

    await size(390, 664, true);
    await call("Emulation.setTouchEmulationEnabled", { enabled: true });
    await call("Page.navigate", { url: `${base}/` });
    await until(() => evaluate(`!!document.querySelector('.conductor-log .msg')`), "(p) Home");
    await until(async () => (await readNow()).unread === 0, "(p) read to start with");
    await away();
    for (const n of [1, 2]) core.tasks.record(conductor, { t: "conduct.result", op: "answer", ok: true, text: `読んでいない結果 ${n}。${"記録の中身を読む。".repeat(60)}` });
    await call("Page.navigate", { url: `${base}/` });
    const view = () => evaluate<{ strip: { top: number; bottom: number; text: string; open: string; alert: boolean }; box: number; line: number | null; top: number; log: boolean; tail: boolean; ahead: boolean }>(`(() => { const s = document.querySelector('.conductor-strip'); if (!s) return null; const r = s.getBoundingClientRect(); const main = document.querySelector('.main.home'); const box = document.querySelector('.conductor-box').getBoundingClientRect();
      const tail = document.querySelector('.conductor-tail'); const line = document.querySelector('.conductor-log > .conductor-unread');
      return { strip: { top: r.top - main.getBoundingClientRect().top, bottom: r.bottom, text: s.textContent, open: s.getAttribute('aria-expanded'), alert: !!s.querySelector('.conductor-strip-alert') }, box: box.top, line: line ? line.getBoundingClientRect().top : null, top: main.scrollTop,
        log: document.querySelector('.conductor-log').checkVisibility(), tail: tail.checkVisibility() && tail.getBoundingClientRect().bottom <= box.top + 1, ahead: ['.conductor-asks', '.home-band', '.conductor > .row.head'].some((x) => document.querySelector(x)?.checkVisibility()) }; })()`);
    const arrived = await until(async () => { const v = await view(); return v && v.line !== null && v.line - v.strip.bottom < 20 ? v : null; }, "(p) the view starts on the unread line");
    const height = Math.round(arrived.box - arrived.strip.bottom);
    assert(height >= 332 && arrived.line! >= arrived.strip.bottom && arrived.log && !arrived.ahead && Math.abs(arrived.strip.top) <= 1, `(p) on arriving: the conversation is ${height}px ${JSON.stringify(arrived)}`);
    const counts = async () => `（未読 ${(await nudged()).unread}・あなた待ち ${(await mine()).length}）`;
    await until(async () => (await view()).strip.text.includes(await counts()), "(p) the strip's counts");
    const named = await evaluate<string>(`document.querySelector('.conductor-strip-top').textContent`);
    assert(named && arrived.strip.open === "false" && !arrived.strip.alert, `(p) the strip ${JSON.stringify({ named, ...arrived.strip })}`);
    await shot("phone-strip-shut");

    // opening and closing the strip alone reads nothing, though what it holds is scrolled to its end
    const unread = (await readNow()).unread;
    const badge = () => evaluate<string>(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent.startsWith('Home')).querySelector('.badge')?.textContent ?? ''`);
    await until(async () => (await badge()) !== "", "(p) the tab's number");
    const numbered = await badge();
    await tap(`document.querySelector('.conductor-strip')`, "(p) the strip");
    await until(async () => (await view()).strip.open === "true", "(p) open");
    await toEnd();
    await Bun.sleep(500);
    await tap(`document.querySelector('.conductor-strip')`, "(p) the strip again");
    await until(async () => (await view()).strip.open === "false", "(p) closed");
    await Bun.sleep(500);
    assert((await readNow()).unread === unread && unread === 2 && (await badge()) === numbered, `(p) read by opening the strip: ${(await readNow()).unread} of ${unread}, tab ${await badge()} of ${numbered}`);

    // what stood above the conversation is all behind the strip, and closing comes back to the same place in it
    await tap(`[...document.querySelectorAll('.scope-band.bottom .scope-chip')].find((x) => x.textContent.startsWith('demo'))`, "(p) the Workspace's chip");
    await evaluate(`document.querySelector('.main.home').scrollTop += 90`);
    await Bun.sleep(200);
    const place = (await view()).top;
    assert(place > 0, `(p) not in the middle of the conversation: ${place}`);
    await tap(`document.querySelector('.conductor-strip')`, "(p) open in the middle");
    await until(async () => { const v = await view(); return v.strip.open === "true" && !v.log && v.top === 0; }, "(p) in the conversation's place");
    const button = (text: string) => `[...document.querySelectorAll('.conductor > .row.head button')].find((x) => x.textContent === '${text}')`;
    const held = { questions: "document.querySelector('.conductor-asks .ask-line')", watch: "document.querySelector('.conductor-watch button')", rules: "document.querySelector('.conductor-rules')", band: "document.querySelector('.home-band')", copy: button("全部コピー"), topic: button("新しい話を始める"), workspace: "document.querySelector('.ws-band button:last-of-type')" };
    for (const [name, js] of Object.entries(held)) {
      const hit = await evaluate<boolean>(`(() => { const el = ${js}; if (!el?.checkVisibility()) return false; el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); const on = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return el === on || el.contains(on); })()`);
      assert(hit, `(p) ${name} cannot be reached and pressed in the open strip`);
    }
    await evaluate(`document.querySelector('.home-band').scrollIntoView({ block: 'end' })`);
    await shot("phone-strip-bottom");
    await evaluate(`document.querySelector('.main.home').scrollTop = 0`);
    await shot("phone-strip-open");
    const fit = await evaluate<number>(`(() => { const main = document.querySelector('.main.home'); return Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth); })()`);
    assert(fit <= 0, `(p) the open strip runs off the side by ${fit}`);
    await tap(`document.querySelector('.conductor-strip')`, "(p) close");
    await until(async () => (await view()).strip.open === "false", "(p) closed again");
    assert((await view()).top === place, `(p) back at ${(await view()).top}, was ${place}`);
    await tap(`[...document.querySelectorAll('.scope-band.bottom .scope-chip')].find((x) => x.textContent.startsWith('すべて'))`, "(p) every Workspace again");

    // each question is one line until it is pressed, and the card it opens is the one there was
    await digest(true);
    const lines = () => evaluate<{ n: number; sum: number; span: number; heights: number[]; buttons: number }>(`(() => { const all = [...document.querySelectorAll('.conductor-asks > .ask-line')].map((n) => n.getBoundingClientRect());
      return { n: all.length, sum: Math.round(all.reduce((s, r) => s + r.height, 0)), span: Math.round(all.at(-1).bottom - all[0].top), heights: all.map((r) => Math.round(r.height)), buttons: [...document.querySelectorAll('.conductor-asks > .needs-row button')].filter((b) => b.checkVisibility()).length }; })()`);
    const shutLines = await lines();
    assert(shutLines.n === 10 && shutLines.span <= 1000 && shutLines.heights.every((h) => h >= 44 && h <= 64) && shutLines.buttons === 0, `(p) the ten lines ${JSON.stringify(shutLines)}`);
    const approval = (await mine()).find((a) => a.kind === "approval")!;
    const line = (id: string) => `document.querySelector('.conductor-asks > .ask-line[data-line="${id}"]')`;
    const card = (id: string) => `document.querySelector('.conductor-asks > .needs-row[data-needs="${id}"], .conductor-asks > .needs-row[data-ask="${id}"]')`;
    const approve = `[...${card(approval.id)}.querySelectorAll('button')].find((x) => x.textContent.startsWith('承認して続行'))`;
    assert(await evaluate(`!!(${approve}) && !(${approve}).checkVisibility()`), "(p) a button of the approval before its line is opened");
    await evaluate(`${line(approval.id)}.scrollIntoView({ block: 'center' })`);
    await tap(line(approval.id), "(p) the approval's line");
    const whole = await until(() => evaluate<{ text: string; cut: number; shown: boolean } | null>(`(() => { const pre = ${card(approval.id)}.querySelector('.approval-detail'); return pre?.checkVisibility() ? { text: pre.textContent, cut: Math.max(pre.scrollHeight - pre.clientHeight, pre.scrollWidth - pre.clientWidth), shown: (${approve}).checkVisibility() } : null; })()`), "(p) the approval's card");
    assert(LONG_COMMAND.split("\n").every((l) => whole.text.includes(l)) && whole.cut <= 0 && whole.shown, `(p) the approval is not whole ${JSON.stringify(whole)}`);
    await evaluate(`${card(approval.id)}.scrollIntoView({ block: 'center' })`);
    await shot("phone-strip-approval");
    // answered from the opened card, it is recorded as the one answered on the PC's card was (scene c)
    const answered = (id: string) => until(() => core.db.sqlite.query("SELECT * FROM ask_answers WHERE id = ?").get(id) as { result: string | null; failure: string | null } | null, `(p) the answer of ${id}`);
    const shape = (r: { result: string | null; failure: string | null }) => JSON.stringify({ failure: r.failure, result: r.result && Object.keys(JSON.parse(r.result)).sort() });
    await tap(approve, "(p) 承認");
    const onPhone = await answered(approval.id);
    assert(shape(onPhone) === shape(await answered(approvedOnPc)), `(p) approvals recorded ${shape(onPhone)} / ${shape(await answered(approvedOnPc))}`);
    const words = (await mine()).filter((x) => x.kind === "stop" && x.answers.includes("text")).slice(0, 2);
    // the answered one leaves the list first: a finger on a line that is about to move lands on another
    await until(() => evaluate(`!${line(approval.id)} && !!${line(words[0]!.id)}`), "(p) the line of a stop");
    await evaluate(`${line(words[0]!.id)}.scrollIntoView({ block: 'center' })`);
    await tap(line(words[0]!.id), "(p) a stop's line");
    await until(() => evaluate(`${line(words[0]!.id)}.getAttribute('aria-expanded') === 'true'`), "(p) the stop's line opens");
    await until(() => evaluate(`(() => { const a = ${card(words[0]!.id)}?.querySelector('textarea'); if (!a?.checkVisibility()) return false; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, '前者で'); a.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`), "(p) the box of the opened card");
    await click(`[...${card(words[0]!.id)}.querySelectorAll('button')].find((x) => x.textContent === '返信して続ける' || x.textContent === '回答する')`, "(p) reply");
    await post("/api/asks/answer", { id: words[1]!.id, answer: { kind: "text", text: "前者で" }, seenHeads: words[1]!.grantHeads });
    assert(shape(await answered(words[0]!.id)) === shape(await answered(words[1]!.id)), "(p) the words are recorded otherwise than the same answer");
    await digest(false);

    // the ↓ goes to the conversation's end, which reads it; with nothing unread the view starts there
    await tap(`document.querySelector('.conductor-jump')`, "(p) ↓");
    await until(async () => (await view()).tail && (await readNow()).unread === 0, "(p) read at the end");
    await until(() => evaluate(`!document.querySelector('.conductor-jump')`), "(p) the ↓ goes at the end");
    await away();
    await call("Page.navigate", { url: `${base}/` });
    await until(async () => { const v = await view(); return v && v.tail && v.line === null && v.top > 0; }, "(p) nothing unread: not at the conversation's end");
    await shot("phone-strip-read");
    await call("Emulation.setTouchEmulationEnabled", { enabled: false });
    await size(1280, 900, false);
    // as many questions as before the scene
    for (const title of ["帯の後の Task 1", "帯の後の Task 2"]) await stop(title);
    await until(async () => (await mine()).length === 11, `(p) ${(await mine()).length} questions after the scene`);
    console.log(JSON.stringify({ conversation: height, lines: shutLines }));
  }

  // (f) a phone held upright, the browser's toolbars showing: the box is one line until it is used, and a finger opens it
  await size(390, 664, true);
  await call("Emulation.setTouchEmulationEnabled", { enabled: true });
  await call("Page.navigate", { url: `${base}/` });
  await until(async () => (await conversation()).asks === 10, "(f) short phone");
  const inField = (s: string) => `document.querySelector('.conductor-box ${s}')`;
  const field = inField("textarea"), attachButton = inField(".composer > button:not(.pri)"), sendButton = inField(".composer > button.pri");
  const directButton = inField(".conductor-mode button:nth-child(2)"), wordsButton = inField(".conductor-mode button:nth-child(1)");
  const boxNow = () => evaluate<{ open: boolean; height: number; field: number; font: number; modes: boolean; row: boolean }>(`(() => { const box = document.querySelector('.conductor-box');
    const [a, f, s] = [${attachButton}, ${field}, ${sendButton}].map((n) => n.getBoundingClientRect());
    return { open: box.hasAttribute('data-engaged'), height: box.getBoundingClientRect().height, field: f.height, font: parseFloat(getComputedStyle(${field}).fontSize), modes: [${wordsButton}, ${directButton}].every((n) => n.checkVisibility()),
      row: a.right <= f.left && f.right <= s.left && Math.max(a.top, f.top, s.top) < Math.min(a.bottom, f.bottom, s.bottom) }; })()`);
  // a press outside closes a little after the finger is lifted: waited past it before saying the box stayed open
  const outside = async () => {
    await tap(`document.querySelector('.conductor-span > span')`, "(f) outside");
    await Bun.sleep(400);
  };
  const shut = async (label: string) => {
    const b = await until(async () => { const now = await boxNow(); return now.open ? null : now; }, `(f) ${label}: the box does not close`);
    assert(b.height <= 64 && !b.modes && b.row && b.font >= 16, `(f) ${label} ${JSON.stringify(b)}`);
    return b;
  };
  const opened = async (label: string) => {
    await tap(field, label);
    const b = await until(async () => { const now = await boxNow(); return now.open ? now : null; }, `(f) ${label}: the box does not open`);
    assert(b.modes && b.field > 50, `(f) ${label} ${JSON.stringify(b)}`);
  };
  // the conversation's head line is brought into view for the presses outside the box
  const toHead = () => evaluate(`document.querySelector('.conductor-span').scrollIntoView({ block: 'center' })`);
  await toHead();
  await shut("on arriving");
  await shot("phone-short-shut");
  await opened("pressed");
  await shot("phone-short-open");
  await call("Input.insertText", { text: "書きかけ" });
  await outside();
  assert((await boxNow()).open, "(f) the box closed over words not sent");
  await type(".conductor-box textarea", "");
  await outside();
  await shut("emptied, then pressed outside");
  // pressed again before it would close: it stays open under the finger
  await opened("before a quick return");
  const points = await evaluate<Array<{ x: number; y: number }>>(`[document.querySelector('.conductor-span > span'), ${field}].map((n) => { const b = n.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })`);
  for (const at of points) {
    await call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await Bun.sleep(400);
  assert((await boxNow()).open, "(f) the box closed over a field pressed again at once");
  await outside();
  await shut("after the quick return");
  // a swipe over the conversation closes it and leaves the focus in the field: pressed again, the field opens it
  await opened("before a swipe");
  const swipe = await evaluate<{ x: number; y: number }>(`(() => { const b = document.querySelector('.main.home').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + 200 }; })()`);
  await call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [swipe] });
  for (const up of [20, 40, 60]) await call("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: swipe.x, y: swipe.y - up }] });
  // held before it is lifted, and waited until nothing moves: a press on a view still gliding only stops it
  await Bun.sleep(200);
  await call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await shut("swiped");
  await until(async () => { const top = () => evaluate<number>(`document.querySelector('.main.home').scrollTop`); const was = await top(); await Bun.sleep(150); return (await top()) === was; }, "(f) the swipe comes to rest");
  assert(await evaluate(`document.activeElement === ${field}`), "(f) the swipe took the focus from the field");
  await opened("pressed again with the focus still in it");
  await toHead();
  await outside();
  await shut("after the swipe");
  // a file keeps it open as words do, and 添付 is pressed where it stands, shut or just opened
  await evaluate(`(() => { window.__picked = 0; document.querySelector('.conductor-box input[type=file]').addEventListener('click', (e) => { window.__picked++; e.preventDefault(); }); })()`);
  const picked = (n: number, label: string) => until(() => evaluate(`window.__picked === ${n}`), `(f) ${label}: 添付 does not reach the file picker`);
  await tap(attachButton, "(f) 添付 shut");
  await picked(1, "shut");
  await opened("for 添付");
  await tap(attachButton, "(f) 添付 opened");
  await picked(2, "opened");
  writeFileSync(join(home, "memo.txt"), "memo");
  const { root } = await call("DOM.getDocument", {});
  const { nodeId } = await call("DOM.querySelector", { nodeId: root.nodeId, selector: ".conductor-box input[type=file]" });
  await call("DOM.setFileInputFiles", { nodeId, files: [join(home, "memo.txt")] });
  await until(() => evaluate(`!!${inField(".attach-chip")}`), "(f) the file");
  await toHead();
  await outside();
  assert((await boxNow()).open, "(f) the box closed over a file not sent");
  await tap(inField(".attach-chip .x"), "(f) the file off");
  await until(() => evaluate(`!${inField(".attach-chip")}`), "(f) the file is off");
  await outside();
  await shut("the file off, then pressed outside");
  // the switch, just opened
  await opened("for the switch");
  await tap(directButton, "(f) Task を直接始める");
  await until(() => evaluate(`${directButton}.getAttribute('aria-pressed') === 'true' && !!document.querySelector('.compose textarea')?.checkVisibility()`), "(f) the switch to the form");
  // over the form the ↓ is not drawn: 「会話の最新へ」 stands behind the strip, and comes back to the conversation's end
  await evaluate(`document.querySelector('.main.home').scrollTo(0, 0)`);
  await tap(`document.querySelector('.conductor-strip')`, "(f) the strip over the form");
  await tap(`document.querySelector('.conductor-latest')`, "(f) 会話の最新へ over the form");
  await until(() => evaluate(`(() => { const log = document.querySelector('.conductor-log'), main = document.querySelector('.main.home'); return !main.dataset.digest && log.checkVisibility() && Math.abs(log.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom) < 20; })()`), "(f) the conversation's end over the form");
  await evaluate(`${wordsButton}.scrollIntoView({ block: 'center' })`);
  await tap(wordsButton, "(f) 指揮に渡す");
  // not in use, so the press on the PC below is what opens it
  await until(() => evaluate(`${field}.checkVisibility()`), "(f) the field is back");
  await toHead();
  await outside();
  await shut("before turning");
  // turned on its side with the strip open, what was being read stays in view
  await evaluate(`(() => { const main = document.querySelector('.main.home'); main.scrollTo(0, main.scrollHeight); })()`);
  await Bun.sleep(100);
  await digest(true);
  await size(844, 390, true);
  await until(() => evaluate(`!document.querySelector('.main.home').dataset.digest`), "(f) the strip closes on its side");
  const sideways = await evaluate<number>(`document.querySelector('.main.home').scrollTop`);
  assert(sideways < 20, `(f) turned on its side the view went to ${sideways}`);
  core.tasks.record(core.db.conductorTask()!.id, { t: "message.delta", role: "assistant", text: "横にした後に届いた" });
  await until(async () => (await conversation()).log.includes("横にした後に届いた"), "(f) what arrived on its side");
  await Bun.sleep(200);
  const moved = await evaluate<number>(`document.querySelector('.main.home').scrollTop`);
  assert(moved < 20, `(f) what arrived on its side took the view to ${moved}`);
  // there the box keeps its height: a press of the field near the end moves nothing
  await size(1280, 900, false);
  const near = await evaluate<number>(`(() => { const m = document.querySelector('.main.home'); m.scrollTop = m.scrollHeight - m.clientHeight - 30; return m.scrollTop; })()`);
  await Bun.sleep(100);
  assert(!(await boxNow()).open, "(f) PC the field is in use before the press");
  await evaluate(`${field}.focus({ preventScroll: true })`);
  await until(async () => (await boxNow()).open, "(f) PC the field is in use");
  assert(Math.abs((await evaluate<number>(`document.querySelector('.main.home').scrollTop`)) - near) < 2, "(f) PC a press of the field moved the view");
  await evaluate(`${field}.blur()`);
  await size(390, 664, true);
  await until(() => evaluate(`${field}.checkVisibility()`), "(f) the switch back");
  await toHead();
  await outside();
  await shut("after the form");
  // opened at the conversation's end, the end stays above the box; and what is pressed there while the box closes is not moved
  // from under the finger
  await evaluate(`(() => { const main = document.querySelector('.main.home'); main.scrollTo(0, main.scrollHeight); })()`);
  await opened("at the end");
  await until(() => evaluate(`document.querySelector('.conductor-tail').getBoundingClientRect().bottom <= document.querySelector('.conductor-box').getBoundingClientRect().top + 1`), "(f) the conversation's end is under the opened box");
  await evaluate(`(() => { window.__hit = false; const top = document.querySelector('.conductor-box').getBoundingClientRect().top;
    window.__lowest = [...document.querySelectorAll('.conductor-log button')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().bottom <= top).at(-1);
    window.__lowest.addEventListener('click', (e) => { window.__hit = true; e.stopPropagation(); }, { capture: true, once: true }); })()`);
  await tap(`window.__lowest`, "(f) the lowest button of the conversation");
  await shut("a button pressed at the end");
  assert(await evaluate(`window.__hit`), "(f) the button pressed outside the open box did not get the press");
  // words, sent just after opening
  await opened("for 送る");
  await call("Input.insertText", { text: "短い画面から" });
  await tap(sendButton, "(f) 送る");
  await until(async () => (await value(".conductor-box textarea")) === "" && (await conversation()).log.includes("短い画面から"), "(f) the words are not sent");
  await call("Emulation.setTouchEmulationEnabled", { enabled: false });

  // (f) a phone: nothing off the side, the box and the buttons usable, the lower bands there and not under the box
  await size(390, 844, true);
  await call("Page.navigate", { url: `${base}/` });
  await until(async () => (await conversation()).asks === 10, "(f) phone");
  const layout = () => evaluate<{ wide: number; box: { top: number; bottom: number }; bar: number; hit: boolean[]; small: number }>(`(() => {
    const main = document.querySelector('.main.home'); const r = (s) => document.querySelector(s).getBoundingClientRect();
    const hit = (s) => { const el = document.querySelector(s); const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return el === at || el.contains(at); };
    const box = r('.conductor-box');
    return { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth), box: { top: box.top, bottom: box.bottom }, bar: Math.min(r('.scope-band.bottom').top, r('.rail').top),
      hit: ['.rail-approvals', '.rail-tasks', '.conductor-box textarea'].map(hit), small: [...document.querySelectorAll('.conductor button')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44).length };
  })()`);
  // the field is pressed before the switch is looked at: until then the box is one line
  const openBox = async () => {
    await evaluate(`${field}.focus()`);
    await until(async () => (await boxNow()).modes, "(f) the switch shows");
  };
  await openBox();
  const usable = async (label: string) => {
    const l = await layout();
    assert(l.wide <= 0 && l.box.bottom <= l.bar + 0.5 && l.box.top > 0 && l.hit.every(Boolean) && l.small === 0, `(f) ${label} ${JSON.stringify(l)}`);
    return l;
  };
  // every copy button is a finger's size both ways
  const smallCopies = () => evaluate<{ all: number; small: number }>(`(() => { const all = [...document.querySelectorAll('.conductor button.copy')].filter((b) => b.checkVisibility()).map((b) => b.getBoundingClientRect());
    return { all: all.length, small: all.filter((r) => r.width < 44 || r.height < 44).length }; })()`);
  const copies = await smallCopies();
  assert(copies.all > 4 && copies.small === 0, `(f) copy buttons ${JSON.stringify(copies)}`);
  await digest(true);
  await evaluate(`document.querySelector('.conductor > .row.head').scrollIntoView({ block: 'center' })`);
  assert((await smallCopies()).small === 0, "(f) 全部コピー is under a finger's size");
  await shot("phone-copy-heading");
  await digest(false);
  await evaluate(`document.querySelector('.conductor .msg.assistant').scrollIntoView({ block: 'start' })`);
  await shot("phone-copy-rows");
  await evaluate(`document.querySelector('.main.home').scrollTo(0, 0)`);
  await usable("top");
  // the band is one line, the whole of it
  await digest(true);
  const oneLine = () => evaluate<{ height: number; over: number; tops: number }>(`(() => { const b = document.querySelector('.home-band'); const spans = [...b.children].map((n) => n.getBoundingClientRect());
    return { height: b.getBoundingClientRect().height, over: Math.max(...spans.map((r) => r.right)) - b.getBoundingClientRect().right, tops: new Set(spans.map((r) => Math.round(r.top))).size }; })()`);
  const band = await oneLine();
  assert(band.height <= 46 && band.over <= 0.5 && band.tops === 1, `(f) band ${JSON.stringify(band)}`);
  await evaluate(`document.querySelector('.home-band').scrollIntoView({ block: 'center' })`);
  await shot("phone-top");
  // the longest it gets: a long window name and a stalled queue; the window's name gives way, the rest stays whole
  await evaluate(`(() => { const b = document.querySelector('.home-band'); b.querySelector('.home-band-window').textContent = 'claude·a1b2 7 日（超過分を含む）';
    b.querySelector('.home-band-fold').insertAdjacentHTML('beforebegin', '<span class="warn">キューの詰まり</span>'); b.classList.add('alert'); })()`);
  const longest = await oneLine();
  assert(longest.height <= 46 && longest.over <= 0.5 && longest.tops === 1, `(f) the longest band ${JSON.stringify(longest)}`);
  await shot("phone-longest");
  await call("Page.navigate", { url: `${base}/` });
  await until(async () => (await conversation()).asks === 10, "(f) phone again");
  await openBox();
  await digest(true);
  await pressBand();
  await until(async () => (await cards()).length > 0, "(f) the cards open");
  assert(await evaluate(`(() => { const main = document.querySelector('.main.home'); return Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth) <= 0; })()`), "(f) the open cards run off the side");
  await shot("phone-cards");
  await pressBand();
  await until(async () => (await cards()).length === 0, "(f) the cards close");
  await click(`document.querySelector('.conductor-asks > .ask-line')`, "(f) a question's line");
  await evaluate(`document.querySelector('.conductor-asks > .ask-line[aria-expanded="true"] ~ .needs-row textarea').scrollIntoView({ block: 'center' })`);
  await usable("a question");
  await digest(false);
  await evaluate(`document.querySelector('.main.home').scrollTo(0, 0)`);
  await click(`document.querySelector('.conductor-jump')`, "(f) ↓");
  await until(() => evaluate(`!document.querySelector('.conductor-jump')`), "(f) the conversation's end");
  await usable("end");
  await shot("phone-end");
  // the form on a phone: nothing off the side, the lower bands there, its button reached by scrolling and not under them
  await mode(2);
  await until(() => evaluate(`!!document.querySelector('.compose textarea')?.checkVisibility()`), "(f) the form");
  await shot("phone-direct");
  await typeWords("");
  await type(".compose textarea", "電話から");
  const direct = await until(() => evaluate<{ wide: number; under: boolean; bar: boolean[] }>(`(() => { const main = document.querySelector('.main.home'); const start = document.querySelector('.compose [data-compose-start]'); start.scrollIntoView({ block: 'nearest' });
    const hit = (s) => { const el = document.querySelector(s); const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return el === at || el.contains(at); };
    return start.disabled ? null : { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth), under: !hit('.compose [data-compose-start]'), bar: ['.rail-approvals', '.rail-tasks'].map(hit) }; })()`), "(f) the form's button");
  assert(direct.wide <= 0 && !direct.under && direct.bar.every(Boolean), `(f) the form ${JSON.stringify(direct)}`);
  await type(".compose textarea", "");
  await mode(1);
  // a reply in words from the question's own box, behind the strip and its line
  await digest(true);
  await click(`document.querySelector('.conductor-asks > .ask-line[aria-expanded="false"]')`, "(f) the line of the reply");
  const first = await evaluate<string>(`(() => { const row = document.querySelector('.conductor-asks > .ask-line[aria-expanded="true"] ~ .needs-row'); const a = row.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, '前者で'); a.dispatchEvent(new Event('input', { bubbles: true })); return row.getAttribute('data-ask'); })()`);
  await click(`[...document.querySelectorAll('.conductor-asks .needs-row button')].find((x) => x.textContent === '返信して続ける' || x.textContent === '回答する')`, "(f) reply");
  await until(async () => (await mine()).every((a) => a.id !== first), "(f) the reply answered");
  await digest(false);

  // (j) a long, a failed and an asking result: the words are cut by height until pressed, and nothing runs off a phone
  const long = `**結論: 二重には数えていません。**\n\n${Array.from({ length: 30 }, (_, i) => `- ${i + 1} 件目の内訳`).join("\n")}\n\n\`${"abcdefgh".repeat(20)}\``;
  const arrive = (over: object) => core.tasks.record(conductor, { t: "conduct.return", taskId: started, title: `費用を調べる ${"abcdefgh".repeat(12)}`, workspaceId, status: "ok", asks: false, text: "", cut: false, endedAt: Date.now(), ...over } as AgentEvent);
  arrive({ status: "error" });
  arrive({ asks: true, text: long, cut: true });
  for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
    await size(width, height, mobile);
    await call("Page.navigate", { url: `${base}/` });
    const card = `[...document.querySelectorAll('.conductor .conduct-return')].at(-1)`;
    const read = () => evaluate<{ wide: number; height: number; small: number; more: string; failed: string } | null>(`(() => { const c = ${card}; const more = c?.querySelector('.conduct-return-more'); if (!more) return null; const main = document.querySelector('.main.home');
      return { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('.conductor .conduct-return')].map((n) => n.scrollWidth - n.clientWidth)), height: c.querySelector('.conduct-return-text').getBoundingClientRect().height,
        small: [...document.querySelectorAll('.conductor .conduct-return button')].filter((b) => b.getBoundingClientRect().height < 44).length, more: more.textContent, failed: [...document.querySelectorAll('.conductor .conduct-return')].at(-2).textContent }; })()`);
    const shut = await until(read, `(j) ${name} the long card`);
    assert(shut.wide <= 0 && shut.height < 320 && shut.more === "全部を表示" && shut.failed.includes("失敗しました") && shut.failed.includes("報告はありません") && (!mobile || shut.small === 0), `(j) ${name} ${JSON.stringify(shut)}`);
    await evaluate(`${card}.previousElementSibling.scrollIntoView({ block: 'start' })`);
    await shot(`${name}-return-states`);
    await click(`${card}.querySelector('.conduct-return-more')`, `(j) ${name} show all`);
    const opened = await until(async () => { const s = await read(); return s?.more === "たたむ" ? s : null; }, `(j) ${name} opened`);
    assert(opened.height > 500 && opened.wide <= 0, `(j) ${name} opened ${JSON.stringify(opened)}`);
    await evaluate(`${card}.scrollIntoView({ block: 'end' })`);
    await shot(`${name}-return-open`);
    if (mobile) {
      await click(`[...${card}.querySelectorAll('button')].find((x) => x.textContent === 'これについて続きを頼む')`, "(j) phone follow-up");
      const at = await evaluate<{ wide: number; shown: boolean }>(`(() => { const a = document.querySelector('.conductor-box textarea'); const b = a.getBoundingClientRect(); const main = document.querySelector('.main.home');
        return { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth), shown: a.value.startsWith(${JSON.stringify(started)}) && document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === a }; })()`);
      assert(at.wide <= 0 && at.shown, `(j) phone follow-up ${JSON.stringify(at)}`);
      await shot("phone-return-followup");
      await typeWords("");
    }
  }

  const reported = await ended();

  // (i) which PBI and stage a Task is: the result line, and the head of its 状況 tab
  const make = (title: string, body: string, type: string, parent?: number) => post<{ number: number }>("/api/backlog", { workspaceId, title, body, labels: [`type:${type}`], ...(parent ? { parent } : {}) });
  aboutPbi = (await make("PBI: 全体像の文書が今の形と合う", "## ユーザーストーリー\n\n利用者として、全体像の文書を読んで今の形を知りたい。\n\n## 到達点 / 受け入れ条件\n\n- [x] 1. 図が今の構成と合う（検証: 画面を見る）\n- [ ] 2. 古い名前が残っていない（検証: grep）\n", "pbi")).number;
  await make("Task: 図を描き直す", "## やること\n図を描き直す", "task", aboutPbi);
  await size(1280, 900, false);
  await call("Page.navigate", { url: `${base}/` });
  const results = () => evaluate<Array<{ text: string; ok: boolean; link: boolean; linkHeight: number }>>(`[...document.querySelectorAll('.conductor .conduct-result')].map((n) => { const b = [...n.querySelectorAll('button')].find((x) => x.textContent === 'Task を開く');
    return { text: n.firstElementChild.textContent.trim(), ok: n.classList.contains('ok'), link: !!b, linkHeight: b?.getBoundingClientRect().height ?? 0 }; })`);
  const asked = async (words: string, expected: string) => {
    await write(words);
    return until(async () => (await results()).find((r) => r.text.includes(expected)), `(i) ${expected}`);
  };
  const lines = {
    about: `PBI #${aboutPbi} についての Task を始めました（工程ではない）`,
    plain: "工程に当たらない Task を始めました",
    stage: `#${aboutPbi} の工程「`,
    refused: `#${aboutPbi} の工程は始めていません`,
  };
  for (const [words, line] of [["全体像の文書を見直して", lines.about], ["費用を調べて", lines.plain], ["その PBI を進めて。そのまま実行中にして", lines.stage], ["もう一度進めて", lines.refused]] as const) {
    const r = await asked(words, line);
    assert(r.link && r.ok === (line !== lines.refused), `(i) ${words} ${JSON.stringify(r)}`);
  }
  const wide = () => evaluate<number>(`(() => { const main = document.querySelector('.main'); return Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth); })()`);
  const head = () => evaluate<{ line: string; aim: string; children: number; criteria: number; link: number } | null>(`(() => { const card = document.querySelector('.overview:not([hidden]) .ov-card'); if (!card) return null; const k = card.querySelector('.ov-kind');
    return { line: k?.textContent ?? '', aim: card.querySelector('.ov-aim').textContent, children: card.querySelectorAll('.ov-child').length, criteria: card.querySelectorAll('.ov-crit').length, link: k?.querySelector('a')?.getBoundingClientRect().height ?? 0 }; })()`);
  for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
    await size(width, height, mobile);
    for (const [kind, line, expected] of [
      ["about", lines.about, `PBI #${aboutPbi} についての頼み（工程ではない）`],
      ["plain", lines.plain, "工程に当たらない頼み（指揮の会話から）"],
      ["stage", lines.stage, `PBI #${aboutPbi} の工程: `],
      ["refused", lines.refused, `PBI #${aboutPbi} の工程: `],
    ] as const) {
      await call("Page.navigate", { url: `${base}/` });
      // the newest of them: an earlier scene started a Task of no stage too
      const row = `[...document.querySelectorAll('.conductor .conduct-result')].findLast((n) => n.textContent.includes(${JSON.stringify(line)}))`;
      await until(() => evaluate(`!!${row}`), `(i) ${name} ${kind} row`);
      await evaluate(`${row}.scrollIntoView({ block: 'center' })`);
      assert((await wide()) <= 0 && (!mobile || (await results()).every((r) => !r.link || r.linkHeight >= 44)), `(i) ${name} ${kind} result layout`);
      if (kind === "about" || kind === "refused") await shot(`${name}-result-${kind}`);
      await click(`[...${row}.querySelectorAll('button')].find((x) => x.textContent === 'Task を開く')`, `(i) ${name} ${kind} open`);
      // the Task's screen picks its first tab once its record is read: the press comes after
      await until(() => evaluate(`document.querySelector('.main.task .transcript')?.textContent?.includes('そのまま') || document.querySelector('.main.task .transcript')?.textContent?.includes('利用者の発言')`), `(i) ${name} ${kind} the Task`);
      await click(`[...document.querySelectorAll('.task .task-tabs button')].find((x) => x.textContent === '状況')`, `(i) ${name} ${kind} 状況`);
      const h = await until(async () => { const s = await head(); return s?.line.startsWith(expected) ? s : null; }, `(i) ${name} ${kind} line`);
      if (kind === "plain") assert(h.children === 0 && h.criteria === 0 && h.aim.includes("費用が二重に"), `(i) ${name} plain ${JSON.stringify(h)}`);
      else assert(h.aim.includes("全体像の文書を読んで今の形を知りたい") && h.children === 1 && h.criteria === 2 && (!mobile || h.link >= 44), `(i) ${name} ${kind} ${JSON.stringify(h)}`);
      assert((await wide()) <= 0, `(i) ${name} ${kind} runs off the side`);
      if (kind !== "refused") await shot(`${name}-overview-${kind}`);
    }
  }
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent.startsWith('Home'))`, "Home");

  // (k) where the conversation is parted: by the app after a context over the set size, and by the person
  await post("/api/settings", { conductor: { rotateTokens: 5000, recentExchanges: 2 } }, "PATCH");
  const idle = () => until(async () => (await get<{ status: string }>("/api/conductor")).status === "done", "(k) the turn ends");
  const log = () => evaluate<Array<{ kind: string; text: string }>>(`[...document.querySelectorAll('.conductor-log > :not(.conductor-span, .conductor-unread)')].map((n) => ({ kind: n.className, text: n.textContent }))`);
  const newTopic = () => evaluate<boolean | null>(`document.querySelector('.conductor button.conductor-new')?.disabled ?? null`);
  await write("切れ目の前の大きい話");
  await until(async () => (await log()).some((r) => r.text.includes("切れ目の前の大きい話")), "(k) the large turn");
  await idle();
  await write("切れ目の次の話");
  // the line stands before the message whose turn started the new session
  const appLines = async () => (await log()).filter((r) => r.text.startsWith("ここで区切り ")).length;
  const parted = await until(async () => {
    const rows = await log();
    const at = rows.findIndex((r) => r.kind === "msg user" && r.text.includes("切れ目の次の話"));
    return at > 0 && rows[at - 1]!.kind === "conductor-cut" ? rows[at - 1]! : null;
  }, "(k) the app's line");
  assert(parted.text.startsWith("ここで区切り ") && parted.text.includes("直近 2 往復と操作の記録"), `(k) ${parted.text}`);
  assert(handed.at(-1)!.resumeSessionId === undefined, "(k) the large context did not start a new session");
  await idle();
  // the count follows what was written while the screen was open
  await until(async () => (await headLine()) === recorded().line, "(k) the count follows");
  // no new topic while a reply is under way, and the turn after a small context goes on in the session: no line
  await write("切れ目を長く考える");
  await until(async () => finish && (await newTopic()) === true, "(k) disabled while working");
  finish!();
  await until(async () => (await newTopic()) === false, "(k) enabled after the reply");
  assert((await appLines()) === 1, `(k) ${await appLines()} lines of the app's`);
  await call("Page.navigate", { url: `${base}/` });
  const spentBefore = { ledger: ledger(), starts };
  await until(async () => (await newTopic()) === false, "(k) the button on arriving");
  const earlier = await log();
  await click(`document.querySelector('.conductor button.conductor-new')`, "(k) 新しい話を始める");
  const topic = await until(async () => { const rows = await log(); return rows.at(-1)?.text.startsWith("ここから新しい話 ") ? rows : null; }, "(k) the person's line");
  assert(topic.length === earlier.length + 1 && JSON.stringify(topic.slice(0, -1)) === JSON.stringify(earlier), `(k) the conversation changed ${JSON.stringify(topic.slice(-3))}`);
  await until(async () => (await newTopic()) === true, "(k) nothing more to part");
  await Bun.sleep(300);
  assert(ledger() === spentBefore.ledger && starts === spentBefore.starts, "(k) opening or parting took a turn");
  await evaluate(`document.querySelector('.conductor-log > :last-child').scrollIntoView({ block: 'center' })`);
  await shot("phone-parted-person");
  await size(1280, 900, false);
  await evaluate(`document.querySelector('.conductor-log > :last-child').scrollIntoView({ block: 'center' })`);
  await shot("pc-parted-person");
  await write("切れ目のあとの新しい話");
  await until(() => handed.at(-1)!.prompt.includes("切れ目のあとの新しい話"), "(k) the next turn");
  await idle();
  assert(handed.at(-1)!.resumeSessionId === undefined && !handed.at(-1)!.preamble!.includes("切れ目の"), "(k) the new session was handed the earlier words");
  await until(async () => (await newTopic()) === false, "(k) enabled again");
  for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
    await size(width, height, mobile);
    await call("Page.navigate", { url: `${base}/` });
    await until(async () => (await log()).some((r) => r.text.startsWith("ここで区切り ")) && (await headLine()) === recorded().line, `(k) ${name} lines`);
    if (mobile) { const fit = await phoneFit(); assert(fit.wide <= 0 && fit.small === 0, `(k) phone ${JSON.stringify(fit)}`); }
    await evaluate(`document.querySelector('.conductor-log .conductor-cut.conductor-span').scrollIntoView({ block: 'start' })`);
    await shot(`${name}-head`);
    await evaluate(`[...document.querySelectorAll('.conductor-log > .conductor-cut')].find((n) => n.textContent.startsWith('ここで区切り')).scrollIntoView({ block: 'center' })`);
    await shot(`${name}-parted-app`);
    await evaluate(`document.querySelector('.conductor > .row.head').scrollIntoView({ block: 'start' })`);
    await shot(`${name}-heading`);
  }
  await size(390, 844, true);

  // (l) what arrived while the page was closed: the number on the Home tab, the line the view starts from, and read once the
  // end has been in view. No turn is taken
  const own = (await get<{ taskId: string }>("/api/conductor")).taskId;
  const read = () => get<{ readSeq: number; unread: number }>("/api/conductor");
  const homeTab = `[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent.startsWith('Home'))`;
  const tab = () => evaluate<{ n: string; label: string; header: number }>(`(() => { const b = ${homeTab}?.querySelector('.badge'); return { n: b?.textContent ?? '', label: b?.getAttribute('aria-label') ?? '', header: document.querySelector('.chrome')?.getBoundingClientRect().height ?? 0 }; })()`);
  const line = () => evaluate<{ text: string; top: number; next: string; reports: number; end: boolean } | null>(`(() => { const l = document.querySelector('.conductor-log > .conductor-unread'); if (!l) return null; const main = document.querySelector('.main.home'); const r = l.getBoundingClientRect(); const view = main.getBoundingClientRect(); const strip = document.querySelector('.conductor-strip');
    return { text: l.textContent, top: Math.round(r.top - (strip.offsetHeight ? strip.getBoundingClientRect().bottom : view.top)), next: l.nextElementSibling?.className ?? '', reports: l.nextElementSibling?.querySelectorAll('.conduct-report').length ?? 0, end: main.scrollHeight - main.scrollTop - main.clientHeight < 2 }; })()`);
  const toBottom = () => evaluate(`(() => { const m = document.querySelector('.main.home'); m.scrollTop = m.scrollHeight; })()`);
  const allRead = async (label: string) => {
    await until(async () => (await read()).unread === 0 && (await tab()).n === "", label);
  };
  // the page's reads of the addresses `match` (a regular expression) fail, until called with null
  const failing = (match: string | null) => evaluate(`(() => { window.realFetch ??= window.fetch; window.fetch = ${match === null ? "window.realFetch" : `(u, o) => (${match}).test(String(u)) ? Promise.reject(new TypeError('offline')) : window.realFetch(u, o)`}; })()`);
  const reportsMade = core.db.conductReports(own);
  for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
    await size(width, height, mobile);
    await call("Page.navigate", { url: `${base}/` });
    await until(() => evaluate(`!!document.querySelector('.conductor-log .msg')`), `(l) ${name} Home`);
    await toBottom();
    await allRead(`(l) ${name} read to start with`);
    await away();
    const spent = { ledger: ledger(), starts };
    for (const r of reportsMade.slice(0, 2)) core.tasks.record(own, r);
    await call("Page.navigate", { url: `${base}/backlog` });
    const two = await until(async () => { const t = await tab(); return t.n === "2" ? t : null; }, `(l) ${name} the tab's number`);
    assert(two.label === "未読 2 件", `(l) ${name} ${JSON.stringify(two)}`);
    await shot(`${name}-unread-tab`);
    await click(homeTab, `(l) ${name} Home`);
    // the line is drawn before the view is taken to it: wait for it to come into view
    const at = await until(async () => { const l = await line(); return l && l.top >= 0 && l.top < height - 200 ? l : null; }, `(l) ${name} the line`);
    assert(at.text === "ここから未読（2）" && at.next.includes("conduct-reports") && at.reports === 2 && at.top >= 0 && at.top < height - 200, `(l) ${name} ${JSON.stringify(at)}`);
    await shot(`${name}-unread-reports`);
    // its end is in view as it opens: read, and the header is no taller with the number than without
    await allRead(`(l) ${name} read`);
    assert((await tab()).header === two.header, `(l) ${name} the header grew by the number ${two.header}`);
    // the line stands while the screen stays open
    assert((await line())?.text === "ここから未読（2）", `(l) ${name} the line moved`);
    await call("Page.navigate", { url: `${base}/` });
    await until(() => evaluate(`!!document.querySelector('.conductor-log .conduct-reports')`), `(l) ${name} again`);
    await Bun.sleep(300);
    assert((await line()) === null && (await tab()).n === "", `(l) ${name} still unread on opening again`);

    // more than the latest page, and more than a view: read back to the line, start there, and stay unread until the end
    await away();
    core.tasks.record(own, { t: "conduct.result", op: "answer", ok: true, text: `${name} の長い結果。${"記録の中身。".repeat(300)}` });
    for (let i = 0; i < 230; i++) core.tasks.record(own, { t: "message.delta", role: "assistant", text: i % 10 === 9 ? "続きです。\n\n" : "続きです。", messageId: `long-${name}` });
    core.tasks.record(own, { t: "session.end", status: "ok" });
    if (mobile) {
      // the pages before cannot be read: the end is not taken for read, and the view goes to the line once they can
      await call("Page.navigate", { url: `${base}/backlog` });
      await until(async () => (await tab()).n === "2", `(l) ${name} the number before the failing read`);
      await failing("/[?&]before=/");
      await click(homeTab, `(l) ${name} Home without the pages before`);
      await until(() => evaluate(`!!document.querySelector('.conductor-log .msg')`), `(l) ${name} the latest page`);
      await Bun.sleep(300);
      await toBottom();
      await Bun.sleep(300);
      assert((await read()).unread === 2, `(l) ${name} read though the unread part was never reached`);
      await failing(null);
    } else await call("Page.navigate", { url: `${base}/` });
    const far = await until(async () => { const l = await line(); return l && (mobile ? l.top >= 0 && l.top <= 12 : Math.abs(l.top) <= 2) ? l : null; }, `(l) ${name} the view starts on the far line`);
    assert(far.text === "ここから未読（2）" && far.next.includes("conduct-result") && !far.end, `(l) ${name} far ${JSON.stringify(far)}`);
    await Bun.sleep(300);
    assert((await read()).unread === 2 && (await tab()).n === "2", `(l) ${name} read before its end was seen`);
    await shot(`${name}-unread-line`);
    await toBottom();
    await allRead(`(l) ${name} read at the end`);

    // hidden: what comes is neither followed nor read; back in view, the line is before it
    const see = (state: string) => evaluate(`(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${state}' }); document.dispatchEvent(new Event('visibilitychange')); })()`);
    await see("hidden");
    core.tasks.record(own, { t: "conduct.result", op: "answer", ok: true, text: "隠れている間の結果" });
    await until(async () => (await tab()).n === "1", `(l) ${name} counted while hidden`);
    await Bun.sleep(300);
    assert((await read()).unread === 1, `(l) ${name} read while hidden`);
    if (mobile) await failing("/\\/api\\/conductor$/");
    await see("visible");
    if (mobile) {
      // back before the network is: nothing is read, and it is asked again
      await Bun.sleep(300);
      await failing(null);
    }
    await until(async () => (await line())?.text === "ここから未読（1）", `(l) ${name} the line on coming back`);
    await toBottom();
    await allRead(`(l) ${name} read after coming back`);

    // a turn that ended with nothing to show counts, so it has its line, and is read at the end like any other
    await away();
    core.tasks.record(own, { t: "session.end", status: "ok" });
    await call("Page.navigate", { url: `${base}/` });
    await until(async () => (await line())?.text === "ここから未読（1）", `(l) ${name} the line of a turn with nothing to show`);
    await toBottom();
    await allRead(`(l) ${name} read a turn with nothing to show`);
    assert(ledger() === spent.ledger && starts === spent.starts, `(l) ${name} reading took a turn`);
  }

  // on a phone the box grows when it is used: the conversation's end under the opened box is not read, and is once it closes
  await evaluate(`document.querySelector('.main.home').scrollTo(0, 0)`);
  await Bun.sleep(300); // the screen takes the scroll before the record arrives, or it would follow it
  core.tasks.record(own, { t: "conduct.result", op: "answer", ok: true, text: "箱の下に来る結果" });
  await until(async () => (await tab()).n === "1", "(l) counted away from the end");
  await evaluate(`document.querySelector('.conductor-box textarea').focus()`);
  await until(() => evaluate(`document.querySelector('.conductor-box').hasAttribute('data-engaged')`), "(l) the box opens");
  await Bun.sleep(300);
  const hidden = await evaluate<{ below: number; covered: boolean }>(`(() => { const main = document.querySelector('.main.home'); const tail = document.querySelector('.conductor-tail'); const below = () => main.getBoundingClientRect().bottom - tail.getBoundingClientRect().bottom;
    main.scrollTop += 100 - below(); return { below: below(), covered: tail.getBoundingClientRect().top > document.querySelector('.conductor-box').getBoundingClientRect().top }; })()`);
  await Bun.sleep(500);
  assert(hidden.covered && hidden.below > 60 && (await read()).unread === 1, `(l) read under the opened box ${JSON.stringify(hidden)} ${JSON.stringify(await read())}`);
  // the margin beside the conversation: nothing there to press
  for (const type of ["mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, x: 2, y: 300, button: "left", clickCount: 1 });
  await allRead("(l) read once the box closed");

  // (s) questions past the first ten are put into the conversation: two chosen by the person's words and confirmed by one
  // press, one with a permission on its own buttons
  const decide = async (title: string, question: string, choices: string[], background?: string) => {
    const body = ["## 判断待ち", "", ...(background ? [`**背景**: ${background}`] : []), `**問い**: ${question}`, "**選択肢**:", ...choices.map((c) => `- ${c}`), "**推奨**: A — あとで戻せる"].join("\n");
    const { number } = await post<{ number: number }>("/api/backlog", { workspaceId, title, body: "x", labels: ["type:pbi", "needs-decision"] });
    await post(`/api/backlog/${number}/comment`, { workspaceId, text: body });
    return until(async () => (await mine()).find((a) => a.issue?.number === number), `(s) the question of ${title}`);
  };
  const graph = await decide("PBI: グラフの目標線", "目標の値はどこに置きますか。今の設定の形を変えずに済ませるか、グラフごとに持たせるかで、あとの移行の手間が変わります", ["A: 設定に置く — 影響: グラフ共通の値が 1 つ", "B: グラフごとに持つ — 影響: 表の移行が要る"], "目標の線を足す作業で、値の置き場所が決まっていない。");
  const notify = await decide("PBI: 知らせ方", `知らせはいつ出しますか（${"abcdefgh".repeat(12)}）`, ["A: 朝にまとめる", "B: すぐに出す"]);
  const permit = await decide("PBI: 公開", "公開の前の確認を通してよいですか", ["A: 通す — 許可: PR #1 をマージしてよい", "B: 待つ"]);
  const color = await decide("PBI: 色", "線の色はどうしますか", ["A: 青", "B: 赤"]);
  const three = [graph, notify, permit, color];
  // ten newer ones: these are past the first ten
  for (let i = 1; i <= 10; i++) {
    const t = await create(`後から止まった Task ${i}`, `q${i}`);
    core.tasks.recordStop(t.id, { id: "q", op: "方式を選ぶ", target: "y", reason: "decision", safety: "unknown", evidence: `後の ${i} 件目: どちらにするか`, state: "waiting", conditions: [], actions: [] }, "runner");
  }
  await until(async () => (await mine()).slice(0, 10).every((a) => a.kind === "stop" && a.task?.title?.startsWith("後から")), "(s) ten newer questions");
  const firstTen = (await mine()).slice(0, 10).map((a) => a.id);
  assert(three.every((a) => !firstTen.includes(a.id)), `(s) among the first ten ${JSON.stringify(firstTen)}`);
  showItems = [{ ask: graph.id, choice: "A" }, { ask: notify.id, choice: "B" }, { ask: permit.id }, { ask: color.id }];
  const stateOf = async (id: string) => (await get<AskList>("/api/asks")).asks.find((a) => a.id === id)?.state;
  const block = () => evaluate<{ chosen: string[]; confirm: string; own: number; lines: string[]; wide: number; small: number }>(`(() => { const b = document.querySelector('.conductor-log .conduct-asks'); const main = document.querySelector('.main.home');
    if (!b) return { chosen: [], confirm: '', own: 0, lines: [], wide: 0, small: 0 };
    const edge = b.getBoundingClientRect().right;
    return { chosen: [...b.querySelectorAll('.conduct-pick-options button[aria-pressed="true"]')].map((n) => n.textContent), confirm: b.querySelector('.conduct-pick-confirm button')?.textContent ?? '',
      own: b.querySelectorAll('[data-shown="${permit.id}"] .needs-row button').length, lines: [...b.querySelectorAll('.conduct-pick-done')].map((n) => n.textContent),
      wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth, ...[...b.querySelectorAll('*')].map((n) => n.getBoundingClientRect()).filter((r) => r.width).map((r) => r.right - edge)),
      small: [...b.querySelectorAll('button')].filter((n) => n.checkVisibility() && n.getBoundingClientRect().height < 44).length }; })()`);
  const top = () => evaluate(`document.querySelector('.conductor-log .conduct-asks').scrollIntoView({ block: 'start' })`);
  const bottom = () => evaluate(`document.querySelector('.conductor-log .conduct-pick-confirm').scrollIntoView({ block: 'center' })`);
  await size(1280, 900, false);
  await call("Page.navigate", { url: `${base}/` });
  await write("問いを出して。目標線は設定に、知らせはすぐで");
  const drawnShow = await until(async () => { const s = await block(); return s.chosen.length === 2 && s.own >= 2 ? s : null; }, "(s) the cards");
  assert(drawnShow.confirm === "選んだ 2 件を確定" && drawnShow.chosen[0]!.includes("A: 設定に置く") && drawnShow.chosen[1]!.includes("B: すぐに出す"), `(s) chosen ${JSON.stringify(drawnShow)}`);
  for (const a of three) assert((await stateOf(a.id)) === "open", "(s) showing answered");
  // a chosen-here question says what it is about over the question, and why its recommendation under the choices
  assert(await evaluate(`(() => { const c = document.querySelector('.conductor-log [data-shown="${graph.id}"]'); const [bg, why] = [c.querySelector('.ask-context:not(.ask-why)'), c.querySelector('.ask-why')]; const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); return !!bg && !!why && bg.textContent.includes('置き場所が決まっていない') && why.textContent.includes('あとで戻せる') && after(bg, c.querySelector('.ask-question')) && after(c.querySelector('.conduct-pick-options'), why); })()`), "(s) the background and the reason of a picked question");
  for (const [name, width, height, mobile] of [["phone", 390, 844, true], ["pc", 1280, 900, false]] as const) {
    await size(width, height, mobile);
    // drawn again at this width
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
    const fit = await block();
    assert(fit.wide <= 0.5 && (!mobile || fit.small === 0), `(s) ${name} layout ${JSON.stringify(fit)}`);
    await top();
    await shot(`${name}-show`);
    await bottom();
    await shot(`${name}-show-confirm`);
  }
  // one answered in words that are none of its choices: its own card with the box, out of the press on the others
  const ownCard = `document.querySelector('.conductor-log [data-shown="${color.id}"]')`;
  assert(await evaluate(`${ownCard}.querySelector('textarea') === null`), "(s) the box was there already");
  await click(`[...${ownCard}.querySelectorAll('button')].find((b) => b.textContent === '自分の言葉で答える')`, "(s) own words");
  await until(() => evaluate(`${ownCard}.querySelector('textarea') !== null`), "(s) the box");
  // a chosen one is left out by pressing it again, and put back
  const second = `document.querySelectorAll('.conductor-log [data-shown="${notify.id}"] .conduct-pick-options button')[1]`;
  await click(second, "(s) leave out");
  await until(async () => (await block()).confirm === "選んだ 1 件を確定", "(s) one left");
  await click(second, "(s) put back");
  await until(async () => (await block()).confirm === "選んだ 2 件を確定", "(s) two again");
  await click(`document.querySelector('.conductor-log .conduct-pick-confirm button')`, "(s) confirm");
  await until(async () => (await block()).lines.length === 2, "(s) recorded");
  const after = await block();
  assert(after.lines[0]!.includes("A: 設定に置く") && after.lines[1]!.includes("B: すぐに出す") && after.confirm === "" && after.own >= 2, `(s) after ${JSON.stringify(after)}`);
  for (const a of [graph, notify]) assert((await stateOf(a.id)) !== "open", `(s) not answered ${a.id}`);
  assert((await stateOf(permit.id)) === "open", "(s) the permission was answered by the press");
  assert((core.db.sqlite.query("SELECT count(*) AS n FROM task_grants WHERE by = 'owner'").get() as { n: number }).n === 0, "(s) a permission was recorded");
  for (const [name, width, height, mobile] of [["pc", 1280, 900, false], ["phone", 390, 844, true]] as const) {
    await size(width, height, mobile);
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
    assert((await block()).wide <= 0.5, `(s) ${name} layout after`);
    await top();
    await shot(`${name}-show-done`);
  }

  await evaluate(`(() => { const a = ${ownCard}.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, '緑にする'); a.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  assert((await stateOf(color.id)) === "open", "(s) answered before it was sent");
  await click(`${ownCard}.querySelector('.ask-text button')`, "(s) send own words");
  await until(async () => (await stateOf(color.id)) !== "open", "(s) own words recorded");

  // (g) a refusal is said under the box, and the words stay
  Object.assign(adapter, { permissionModes: [{ value: "auto", label: "auto", description: "auto" }] });
  await write("読み取り専用が無いとき");
  await until(() => evaluate(`document.querySelector('.conductor-box [role=alert]')?.textContent?.includes('読み取り専用')`), "(g) refusal");
  assert(await evaluate(`document.querySelector('.conductor-box textarea').value === '読み取り専用が無いとき'`), "(g) the words are kept");
  await shot("phone-refused");

  assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ count: b.head, rest: b.rest, rows: d.rows, consoleErrors: errors.length, ledgerOnOpen: before.ledger, ...reported }));
  }
} finally {
  ws?.close();
  browser?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rmSync(home, { recursive: true, force: true });
}
