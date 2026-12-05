/**
 * Run after `bun run --cwd apps/web build`: bun scripts/compose-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * The Home box (`Compose`) end to end on a daemon with a fake runner and the fixtures' fake gh: 今すぐ始める starts a Task,
 * バックログに積む files a request (the agent turns it into a PBI), there is no switch to choose between them, 要望にしてすぐ直す
 * is in 詳細 while developSelf is on and absent for Switchboard itself when it is off (another repository keeps it and its Task starts there), 詳細 also holds 自分で書いて保存 (an Issue saved as written,
 * no Task), and a draft kept for 自分で書いて保存 opens it. Prints how many controls the box shows unfolded.
 * Also: a repository outside App's list (opened from the Backlog narrowed to it) is where 今すぐ始める and バックログに積む send, the text stops at the API's limit,
 * and the Home box and the dialog over it have separate runner radio groups.
 * SHOTS=<dir> picks where the pictures of the opened 詳細 at 390 and 1280 wide go; the directory is printed at the end.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";
import type { GhRunner } from "../packages/core/src/backlog-gh.ts";
import { importing, sending } from "../packages/core/fixtures/github-import.ts";
import type { RunnerAdapter, StartOptions, Task } from "@switchboard/protocol";

const fixtures = join(import.meta.dir, "..", "packages", "core", "fixtures");
const pages = JSON.parse(readFileSync(join(fixtures, "backlog-graphql.json"), "utf8"));
const decisions = readFileSync(join(fixtures, "backlog-decisions.json"), "utf8");
const libPage = readFileSync(join(fixtures, "backlog-graphql-2.json"), "utf8");
const home = mkdtempSync(join(tmpdir(), "sb-compose-e2e-"));
const shots = process.env.SHOTS ?? mkdtempSync(join(tmpdir(), "sb-compose-e2e-shots-"));
mkdirSync(shots, { recursive: true });
const libDir = join(home, "lib");
mkdirSync(libDir);
const starts: StartOptions[] = [];
const adapter: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  start(opts, emit) {
    starts.push(opts);
    queueMicrotask(() => emit({ t: "session.end", status: "ok" }));
    return { send() {}, respondPermission() {}, async abort() {}, async close() {}, exited: Promise.resolve(0) };
  },
};
// the gh of backlog-e2e: acme/app is the meta workspace, acme/lib a registered one; the fixtures answer the lists
const gh: GhRunner = async (args, cwd) => {
  if (args[0] === "repo") return { code: 0, stdout: cwd === libDir ? "acme/lib true\n" : "acme/app true\n", stderr: "" };
  if (args[0] === "variable") return { code: 0, stdout: "https://github.com/users/acme/projects/11\n", stderr: "" };
  if (args[0] === "issue") return { code: 0, stdout: "", stderr: "" };
  if (args.some((a) => a.includes("rateLimit {"))) return { code: 0, stdout: '{"data":{"rateLimit":{"remaining":0,"cost":1}}}', stderr: "" };
  if (cwd === libDir) return { code: 0, stdout: args.some((a) => a.includes("comments(last:")) ? '{"data":{"repository":{"i306":{"comments":{"nodes":[]}},"i304":{"comments":{"nodes":[]}}}}}' : libPage, stderr: "" };
  if (args.some((a) => a.includes("issueOrPullRequest"))) return { code: 0, stdout: '{"data":{"repository":{}}}', stderr: "" };
  if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: decisions, stderr: "" };
  return { code: 0, stdout: JSON.stringify(args.includes("after=CURSOR1") ? pages[1] : pages[0]), stderr: "" };
};
delete process.env.SWITCHBOARD_PROJECT_URL;
const repo = join(home, "app");
mkdirSync(repo);
cpSync(join(import.meta.dir, "../ops-kit/processes"), join(repo, "ops-kit/processes"), { recursive: true });
const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_REPO_ROOT: repo });
const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: importing(sending(gh)) });
const base = `http://127.0.0.1:${core.server.port}`;
await fetch(`${base}/api/workspaces`, { method: "POST", body: JSON.stringify({ path: libDir, name: "lib" }) });
await fetch(`${base}/api/backlog?refresh=1`);
const libId = core.db.listWorkspaces().find((w) => w.name === "lib")!.id;
const metaId = core.db.listWorkspaces().find((w) => w.kind === "meta")!.id;
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until<T>(fn: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value as NonNullable<T>; await Bun.sleep(50); }
  throw new Error(`Timeout: ${label}`);
}
const tasks = async () => (await (await fetch(`${base}/api/tasks`)).json()) as Task[];

const profile = join(home, "chrome");
const chrome = Bun.spawn([process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", ...(process.platform === "linux" ? ["--no-sandbox"] : []), "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1200,900", "about:blank"], { stdout: "ignore", stderr: "ignore" });
let ws: WebSocket | undefined;
try {
  const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; } }, "Chrome port");
  const tab = await until(async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((t) => t.type === "page"), "Chrome page");
  ws = new WebSocket(tab.webSocketDebuggerUrl);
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
  const pressAt = async (point: { x: number; y: number } | null, what: string) => {
    assert(point, `clickable ${what}`);
    await call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  };
  /** Waits until the element stopped moving (Home fills in under it as its data arrives), so a press lands on it. */
  const settled = async (selector: string) => {
    let last = "";
    await until(async () => { const now = await evaluate(`JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect() ?? null)`) as string; const same = now === last && now !== "null"; last = now; if (!same) await Bun.sleep(150); return same; }, `${selector} is still`);
  };
  const clickEl = async (selector: string) => (await settled(selector), pressAt(await evaluate(`(() => {const b = document.querySelector(${JSON.stringify(selector)}); if (!b || b.disabled || b.getClientRects().length === 0) return null; b.scrollIntoView({block:'center'}); const r = b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`), selector));
  const clickText = async (label: string, scope: string) => pressAt(await evaluate(`(() => {const b = [...(document.querySelector(${JSON.stringify(scope)})?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === ${JSON.stringify(label)} && b.getClientRects().length > 0); if (!b || b.disabled) return null; b.scrollIntoView({block:'center'}); const r = b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`), `${label} in ${scope}`);
  /** Sets a field as a person does: the native setter and an input / change event (React reads it). */
  const setField = (selector: string, value: string) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : e instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event(e instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })); })()`);
  const BOX = "main.home section.card.compose";
  const openHome = async () => {
    await evaluate(`window.__before = 1`).catch(() => undefined);
    await call("Page.navigate", { url: base });
    await until(() => evaluate(`window.__before === undefined`).catch(() => false), "the page is new");
    await until(() => evaluate(`!!document.querySelector('${BOX}[data-compose]') || !!document.querySelector('main.home [data-compose]')`), "Home box");
  };
  const openDetails = async () => {
    await until(() => evaluate(`!!document.querySelector('${BOX} details.compose-details')`), "詳細 is drawn");
    if (!(await evaluate(`document.querySelector('${BOX} details.compose-details').open`))) await clickEl(`${BOX} details.compose-details > summary`);
    await until(() => evaluate(`document.querySelector('${BOX} details.compose-details').open`), "詳細 open");
  };
  /** Types into the box's text and leaves its repository where the test says ("" keeps the default). */
  const write = async (text: string, workspaceId = "") => {
    if (workspaceId) {
      await until(() => evaluate(`!![...document.querySelectorAll('${BOX} .fields select option')].find(o => o.value === ${JSON.stringify(workspaceId)})`), "the workspace is listed");
      await setField(`${BOX} .fields select`, workspaceId);
      await until(() => evaluate(`document.querySelector('${BOX} .fields select').value === ${JSON.stringify(workspaceId)}`), "the workspace is chosen");
    }
    await setField(`${BOX} textarea`, text);
  };
  const tasksAfter = async (known: Set<string>) => until(async () => { const fresh = (await tasks()).filter((t) => !known.has(t.id)); return fresh.length === 1 ? fresh[0] : null; }, "one more Task");
  const knownIds = async () => new Set((await tasks()).map((t) => t.id));
  const openedTitle = (title: string) => until(() => evaluate(`[...document.querySelectorAll('.rail .it.on')].some(b => b.querySelector('.t')?.textContent === ${JSON.stringify(title)}) && !document.querySelector('main.home') ? true : null`), `the Task "${title}" is open`);
  await call("Runtime.enable");
  await call("Log.enable");
  await call("Page.enable");
  const result: Record<string, unknown> = {};

  // 6197 (a): 今すぐ始める → one more Task, its screen opens, the runner got the text
  await openHome();
  const startText = "E2E 今すぐ始める";
  let known = await knownIds();
  await write(startText, libId);
  await until(() => evaluate(`!document.querySelector('${BOX} [data-compose-start]').disabled`), "start enabled");
  await clickEl(`${BOX} [data-compose-start]`);
  const started = await tasksAfter(known);
  await openedTitle(started.title);
  const startPrompt = (await until(() => starts.find((s) => s.prompt.includes(startText)), "the runner's prompt of 今すぐ始める")).prompt;
  assert(!started.title.startsWith("要望: ") && startPrompt.includes(startText), `今すぐ始める: ${started.title}`);
  result.start = started.title;

  // 6197 (b): バックログに積む with the same text → a 要望 Task is started, its prompt has the text
  await openHome();
  known = await knownIds();
  await write(startText);
  await until(() => evaluate(`!document.querySelector('${BOX} [data-compose-backlog]').disabled`), "backlog button enabled");
  await clickEl(`${BOX} [data-compose-backlog]`);
  const filed = await tasksAfter(known);
  assert(filed.title.startsWith("要望: "), `バックログに積む made: ${filed.title}`);
  await until(() => starts.filter((s) => s.prompt.includes(startText)).length >= 2, "the runner's prompt of バックログに積む");
  result.backlog = filed.title;

  // 6197 (c): no switch to choose how the text is handled; the two buttons are the choice, and only 今すぐ始める is primary
  await openHome();
  const shape = await evaluate(`(() => { const c = document.querySelector('${BOX}'); return { radios: c.querySelectorAll('input[name="feedback-mode"]').length, pri: [...c.querySelectorAll('.pri')].map(b => b.getAttribute('data-compose-start') !== null ? 'start' : b.textContent.trim()), backlog: c.querySelectorAll('[data-compose-backlog]').length, start: c.querySelectorAll('[data-compose-start]').length, boxes: document.querySelectorAll('.compose').length }; })()`) as { radios: number; pri: string[]; backlog: number; start: number; boxes: number };
  assert(shape.radios === 0 && shape.backlog === 1 && shape.start === 1 && JSON.stringify(shape.pri) === JSON.stringify(["start"]) && shape.boxes === 1, `box shape: ${JSON.stringify(shape)}`);

  // 6197 (e): the controls shown without opening anything (the same expression on origin/main's build gives one fewer)
  const shown = await evaluate(`[...document.querySelector('${BOX}').querySelectorAll('input, select, textarea, button')].filter(e => e.getClientRects().length > 0 && !e.closest('details:not([open])')).length`) as number;
  console.log(`unfolded controls in the Home box: ${shown}`);
  result.unfoldedControls = shown;

  // 6199 (a): 詳細 holds the per-runner model / budget fields, 要望にしてすぐ直す (developSelf on) and 自分で書いて保存
  await openDetails();
  await until(() => evaluate(`!!document.querySelector('${BOX} details.compose-details details.compose-save[data-compose-save]')`), "自分で書いて保存 drawn in 詳細");
  const parts = await evaluate(`(() => { const d = document.querySelector('${BOX} details.compose-details'); return { runners: !!d.querySelector('.runners select, .runners input.model'), fix: !!d.querySelector('[data-compose-fix]'), save: !!d.querySelector('details.compose-save[data-compose-save]') }; })()`) as { runners: boolean; fix: boolean; save: boolean };
  assert(parts.runners && parts.fix && parts.save, `詳細: ${JSON.stringify(parts)}`);

  // 6197 (d): [data-compose-fix] in 詳細 starts a 「直す: 」 Task
  known = await knownIds();
  await write("E2E ここを直して");
  await clickEl(`${BOX} [data-compose-fix]`);
  const fixed = await tasksAfter(known);
  assert(fixed.title.startsWith("直す: "), `fix: ${fixed.title}`);
  await until(() => starts.find((s) => s.prompt.includes("E2E ここを直して")), "the runner's prompt of the fix");
  result.fix = fixed.title;

  // 6199 (b): 自分で書いて保存 with kind PBI and a title → the Backlog lists it, no Task starts
  await openHome();
  await openDetails();
  const saveTitle = "PBI: 欄から保存した";
  const taskCount = (await tasks()).length;
  await until(() => evaluate(`!!document.querySelector('${BOX} details.compose-save')`), "自分で書いて保存 drawn");
  if (!(await evaluate(`document.querySelector('${BOX} details.compose-save').open`))) await clickEl(`${BOX} details.compose-save > summary`);
  await until(() => evaluate(`document.querySelector('${BOX} details.compose-save').open`), "自分で書いて保存 open");
  // the form's selects are the repository and the kind, in that order
  await evaluate(`(() => { const s = document.querySelectorAll('${BOX} details.compose-save select')[1]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'type:pbi'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await setField(`${BOX} details.compose-save input`, saveTitle);
  await clickText("手元に保存", `${BOX} details.compose-save`);
  await until(() => evaluate(`document.querySelector('${BOX} details.compose-save').textContent.includes('手元に保存しました')`), "the save answered");
  // a new Issue has no number until GitHub gives it one, so the list does not carry it: its local id (shown under the form) finds it
  const localId = await until(() => evaluate(`document.querySelector('${BOX} details.compose-save .backlog-made')?.getAttribute('data-local')`), "the made line under the form") as string;
  const saved = await until(async () => {
    for (const id of [libId, metaId]) {
      const r = await fetch(`${base}/api/backlog/${localId}?workspaceId=${id}`);
      if (r.status === 200) { const d = (await r.json()) as { issue: { title: string; labels: string[] } }; if (d.issue.title === saveTitle) return d.issue; }
    }
    return null;
  }, "the saved Issue by its local id");
  assert(saved.labels.includes("type:pbi"), `the saved Issue is a PBI: ${JSON.stringify(saved)}`);
  assert((await tasks()).length === taskCount, `saving started no Task: ${taskCount} -> ${(await tasks()).length}`);
  await clickText("Backlog", "nav");
  await until(() => evaluate(`!!document.querySelector('.backlog') && document.querySelector('.backlog').textContent.includes(${JSON.stringify(saveTitle)})`), "the Backlog lists the saved title");
  result.saved = saveTitle;

  // 6199 (c): a draft kept under the key the form reads opens 自分で書いて保存 with its kind, title and body
  const draft = JSON.stringify({ title: "下書きの題", body: "下書きの本文", kind: "type:pbi" });
  await openHome();
  // only under the first repository listed (what 自動 is): a read of any other key finds nothing
  const firstId = ((await (await fetch(`${base}/api/workspaces`)).json()) as Array<{ id: string }>)[0]!.id;
  const otherId = [metaId, libId].find((id) => id !== firstId)!;
  await evaluate(`localStorage.setItem('switchboard.backlog.text.new:' + ${JSON.stringify(firstId)}, ${JSON.stringify(draft)})`);
  await openHome();
  await openDetails();
  const drafted = await until(() => evaluate(`(() => { const f = document.querySelector('${BOX} details.compose-save'); if (!f || !f.open) return null; return { kind: f.querySelectorAll('select')[1]?.value, title: f.querySelector('input')?.value, body: f.querySelector('textarea')?.value }; })()`), "自分で書いて保存 opens on the draft") as { kind: string; title: string; body: string };
  assert(drafted.kind === "type:pbi" && drafted.title === "下書きの題" && drafted.body === "下書きの本文", `draft: ${JSON.stringify(drafted)}`);
  result.draft = drafted;

  // 自動 is the first repository listed: choosing another gives an empty form (its own draft), and going back to 自動 returns to the
  // first one, where the form's select and the key 詳細 reads to say a draft is kept both are
  const saveForm = `(() => { const f = document.querySelector('${BOX} details.compose-save'); return { repo: f.querySelectorAll('select')[0]?.value, title: f.querySelector('input')?.value, body: f.querySelector('textarea')?.value }; })()`;
  type SaveForm = { repo: string; title: string; body: string };
  const savedMark = `!!document.querySelector('${BOX} [data-compose-saved-draft]')`;
  await setField(`${BOX} .fields select`, otherId);
  const other = await until(async () => { const f = await evaluate(saveForm) as SaveForm; return f.repo === otherId ? f : null; }, "自分で書いて保存 follows the other repository") as SaveForm;
  assert(other.title === "" && other.body === "", `another repository has no draft: ${JSON.stringify(other)}`);
  await clickEl(`${BOX} details.compose-details > summary`);
  await until(() => evaluate(`!document.querySelector('${BOX} details.compose-details').open`), "詳細 closed");
  assert(!(await evaluate(savedMark)), "another repository: 詳細 does not say a draft is kept");
  await setField(`${BOX} .fields select`, "");
  const auto = await until(async () => { const f = await evaluate(saveForm) as SaveForm; return f.repo === firstId ? f : null; }, "自動 goes back to the first repository") as SaveForm;
  assert(auto.title === "下書きの題" && auto.body === "下書きの本文", `自動: ${JSON.stringify(auto)}`);
  assert(await evaluate(savedMark), "自動: 詳細 says the first repository's draft is kept");
  await openDetails();

  // the dialog opened over Home writes the same stored draft: Home's form, drawn before, shows what the dialog wrote
  // (it does not keep its older copy and write that back over it)
  const D = "dialog.feedback-dialog[open]";
  await evaluate(`document.querySelector('.rail-feedback').click()`);
  await until(() => evaluate(`!!document.querySelector('${D} details.compose-details')`), "the dialog over Home");
  await evaluate(`(() => { const d = document.querySelector('${D} details.compose-details'); if (!d.open) d.querySelector('summary').click(); })()`);
  await until(() => evaluate(`document.querySelector('${D} details.compose-save input')?.value === "下書きの題"`), "the dialog's 自分で書いて保存 on the same draft");
  await setField(`${D} details.compose-save input`, "ダイアログで直した題");
  const both = await until(() => evaluate(`(() => { const t = document.querySelector('${BOX} details.compose-save input')?.value; return t === "ダイアログで直した題" ? { home: t, body: document.querySelector('${BOX} details.compose-save textarea')?.value, stored: ${JSON.stringify([metaId, libId])}.map((id) => JSON.parse(localStorage.getItem('switchboard.backlog.text.new:' + id))) } : null; })()`), "Home's form follows the draft the dialog wrote") as { home: string; body: string; stored: Array<{ title: string; body: string } | null> };
  // the two forms are on the same workspace (the first one); its stored draft has the new title and still the body
  assert(both.body === "下書きの本文" && both.stored.filter((d) => d?.title === "ダイアログで直した題" && d?.body === "下書きの本文").length === 1, `the shared draft: ${JSON.stringify(both)}`);
  await evaluate(`document.querySelector('${D} [data-compose-cancel]').click()`);
  await until(() => evaluate(`!document.querySelector('dialog[open]')`), "the dialog closes");
  result.sharedDraft = both.home;

  // a save under way in the dialog does not clear what Home's form is given meanwhile: the POST is held (CDP Fetch) while Home is typed in
  const held: string[] = [];
  ws.addEventListener("message", (event) => {
    const m = JSON.parse(String(event.data));
    if (m.method !== "Fetch.requestPaused") return;
    const { requestId, request } = m.params as { requestId: string; request: { method: string; url: string } };
    if (request.method === "POST" && new URL(request.url).pathname === "/api/backlog") held.push(requestId);
    else void call("Fetch.continueRequest", { requestId });
  });
  await call("Fetch.enable", { patterns: [{ urlPattern: "*/api/backlog*", requestStage: "Request" }] });
  await evaluate(`document.querySelector('.rail-feedback').click()`);
  await until(() => evaluate(`!!document.querySelector('${D} details.compose-details')`), "the dialog over Home, again");
  await evaluate(`(() => { const d = document.querySelector('${D} details.compose-details'); if (!d.open) d.querySelector('summary').click(); })()`);
  await until(() => evaluate(`document.querySelector('${D} details.compose-save input')?.value === "ダイアログで直した題"`), "the dialog shows the draft");
  await clickText("手元に保存", `${D} details.compose-save`);
  await until(() => held.length === 1, "the dialog's POST is held");
  const typed = { title: "保存中に打った題", body: "保存中に打った本文" };
  await setField(`${BOX} details.compose-save input`, typed.title);
  await setField(`${BOX} details.compose-save textarea`, typed.body);
  await call("Fetch.continueRequest", { requestId: held[0]! });
  await until(() => evaluate(`document.querySelector('${D} details.compose-save').textContent.includes('手元に保存しました')`), "the held save answered");
  const after = await evaluate(`(() => ({ home: { title: document.querySelector('${BOX} details.compose-save input').value, body: document.querySelector('${BOX} details.compose-save textarea').value }, dialog: { title: document.querySelector('${D} details.compose-save input').value, body: document.querySelector('${D} details.compose-save textarea').value }, stored: JSON.parse(localStorage.getItem('switchboard.backlog.text.new:' + ${JSON.stringify(firstId)})) }))()`) as { home: typeof typed; dialog: typeof typed; stored: typeof typed };
  assert(after.home.title === typed.title && after.home.body === typed.body, `Home keeps what was typed during the save: ${JSON.stringify(after)}`);
  assert(after.stored?.title === typed.title && after.stored?.body === typed.body, `the stored draft is what was typed during the save: ${JSON.stringify(after)}`);
  assert(after.dialog.title === typed.title && after.dialog.body === typed.body, `the dialog shows that draft too: ${JSON.stringify(after)}`);
  // a save that fails: the dialog takes in what Home was given meanwhile, so typing in it afterwards does not write its older text back
  const saveFields = (sel: string) => `(() => { const f = document.querySelector('${sel} details.compose-save'); return { repo: f.querySelectorAll('select')[0]?.value, title: f.querySelector('input').value, body: f.querySelector('textarea').value, saving: f.querySelector('input').disabled }; })()`;
  type Fields = { repo: string; title: string; body: string; saving: boolean };
  await setField(`${D} details.compose-save input`, "失敗する保存");
  await clickText("手元に保存", `${D} details.compose-save`);
  await until(() => held.length === 2, "the dialog's second POST is held");
  const typedOnFail = { title: "失敗の間に打った題", body: "失敗の間に打った本文" };
  await setField(`${BOX} details.compose-save input`, typedOnFail.title);
  await setField(`${BOX} details.compose-save textarea`, typedOnFail.body);
  await call("Fetch.failRequest", { requestId: held[1]!, errorReason: "Failed" });
  const failed = await until(async () => { const f = await evaluate(saveFields(D)) as Fields; return f.saving ? null : f; }, "the failed save ends") as Fields;
  assert(failed.title === typedOnFail.title && failed.body === typedOnFail.body, `after a failed save the dialog shows what Home was given: ${JSON.stringify(failed)}`);
  await setField(`${D} details.compose-save input`, `${failed.title}!`);
  const afterFail = await until(async () => { const f = await evaluate(saveFields(BOX)) as Fields; return f.title === `${typedOnFail.title}!` ? f : null; }, "Home follows the dialog's next keystroke") as Fields;
  assert(afterFail.body === typedOnFail.body, `Home's body survives the failed save: ${JSON.stringify(afterFail)}`);

  // the instruction select goes back to 自動 while a save is under way: afterwards 自分で書いて保存 is on the first repository
  await setField(`${D} .fields select`, otherId);
  await until(async () => (await evaluate(saveFields(D)) as Fields).repo === otherId, "the dialog's 自分で書いて保存 follows the other repository");
  await setField(`${D} details.compose-save input`, "別のリポジトリに保存");
  await clickText("手元に保存", `${D} details.compose-save`);
  await until(() => held.length === 3, "the dialog's third POST is held");
  await setField(`${D} .fields select`, "");
  await call("Fetch.continueRequest", { requestId: held[2]! });
  const moved = await until(async () => { const f = await evaluate(saveFields(D)) as Fields; return f.saving ? null : f; }, "the third save ends") as Fields;
  assert(moved.repo === firstId, `自動 chosen during the save: 自分で書いて保存 is on ${moved.repo}, not ${firstId}`);
  await call("Fetch.disable");
  await evaluate(`document.querySelector('${D} [data-compose-cancel]').click()`);
  await until(() => evaluate(`!document.querySelector('dialog[open]')`), "the dialog closes, again");
  result.savedWhileTyped = after.stored;

  // the opened 詳細 (自分で書いて保存 open) at 390 and 1280: nothing runs sideways; the pictures go to SHOTS
  for (const width of [390, 1280]) {
    await call("Emulation.setDeviceMetricsOverride", { width, height: width === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: width === 390 });
    await until(() => evaluate(`window.innerWidth === ${width}`), `viewport ${width}`);
    await Bun.sleep(150);
    const over = await evaluate(`Math.max(document.documentElement.scrollWidth - window.innerWidth, (() => { const c = document.querySelector('${BOX}'); return c.scrollWidth - c.clientWidth; })())`) as number;
    assert(over <= 1, `at ${width}px the opened 詳細 runs sideways by ${over}`);
    // the two buttons sit on one row without a sideways run: they are looked at in the box's own picture
    const rows = await evaluate(`(() => { const a = document.querySelector('${BOX} [data-compose-backlog]').getBoundingClientRect(); const b = document.querySelector('${BOX} [data-compose-start]').getBoundingClientRect(); return { sameRow: Math.abs(a.top - b.top) < 4, wide: Math.min(a.width, b.width) }; })()`) as { sameRow: boolean; wide: number };
    assert(rows.sameRow && rows.wide >= 60, `at ${width}px the two buttons are on one row and readable: ${JSON.stringify(rows)}`);
    await evaluate(`document.querySelector('${BOX}').scrollIntoView({ block: 'start' })`);
    await Bun.write(join(shots, `compose-box-${width}.png`), Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await evaluate(`document.querySelector('${BOX} details.compose-save').scrollIntoView({ block: 'center' })`);
    const png = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    await Bun.write(join(shots, `compose-details-${width}.png`), Buffer.from(png.data, "base64"));
  }
  await call("Emulation.clearDeviceMetricsOverride");

  // 6197 (d), the other side: developSelf off → no 要望にしてすぐ直す in 詳細 for Switchboard itself (the box's 自動), but another repository keeps it
  const patched = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ developSelf: false }) });
  assert(patched.status === 200, `PATCH developSelf: ${patched.status}`);
  await openHome();
  await openDetails();
  await until(() => evaluate(`!!document.querySelector('${BOX} [data-compose-save]')`), "自分で書いて保存 is drawn");
  await Bun.sleep(500); // the form reads the setting once, after it is drawn
  assert(await evaluate(`!document.querySelector('${BOX} [data-compose-fix]') && !!document.querySelector('${BOX} [data-compose-save]')`), "with developSelf off there is no 要望にしてすぐ直す for Switchboard itself, and 自分で書いて保存 stays");
  // the same setting, another repository chosen: 要望にしてすぐ直す is there and its Task starts in that repository
  known = await knownIds();
  await write("E2E lib をすぐ直して", libId);
  await until(() => evaluate(`!!document.querySelector('${BOX} [data-compose-fix]')`), "要望にしてすぐ直す for another repository with developSelf off");
  await clickEl(`${BOX} [data-compose-fix]`);
  const libFix = await tasksAfter(known);
  assert(libFix.title.startsWith("直す: ") && libFix.workspaceId === libId, `fix on another repository: ${libFix.title} in ${libFix.workspaceId}`);
  await until(() => starts.find((s) => s.prompt.includes("E2E lib をすぐ直して")), "the runner's prompt of the fix on another repository");
  result.fixOtherRepo = libFix.title;

  // the instruction text stops at the API's limit, and the Home box and the dialog over it do not share one radio group
  await openHome();
  const maxLength = await evaluate(`document.querySelector('${BOX} textarea').maxLength`) as number;
  assert(maxLength === 20000, `textarea.maxLength is ${maxLength}`);
  await evaluate(`document.querySelector('.rail-feedback').click()`);
  await until(() => evaluate(`!!document.querySelector('${D} input[type=radio]')`), "the dialog's runner radios");
  const radioNames = await evaluate(`({ home: [...document.querySelectorAll('${BOX} input[type=radio]')].map(r => r.name), dialog: [...document.querySelectorAll('${D} input[type=radio]')].map(r => r.name) })`) as { home: string[]; dialog: string[] };
  assert(radioNames.home.length > 0 && radioNames.dialog.length > 0 && new Set(radioNames.home).size === 1 && new Set(radioNames.dialog).size === 1 && radioNames.home[0] !== radioNames.dialog[0], `radio names: ${JSON.stringify(radioNames)}`);
  await evaluate(`document.querySelector('${D} [data-compose-cancel]').click()`);
  await until(() => evaluate(`!document.querySelector('dialog[open]')`), "the dialog closes");
  result.radioNames = radioNames;

  // a repository registered after App read its list (the Backlog reads its own): the dialog opened from the Backlog narrowed to it shows it,
  // and 今すぐ始める / バックログに積む send that repository, not 自動. The page's re-read of the list is held, so the list stays without it.
  const extraDir = join(home, "extra");
  mkdirSync(extraDir);
  await openHome();
  await evaluate(`(() => { window.__holdWs = true; const real = window.fetch; window.fetch = (input, init) => (window.__holdWs && /\\/api\\/workspaces(\\?|$)/.test(String(input instanceof Request ? input.url : input)) && (init?.method ?? 'GET') === 'GET') ? new Promise(() => {}) : real(input, init); })()`);
  const added = await fetch(`${base}/api/workspaces`, { method: "POST", body: JSON.stringify({ path: extraDir, name: "extra" }) });
  assert(added.status === 200 || added.status === 201, `POST /api/workspaces: ${added.status}`);
  const extraId = (await added.json() as { id: string }).id;
  const openFromBacklog = async () => {
    await evaluate(`window.__holdWs = false`); // the Backlog reads its own list; App's stays as it was
    await clickText("Backlog", "nav");
    await until(() => evaluate(`!![...document.querySelectorAll('nav.backlog-ws button')].find(b => b.textContent.trim().startsWith('extra'))`), "the Backlog lists the new repository");
    await pressAt(await evaluate(`(() => { const b = [...document.querySelectorAll('nav.backlog-ws button')].find(b => b.textContent.trim().startsWith('extra')); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`), "the narrow to the new repository");
    await until(() => evaluate(`[...document.querySelectorAll('nav.backlog-ws button.on')].some(b => b.textContent.trim().startsWith('extra'))`), "narrowed to the new repository");
    await evaluate(`window.__holdWs = true`);
    await evaluate(`document.querySelector('.rail-feedback').click()`);
    await until(() => evaluate(`document.querySelector('${D} .fields select')?.value === ${JSON.stringify(extraId)}`), "the dialog shows the new repository");
    const listed = await evaluate(`[...document.querySelectorAll('${D} .fields select option')].filter(o => o.value === ${JSON.stringify(extraId)}).length`) as number;
    assert(listed === 1, `the new repository is offered once: ${listed}`);
    // the entry the form adds for a repository outside the list names it without a path; a listed one reads "name — path"
    const label = await evaluate(`document.querySelector('${D} .fields select option[value=${JSON.stringify(extraId)}]').textContent`) as string;
    assert(label === "extra", `the new repository is outside App's list: ${label}`);
  };
  known = await knownIds();
  await openFromBacklog();
  await setField(`${D} textarea`, "E2E 一覧の外から始める");
  await until(() => evaluate(`!document.querySelector('${D} [data-compose-start]').disabled`), "start enabled in the dialog");
  await clickEl(`${D} [data-compose-start]`);
  const startedExtra = await tasksAfter(known);
  assert(startedExtra.workspaceId === extraId, `今すぐ始める from a repository outside the list went to ${startedExtra.workspaceId}, not ${extraId}`);
  result.startExtra = startedExtra.workspaceId;
  known = await knownIds();
  await openFromBacklog();
  await setField(`${D} textarea`, "E2E 一覧の外に積む");
  await until(() => evaluate(`!document.querySelector('${D} [data-compose-backlog]').disabled`), "backlog button enabled in the dialog");
  await clickEl(`${D} [data-compose-backlog]`);
  const filedExtra = await tasksAfter(known);
  assert(filedExtra.title.startsWith("要望: ") && filedExtra.workspaceId === extraId, `バックログに積む from a repository outside the list: ${filedExtra.title} in ${filedExtra.workspaceId}`);
  result.backlogExtra = filedExtra.workspaceId;

  assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ ...result, consoleErrors: errors.length }));
  console.log(`screenshots: ${shots}`);
} finally {
  ws?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rmSync(home, { recursive: true, force: true });
}
