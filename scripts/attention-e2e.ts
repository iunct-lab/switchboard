/**
 * Run after `bun run --cwd apps/web build`: bun scripts/attention-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * 要対応 in and out, in one go: a fake runner stops three tasks as 要対応 / 失敗 / 未判定; Home lists the
 * first two and the list's one 要対応 line counts them, and the 未判定 one is in Home's 最近; 確認済み on the Task screen moves the 失敗 one to 最近, taking it
 * back returns it, and setting the 未判定 one's outcome to 要対応 moves it to the top, and to 完了 moves it out to 最近. An open approval is under 要対応 only (the list shows no Running group for it); on Home 要対応 is first. Then (f): a Task whose turn ended on a decision stop is under 要対応 with the 停止 kind (never 完了), one whose turn ended on a dependency stop is in the folded 待ち and not counted, and Home's heading and the list's 要対応 line show the same count, the rows. SCREENSHOT=<file.png> saves Home with the three; SCREENSHOT_TASK=<file.png> the Task screen.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";
import type { RunnerAdapter, Task } from "@switchboard/protocol";

const home = mkdtempSync(join(tmpdir(), "sb-attention-e2e-"));
// prompt `ask` → waits on a permission; `err` → ends in error; `ok` → ends ok; `stop-decision` / `stop-depends` → ends ok
// reporting a stop (a `switchboard-stop` fence in the reply) on that reason, still waiting (a `depends` waits on `pr#939`, a condition the app watches and continues: with none it waits for the person)
const stopFence = (reason: string) => "止まりました。\n```switchboard-stop\n" + JSON.stringify({ id: "s1", op: "wait", target: "", reason, safety: "read-only", evidence: reason, state: "waiting", conditions: reason === "depends" ? [{ key: "pr#939", value: "open", met: false }] : [] }) + "\n```\n";
const adapter: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  start(opts, emit) {
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    queueMicrotask(() => {
      emit({ t: "session.start", runner: "claude", runnerSessionId: `s-${opts.prompt}`, cwd: opts.cwd });
      if (opts.prompt === "ask") return void emit({ t: "permission.ask", id: "p1", kind: "write", tool: "Write", input: { file_path: "src/a.ts" }, detail: "write src/a.ts" });
      emit({ t: "message.delta", role: "assistant", text: opts.prompt.startsWith("stop-") ? stopFence(opts.prompt.slice(5)) : `reply to ${opts.prompt}` });
      emit({ t: "session.end", status: opts.prompt === "err" ? "error" : "ok", summary: opts.prompt });
      exit(0);
    });
    return { send() {}, respondPermission() {}, async abort() { exit(null); }, async close() { exit(0); }, exited };
  },
};
const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true });
const base = `http://127.0.0.1:${core.server.port}`;
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until<T>(fn: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value as NonNullable<T>; await Bun.sleep(50); }
  throw new Error(`Timeout: ${label}`);
}
const tasks = async () => (await (await fetch(`${base}/api/tasks`)).json()) as Task[];
// ok last: the newest, so when it is set to 要対応 it goes above ask
for (const p of ["ask", "err", "ok"]) {
  await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: cfg.repoRoot, title: `task-${p}`, prompt: p, runner: "claude" }) });
  await until(async () => (await tasks()).find((t) => t.title === `task-${p}` && t.status !== "running" && t.status !== "idle"), `task-${p} stopped`);
  await Bun.sleep(5);
}
const outcomes = Object.fromEntries((await tasks()).map((t) => [t.title, `${t.status}/${t.outcome}`]));
assert(JSON.stringify(outcomes) === JSON.stringify({ "task-ok": "done/unknown", "task-err": "error/failed", "task-ask": "waiting/needs_action" }), `outcomes: ${JSON.stringify(outcomes)}`);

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
    if (m.method === "Log.entryAdded" && m.params.entry.source === "security") errors.push(m);
    if (m.method === "Runtime.exceptionThrown" || (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")) errors.push(m);
  };
  const call = (method: string, params: object = {}): Promise<any> => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws!.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression: string) => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const shot = async (file: string | undefined) => { if (file) await Bun.write(file, Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64")); };
  // The rows of a group: rail = the number on the list's one 要対応 line (the list has no Task rows for 要対応); Home = the card's rows
  // after its 要対応 heading up to the next one, and those after 終了 (the text calls them 最近: the heading reads 終了（最近 N 件）). Titles only: a question row's `.needs-title`, any other row's `.t`;
  // a folded list (`<details>`: the fix waits, the 待ち) is not a row of the group. `fallback` = Home still draws the Tasks' own rows because the questions are not read yet. `order` = the headings, top to bottom.
  const lists = `(() => {
    const after = (nodes, isStart, isEnd) => { const out = []; let on = false; for (const n of nodes) { if (isStart(n)) { on = true; continue; } if (on && isEnd(n)) break; if (on && n.tagName !== 'DETAILS') out.push((n.classList.contains('needs-row') ? n.querySelector('.needs-title') : n.querySelector('.t'))?.textContent ?? ''); } return out.filter(Boolean); };
    const rail = [...document.querySelectorAll('.rail-list > *')];
    const badge = document.querySelector('.rail-approvals .badge');
    const card = [...document.querySelectorAll('.card')].find((c) => [...c.querySelectorAll('h5')].some((h) => h.textContent.startsWith('要対応')));
    const kids = card ? [...card.children] : [];
    return {
      rail: badge ? Number(badge.textContent) : 0,
      home: after(kids, (n) => n.tagName === 'H5' && n.textContent.startsWith('要対応'), (n) => n.tagName === 'H5'),
      fallback: kids.some((n) => n.classList.contains('attn-group')),
      recent: after(kids, (n) => n.tagName === 'H5' && n.textContent.startsWith('終了'), (n) => n.tagName === 'H5'),
      onHome: !!card,
      order: { rail: rail.filter((n) => n.classList.contains('grp')).map((n) => n.textContent.split(' · ')[0]), home: kids.filter((n) => n.tagName === 'H5').map((n) => n.textContent.split(' · ')[0]) },
    };
  })()`;
  const state = async () => (await evaluate(lists)) as { rail: number; home: string[]; recent: string[]; onHome: boolean; fallback: boolean; order: { rail: string[]; home: string[] } };
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  const click = (js: string, label: string) => until(() => evaluate(`(() => { const el = ${js}; if (!el || el.disabled) return false; el.click(); return true; })()`), label);
  const openFromRail = (title: string) => click(`[...document.querySelectorAll('.rail-list button.it')].find((b) => b.querySelector('.t')?.textContent === ${JSON.stringify(title)})`, `open ${title}`);
  // Home's cards are behind its band, closed on each arrival
  const openBand = () => until(() => evaluate(`(() => { const b = document.querySelector('.home-band'); if (!b) return false; if (b.getAttribute('aria-expanded') !== 'true') b.click(); return true; })()`), "the cards open");
  const goHome = async () => {
    await click(`[...document.querySelectorAll('button, a')].find((b) => b.textContent.trim() === 'Home')`, "Home tab");
    await openBand();
  };

  await call("Runtime.enable");
  await call("Log.enable");
  await call("Page.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await call("Page.navigate", { url: `${base}/` });
  await openBand();

  // (a) the two a person can move under 要対応, as question rows newest first, on Home and in the rail; the 未判定 one in 最近
  const a = await until(async () => { const s = await state(); return !s.fallback && s.home.length === 2 && s.rail === 2 ? s : null; }, "two question rows under 要対応");
  assert(same(a.home, ["task-err", "task-ask"]) && same(a.recent, ["task-ok"]), `(a) ${JSON.stringify(a)}`);
  // the list counts 要対応 on its one line and has no 要対応 group; with nothing running it has no Running group
  assert(!a.order.rail.includes("要対応") && !a.order.rail.includes("Running") && same(a.order.home.slice(0, 2), ["要対応", "実行中"]), `(a) order ${JSON.stringify(a.order)}`);
  await shot(process.env.SCREENSHOT);

  // (b) open task-err, 確認済みにする → out of 要対応, into Home's 最近
  await openFromRail("task-err");
  await click(`[...document.querySelectorAll('.task-head button.review-toggle')].find((b) => b.textContent === '確認済みにする')`, "確認済みにする");
  await until(() => evaluate(`document.querySelector('.task-head button.review-toggle')?.textContent === '確認済みを取り消す'`), "button flips");
  await shot(process.env.SCREENSHOT_TASK);
  const bRail = await until(async () => { const s = await state(); return s.rail === 1 ? s : null; }, "rail drops task-err");
  await goHome();
  const b = await until(async () => { const s = await state(); return s.onHome && !s.fallback && s.home.length === 1 ? s : null; }, "Home drops task-err");
  assert(bRail.rail === 1 && same(b.home, ["task-ask"]) && b.recent.includes("task-err"), `(b) ${JSON.stringify({ ...b, rail: bRail.rail })}`);
  assert((await tasks()).find((t) => t.title === "task-err")!.reviewedAt !== null, "(b) reviewedAt stored");

  // (c) take it back → under 要対応 again, gone from 最近
  await openFromRail("task-err");
  await click(`[...document.querySelectorAll('.task-head button.review-toggle')].find((b) => b.textContent === '確認済みを取り消す')`, "確認済みを取り消す");
  await until(async () => (await state()).rail === 2, "rail has task-err again");
  await goHome();
  const c = await until(async () => { const s = await state(); return s.onHome && !s.fallback && s.home.length === 2 ? s : null; }, "Home has task-err again");
  assert(same(c.home, ["task-err", "task-ask"]) && !c.recent.includes("task-err"), `(c) ${JSON.stringify(c)}`);

  // (d) set task-ok's outcome to 要対応 → first under 要対応 (newest of the 要対応 ones)
  await openFromRail("task-ok");
  await until(() => evaluate(`(() => { const s = document.querySelector('.task-head select.outcome'); if (!s || s.disabled) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'needs_action'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`), "outcome select");
  const dRail = await until(async () => { const s = await state(); return s.rail === 3 ? s : null; }, "rail counts task-ok");
  await goHome();
  const d = await until(async () => { const s = await state(); return s.onHome && !s.fallback && s.home[0] === "task-ok" ? s : null; }, "task-ok first on Home");
  assert(same(d.home, ["task-ok", "task-err", "task-ask"]) && dRail.rail === d.home.length, `(d) ${JSON.stringify({ ...d, rail: dRail.rail })}`);
  assert((await tasks()).find((t) => t.title === "task-ok")!.outcome === "needs_action", "(d) outcome stored");

  // (e) set task-ok's outcome to 完了 → out of 要対応 (still not 確認済み), into Home's 最近
  await openFromRail("task-ok");
  await until(() => evaluate(`(() => { const s = document.querySelector('.task-head select.outcome'); if (!s || s.disabled) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'finished'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`), "outcome select");
  const eRail = await until(async () => { const s = await state(); return s.rail === 2 ? s : null; }, "rail drops task-ok (完了)");
  await goHome();
  const e = await until(async () => { const s = await state(); return s.onHome && !s.fallback && s.home.length === 2 ? s : null; }, "Home drops task-ok (完了)");
  assert(same(e.home, ["task-err", "task-ask"]) && eRail.rail === e.home.length && e.recent.includes("task-ok"), `(e) ${JSON.stringify({ ...e, rail: eRail.rail })}`);
  const ok = (await tasks()).find((t) => t.title === "task-ok")!;
  assert(ok.outcome === "finished" && ok.reviewedAt === null, `(e) stored ${ok.outcome} ${ok.reviewedAt}`);

  // (f) the outcome alone splits (the stop records write it): a turn ended on a decision stop → 要対応 first, with the 停止 kind (never 完了); one ended on a depends stop → the folded 待ち, not in the count; Home's heading and the list's line count the rows
  for (const p of ["stop-decision", "stop-depends"]) {
    await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: cfg.repoRoot, title: `task-${p}`, prompt: p, runner: "claude" }) });
    const t = await until(async () => (await tasks()).find((x) => x.title === `task-${p}` && x.status !== "running" && x.status !== "idle"), `task-${p} stopped`);
    await until(async () => ((await (await fetch(`${base}/api/tasks/stops`)).json()) as Record<string, unknown>)[t.id], `task-${p} stop recorded`);
  }
  const outcomeOf = async (title: string) => (await tasks()).find((x) => x.title === title)?.outcome;
  await until(async () => (await outcomeOf("task-stop-decision")) === "needs_action" && (await outcomeOf("task-stop-depends")) === "waits", "stop records wrote needs_action / waits");
  await goHome();
  const foldedJs = `[...document.querySelectorAll('.waiting-folded .t')].map((n) => n.textContent)`;
  const headsJs = `(() => { const n = (s) => Number(s.match(/·\\s*(\\d+)/)?.[1]); const rail = document.querySelector('.rail-approvals .badge'); const home = [...document.querySelectorAll('h5')].find((h) => h.textContent.startsWith('要対応')); const card = home?.closest('.card'); return { rail: rail ? Number(rail.textContent) : null, home: home ? n(home.textContent) : null, labels: card ? [...card.children].filter((n) => n.classList.contains('needs-row')).map((n) => n.querySelector('.needs-foot .ask-kind')?.textContent ?? '') : [] }; })()`;
  const f = await until(async () => { const s = await state(); return s.onHome && !s.fallback && s.home.includes("task-stop-decision") && s.rail === 3 ? s : null; }, "task-stop-decision under 要対応 and in the list's count");
  const folded = (await until(async () => { const l = (await evaluate(foldedJs)) as string[]; return l.includes("task-stop-depends") && l; }, "task-stop-depends in the folded 待ち")) as string[];
  const homeRows = f.home;
  const heads = (await evaluate(headsJs)) as { rail: number | null; home: number | null; labels: string[] };
  assert(same(homeRows, ["task-stop-decision", "task-err", "task-ask"]) && !folded.includes("task-stop-decision"), `(f) ${JSON.stringify({ rail: f.rail, home: f.home, folded })}`);
  assert(heads.home === homeRows.length && heads.rail === f.rail && heads.home === heads.rail, `(f) headings ${JSON.stringify({ heads, rows: homeRows.length, rail: f.rail })}`);
  assert(heads.labels.length === homeRows.length && !heads.labels.includes("完了") && heads.labels[0] === "停止", `(f) labels ${JSON.stringify(heads.labels)}`);
  await shot(process.env.SCREENSHOT_STOPS);

  assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ outcomes, a, b: { rail: bRail.rail, home: b.home, recent: b.recent }, c: { home: c.home, recent: c.recent }, d: { rail: dRail.rail, home: d.home }, e: { rail: eRail.rail, home: e.home, recent: e.recent }, f: { home: homeRows, folded, heads }, consoleErrors: errors.length }));
} finally {
  ws?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rmSync(home, { recursive: true, force: true });
}
