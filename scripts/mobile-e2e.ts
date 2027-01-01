/**
 * Run after `bun run --cwd apps/web build`: bun scripts/mobile-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * The phone layout: at 390 × 844 (iPhone 14), 844 × 390 (its landscape) and a PC window narrowed to 390px, the task list
 * opens from the bottom bar, a task opens from it, and the list opens again to go to another task. On a phone the task screen
 * does not scroll sideways with long lines in it, a reply and an approval reach the runner, and 詳細 opens the task's Brief.
 * Home's new-task form fits a phone and 今すぐ始める starts a task from it. With the keyboard up, Home's conductor box keeps
 * 送る in view and 120px or more of the conversation above it. Knowledge (a folded card in Settings) stacks its list, the note and its
 * details, and a note picked from the list can be read. Ledger, Backlog and Schedules (its form open too) do not
 * scroll sideways, and a schedule is added from a phone. Settings does not either, its toggles' labels wrapping inside
 * the screen, with the LLM suggestions' "not detected" note shown too; its folded cards' titles are 44px or taller. At 1280 and 390 the top bar's Rescue opens the rescue page
 * the daemon names (a fake sb-rescue standing in for the host's /rescue/); when its answer comes late the tabs keep their
 * places and a tap before it lands on the tab, not on Rescue.
 * SCREENSHOT_DIR=<dir> saves Home, a task and Settings at 1280 × 800 first (compare them before and after a layout change).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";
import type { RunnerAdapter } from "@switchboard/protocol";

const home = mkdtempSync(join(tmpdir(), "sb-mobile-e2e-"));
const sent: string[] = [];
const started: string[] = [];
const answered: string[] = [];
/** One unbroken line, as a URL or a path in a runner's output is: it must wrap or scroll inside its box, not the page. */
const LONG = `https://example.com/${"a-very-long-path-segment/".repeat(12)}index.html`;
const adapter: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  // a read-only mode: without one the conductor takes no message
  permissionModes: ["auto", "plan"].map((value) => ({ value, label: value, description: value })), defaultPermissionMode: "auto",
  start(opts, emit) {
    started.push(opts.prompt);
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    // "mobile-long" stays open with a question: every reply is recorded and asks again.
    let asks = 0;
    const ask = () => emit({ t: "permission.ask", id: `p${++asks}`, kind: "write", tool: "Write", input: { file_path: LONG }, detail: `write ${LONG}` });
    queueMicrotask(() => {
      emit({ t: "session.start", runner: "claude", runnerSessionId: `s-${opts.prompt}`, cwd: opts.cwd });
      emit({ t: "message.delta", role: "assistant", text: `reply to ${opts.prompt}${opts.prompt === "mobile-long" ? ` ${LONG}` : ""}` });
      if (opts.prompt === "mobile-long") {
        emit({ t: "tool.call", id: "t1", name: "Read", input: { file_path: LONG }, summary: LONG });
        emit({ t: "tool.result", id: "t1", ok: true, summary: LONG });
        ask();
        return;
      }
      // A model id with nothing to break at, as Ledger shows it in its task rows.
      emit({ t: "usage", source: "reported", model: `claude-sonnet-5@${"0123456789abcdef".repeat(4)}`, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 });
      emit({ t: "session.end", status: "ok" });
      exit(0);
    });
    return {
      send(text) { sent.push(text); ask(); },
      respondPermission(id, decision) { answered.push(`${id}:${decision}`); emit({ t: "permission.resolved", id, decision, by: "user" }); },
      async abort() { exit(null); }, async close() { exit(0); }, exited,
    };
  },
};
// A note with a long unbroken line, for Knowledge.
mkdirSync(join(home, "knowledge", "notes"), { recursive: true });
writeFileSync(join(home, "knowledge", "notes", "2026-09-27-mobile.md"), `---\ntitle: mobile note\ntags: [mobile]\n---\n# Mobile note\n\nRead on a phone.\n\n${LONG}\n`);
// A fake sb-rescue: its status makes the daemon "managed", and its /rescue/ stands in for the host's rescue page.
let holdStatus: Promise<void> | null = null;
const rescue = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  const path = new URL(req.url).pathname;
  if (path === "/api/status" && holdStatus) await holdStatus;
  if (path === "/api/status") return Response.json({ current: "c".repeat(40), previous: null, state: "running", busy: null, lastError: null, history: [] });
  if (path === "/rescue/") return new Response("<!doctype html><title>救援画面</title><h1>救援画面</h1><button>作り直す</button>", { headers: { "content-type": "text/html; charset=utf-8" } });
  return new Response("no", { status: 404 });
} });
const rescueOrigin = `http://127.0.0.1:${rescue.port}`;
const rescuePage = `${rescueOrigin}/rescue/`;
const cfg = loadConfig({ SWITCHBOARD_RESCUE_URL: rescueOrigin, SWITCHBOARD_WEB_URL: rescueOrigin, SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, titleSuggester: async (input) => ({ title: `named: ${input.prompt}`, runner: "claude", model: "fake" }) });
const base = `http://127.0.0.1:${core.server.port}`;
// LLM suggestions on with a runner that has no adapter, so Settings shows its "not detected" note in the toggle's label.
// Written to the store: PATCH /api/settings refuses a runner that is not installed.
const saved = await (await fetch(`${base}/api/settings`)).json();
core.db.setSetting("settings", { ...saved, routing: { ...saved.routing, llm: { ...saved.routing.llm, enabled: true } }, choices: { ...saved.choices, routing: { runner: "codex", model: "", effort: "" } } });
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until<T>(fn: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value as NonNullable<T>; await Bun.sleep(50); }
  throw new Error(`Timeout: ${label}`);
}
// A title as long as people write them: Home's lists must cut it, not widen their card.
const LONG_TITLE = "スマホアクセス版の画面が欲しい。PCからの表示は今のままでよいが、スマホからアクセスすると見づらいので最適化してほしい";
for (const title of ["mobile-a", "mobile-b", "mobile-long", LONG_TITLE]) {
  await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: cfg.repoRoot, title, prompt: title, runner: "claude" }) });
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
  const failing = new Set<string>();
  const errors: unknown[] = [];
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data));
    if (m.method === "Fetch.requestPaused") { // only while scheduleFormHoldsStill has Fetch on: the answer comes a second late, or fails
      const path = new URL(m.params.request.url).pathname;
      setTimeout(() => void (failing.has(path) ? call("Fetch.failRequest", { requestId: m.params.requestId, errorReason: "Failed" }) : call("Fetch.continueRequest", { requestId: m.params.requestId })).catch(() => undefined), 1000);
      return;
    }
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
  const visible = (selector: string) => evaluate(`!!document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`) as Promise<boolean>;
  const heading = () => evaluate(`document.querySelector('.main.task h2')?.textContent ?? null`) as Promise<string | null>;
  /** A tap on a phone, a click on a PC — at the element's centre, so something drawn over it gets the event instead. */
  const tap = async (expression: string, touch: boolean) => {
    // scrollIntoView centres the element in the scroller, which on a short screen can be behind the task's sticky head: scroll on until its centre is below it.
    const measure = () => evaluate(`(() => { const e = ${expression}; e.scrollIntoView({ block: "center" }); const head = document.querySelector('.task-head'); if (head && getComputedStyle(head).position === 'sticky' && !head.contains(e)) { const r0 = e.getBoundingClientRect(); const gap = head.getBoundingClientRect().bottom + 24 - (r0.y + r0.height / 2); if (gap > 0) e.closest('.main')?.scrollBy(0, -gap); } const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as Promise<{ x: number; y: number }>;
    // Data that lands after a screen opens (the nightly rows above Schedules' form) moves what is under the finger: tap once two measures agree.
    let point = await measure();
    let still = false;
    for (let i = 0; i < 40 && !still; i++) {
      await Bun.sleep(50);
      const again = await measure();
      still = Math.abs(again.x - point.x) < 1 && Math.abs(again.y - point.y) < 1;
      point = again;
    }
    if (!still) throw new Error(`tap: still moving after 40 measures: ${expression}`);
    if (touch) {
      await call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
      await call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    }
  };
  const railTask = (title: string) => `[...document.querySelectorAll('.rail-list button.it')].find(b => b.querySelector('.t')?.textContent === ${JSON.stringify(title)})`;
  const size = async (width: number, height: number, mobile: boolean) => {
    await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
    await call("Emulation.setTouchEmulationEnabled", { enabled: mobile });
    await call("Page.navigate", { url: base });
    await until(() => evaluate(`document.querySelectorAll('.rail-list button.it').length >= 2`), `task list at ${width}x${height}`);
  };
  await call("Runtime.enable");
  await call("Log.enable");
  await call("Page.enable");

  // The PC layout first: 1280 × 800 keeps the rail's list, no 一覧 button.
  await size(1280, 800, false);
  const shots = process.env.SCREENSHOT_DIR;
  /** Settings' cards are folded: opened all, so what is measured inside them is drawn. */
  const openAllSettingsCards = `document.querySelectorAll('.settings details.card').forEach((d) => { d.open = true; })`;
  const shoot = async (name: string) => {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await Bun.write(join(shots, name), Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64"));
  };
  await shoot("home-1280.png");
  await tap(railTask("mobile-a"), false);
  await until(async () => (await heading()) === "mobile-a" && (await evaluate(`document.querySelector('.transcript')?.textContent.includes('reply to mobile-a')`)), "task at 1280");
  await shoot("task-1280.png");
  const pc = { list: await visible(".rail-list"), button: await visible(".rail-tasks"), side: await visible(".side"), brief: await visible(".brief-toggle") };
  assert(pc.list && !pc.button && pc.side && !pc.brief, `1280: ${JSON.stringify(pc)}`);
  if (shots) {
    await tap(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent === 'Settings')`, false);
    await until(() => evaluate(`!!document.querySelector('.main.settings .warn')`), "Settings at 1280");
    await evaluate(openAllSettingsCards);
    await shoot("settings-1280x800.png");
    // The toggles' row heights, to compare before and after a change to their wrapping.
    console.log(JSON.stringify({ settingsToggleHeights1280: await evaluate(`[...document.querySelectorAll('.settings label.toggle')].map(e => e.getBoundingClientRect().height)`) }));
  }

  const results: Record<string, unknown> = { pc };
  // The rescue page: Rescue in the top bar, on Home, inside the screen on a phone too; it opens the page the daemon names.
  for (const [width, height, mobile] of [[1280, 800, false], [390, 844, true]] as const) {
    const label = `rescue ${width}x${height}`;
    await size(width, height, mobile);
    const link = await until(() => evaluate(`(() => { const a = document.querySelector('header.chrome a.rescue-link'); if (!a || !document.querySelector('.main.home')) return null; const r = a.getBoundingClientRect(); return { href: a.href, text: a.textContent, inView: a.checkVisibility() && r.left >= 0 && r.right <= ${width} && r.top >= 0 && r.bottom <= ${height} }; })()`), `${label}: the link on Home`);
    assert(link.href === rescuePage && link.text === "Rescue" && link.inView, `${label}: ${JSON.stringify(link)}`);
    await tap(`document.querySelector('header.chrome a.rescue-link')`, mobile);
    await until(() => evaluate(`location.href === ${JSON.stringify(rescuePage)} && !!document.querySelector('h1')?.textContent.includes('救援画面') && !!document.querySelector('button')?.textContent.includes('作り直す')`).catch((e: Error) => { if (e.message.includes("Inspected target navigated or closed")) return false; throw e; }), `${label}: the rescue page opens`);
    results[label] = { ...link, opened: rescuePage };
  }
  {
    // the link's answer is held, so the tabs are measured and tapped before it comes, then again after.
    const label = "rescue link arrives late 390x844";
    let release!: () => void;
    holdStatus = new Promise<void>((resolve) => { release = resolve; });
    const rects = () => evaluate(`(() => { document.querySelector('header.chrome nav')?.scrollTo(0, 0); const n = document.querySelector('header.chrome nav').getBoundingClientRect(); return JSON.stringify([['nav', n.x, n.width], ...[...document.querySelectorAll('header.chrome nav button')].map((b) => { const r = b.getBoundingClientRect(); return [b.textContent, r.x, r.width]; })]); })()`) as Promise<string>;
    try {
      await size(390, 844, true);
      const before = await rects();
      assert(JSON.parse(before).length >= 6, `${label}: tabs ${before}`);
      assert(!(await evaluate(`!!document.querySelector('a.rescue-link')`)), `${label}: the link came before its answer`);
      // A tap before the answer lands on the tab, and the row has the width it will have after.
      await tap(`[...document.querySelectorAll('header.chrome nav button')].find((b) => b.textContent === 'Ledger')`, true);
      await until(() => evaluate(`!!document.querySelector('.main.ledger') && location.pathname === '/ledger'`), `${label}: Ledger opens, not /rescue/`);
      release();
      await until(() => evaluate(`!!document.querySelector('a.rescue-link')`), `${label}: the link arrives`);
      await tap(`[...document.querySelectorAll('header.chrome nav button')].find((b) => b.textContent === 'Home')`, true);
      await until(() => evaluate(`!!document.querySelector('.main.home')`), `${label}: back on Home`);
      const after = await rects();
      assert(after === before, `${label}: tabs moved ${before} → ${after}`);
      results[label] = { tabs: "same before and after", ledger: "opened" };
    } finally { release(); holdStatus = null; }
  }
  for (const [width, height, mobile] of [[390, 844, true], [844, 390, true], [390, 844, false]] as const) {
    const label = `${width}x${height}${mobile ? "" : " (PC window)"}`;
    await size(width, height, mobile);
    const closed = { list: await visible(".rail-list"), button: await visible(".rail-tasks") };
    assert(!closed.list && closed.button, `${label} closed: ${JSON.stringify(closed)}`);
    await tap(`document.querySelector('.rail-tasks')`, mobile);
    await until(() => visible(".rail-list"), `${label}: the list opens`);
    await tap(railTask("mobile-a"), mobile);
    await until(async () => (await heading()) === "mobile-a" && !(await visible(".rail-list")), `${label}: mobile-a opens and the list closes`);
    await tap(`document.querySelector('.rail-tasks')`, mobile);
    await until(() => visible(".rail-list"), `${label}: the list opens again`);
    const short = await evaluate(`[...document.querySelectorAll('.rail-list button.it, .rail-tasks, .rail-approvals')].filter(b => b.getBoundingClientRect().height < 44).length`);
    assert(short === 0, `${label}: ${short} target(s) shorter than 44px`);
    await tap(railTask("mobile-b"), mobile);
    await until(async () => (await heading()) === "mobile-b" && !(await visible(".rail-list")), `${label}: mobile-b opens`);
    results[label] = "list → mobile-a → list → mobile-b";
  }

  // The task screen on a phone: long lines stay inside their boxes; a reply and an approval reach the runner.
  for (const [width, height] of [[390, 844], [844, 390]] as const) {
    const label = `task ${width}x${height}`;
    await size(width, height, true);
    await tap(`document.querySelector('.rail-tasks')`, true);
    await until(() => visible(".rail-list"), `${label}: the list opens`);
    await tap(railTask("mobile-long"), true);
    await until(async () => (await heading()) === "mobile-long", `${label}: mobile-long opens`);
    // a Task waiting for an approval opens on 「いま」; the conversation's approval card is on 会話
    await evaluate(`[...document.querySelectorAll('.task-head .subtabs button')].find((b) => b.textContent.trim() === '会話')?.click()`);
    await until(() => visible(".perm"), `${label}: the question shows`);
    // The Read's detail, with the long line in it (the last row is the question's, whose detail is empty).
    await tap(`[...document.querySelectorAll('.tool .tool-row')].find(r => r.textContent.startsWith('Read'))`, true);
    await until(() => evaluate(`[...document.querySelectorAll('.tool-detail pre')].some(p => p.checkVisibility() && p.textContent.includes('index.html'))`), `${label}: the Read's detail opens`);
    // Neither the page nor the task screen (it scrolls by itself) may scroll sideways.
    const scrollWidth = await evaluate(`Math.max(document.documentElement.scrollWidth, (() => { const m = document.querySelector('.main.task'); return m.scrollWidth - m.clientWidth + ${width}; })())`) as number;
    const wide = scrollWidth > width ? await evaluate(`[...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > ${width + 1}).slice(0, 6).map(e => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right))`) : [];
    assert(scrollWidth <= width, `${label}: scrolls sideways (${scrollWidth}): ${JSON.stringify(wide)}`);
    if (shots) await shoot(`task-${width}x${height}.png`);
    // 「プレビュー / テキスト」 takes no line of its own (2026-11-04): it shares a row of the head with another control.
    const md = await evaluate(`(() => { const s = document.querySelector('.task-head .md-view'); if (!s?.checkVisibility()) return null; const r = s.getBoundingClientRect(); const mid = r.top + r.height / 2; return [...document.querySelectorAll('.task-head button, .task-head select')].filter(e => !s.contains(e) && e.checkVisibility()).filter(e => { const b = e.getBoundingClientRect(); return b.top < mid && mid < b.bottom; }).map(e => e.textContent); })()`) as string[] | null;
    assert(md !== null && md.length > 0, `${label}: the Markdown switch has a row of its own (${JSON.stringify(md)})`);
    const short = await evaluate(`[...document.querySelectorAll('.perm .actions button, .composer button')].filter(b => b.getBoundingClientRect().height < 44).map(b => b.textContent)`) as string[];
    assert(short.length === 0, `${label}: shorter than 44px: ${JSON.stringify(short)}`);
    const reply = `from the phone at ${width}x${height}`;
    const cards = await evaluate(`document.querySelectorAll('.perm').length`) as number;
    await tap(`document.querySelector('.composer textarea')`, true);
    await call("Input.insertText", { text: reply });
    await tap(`[...document.querySelectorAll('.composer button.pri')].pop()`, true);
    // A live reply carries the report-language line before the text (a06a84c2d), so the runner gets it ending in what was typed.
    await until(() => sent.some((s) => s.endsWith(reply)), `${label}: the reply reaches the runner`);
    await until(() => evaluate(`document.querySelectorAll('.perm').length === ${cards + 1}`), `${label}: the runner asks again`); // tap after the layout settles
    const before = answered.length;
    await tap(`document.querySelector('.perm .actions .pri')`, true);
    await until(() => answered.length === before + 1 && answered.at(-1)!.endsWith(":allow"), `${label}: allow reaches the runner`);
    await until(() => evaluate(`document.querySelectorAll('.perm').length === ${cards}`), `${label}: the answered card leaves`); // tap after the layout settles

    // The Brief: hidden beside the chat on a phone, 詳細 lays it over the screen and 閉じる goes back.
    assert(!(await visible(".side")), `${label}: the Brief shows before 詳細`);
    // the head's 詳細 sits under ⋯ on a portrait phone: open the group first (it stays open for the next 詳細)
    if (!(await visible(".task-meta.open")) && (await visible(".task-more"))) await tap(`document.querySelector('.task-more')`, true);
    await tap(`document.querySelector('.brief-toggle')`, true);
    await until(() => visible(".side"), `${label}: 詳細 opens the Brief`);
    const brief = await evaluate(`(() => { const s = document.querySelector('.side'); const r = s.getBoundingClientRect(); return { text: s.textContent.includes('Task の概要') && s.textContent.includes('Claude'), width: Math.round(r.width) }; })()`);
    assert(brief.text && brief.width === width, `${label}: Brief ${JSON.stringify(brief)}`);
    if (shots) await shoot(`brief-${width}x${height}.png`);
    await tap(`document.querySelector('.brief-close')`, true);
    await until(async () => !(await visible(".side")) && (await visible(".transcript")), `${label}: 閉じる goes back to the chat`);
    // The tabs stay above it, and a task opened after leaving opens without it.
    await tap(`document.querySelector('.brief-toggle')`, true);
    await until(() => visible(".side"), `${label}: 詳細 again`);
    await tap(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent === 'Home')`, true);
    await until(async () => (await heading()) === null && !(await visible(".side")), `${label}: Home from the tabs over the Brief`);
    await tap(`document.querySelector('.rail-tasks')`, true);
    await until(() => visible(".rail-list"), `${label}: the list opens`);
    await tap(railTask("mobile-a"), true);
    await until(async () => (await heading()) === "mobile-a", `${label}: mobile-a opens`);
    assert(!(await visible(".side")), `${label}: mobile-a opens with the Brief over it`);
    results[label] = { scrollWidth, sent: reply, answered: answered.at(-1), brief: "詳細 → Brief → 閉じる" };
  }

  // Home: the new-task form is one column that fits the screen, and 今すぐ始める starts a task from it.
  for (const [width, height] of [[390, 844], [844, 390]] as const) {
    const label = `home ${width}x${height}`;
    await size(width, height, true);
    // Home arrives on the conductor's box: the form that starts a Task is one switch away
    await until(() => evaluate(`(() => { const b = document.querySelector('.conductor-mode button:nth-child(2)'); if (!b) return false; if (b.getAttribute('aria-pressed') !== 'true') b.click(); return true; })()`), `${label}: the input switches to the form`);
    const sideways = await evaluate(`(() => { const m = document.querySelector('.main.home'); return { over: Math.max(document.documentElement.scrollWidth - ${width}, m.scrollWidth - m.clientWidth), wide: [...m.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > ${width + 1}).slice(0, 6).map(e => e.tagName + '.' + e.className) }; })()`);
    assert(sideways.over <= 0, `${label}: scrolls sideways by ${sideways.over}: ${JSON.stringify(sideways.wide)}`);
    const short = await evaluate(`[...document.querySelectorAll('.compose > .row > button')].filter(b => b.getBoundingClientRect().height < 44).map(b => b.textContent)`) as string[];
    assert(short.length === 0, `${label}: shorter than 44px: ${JSON.stringify(short)}`);
    if (shots) await shoot(`home-${width}x${height}.png`);
    // A registered Workspace, so 今すぐ始める does not ask a runner to pick one.
    assert(await evaluate(`document.querySelector('.compose .fields select').options.length > 1`), `${label}: no registered Workspace to pick`);
    await evaluate(`(() => { const s = document.querySelector('.compose .fields select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, s.options[1].value); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const text = `started from Home at ${width}x${height}`;
    await tap(`document.querySelector('.compose textarea')`, true);
    await call("Input.insertText", { text });
    await tap(`document.querySelector('.compose > .row > button.pri')`, true);
    await until(() => started.some((p) => p.includes(text)), `${label}: 今すぐ始める reaches the runner`);
    await until(async () => (await heading()) === `named: ${text}`, `${label}: the new task opens`); // the heading is the title the first turn's naming gives (the suggester above), not the prompt
    results[label] = { sideways: sideways.over, started: text };
  }

  // The keyboard is up: the page keeps its height and only the visible area shrinks (iOS), here to 450px. The app takes
  // the visible height and the bars the keyboard leaves no room for go; the composer and its send button stay in view.
  // Entering the state with a composer that is already in view changes nothing (the layout and the conversation's place stay).
  {
    const label = "keyboard 390x844";
    await size(390, 844, true);
    await tap(`document.querySelector('.rail-tasks')`, true);
    await until(() => visible(".rail-list"), `${label}: the list opens`);
    await tap(railTask("mobile-a"), true);
    await until(async () => (await heading()) === "mobile-a" && !(await visible(".rail-list")), `${label}: mobile-a opens`);
    // The visible area as iOS reports it: the prototype's height and offsetTop are replaced, then a resize is dispatched.
    const setVisibleArea = (height: number, offsetTop = 0) => evaluate(`(() => {
      const proto = VisualViewport.prototype;
      window.__origVV ??= { height: Object.getOwnPropertyDescriptor(proto, 'height'), offsetTop: Object.getOwnPropertyDescriptor(proto, 'offsetTop') };
      Object.defineProperty(proto, 'height', { configurable: true, get: () => ${height} });
      Object.defineProperty(proto, 'offsetTop', { configurable: true, get: () => ${offsetTop} });
      window.visualViewport.dispatchEvent(new Event('resize'));
    })()`);
    const restoreVisibleArea = () => evaluate(`(() => {
      const o = window.__origVV;
      Object.defineProperty(VisualViewport.prototype, 'height', o.height);
      Object.defineProperty(VisualViewport.prototype, 'offsetTop', o.offsetTop);
      window.visualViewport.dispatchEvent(new Event('resize'));
    })()`);
    // The temporary home's banner (this run's daemon, not a real instance) takes 137px of the screen: hidden while measuring, as workspace-terminal-e2e does.
    const hideBanners = (hide: boolean) => evaluate(`[...document.querySelectorAll('.banner')].forEach((b) => (b.style.display = ${hide ? "'none'" : "''"}))`);
    await hideBanners(true);
    const BARS = [".chrome", ".scope-band.bottom", ".rail", ".statusbar"];
    const shownBars = () => evaluate(`[${BARS.map((s) => JSON.stringify(s)).join(",")}].filter((s) => !!document.querySelector(s)?.checkVisibility())`) as Promise<string[]>;
    const keyboardOn = () => evaluate(`document.documentElement.hasAttribute('data-keyboard')`) as Promise<boolean>;
    const appHeight = () => evaluate(`document.querySelector('.app').getBoundingClientRect().height`) as Promise<number>;
    /** The task screen's composer and send button against the visible area (bottom ≤ 450 and below the task's head), and the conversation's visible height. */
    const taskLayout = () => evaluate(`(() => {
      const main = document.querySelector('.main.task').getBoundingClientRect();
      const top = document.querySelector('.task-head').getBoundingClientRect().bottom;
      const ta = document.querySelector('.composer textarea').getBoundingClientRect();
      const send = [...document.querySelectorAll('.composer button.pri')].pop().getBoundingClientRect();
      const conv = document.querySelector('.transcript').getBoundingClientRect();
      const inside = (r) => r.bottom <= 450 && r.bottom <= main.bottom && r.top >= top;
      return { textareaBottom: ta.bottom, sendBottom: send.bottom, inside: inside(ta) && inside(send), conversation: Math.round(Math.min(conv.bottom, ta.top) - Math.max(conv.top, top)) };
    })()`) as Promise<{ textareaBottom: number; sendBottom: number; inside: boolean; conversation: number }>;

    // 1, 3: the keyboard opens with the composer focused (the tap focuses it, as a phone does).
    const barsBefore = await shownBars();
    await tap(`document.querySelector('.composer textarea')`, true);
    await setVisibleArea(450);
    await Bun.sleep(200); // the asserts below say what the app did (no wait that would hide the numbers)
    // no scrolling here: the field was focused at the full height, and the app itself must bring its send button back into view
    const open = await taskLayout();
    assert(open.inside, `${label}: the composer or the send button is not in the visible area: ${JSON.stringify(open)}`);
    assert(open.conversation >= 120, `${label}: the conversation is ${open.conversation}px tall, under 120`);
    assert((await appHeight()) === 450, `${label}: the app is ${await appHeight()}px, not 450`);
    const barsOpen = await shownBars();
    assert(barsOpen.length === 0, `${label}: bars still shown with the keyboard up: ${JSON.stringify(barsOpen)} (were ${JSON.stringify(barsBefore)})`);

    // 4: the keyboard closes: the app is the whole screen again and the bars come back.
    await restoreVisibleArea();
    await until(async () => !(await keyboardOn()), `${label}: the keyboard closes`);
    assert((await appHeight()) === 844, `${label}: the app is ${await appHeight()}px after the keyboard closes, not 844`);
    assert(JSON.stringify(await shownBars()) === JSON.stringify(barsBefore), `${label}: bars after closing ${JSON.stringify(await shownBars())}, before ${JSON.stringify(barsBefore)}`);

    // 6: a composer already in the visible area keeps the layout and the conversation's place when the keyboard opens.
    await tap(`document.querySelector('.composer textarea')`, true);
    const seen = await taskLayout();
    const scrollBefore = await evaluate(`document.querySelector('.transcript').scrollTop`) as number;
    // the gate reads the whole composer (its buttons under the box), so the visible area must reach its bottom
    const groupBottom = await evaluate(`document.querySelector('.composer').getBoundingClientRect().bottom`) as number;
    const offsetTop = Math.max(0, Math.ceil(groupBottom - 700 + 5));
    await setVisibleArea(700, offsetTop);
    await Bun.sleep(200);
    assert(!(await keyboardOn()), `${label}: the composer is in view (bottom ${groupBottom} ≤ ${offsetTop + 700}) but the layout changed`);
    assert((await appHeight()) === 844, `${label}: the app changed height to ${await appHeight()}`);
    assert((await evaluate(`document.querySelector('.transcript').scrollTop`) as number) === scrollBefore, `${label}: the conversation scrolled`);
    await restoreVisibleArea();
    results[label] = { textareaBottom: open.textareaBottom, sendBottom: open.sendBottom, conversation: open.conversation, bars: barsOpen, inViewKeeps: true };

    // 2: Home's conductor box: opened by a finger with the keyboard up, it and 送る are in the visible area and the
    // conversation keeps 120px above it. A message is sent first, so there is a conversation to see.
    await tap(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent.startsWith('Home'))`, true);
    await tap(`document.querySelector('.conductor-box textarea')`, true);
    await call("Input.insertText", { text: "スマホで読む長い話。".repeat(40) });
    await tap(`document.querySelector('.conductor-box button.pri')`, true);
    await until(() => evaluate(`document.querySelector('.conductor-log .msg') !== null`), `${label}: the conversation`);
    await evaluate(`document.querySelector('.conductor-jump')?.click()`); // ↓, drawn when the end is not in view
    await tap(`document.querySelector('.conductor-box textarea')`, true);
    await setVisibleArea(450);
    await Bun.sleep(200);
    const talk = await evaluate(`(() => { const main = document.querySelector('.main.home').getBoundingClientRect(); const box = document.querySelector('.conductor-box').getBoundingClientRect(); const log = document.querySelector('.conductor-log').getBoundingClientRect(); const ta = document.querySelector('.conductor-box textarea').getBoundingClientRect(); const strip = document.querySelector('.conductor-strip').getBoundingClientRect(); const send = document.querySelector('.conductor-box button.pri').getBoundingClientRect(); return { kb: document.documentElement.hasAttribute('data-keyboard'), open: document.querySelector('.conductor-box').hasAttribute('data-engaged'), textareaBottom: ta.bottom, sendBottom: send.bottom, inside: ta.top >= main.top && send.bottom <= 450 && send.bottom <= main.bottom + 1, conversation: Math.round(Math.min(log.bottom, box.top) - Math.max(log.top, strip.bottom)) }; })()`) as { open: boolean; inside: boolean; conversation: number };
    assert(talk.open && talk.inside && talk.conversation >= 120, `${label}: Home's conductor box: ${JSON.stringify(talk)}`);
    await restoreVisibleArea();
    results[`${label} home conversation`] = talk;

    // Home's new-task form: its composer and 今すぐ始める are in the visible area (scrolled to, if need be).
    await until(() => evaluate(`(() => { const b = document.querySelector('.conductor-mode button:nth-child(2)'); if (!b) return false; if (b.getAttribute('aria-pressed') !== 'true') b.click(); return true; })()`), `${label}: the input switches to the form`);
    await until(() => evaluate(`!!document.querySelector('.main.home .compose textarea')`), `${label}: Home opens`);
    // Home's runner row grows once its data arrives (about 150ms after it opens): wait for the form's height to hold, so a
    // late reflow unrelated to the keyboard does not move the start row after the app has scrolled it into view.
    let formHeight = -1;
    let heldSince = Date.now();
    await until(async () => {
      const h = await evaluate(`document.querySelector('.compose').getBoundingClientRect().height`) as number;
      if (h !== formHeight) { formHeight = h; heldSince = Date.now(); }
      return Date.now() - heldSince >= 600;
    }, `${label}: Home's form settles`);
    await tap(`document.querySelector('.compose textarea')`, true);
    await setVisibleArea(450);
    await Bun.sleep(200); // the state is set only when the start row is out of view (keyboard.ts), and then the app scrolls it back: either way the two must be in view below, without scrolling here (1px: scrollIntoView rounds the scroll offset to whole pixels, so the button can end 0.36px below the scroller)
    const home = await evaluate(`(() => { const ta = document.querySelector('.compose textarea').getBoundingClientRect(); const go = document.querySelector('.compose > .row > button.pri').getBoundingClientRect(); return { kb: document.documentElement.hasAttribute('data-keyboard'), mainBottom: document.querySelector('.main.home').getBoundingClientRect().bottom, app: document.querySelector('.app').getBoundingClientRect().height, textareaBottom: ta.bottom, goBottom: go.bottom, inside: ta.bottom <= 450 && go.bottom <= 450 + 1 && go.bottom <= document.querySelector('.main.home').getBoundingClientRect().bottom + 1 && ta.top >= 0 }; })()`) as { textareaBottom: number; goBottom: number; inside: boolean };
    assert(home.inside, `${label}: Home's composer or 今すぐ始める is not in the visible area: ${JSON.stringify(home)}`);
    await restoreVisibleArea();
    results[`${label} home`] = home;

    // The open 一覧 is the rail itself: typing in its search box keeps it (the keyboard hides only the closed rail's buttons).
    await tap(`document.querySelector('.rail-tasks')`, true);
    await until(() => visible(".rail-list"), `${label}: the list opens`);
    await evaluate(`document.querySelector('.rail-search').focus()`);
    // below the box's bottom, so the keyboard state is entered (with few Tasks the box sits above 450)
    const boxBottom = await evaluate(`document.querySelector('.rail-search').getBoundingClientRect().bottom`) as number;
    await setVisibleArea(Math.min(450, Math.floor(boxBottom) - 10));
    await Bun.sleep(200);
    const search = await evaluate(`(() => { const e = document.querySelector('.rail-search'); return { kb: document.documentElement.hasAttribute('data-keyboard'), shown: e.checkVisibility(), bottom: e.getBoundingClientRect().bottom }; })()`) as { kb: boolean; shown: boolean; bottom: number };
    assert(search.kb && search.shown, `${label}: the open list's search box is hidden with the keyboard up: ${JSON.stringify(search)}`);
    await restoreVisibleArea();
    await tap(`document.querySelector('.rail-tasks')`, true);
    await until(async () => !(await visible(".rail-list")), `${label}: the list closes`);
    results[`${label} list search`] = search;
    await hideBanners(false);
  }

  // Knowledge: the list, the note and its details one under another; a note picked from the list can be read.
  for (const [width, height] of [[390, 844], [844, 390]] as const) {
    const label = `knowledge ${width}x${height}`;
    await size(width, height, true);
    await tap(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent === 'Settings')`, true);
    await until(() => evaluate(`!!document.querySelector('#knowledge > summary')`), `${label}: the Knowledge card`); // Settings paints its cards after the tab opens
    await tap(`document.querySelector('#knowledge > summary')`, true); // Knowledge is a folded card in Settings
    await until(() => evaluate(`!!document.querySelector('.kn-tree button.it')`), `${label}: the list`);
    await tap(`[...document.querySelectorAll('.kn-tree button.it')].find(b => b.textContent.includes('mobile note'))`, true);
    await until(() => evaluate(`!!document.querySelector('.kn-doc .kn-body')?.textContent.includes('Read on a phone')`), `${label}: the note shows`);
    const layout = await evaluate(`(() => { const m = document.querySelector('.knowledge'); const list = document.querySelector('.kn-list').getBoundingClientRect(), doc = document.querySelector('.kn-doc').getBoundingClientRect(), mat = document.querySelector('.kn-mat').getBoundingClientRect(); return { over: Math.max(document.documentElement.scrollWidth - ${width}, m.scrollWidth - m.clientWidth), below: doc.top >= list.bottom && mat.top >= doc.bottom, short: [...document.querySelectorAll('.kn-tree .it')].filter(b => b.getBoundingClientRect().height < 44).length, wide: [...m.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > ${width + 1} && !e.closest('.kn-body, .diff')).slice(0, 6).map(e => e.tagName + '.' + e.className) }; })()`);
    assert(layout.over <= 0 && layout.below && layout.short === 0, `${label}: ${JSON.stringify(layout)}`); // list, note, details in that order; 44px items
    if (shots) await shoot(`knowledge-${width}x${height}.png`);
    results[label] = { sideways: layout.over, listNoteDetails: layout.below, itemsUnder44px: layout.short };
  }

  // Ledger, Backlog, Settings, Schedules: nothing scrolls sideways (a table only inside itself); a schedule is
  // added (Schedules stays last: the form below is filled on its screen).
  const overflow = (width: number) => evaluate(`(() => { const m = document.querySelector('.main'); return { over: Math.max(document.documentElement.scrollWidth - ${width}, m.scrollWidth - m.clientWidth), wide: [...m.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > ${width + 1} && !e.closest('table')).slice(0, 6).map(e => e.tagName + '.' + e.className) }; })()`);
  const openTab = async (name: string, cls: string) => {
    await tap(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent === ${JSON.stringify(name)})`, true);
    await until(() => evaluate(`!!document.querySelector('.main.${cls}')`), `${name} opens`);
    await Bun.sleep(500); // its data (the ledger, gh's answer) lands after the first paint
  };
  // Schedules' form keeps still while its late answers land: "+ 追加" waits for the queue (a failed read frees it too), and the
  // sample row holds its place, so the title field does not move when the samples arrive.
  const scheduleFormHoldsStill = async () => {
    const add = `[...document.querySelectorAll('.schedules .card .row.head button')].find(b => b.textContent.includes('追加'))`;
    const titleY = () => evaluate(`document.querySelector('.schedules .fields input:not(.mono)').getBoundingClientRect().y`) as Promise<number>;
    const sample = `document.querySelector('.schedules .fields select')`;
    const reopen = async (viaTab: string) => {
      await evaluate(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent === ${JSON.stringify(viaTab)}).click()`);
      await until(() => evaluate(`!!document.querySelector('.main.${viaTab === "Ledger" ? "ledger" : "schedules"}')`), `${viaTab} opens`);
    };
    await size(390, 844, true);
    await call("Fetch.enable", { patterns: ["*/api/queue", "*/api/schedules/samples"].map((urlPattern) => ({ urlPattern, requestStage: "Request" })) });
    try {
      await reopen("Ledger");
      await reopen("Schedules");
      assert(await evaluate(`${add}.disabled`), "the queue is late: + 追加 is pressable before it lands");
      await until(() => evaluate(`!${add}.disabled`), "+ 追加 is pressable once the queue lands");
      await tap(add, true);
      await until(() => evaluate(`!!document.querySelector('.schedules .fields input:not(.mono)')`), "the form opens");
      const loadingText = await evaluate(`${sample}.options[0].textContent`) as string;
      const before = await titleY();
      assert(await evaluate(`${sample}.disabled`), "the samples are late: the sample row is pressable (or absent) while they load");
      await until(async () => (await evaluate(`${sample}.options[0].textContent`)) !== loadingText, "the samples land");
      await until(() => evaluate(`!${sample}.disabled && ${sample}.options.length > 1`), "the sample row is pressable once the samples land");
      const after = await titleY();
      assert(before === after, `the title field moved from y=${before} to y=${after} when the late answers landed`);
      // a failed queue read frees + 追加 as well
      failing.add("/api/queue");
      await tap(`[...document.querySelectorAll('.schedules .card .row.head button')].find(b => b.textContent.includes('やめる'))`, true);
      await reopen("Ledger");
      await reopen("Schedules");
      assert(await evaluate(`${add}.disabled`), "the queue read is late and fails: + 追加 is pressable before the failure");
      await until(() => evaluate(`!${add}.disabled`), "+ 追加 is pressable after the queue read fails");
      results.scheduleFormHoldsStill = { titleYBefore: before, titleYAfter: after, loadingRow: loadingText };
    } finally {
      failing.clear();
      await call("Fetch.disable");
      await reopen("Ledger"); // leave the form closed: the loop below opens Schedules itself
    }
    if (shots) {
      // the form on a PC, with the sample row in place (the screens loop below shoots it only on a phone)
      await size(1280, 900, false);
      await reopen("Schedules");
      await until(() => evaluate(`!${add}.disabled`), "1280x900: + 追加 is pressable");
      await evaluate(`${add}.click()`);
      await until(() => evaluate(`!!document.querySelector('.schedules .fields select') && !document.querySelector('.schedules .fields select').disabled`), "1280x900: the sample row is pressable");
      await shoot("schedule-form-1280x900.png");
      await reopen("Ledger");
    }
  };
  await scheduleFormHoldsStill();
  for (const [width, height] of [[390, 844], [844, 390]] as const) {
    const label = `screens ${width}x${height}`;
    await size(width, height, true);
    const measured: Record<string, number> = {};
    for (const [name, cls] of [["Ledger", "ledger"], ["Backlog", "backlog"], ["Settings", "settings"], ["Schedules", "schedules"]] as const) {
      await openTab(name, cls);
      if (cls === "ledger") await until(() => evaluate(`[...document.querySelectorAll('.ledger .row .hint.mono')].some(e => e.textContent.includes('0123456789abcdef'))`), `${label}: Ledger shows the long model id`);
      if (cls === "schedules") {
        const add = `[...document.querySelectorAll('.schedules .card .row.head button')].find(b => b.textContent.includes('追加'))`;
        await until(() => evaluate(`!${add}.disabled`), `${label}: + 追加 is pressable`); // it waits for the queue
        await tap(add, true);
        await until(() => evaluate(`!!document.querySelector('.schedules .fields textarea')`), `${label}: the schedule form opens`);
      }
      if (cls === "settings") {
        // folded, each card's title is a tap target of 44px or more on a phone
        const titles = await evaluate(`[...document.querySelectorAll('.settings details.card > summary')].map(e => [e.textContent.trim(), e.getBoundingClientRect().height])`) as Array<[string, number]>;
        assert(titles.length > 0 && (width !== 390 || titles.every(([, h]) => h >= 44)), `${label}: Settings card titles under 44px: ${JSON.stringify(titles.filter(([, h]) => h < 44))}`);
        if (width === 390) measured.settingsTitlesMinHeight = Math.min(...titles.map(([, h]) => h));
        await evaluate(openAllSettingsCards);
        assert(await evaluate(`!!document.querySelector('.settings label.toggle .warn')`), `${label}: Settings does not show the LLM runner's "not detected" note`);
        const over = await evaluate(`[...document.querySelectorAll('.settings label.toggle')].filter(e => e.getBoundingClientRect().right >= ${width + 1}).map(e => e.textContent + ' ' + Math.round(e.getBoundingClientRect().right))`) as string[];
        assert(over.length === 0, `${label}: Settings toggles past the screen: ${JSON.stringify(over)}`);
      }
      const o = await overflow(width);
      assert(o.over <= 0, `${label}: ${name} scrolls sideways by ${o.over}: ${JSON.stringify(o.wide)}`);
      if (shots) await shoot(`${cls}-${width}x${height}.png`);
      measured[name] = o.over;
    }
    if (width === 390) {
      const short = await evaluate(`[...document.querySelectorAll('.schedules .fields button')].filter(b => b.getBoundingClientRect().height < 44).map(b => b.textContent)`) as string[];
      assert(short.length === 0, `${label}: shorter than 44px: ${JSON.stringify(short)}`);
      const name = "phone schedule";
      await tap(`document.querySelector('.schedules .fields input:not(.mono)')`, true);
      await call("Input.insertText", { text: name });
      await tap(`document.querySelector('.schedules .fields textarea')`, true);
      await call("Input.insertText", { text: "added from a phone" });
      await tap(`document.querySelector('.schedules .fields button.pri')`, true);
      await until(() => evaluate(`[...document.querySelectorAll('main.schedules .schedule-row .schedule-title')].some(t => t.textContent.includes(${JSON.stringify(name)}))`), `${label}: the schedule is listed`);
      const listed = await overflow(width); // the new schedule's row (cron, next run, three buttons) fits too
      assert(listed.over <= 0, `${label}: the schedule row scrolls sideways by ${listed.over}: ${JSON.stringify(listed.wide)}`);
      measured.added = 1;
    }
    results[label] = measured;
  }
  assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ ...results, consoleErrors: errors.length }));
} finally {
  ws?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rescue.stop(true);
  rmSync(home, { recursive: true, force: true });
}
