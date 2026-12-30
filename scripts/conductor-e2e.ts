/**
 * Run after `bun run --cwd apps/web build`: bun scripts/conductor-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * The conductor's conversation at the top of Home, with a fake runner and an empty database: opening `/` makes no Task
 * and no turn; twelve questions wait (a tool approval and eleven stops) and the first ten are answered in place; a button
 * answers; a message makes the conductor's Task, its reply is shown without the fences, and what the app carried out
 * leads to its Task; the conductor is in neither `GET /api/tasks` nor the list; earlier messages are read on demand; a
 * refusal is said under the box; the cards are not drawn until the band is pressed; the input switches to the form that
 * starts a Task directly, with the same words; and at 390px nothing runs off the side, the band is one line and the box
 * stands above the lower bands. Ten PBIs that ended are one closed line, opened to all ten in the order they ended.
 * A request about a PBI, a request of no stage and a stage of the PBI each say which they are on the result line and at
 * the head of their 状況 tab, with the PBI's content for the first and the last; a refused stage links the Task at work.
 * SHOTS=<dir> saves the screens. `--db <copy>` (`scripts/db-copy.ts`) runs the scene of the ended PBIs alone, on the last ten
 * of that database: it is copied again and read by a daemon that decides and sends nothing.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../packages/core/src/config.ts";
import { closedBacklogOf } from "../packages/core/src/backlog-closed.ts";
import { startServer } from "../packages/core/src/server.ts";
import { backlogReads } from "../packages/core/src/server/backlog-read.ts";
import { reportDone } from "../packages/core/src/server/conductor-report.ts";
import { copyDbForScreens } from "./db-copy.ts";
import { Settings, type AgentEvent, type AskList, type RunnerAdapter, type Task, type Workspace } from "@switchboard/protocol";

const home = mkdtempSync(join(tmpdir(), "sb-conductor-e2e-"));
const shots = process.env.SHOTS;
const { values: args } = parseArgs({ options: { db: { type: "string" } } });
if (args.db && !existsSync(args.db)) throw new Error(`no such copy: ${args.db}`);
let workspaceId = "";
let aboutPbi = 0;
let starts = 0;
let turns = 0;
const conductorReply = (message: string): AgentEvent[] => {
  const say = (text: string): AgentEvent => ({ t: "message.delta", role: "assistant", text, messageId: `m${turns}` });
  // many small pieces: the page of the latest 200 events does not reach the message before them
  if (message.includes("長い返答")) return Array.from({ length: 230 }, (_, i) => say(i === 0 ? "長い返答です。\n" : "。"));
  const op = (body: object) => "```switchboard-conduct\n" + JSON.stringify(body) + "\n```\n";
  if (message.includes("見直して")) return [say(`見直しを頼みます。\n${op({ op: "start", workspaceId, issue: aboutPbi, text: "全体像の文書を見直す" })}`)];
  if (message.includes("調べて")) return [say(`調べます。\n${op({ op: "start", workspaceId, text: "費用が二重に数えられていないか調べる" })}`)];
  if (message.includes("進めて")) return [say(`進めます。\n${op({ op: "stage", workspaceId, issue: aboutPbi, do: "advance", text: "PBI を進める" })}`)];
  return [say(`受け取りました。workspace demo で Task を始めます。\n${op({ op: "start", workspaceId, text: "体重のグラフに目標の線を引く" })}${op({ op: "send", taskId: "tk_none", text: "x" })}`)];
};
const adapter: RunnerAdapter = {
  id: "claude",
  permissionModes: ["auto", "plan"].map((value) => ({ value, label: value, description: value })),
  defaultPermissionMode: "auto",
  detect: async () => ({ available: true }),
  start(opts, emit) {
    starts++;
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    queueMicrotask(() => {
      const id = ++turns;
      emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `s-${id}`, cwd: opts.cwd });
      emit({ t: "message.delta", role: "user", text: opts.prompt });
      emit({ t: "quota", runner: "claude", windows: { five_hour: { utilization: 0.87, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
      // a stage Task told to stay at work: its turn does not end
      if (opts.cwd !== join(home, "conductor") && opts.prompt.includes("そのまま実行中にして")) return;
      if (opts.prompt === "ask") return void emit({ t: "permission.ask", id: "p1", kind: "write", tool: "Write", input: { file_path: "src/a.ts" }, detail: "write src/a.ts" });
      for (const ev of opts.cwd === join(home, "conductor") ? conductorReply(opts.prompt.split("利用者の今回のメッセージ:").at(-1)!) : [{ t: "message.delta", role: "assistant", text: "ok" } as AgentEvent]) emit(ev);
      emit({ t: "session.end", status: "ok", summary: "ok" });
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
type Since = Record<string, { since: number; ended: unknown[] }>;
/** Ten PBIs of the demo workspace made and closed, a Task each: the daemon's own look reports them. */
async function endTen(): Promise<void> {
  await until(() => Object.keys(core.db.getSetting<Since>(SINCE, {})).some((k) => k.endsWith(`/${workspaceId}`)), "the first look at the workspace");
  for (let i = 1; i <= REPORTED; i++) {
    const make = (title: string, body: string, type: string, parent?: number) => post<{ number: number }>("/api/backlog", { workspaceId, title, body, labels: [`type:${type}`], ...(parent ? { parent } : {}) });
    const look = i % 3 === 0 ? `\n- [ ] 2. 3 日使って足りる（利用者確認: 昇格の後 3 日）` : "";
    const pbi = (await make(`PBI: 終わった話 ${i} <b>太字</b> ${"abcdefgh".repeat(12)}`, `## 到達点 / 受け入れ条件\n\n- [x] 1. 一覧に出る（検証: API テスト）${look}\n\n## 結果\n\n- 残したもの: なし\n`, "pbi")).number;
    const task = (await make(`Task: 作る ${i}`, "x", "task", pbi)).number;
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
    rows: [...(c?.querySelectorAll('.conductor-log > :not(button)') ?? [])].map((n) => n.className), rest: c?.querySelector('.conductor-rest')?.textContent ?? '',
    log: c?.querySelector('.conductor-log')?.textContent ?? '', older: !!c?.querySelector('.conductor-log .older') }; })()`);

  const cards = () => evaluate<string[]>(`[...document.querySelectorAll('.main.home .grid2 h5')].map((n) => n.textContent)`);
  const bandText = () => evaluate<string>(`document.querySelector('.home-band').textContent`);
  const pressBand = () => click(`document.querySelector('.home-band')`, "the band");
  const mode = (n: 1 | 2) => click(`document.querySelector('.conductor-mode button:nth-child(${n})')`, `mode ${n}`);
  const type = (selector: string, text: string) => until(() => evaluate(`(() => { const a = document.querySelector(${JSON.stringify(selector)}); if (!a) return false;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, ${JSON.stringify(text)}); a.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`), `type ${selector}`);
  const value = (selector: string) => evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).value`);

  await call("Runtime.enable");
  await call("Page.enable");
  // the banner about a temporary data directory is this run's own, not what a person sees
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `addEventListener('DOMContentLoaded', () => document.head.insertAdjacentHTML('beforeend', '<style>.banner { display: none !important }</style>'))` });
  const size = (width: number, height: number, mobile: boolean) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await size(1280, 900, false);

  // (h) ten PBIs that ended: one closed line; opened, all of them in the order they ended, four parts each, and no turn
  const ended = async () => {
    const before = { ledger: ledger(), starts };
    await (args.db ? endTenOfCopy() : endTen());
    const own = await until(async () => (await get<{ taskId: string | null }>("/api/conductor")).taskId, "(h) the conductor");
    const made = await until(() => { const r = core.db.conductReports(own); return r.length >= REPORTED ? r.sort((x, y) => x.endedAt - y.endedAt) : null; }, "(h) ten reports");
    assert(made.length === REPORTED, `(h) ${made.length} reports`);
    const stopped = (await get<AskList>("/api/asks")).asks.filter((a) => a.needs === "person" && a.state === "open" && a.kind !== "approval");
    assert(stopped.length > 0, "(h) nothing stopped waits for the person");
    const read = () => evaluate<{ groups: number; line: string; open: boolean; height: number; wide: number; small: number; bold: number; all: Array<{ head: string; title: string; parts: number; links: number }> }>(`(() => {
      const groups = [...document.querySelectorAll('.conductor-log .conduct-reports')]; const g = groups.at(-1); const main = document.querySelector('.main.home');
      if (!main) return { all: [] };
      return { groups: groups.length, line: g?.querySelector('summary')?.textContent ?? '', open: !!g?.open, height: g?.getBoundingClientRect().height ?? 0, bold: g?.querySelectorAll('b b').length ?? 0,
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
      assert(open.all.every((a, i) => a.parts === 4 && a.links > 0 && a.head.includes(`#${made[i]!.pbi.number}`)) && open.bold === 0, `(h) ${name} parts ${JSON.stringify(open)}`);
      assert(open.wide <= 0.5 && (!mobile || open.small === 0), `(h) ${name} layout ${JSON.stringify({ ...open, all: 0 })}`);
      await inView();
      await shot(`${name}-reports-open`);
    }
    assert(ledger() === before.ledger && starts === before.starts, "(h) the reports took a turn");
    return { reports: made.length, looks: made.filter((m) => m.look.length).length };
  };
  if (args.db) {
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
  await click(`[...document.querySelectorAll('.conductor [data-needs="${approval.id}"] button, .conductor [data-ask="${approval.id}"] button')].find((x) => x.textContent.startsWith('承認して続行'))`, "(c) 承認");
  await until(async () => (await get<AskList>("/api/asks")).asks.every((a) => a.id !== approval.id || a.state === "answered" || a.state === "resolved"), "(c) answered");
  await until(async () => (await conversation()).head === "あなたを待っている問い 11 件", "(c) count moves");

  // (d) a message: the reply without its fences, what the app carried out, a refusal, and the link to the Task
  await write("体重のグラフに目標の線を引けるようにしたい");
  const d = await until(async () => { const s = await conversation(); return s.log.includes("Task を始めました") && s.log.includes("実行していません") ? s : null; }, "(d) reply and results");
  assert(!d.log.includes("switchboard-conduct") && !d.log.includes('"op"') && d.log.includes("受け取りました") && !d.log.includes("【指揮】"), `(d) ${d.log}`);
  assert(JSON.stringify(d.rows) === JSON.stringify(["msg user", "msg assistant", "card conduct-result ok", "card conduct-result ng"]), `(d) rows ${JSON.stringify(d.rows)}`);
  const conductor = (await get<{ taskId: string }>("/api/conductor")).taskId;
  assert((await tasks()).every((t) => t.id !== conductor && t.origin !== "conductor"), "(d) the conductor is in the Task list");
  assert(!(await evaluate(`[...document.querySelectorAll('.rail-list .it .t')].some((n) => n.textContent === '指揮')`)), "(d) the conductor is in the rail");
  assert(await evaluate(`document.querySelector('.conductor-box textarea').value === ''`), "(d) the box is cleared");
  await evaluate(`document.querySelector('.conductor .conduct-result.ok').scrollIntoView({ block: 'center' })`);
  await shot("pc-conversation");
  await click(`[...document.querySelectorAll('.conductor .conduct-result button')].find((x) => x.textContent === 'Task を開く')`, "(d) Task を開く");
  await until(() => evaluate(`location.pathname.startsWith('/task/') && document.querySelector('.main.task .transcript')?.textContent?.includes('指揮が利用者の発言から起こした依頼')`), "(d) the Task it started");
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent === 'Home')`, "Home");

  // (e) earlier messages: the latest page does not reach the first, the button brings it
  await write("長い返答をください");
  await until(async () => (await conversation()).log.includes("長い返答です"), "(e) long reply");
  await call("Page.navigate", { url: `${base}/` });
  const e = await until(async () => { const s = await conversation(); return s.log.includes("長い返答です") && s.older ? s : null; }, "(e) latest page only");
  assert(!e.log.includes("体重のグラフ"), "(e) the first message is already drawn");
  await click(`document.querySelector('.conductor-log .older')`, "(e) older");
  await until(async () => { const s = await conversation(); return s.log.includes("体重のグラフに目標の線") && !s.older; }, "(e) earlier messages");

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
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent === 'Home')`, "Home");
  await until(() => evaluate(`document.querySelector('.conductor-mode button:nth-child(1)')?.getAttribute('aria-pressed') === 'true' && !document.querySelector('.compose')`), "(e2) starts on the conductor");

  // (f) a phone: nothing off the side, the box and the buttons usable, the lower bands there and not under the box
  await size(390, 844, true);
  await call("Page.navigate", { url: `${base}/` });
  await until(async () => (await conversation()).asks === 10, "(f) phone");
  const layout = () => evaluate<{ wide: number; box: { top: number; bottom: number }; bar: number; hit: boolean[]; small: number }>(`(() => {
    const main = document.querySelector('.main.home'); const r = (s) => document.querySelector(s).getBoundingClientRect();
    const hit = (s) => { const el = document.querySelector(s); const b = el.getBoundingClientRect(); const at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return el === at || el.contains(at); };
    const box = r('.conductor-box');
    return { wide: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth), box: { top: box.top, bottom: box.bottom }, bar: Math.min(r('.scope-band.bottom').top, r('.rail').top),
      hit: ['.rail-approvals', '.rail-tasks', '.conductor-box textarea'].map(hit), small: [...document.querySelectorAll('.conductor button')].filter((b) => b.getBoundingClientRect().height < 44).length };
  })()`);
  const usable = async (label: string) => {
    const l = await layout();
    assert(l.wide <= 0 && l.box.bottom <= l.bar + 0.5 && l.box.top > 0 && l.hit.every(Boolean) && l.small === 0, `(f) ${label} ${JSON.stringify(l)}`);
    return l;
  };
  await usable("top");
  // the band is one line, the whole of it
  const oneLine = () => evaluate<{ height: number; over: number; tops: number }>(`(() => { const b = document.querySelector('.home-band'); const spans = [...b.children].map((n) => n.getBoundingClientRect());
    return { height: b.getBoundingClientRect().height, over: Math.max(...spans.map((r) => r.right)) - b.getBoundingClientRect().right, tops: new Set(spans.map((r) => Math.round(r.top))).size }; })()`);
  const band = await oneLine();
  assert(band.height <= 46 && band.over <= 0.5 && band.tops === 1, `(f) band ${JSON.stringify(band)}`);
  await shot("phone-top");
  // the longest it gets: a long window name and a stalled queue; the window's name gives way, the rest stays whole
  await evaluate(`(() => { const b = document.querySelector('.home-band'); b.querySelector('.home-band-window').textContent = 'claude·a1b2 7 日（超過分を含む）';
    b.querySelector('.home-band-fold').insertAdjacentHTML('beforebegin', '<span class="warn">キューの詰まり</span>'); b.classList.add('alert'); })()`);
  const longest = await oneLine();
  assert(longest.height <= 46 && longest.over <= 0.5 && longest.tops === 1, `(f) the longest band ${JSON.stringify(longest)}`);
  await shot("phone-longest");
  await call("Page.navigate", { url: `${base}/` });
  await until(async () => (await conversation()).asks === 10, "(f) phone again");
  await pressBand();
  await until(async () => (await cards()).length > 0, "(f) the cards open");
  assert(await evaluate(`(() => { const main = document.querySelector('.main.home'); return Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth) <= 0; })()`), "(f) the open cards run off the side");
  await shot("phone-cards");
  await pressBand();
  await until(async () => (await cards()).length === 0, "(f) the cards close");
  await evaluate(`document.querySelector('.conductor [data-ask] textarea').scrollIntoView({ block: 'center' })`);
  await usable("a question");
  await click(`[...document.querySelectorAll('.conductor > .row button')][0]`, "(f) 会話の最新へ");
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
  // a reply in words from the question's own box
  const first = await evaluate<string>(`(() => { const row = document.querySelector('.conductor-asks .needs-row'); const a = row.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(a, '前者で'); a.dispatchEvent(new Event('input', { bubbles: true })); return row.getAttribute('data-ask'); })()`);
  await click(`[...document.querySelectorAll('.conductor-asks .needs-row button')].find((x) => x.textContent === '返信して続ける' || x.textContent === '回答する')`, "(f) reply");
  await until(async () => (await mine()).every((a) => a.id !== first), "(f) the reply answered");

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
  await click(`[...document.querySelectorAll('.chrome .tabs button')].find((x) => x.textContent === 'Home')`, "Home");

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
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rmSync(home, { recursive: true, force: true });
}
