/**
 * Run after `bun run --cwd apps/web build`: bun scripts/backlog-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * The daemon's `gh` answers from packages/core/fixtures/backlog-graphql.json (the meta workspace, acme/app) and
 * backlog-graphql-2.json (a second registered workspace, acme/lib), so no GitHub access is needed.
 * SCREENSHOT=<file.png> also saves what the screen looked like; SCREENSHOT_DIR=<dir> saves the answer box of a waiting question, and of one with a permission sentence (390 and 1280 wide).
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWorkingStatus } from "../packages/protocol/src/index.ts";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";
import type { GhRunner } from "../packages/core/src/backlog-gh.ts";
import { importing, sending } from "../packages/core/fixtures/github-import.ts";
import type { RunnerAdapter, Settings } from "@switchboard/protocol";
import { choiceFor, choicePatch } from "@switchboard/protocol";
import { releaseBody } from "./parallel-guard.ts";

const fixtures = join(import.meta.dir, "..", "packages", "core", "fixtures");
const pages = JSON.parse(readFileSync(join(fixtures, "backlog-graphql.json"), "utf8")) as Array<{ data: { repository: { issues: { nodes: Array<{ number: number; labels: { nodes: Array<{ name: string }> } }> } } } }>;
const decisions = JSON.parse(readFileSync(join(fixtures, "backlog-decisions.json"), "utf8")) as { data: { repository: Record<string, { subIssues?: { nodes: Array<{ number: number; labels: { nodes: Array<{ name: string }> } }> } }> } };
const libPage = readFileSync(join(fixtures, "backlog-graphql-2.json"), "utf8");
// acme/app's Ready `#304` names the Task of its screen mockup (the fixture file stays as it is)
for (const p of pages) for (const n of p.data.repository.issues.nodes as Array<{ number: number; body?: string }>) if (n.number === 304) n.body += "\n**画面イメージ**: task_e2emock";
// and the question on acme/app's 判断待ち `#306` names it too, for the question's card
for (const c of (decisions.data.repository as unknown as Record<string, { comments?: { nodes: Array<{ body: string }> } }>).i306!.comments!.nodes) if (c.body.startsWith("## 判断待ち")) c.body += "\n**画面イメージ**: task_e2emock";
// a request in acme/lib, answered only while the backlog-next step runs: lib then has an item for each slot
const libWithRequest = (() => {
  const page = JSON.parse(libPage) as { data: { repository: { issues: { nodes: Array<Record<string, unknown>> } } } };
  page.data.repository.issues.nodes.push({ number: 308, title: "lib の要望", url: "https://github.com/acme/lib/issues/308", createdAt: "2026-09-20T00:00:00Z", updatedAt: "2026-09-20T00:00:00Z", body: "## 原文\n\n元の文\n\n## 派生 PBI\n（まだ無い）", labels: { nodes: [{ name: "type:request" }] }, subIssuesSummary: { total: 0, completed: 0 }, projectItems: { nodes: [] } });
  return JSON.stringify(page);
})();
let libRequest = false;
/** The open PRs of acme/app: `{ number, files, headRefName? }`. */
let openPulls: Array<Record<string, unknown>> = [];
const home = mkdtempSync(join(tmpdir(), "sb-backlog-e2e-"));
const libDir = join(home, "lib");
// acme/lib's `#306` waits on one question: an answer naming an older question's time is refused and leaves it as it is
const LIB_QUESTION_AT = "2026-09-28T04:00:00Z";
const LIB_QUESTION_AT_2 = "2026-09-28T06:00:00Z"; // a newer question on the same Issue, posted while an answer box for the first is open
const libQuestion = (body: string, createdAt: string) => JSON.stringify({ data: { repository: { i306: { comments: { nodes: [{ body, createdAt }] } }, i304: { comments: { nodes: [] } } } } });
let libComments = libQuestion("## 判断待ち\n**問い**: lib の置き場所をどちらにするか", LIB_QUESTION_AT);
mkdirSync(libDir);
let failing = false;
let delayMs = 0; // GitHub being slow
let writeDelayMs = (_cwd: string) => 0;
let graphqlCalls = 0;
const issueWrites: string[][] = [];
/** The states of the PRs / Issues a PBI waits for, as `issueOrPullRequest` answers; a number not here is not found. */
const waitStates: Record<string, { __typename: string; state: string; stateReason?: string; parent?: { number: number }; body?: string; headRefName?: string }> = {};
/** acme/app PR 12's head, which a permission sentence in an answer is for. */
let pr12Head = "1a2b3c4d5".padEnd(40, "0");
const gh: GhRunner = async (args, cwd) => {
  // a reason of kind other: the row shows it as it is and takes the repository variable; gh-login is backlogSync.test.ts's
  if (failing) return { code: 1, stdout: "", stderr: "unexpected response" };
  if (args[0] === "repo") return { code: 0, stdout: cwd === libDir ? "acme/lib true\n" : "acme/app true\n", stderr: "" };
  if (args[0] === "variable") return { code: 0, stdout: "https://github.com/users/acme/projects/11\n", stderr: "" };
  if (args[0] === "issue") {
    issueWrites.push(args);
    await Bun.sleep(writeDelayMs(cwd));
    // Like GitHub: once the label is off, the item is no longer needs-decision.
    if (args.includes("--remove-label")) {
      for (const p of pages) for (const n of p.data.repository.issues.nodes) if (String(n.number) === args[2]) n.labels.nodes = n.labels.nodes.filter((l) => l.name !== "needs-decision");
      for (const i of Object.values(decisions.data.repository)) for (const t of i.subIssues?.nodes ?? []) if (String(t.number) === args[2]) t.labels.nodes = t.labels.nodes.filter((l) => l.name !== "needs-decision");
    }
    return { code: 0, stdout: "", stderr: "" };
  }
  graphqlCalls++;
  await Bun.sleep(delayMs);
  // the flow card (/api/flow) reads the budget first: none left, so it stops there instead of throwing in the handler (which makes bun exit 1)
  if (args.some((a) => a.includes("rateLimit {"))) return { code: 0, stdout: '{"data":{"rateLimit":{"remaining":0,"cost":1}}}', stderr: "" };
  if (cwd === libDir) return { code: 0, stdout: args.some((a) => a.includes("comments(last:")) ? libComments : libRequest ? libWithRequest : libPage, stderr: "" };
  if (args.some((a) => a.includes("issueOrPullRequest"))) return { code: 0, stdout: JSON.stringify({ data: { repository: waitStates } }), stderr: "" };
  if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: JSON.stringify(decisions), stderr: "" };
  return { code: 0, stdout: JSON.stringify(args.includes("after=CURSOR1") ? pages[1] : pages[0]), stderr: "" };
};
delete process.env.SWITCHBOARD_PROJECT_URL;

// Stays running: a started stage Task keeps its row at 実行中.
const prompts: string[] = [];
const adapter: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  models: [{ value: "m-e2e", label: "m-e2e" }],
  permissionModes: [{ value: "default", label: "確認", description: "asks first" }, { value: "plan", label: "計画", description: "plans only" }, { value: "bypass", label: "全部飛ばす", description: "no confirmations", danger: true }],
  start(opts, emit) {
    prompts.push(opts.prompt);
    // waits on an approval, so the backlog's 承認待ち N 件 has something to count
    queueMicrotask(() => emit({ t: "permission.ask", id: `perm-e2e-${prompts.length}`, kind: "exec", tool: "Bash", input: { command: "ls" }, detail: "ls" }));
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    return { send() {}, respondPermission() {}, async abort() { exit(null); }, async close() { exit(0); }, exited };
  },
};
// Releases: the meta checkout is tagged v0.1.0 and a fake sb-rescue runs that commit, so no promotion waits
// until the last step tags v0.2.0. The fake checkout has no scripts/tag-ci.ts, so the tag CI answers `pass` through the server's `tagCi`
// option (the one the promotion tests use) instead of the app asking for a job it cannot start.
const repo = join(home, "app");
mkdirSync(repo);
// a stage start reads the candidate from the meta checkout (`ops-kit/processes/p0-pipeline.md`), as the backlog tests give their fake one (api-test-harness.ts's withProcesses)
cpSync(join(import.meta.dir, "../ops-kit/processes"), join(repo, "ops-kit/processes"), { recursive: true });
const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).stdout.toString().trim();
git("init", "-q");
git("commit", "-q", "--allow-empty", "-m", "feat: first (#1)");
git("tag", "v0.1.0");
const running = git("rev-parse", "HEAD");
const releaseHistory: Array<{ ts: number; action: string; from: string | null; to: string | null; ok: boolean; reason: string }> = [];
const promoted: string[] = [];
const rescue = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === "/api/status") return Response.json({ current: running, previous: null, state: "running", busy: null, lastError: null, history: releaseHistory });
  if (url.pathname === "/api/promote") { promoted.push(((await req.json()) as { commit: string }).commit); return Response.json({ started: "promote" }, { status: 202 }); }
  return new Response("no", { status: 404 });
} });
const rescueUrl = `http://127.0.0.1:${rescue.port}`;
const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0", SWITCHBOARD_REPO_ROOT: repo, SWITCHBOARD_RESCUE_URL: rescueUrl });
let projectUnreadable = false;
const imports = importing(sending(gh), () => openPulls);
const gated: GhRunner = async (args, cwd) => (projectUnreadable && cwd === libDir && args.some((a) => a.includes("ProjectV2FieldCommon{ name dataType }")) ? { code: 0, stdout: '{"data":{"repositoryOwner":{"projectV2":null}}}', stderr: "" } : imports(args, cwd));
const core = await startServer(cfg, [adapter, { ...adapter, id: "codex" }], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: gated, tagCi: async () => "pass", remoteHead: async (name, pr) => (name === "acme/app" && pr === 12 ? pr12Head : null) });
const base = `http://127.0.0.1:${core.server.port}`;
await fetch(`${base}/api/workspaces`, { method: "POST", body: JSON.stringify({ backlog: "github", path: libDir, name: "lib" }) });
await fetch(`${base}/api/backlog?refresh=1`); // both workspaces imported before the screen first reads what is stored
const metaName = core.db.listWorkspaces().find((w) => w.kind === "meta")!.name;
const libId = core.db.listWorkspaces().find((w) => w.name === "lib")!.id;
const metaId = core.db.listWorkspaces().find((w) => w.kind === "meta")!.id;
/** What a row's `#n` links to: the Issue's page in the app. */
const issuePage = (workspaceId: string, n: number) => `${base}/backlog/${workspaceId}/${n}`;
// that Task, with one HTML mockup
{
  const at = Date.now() - 60_000;
  const metaWs = core.db.listWorkspaces().find((w) => w.kind === "meta")!;
  core.db.insertTask({ id: "task_e2emock", workspaceId: metaWs.id, title: "画面イメージを作る Task", stage: null, runner: "claude", cwd: home, scope: [home], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, forkOf: null, forkSeq: null, forkTurn: null, shadowOf: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at });
  await Bun.write(join(home, "e2emock.html"), `<!doctype html><meta charset="utf-8"><body><p>e2e mockup body</p></body>`);
  const r = await fetch(`${base}/api/tasks/task_e2emock/artifacts`, { method: "POST", body: JSON.stringify({ source: join(home, "e2emock.html"), title: "画面イメージ: e2e" }) });
  if (r.status !== 201) throw new Error(`mockup artifact: ${r.status}`);
}
// a comment goes to GitHub only after its 60 s send window (SEND_DELAY_MS), and the label off after it
const SEND_WAIT_MS = 90_000;
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until<T>(fn: () => T | Promise<T>, label: string, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value as NonNullable<T>; await Bun.sleep(50); }
  throw new Error(`Timeout: ${label}`);
}

const profile = join(home, "chrome");
const chrome = Bun.spawn([process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1200,1400", "about:blank"], { stdout: "ignore", stderr: "ignore" });
let ws: WebSocket | undefined;
try {
  const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; } }, "Chrome port");
  // the port file can come before the page: wait for the page in /json/list
  const pageUrl = await until(async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>).find((t) => t.type === "page")?.webSocketDebuggerUrl ?? null, "Chrome page");
  ws = new WebSocket(pageUrl);
  await new Promise<void>((resolve, reject) => { ws!.onopen = () => resolve(); ws!.onerror = () => reject(new Error("CDP socket failed")); });
  let seq = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const errors: unknown[] = [];
  let closedReads = 0; // every read of the closed list over the whole run
  let asksReads = 0; // every read of the asks list over the whole run
  let onPaused: ((p: { requestId: string; request: { method: string; url: string } }) => Promise<void>) | null = null;
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data));
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p?.reject(new Error(JSON.stringify(m.error))) : p?.resolve(m.result); }
    if (m.method === "Log.entryAdded" && m.params.entry.source === "security") errors.push(m);
    if (m.method === "Fetch.requestPaused") void onPaused?.(m.params);
    if (m.method === "Network.requestWillBeSent" && new URL(m.params.request.url).pathname === "/api/backlog/closed") closedReads++;
    if (m.method === "Network.requestWillBeSent" && new URL(m.params.request.url).pathname === "/api/asks") asksReads++;
    if (m.method === "Runtime.exceptionThrown" || (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")) errors.push(m);
  };
  const call = (method: string, params: object = {}): Promise<any> => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws!.send(JSON.stringify({ id, method, params })); });
  const callIn = (sessionId: string, method: string, params: object = {}): Promise<any> => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws!.send(JSON.stringify({ id, method, params, sessionId })); });
  const evaluate = async (expression: string) => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  /** Opens the folded Settings card with this title, once Settings has drawn it: a card shows only its title until opened. */
  const openSettingsCard = (title: string) => until(() => evaluate(`(() => { const d = [...document.querySelectorAll('.settings details.card')].find((d) => d.querySelector('summary').textContent.trim() === ${JSON.stringify(title)}); if (d) d.open = true; return !!d; })()`), `the ${title} card`);
  /**
   * Presses the button `find` (a JS expression) returns, once it has stayed where it is: a line that arrives later
   * (承認待ち N 件 →) moves the rows, and a click between measuring and pressing lands on whatever moved in. So
   * measure, wait 100ms, measure again, and press only when the point is the same and still hits the button.
   */
  const press = async (find: string, label: string) => {
    const at = `(() => { const b = ${find}; if (!b || b.disabled) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; return b.contains(document.elementFromPoint(x, y)) ? { x, y } : null; })()`;
    const point = await until(async () => {
      const first = await evaluate(at) as { x: number; y: number } | null;
      if (!first) return null;
      await Bun.sleep(100);
      const second = await evaluate(at) as { x: number; y: number } | null;
      return second && second.x === first.x && second.y === first.y ? second : null;
    }, label);
    await call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  };
  const click = (label: string) => press(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`, `clickable ${label}`);
  /** The header's Workspace scope (the Backlog has no switch of its own): its options read "<name> <count>". */
  const tab = async (name: string) => { await evaluate(`[...document.querySelectorAll('.scope-chip')].find(o => o.textContent.trim().startsWith(${JSON.stringify(name)})).click()`); };
  /** Back on the backlog, the last list shows first; read = the new one has replaced it. */
  const read = `!!document.querySelector('.backlog') && !/読み込み中|取り込み中/.test(document.querySelector('.backlog .head .hint')?.textContent ?? '')`;
  await call("Runtime.enable");
  await call("Log.enable");
  await call("Page.enable");
  await call("Network.enable");
  // a list row is one line, its details under ▶: once window.__openRows is set (after the closed rows are read
  // below), every list row is opened as it appears, so the scenes after read the details the row had before
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `new MutationObserver(() => { if (window.__openRows) for (const b of document.querySelectorAll('[data-open-row][aria-expanded="false"]')) b.click(); }).observe(document, { childList: true, subtree: true });` });
  await call("Page.navigate", { url: base });
  await until(() => evaluate(`!!document.querySelector('.rail')`), "Rail");

  await Bun.sleep(1000); // the app's own first read of the asks is done
  const asksBefore = asksReads;
  await click("Backlog");
  await until(() => evaluate(`document.querySelectorAll('.backlog section[data-stage]').length === 6`), "stage cards");
  // the questions' cards draw from the backlog's own list: opening the Backlog reads the asks list no more as the cards grow
  await Bun.sleep(1000);
  const cards = await evaluate(`document.querySelectorAll('section[data-stage="needs-decision"] .decision').length`) as number;
  const asksOpening = asksReads - asksBefore;
  assert(cards >= 2 && asksOpening < cards, `/api/asks reads on opening the Backlog with ${cards} questions: ${asksOpening}`);
  const cardMockups = await evaluate(`[...document.querySelectorAll('section[data-stage="needs-decision"] .decision button.mockup')].map(b => b.textContent.trim())`) as string[];
  assert(JSON.stringify(cardMockups) === JSON.stringify(["画面イメージ: e2e"]), `the question card's mockups: ${JSON.stringify(cardMockups)}`);
  console.log(`question cards: ${JSON.stringify({ cards, asksOpening, mockups: cardMockups })}`);
  // no promotion waits: the newest tag is what runs
  assert(!(await evaluate(`!!document.querySelector('.backlog .promotion')`)), "no promotion line while the newest tag runs");
  const columns = await evaluate(`Object.fromEntries([...document.querySelectorAll('.backlog section[data-stage]')].map(s => [s.dataset.stage, [...s.querySelectorAll('.backlog-item a')].map(a => a.textContent.split(' ')[0])]))`) as Record<string, string[]>;
  // acme/lib's Ready `#304` and 判断待ち `#306` sit next to acme/app's; the workspaces come repo first, meta last;
  // in a workspace the newest created first
  const expected = { "needs-decision": ["#306", "#306"], request: ["#302"], "needs-tasks": ["#303"], ready: ["#304", "#304"], "in-progress": ["#305", "#307", "#308"], derived: ["#301"] };
  assert(JSON.stringify(columns) === JSON.stringify(expected), `columns: ${JSON.stringify(columns)}`);
  // 閉じた: not read until it is chosen → chosen → narrowed by title → a row's page → ← Backlog keeps the choice and the search
  assert(closedReads === 0, `closed list read before it was chosen: ${closedReads}`);
  {
    const closedIssue = (number: number, title: string, stateReason: string, type: string, closedAt: string) => ({ objectKind: "issue" as const, externalId: `I_closed_${number}`, fetchState: "fetched" as const, remote: { number, title, url: `https://github.com/acme/app/issues/${number}`, state: "CLOSED" as const, stateReason: stateReason as "COMPLETED" | "NOT_PLANNED", body: `閉じた #${number} の本文`, labels: [type], milestone: null, parent: null, subIssues: [], createdAt: "2026-09-01T00:00:00Z", updatedAt: closedAt, closedAt } });
    core.db.putBacklogSnapshot(core.db.getWorkspaceBacklogSource(core.db.listWorkspaces().find((w) => w.kind === "meta")!.id)!, { records: [closedIssue(901, "PBI: 同期の見本", "COMPLETED", "type:pbi", "2026-09-20T00:00:00Z"), closedIssue(902, "やめた要望", "NOT_PLANNED", "type:request", "2026-09-21T00:00:00Z")], cursor: null, syncedAt: Date.now() });
  }
  const closedNumbers = () => evaluate(`[...document.querySelectorAll('.backlog .closed-row')].map(r => r.querySelector('a').textContent + (r.querySelector('.mark') ? ' ' + r.querySelector('.mark').textContent : ''))`) as Promise<string[]>;
  const rowsAre = (want: string[], label: string) => until(async () => (JSON.stringify(await closedNumbers()) === JSON.stringify(want) ? true : null), label);
  await click("Backlog");
  await until(() => evaluate(read), "the backlog before 閉じた");
  await evaluate(`document.querySelector('.backlog details.backlog-view').open = true`);
  await press(`[...document.querySelectorAll('.backlog .backlog-view .chip')].find(b => b.textContent.trim() === '閉じた')`, "閉じた");
  await rowsAre(["#902 やらない", "#901"], "the closed rows, the newest closed first");
  assert(closedReads === 1, `closed list reads once chosen: ${closedReads}`);
  assert(!(await evaluate(`!!document.querySelector('.backlog section[data-stage], .backlog .queue-list, .backlog [data-select]')`)), "no stage cards, queue or row boxes while 閉じた");
  await evaluate(`(() => { const i = document.querySelector('.backlog .backlog-search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '同期'); i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.backlog details.backlog-view').open = false; })()`);
  await rowsAre(["#901"], "narrowed by title");
  await press(`document.querySelector('.backlog .closed-row a')`, "the closed row's number");
  await until(() => evaluate(`location.pathname.endsWith('/901') && !!document.querySelector('.issue-page')?.textContent.includes('閉じた #901 の本文')`), "the closed Issue's page");
  await click("← Backlog");
  await rowsAre(["#901"], "閉じた and the search after ← Backlog");
  const closedSummary = await evaluate(`document.querySelector('.backlog-view-line').textContent`) as string;
  assert(closedSummary === "閉じた · 「同期」 元に戻す", `summary: ${closedSummary}`);
  await until(() => closedReads === 2 || null, "read again on coming back");
  await click("再読込");
  await until(() => closedReads === 3 || null, "read again by 再読込");
  await press(`document.querySelector('.backlog-view-line button')`, "元に戻す");
  await until(() => evaluate(`!!document.querySelector('.backlog section[data-stage], .backlog .queue-list') && !document.querySelector('.backlog-closed')`), "元に戻す goes back to the open rows");
  console.log(`closed list: reads ${closedReads}, summary ${closedSummary}`);

  const row = await evaluate(`(() => { const r = [...document.querySelectorAll('section[data-stage="in-progress"] .backlog-item')].find(r => r.querySelector('a').href.endsWith('/305')); const a = r.querySelector('a'); return { text: r.textContent, href: a.href, target: a.target, rel: a.rel }; })()`);
  assert(row.text.includes("PBI: 実装中の PBI") && row.text.includes("Task 1/3") && row.text.includes("SP 5 · P0"), `row: ${row.text}`);
  assert(row.href === issuePage(metaId, 305) && row.target === "", `link: ${JSON.stringify(row)}`);
  assert(!(await evaluate(`document.querySelector('section[data-stage="request"] .backlog-item').textContent.includes('Task')`)), "a request has no Task count");
  // each row names its workspace, and every workspace's rows have their stage buttons
  const readyRows = (await evaluate(`[...document.querySelectorAll('section[data-stage="ready"] .backlog-item')].map(r => ({ ws: r.querySelector('.workspace')?.textContent, href: r.querySelector('a').href, buttons: [...r.querySelectorAll('button')].map(b => b.textContent) }))`) as Array<{ ws: string; href: string; buttons: string[] }>).sort((a, b) => Number(a.ws === "lib") - Number(b.ws === "lib"));
  // closed: the row is its line only — the ▶ and its stage button, no details under it
  const closedRows = await evaluate(`(() => { const rows = [...document.querySelectorAll('.backlog .backlog-listrow')]; return rows.length > 0 && rows.every(r => r.querySelector('[data-open-row]')?.getAttribute('aria-expanded') === 'false') && !document.querySelector('.backlog .backlog-row-detail, .backlog-listrow .backlog-syncline, .backlog-listrow .backlog-editor'); })()`);
  assert(closedRows, "list rows start closed, without their details");
  const workspaceNames = readyRows.map((r) => r.ws);
  assert(JSON.stringify(readyRows) === JSON.stringify([
    { ws: metaName, href: issuePage(metaId, 304), buttons: ["▶", "実装する"] },
    { ws: "lib", href: issuePage(libId, 304), buttons: ["▶", "実装する"] },
  ]), `ready rows: ${JSON.stringify(readyRows)}`);
  await evaluate(`window.__openRows = true; for (const b of document.querySelectorAll('[data-open-row][aria-expanded="false"]')) b.click()`);
  await until(() => evaluate(`!document.querySelector('[data-open-row][aria-expanded="false"]') && !!document.querySelector('.backlog .backlog-row-detail')`), "list rows opened");
  // the screen mockup under acme/app's Ready `#304` — one button; no other row has one; pressed it opens the HTML, again it closes
  const mockupsOf304 = `(() => { const r = [...document.querySelectorAll('section[data-stage="ready"] .backlog-item')].find(r => r.querySelector('a').href === '${issuePage(metaId, 304)}'); return r?.closest('.backlog-listrow')?.querySelector('.mockups') ?? null; })()`;
  const mockupButtons = await evaluate(`[...(${mockupsOf304})?.querySelectorAll('button.mockup') ?? []].map(b => b.textContent.trim())`) as string[];
  assert(JSON.stringify(mockupButtons) === JSON.stringify(["画面イメージ: e2e"]), `#304 mockups: ${JSON.stringify(mockupButtons)}`);
  assert(await evaluate(`[...document.querySelectorAll('.backlog .mockups')].filter(m => !m.closest('.decision')).length === 1 && (${mockupsOf304}).querySelector('.hint').textContent === '画面イメージ'`), "only #304's row has mockups");
  /** The text inside the opened mockup's frame: a sandboxed frame is a process of its own, read over its CDP target. */
  const mockupText = async () => {
    const src = await until(() => evaluate(`(${mockupsOf304}).querySelector('iframe.art-frame')?.src ?? null`) as Promise<string | null>, "the opened mockup's frame");
    return until(async () => {
      const target = ((await call("Target.getTargets")).targetInfos as Array<{ type: string; url: string; targetId: string }>).find((t) => t.type === "iframe" && t.url === src);
      if (!target) return null;
      const { sessionId } = await call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      try {
        return ((await callIn(sessionId, "Runtime.evaluate", { expression: "document.body?.innerText ?? ''", returnByValue: true })).result.value as string) || null;
      } finally {
        await call("Target.detachFromTarget", { sessionId });
      }
    }, "the mockup's text in its frame");
  };
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const pressMockup = () => press(`(${mockupsOf304})?.querySelector('button.mockup')`, "#304's mockup button");
  const mockupShot = async (width: number) => {
    if (!process.env.SCREENSHOT) return;
    await evaluate(`(${mockupsOf304}).previousElementSibling.previousElementSibling.scrollIntoView({ block: "start" })`);
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await Bun.write(process.env.SCREENSHOT.replace(/\.png$/, "") + `-mockup-${width}.png`, Buffer.from(shot.data, "base64"));
  };
  await pressMockup();
  const mockupOpened = await mockupText();
  assert(mockupOpened.includes("e2e mockup body") && (await evaluate(`(${mockupsOf304}).querySelector('button.mockup').getAttribute('aria-pressed') === 'true'`)), `#304 mockup: ${mockupOpened}`);
  await mockupShot(1280);
  await pressMockup();
  await until(() => evaluate(`!(${mockupsOf304}).querySelector('iframe.art-frame')`), "#304 mockup closes");
  // at 390px the button stays on screen, and opened the page does not scroll sideways (here, before the steps that
  // start Tasks, so the check does not hang on them)
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await until(() => evaluate(`${read} && !!(${mockupsOf304})`), "backlog at 390px with #304's mockup");
  const mockup390 = await evaluate(`(() => { const b = (${mockupsOf304})?.querySelector('button.mockup'); return b && b.getBoundingClientRect().right; })()`) as number | null;
  assert(mockup390 !== null && mockup390 <= 390, `#304 mockup button at 390px: ${mockup390}`);
  await pressMockup();
  assert((await mockupText()).includes("e2e mockup body"), "#304 mockup opened at 390px");
  const mockupScroll390 = await evaluate("document.documentElement.scrollWidth") as number;
  assert(mockupScroll390 <= 390, `#304 mockup opened scrolls sideways at 390px (${mockupScroll390})`);
  await mockupShot(390);
  await pressMockup();
  await until(() => evaluate(`!(${mockupsOf304}).querySelector('iframe.art-frame')`), "#304 mockup closes at 390px");
  // 390px: the search is on the Backlog's head row, so a number finds its row with 表示 closed and 元に戻す
  // brings the rows back; a request row keeps its two buttons on screen, and each button and box is 32px or more to press
  {
    const rowCount = () => evaluate(`document.querySelectorAll('.backlog .backlog-listrow').length`) as Promise<number>;
    const rowsBefore = await rowCount();
    assert(rowsBefore > 1, `rows before the search: ${rowsBefore}`);
    assert(!(await evaluate(`document.querySelector('.backlog details.backlog-view').open`)), "表示 is closed for the search");
    await evaluate(`(() => { const i = document.querySelector('.backlog .head .backlog-search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '302'); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => ((await rowCount()) === 1 ? true : null), "the number leaves one row with 表示 closed");
    const found = await evaluate(`document.querySelector('.backlog .backlog-listrow').textContent`) as string;
    assert(found.includes("#302"), `searched row: ${found}`);
    await press(`document.querySelector('.backlog .backlog-view-line button')`, "元に戻す after the search");
    await until(async () => ((await rowCount()) === rowsBefore ? true : null), "元に戻す brings the rows back");
    const tapBoxes = await evaluate(`(() => { const s = document.querySelector('section[data-stage="request"]'); if (!s) return null; return [...s.querySelectorAll('.backlog-item button, .backlog-item .select-hit')].map((e) => { const r = e.getBoundingClientRect(); return { what: e.matches('button') ? e.textContent.trim() : 'select', w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) }; }); })()`) as Array<{ what: string; w: number; h: number; right: number }> | null;
    if (!tapBoxes) throw new Error("no request row at 390px");
    const names = tapBoxes.map((b) => b.what);
    assert(names.includes("PBI にする") && names.includes("直行で直す") && names.includes("select"), `request row at 390px: ${JSON.stringify(tapBoxes)}`);
    assert(tapBoxes.every((b) => b.w >= 32 && b.h >= 32 && b.right <= 390), `request row boxes at 390px: ${JSON.stringify(tapBoxes)}`);
    // the 表示 panel opens under the head's first line (not over the search), and a request row's height is read for the screen count
    await evaluate(`document.querySelector('.backlog details.backlog-view').open = true`);
    const panel = await evaluate(`(() => { const p = document.querySelector('.backlog .backlog-view-body').getBoundingClientRect(); const s = document.querySelector('.backlog .backlog-search').getBoundingClientRect(); return { panelTop: Math.round(p.top), searchBottom: Math.round(s.bottom), panelRight: Math.round(p.right) }; })()`) as { panelTop: number; searchBottom: number; panelRight: number };
    assert(panel.panelTop >= panel.searchBottom && panel.panelRight <= 390, `表示 panel at 390px: ${JSON.stringify(panel)}`);
    await evaluate(`document.querySelector('.backlog details.backlog-view').open = false`);
    const rowHeights = await evaluate(`[...document.querySelectorAll('section[data-stage="request"] .backlog-listrow')].map((r) => Math.round(r.getBoundingClientRect().height))`) as number[];
    console.log(`search at 390px: ${JSON.stringify({ rowsBefore, found: found.trim(), tapBoxes, panel, rowHeights })}`);
  }
  await call("Emulation.clearDeviceMetricsOverride");
  console.log(`mockups (#2296): ${JSON.stringify({ buttons: mockupButtons, opened: mockupOpened.trim(), button390Right: mockup390, scroll390: mockupScroll390 })}`);
  // acme/lib's 判断待ち has its own answer box too (the answer names its workspace)
  const libDecision = await evaluate(`(() => { const c = [...document.querySelectorAll('section[data-stage="needs-decision"] .decision-card')].find(c => c.querySelector('a').href.includes('/backlog/${libId}/')); return { textarea: !!c.querySelector('textarea'), button: !!c.querySelector('button'), text: c.textContent }; })()`) as { textarea: boolean; button: boolean; text: string };
  assert(libDecision.textarea && libDecision.button && libDecision.text.includes("lib"), `lib decision: ${JSON.stringify(libDecision)}`);

  // the header's scope: the Backlog has no Workspace subtabs; one Workspace shows its rows only
  assert(!(await evaluate(`!!document.querySelector('.backlog-ws')`)), "the Backlog has no Workspace subtabs");
  const wsTabs = await evaluate(`[...document.querySelectorAll('.scope-chip')].map(o => o.textContent.trim())`) as string[];
  assert(wsTabs.some((o) => o.startsWith("lib")) && wsTabs.some((o) => o.startsWith(metaName)) && wsTabs[0]!.startsWith("すべて"), `scope options: ${JSON.stringify(wsTabs)}`);
  await tab(metaName);
  await until(() => evaluate(`[...document.querySelectorAll('.backlog .backlog-item a')].every(a => a.href.includes('/backlog/${metaId}/')) && document.querySelectorAll('section[data-stage="ready"] .backlog-item').length === 1`), "meta rows only");
  const workspaceSwitch = wsTabs.length;

  const before = graphqlCalls;
  await click("再読込");
  await until(() => graphqlCalls > before, "再読込 asks GitHub again");

  // the header card holds no new-Issue form and no 要望を登録: a request is written in the 指示 dialog (＋ 指示)
  const headerCard = await evaluate(`(() => { const c = document.querySelector('main.backlog > section.card:first-of-type'); return { found: !!c, newForms: c ? c.querySelectorAll('details.backlog-new').length : -1, fileRequest: c ? [...c.querySelectorAll('button')].filter(b => b.textContent.trim() === '要望を登録').length : -1 }; })()`) as { found: boolean; newForms: number; fileRequest: number };
  assert(headerCard.found && headerCard.newForms === 0 && headerCard.fileRequest === 0, `header card: ${JSON.stringify(headerCard)}`);
  await click("＋ 指示");
  await until(() => evaluate(`!!document.querySelector('dialog.feedback-dialog[open]')`), "feedback dialog");
  const feedbackOpened = true;
  await until(() => evaluate(`!![...document.querySelectorAll('dialog.feedback-dialog[open] button')].find(b => b.textContent.trim() === "バックログに積む")`), "the dialog's バックログに積む");
  // the dialog's own: `#307`'s row has a やめる/閉じる too
  await press(`[...document.querySelectorAll('dialog.feedback-dialog[open] button')].find(b => b.textContent.trim() === "やめる")`, "the dialog's やめる");
  await until(() => evaluate(`!document.querySelector('dialog.feedback-dialog[open]')`), "the dialog closes");

  // A row's stage button: Ready → 実装する → the Task screen → back on the backlog the row says 実行中
  const buttons = await evaluate(`Object.fromEntries([...document.querySelectorAll('.backlog section[data-stage]')].map(s => [s.dataset.stage, [...s.querySelectorAll('.backlog-item button:not([data-open-row])')].map(b => b.textContent)]))`) as Record<string, string[]>;
  const expectedButtons = { "needs-decision": [], request: ["PBI にする", "直行で直す"], "needs-tasks": ["Task に分解"], ready: ["実装する"], "in-progress": ["状況を確認", "状況を確認", "閉じる", "状況を確認"], derived: [] };
  assert(JSON.stringify(buttons) === JSON.stringify(expectedButtons), `buttons: ${JSON.stringify(buttons)}`);
  await click("実装する");
  const startedTitle = await until(() => evaluate(`document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].map(e => e.textContent.trim()).find(t => t.startsWith('#304 実装: ')) ?? null`), "Task screen");
  assert(prompts[0]?.includes("/pbi-complete 304"), `prompt: ${prompts[0]}`);
  await click("Backlog");
  // the screen first shows the list from before the start, not yet loading (`read` holds for that frame): wait for 実行中
  await until(() => evaluate(`${read} && [...document.querySelectorAll('section[data-stage="ready"] .backlog-item button:not([data-open-row])')].some(b => /^(実行中|承認待ち)（/.test(b.textContent))`), "backlog again with the row 実行中");
  const readyButtons = await evaluate(`[...document.querySelectorAll('section[data-stage="ready"] .backlog-item button:not([data-open-row])')].map(b => b.textContent)`) as string[];
  const rowShowsRunning = readyButtons.length === 1 && /^(実行中|承認待ち)（/.test(readyButtons[0]!); // activeTaskLine: 承認待ち / 実行中 with since when
  assert(rowShowsRunning, `ready row: ${JSON.stringify(readyButtons)}`);
  // the started Task waits on an approval: 承認待ち 1 件 → opens the Schedules screen (its queue), then back
  await until(() => evaluate(`[...document.querySelectorAll('.backlog button')].some(b => b.textContent.trim() === '承認待ち 1 件 →')`), "承認待ち 1 件");
  await click("承認待ち 1 件 →");
  await until(() => evaluate(`!document.querySelector('.backlog')`), "承認待ち opens Schedules");
  await click("Backlog");
  await until(() => evaluate(`${read} && !!document.querySelector('section[data-stage="ready"] .backlog-item') && [...document.querySelectorAll('.backlog button')].some(b => b.textContent.trim() === '承認待ち 1 件 →')`), "backlog after 承認待ち");
  const approvalsLink = true;
  await press(`[...document.querySelectorAll('section[data-stage="ready"] .backlog-item button:not([data-open-row])')].find(b => /^(実行中|承認待ち)（/.test(b.textContent))`, "the row's running Task");
  await until(() => evaluate(`!document.querySelector('.backlog')`), "実行中 opens the Task");
  await click("Backlog");
  await until(() => evaluate(`${read} && !!document.querySelector('section[data-stage="ready"] .backlog-item')`), "backlog once more");

  // 判断待ち: the question as plain text, an answer → ## 回答 + label off → the item leaves the column
  const question = await evaluate(`document.querySelector('section[data-stage="needs-decision"] pre.wrap')?.textContent ?? ""`) as string;
  const decisionShown = question.startsWith("## 判断待ち\n**問い**: 保存先をどちらにするか") && question.includes("- B: ファイル");
  assert(decisionShown, `question: ${question}`);
  if (process.env.SCREENSHOT) {
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await Bun.write(process.env.SCREENSHOT, Buffer.from(shot.data, "base64"));
  }
  await evaluate(`document.querySelector('section[data-stage="needs-decision"] details.decision').open = true`); // 問いと回答欄は畳まれている
  await evaluate(`document.querySelector('section[data-stage="needs-decision"] textarea').focus()`);
  await call("Input.insertText", { text: "B で。移行は不要" });
  await click("回答する");
  // only acme/app's `#306` leaves; acme/lib's `#306` (same number) stays
  await until(() => evaluate(`document.querySelectorAll('section[data-stage="needs-decision"] .backlog-item a').length === 0`), "answered item leaves");
  await tab("すべて");
  await until(() => evaluate(`(() => { const links = [...document.querySelectorAll('section[data-stage="needs-decision"] .backlog-item a')].map(a => a.href); return links.length === 1 && links[0] === '${issuePage(libId, 306)}'; })()`), "the other workspace's stays");
  // kept at once, then sent to GitHub: the comment, then the label off
  await until(() => issueWrites.length >= 2 || null, "the answer sent", SEND_WAIT_MS);
  const ghCalls = issueWrites.map((a) => a.slice(0, 3).join(" ") + (a.includes("--remove-label") ? " --remove-label " + a[a.indexOf("--remove-label") + 1] : ""));
  const answered = JSON.stringify(issueWrites[0]) === JSON.stringify(["issue", "comment", "306", "-R", "acme/app", "--body", "## 回答\n\nB で。移行は不要"]) && ghCalls[1] === "issue edit 306 --remove-label needs-decision";
  assert(answered, `gh: ${JSON.stringify(issueWrites)}`);
  // an answer to a question that is no longer the one on GitHub (an older time than acme/lib `#306`'s question) is 409,
  // and `#306`'s question stays as it was: still 判断待ち with the same question
  const libDecisionOf = async () => ((await (await fetch(`${base}/api/backlog`)).json()) as { items: Array<{ workspaceId: string; number: number; stage: string; decision?: { at: string } | null }> }).items.find((i) => i.workspaceId === libId && i.number === 306);
  const libBefore = await libDecisionOf();
  assert(libBefore?.stage === "needs-decision" && libBefore.decision?.at === LIB_QUESTION_AT, `lib #306 before the stale answer: ${JSON.stringify(libBefore)}`);
  const staleAnswer = await fetch(`${base}/api/backlog/306/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: libId, text: "古い問いへの回答", at: "2026-09-27T04:00:00Z" }) });
  const staleStatus = staleAnswer.status;
  assert(staleStatus === 409, `the stale answer to lib #306: ${staleStatus} ${await staleAnswer.text()}`);
  const libAfter = await libDecisionOf();
  assert(libAfter?.stage === "needs-decision" && libAfter.decision?.at === LIB_QUESTION_AT, `lib #306 after the stale answer: ${JSON.stringify(libAfter)}`);
  console.log(`stale answer: ${JSON.stringify({ status: staleStatus, decisionAt: libAfter?.decision?.at })}`);

  // the same through the screen: the answer box of lib `#306` is open with a text typed for the first question, a newer
  // question arrives on GitHub (the screen is not told: its reads of the list answer what they answered when the box was
  // opened), and 回答する sends the first question's time. The reply is 409, the screen says so, nothing is written to
  // GitHub, and once the screen reads again the newer question is what it shows.
  const libBox = `document.querySelector('section[data-stage="needs-decision"] details.decision')`;
  await evaluate(`${libBox}.open = true`);
  await evaluate(`${libBox}.querySelector('textarea').focus()`);
  await call("Input.insertText", { text: "古い問いへの回答（画面から）" });
  const boxShots = process.env.SCREENSHOT_DIR;
  if (boxShots) {
    for (const [prefix, width, height, mobile] of [["390", 390, 844, true], ["1280", 1280, 900, false]] as const) {
      await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      await Bun.sleep(300);
      // the card from its Issue title down, so the title is in the frame too
      await evaluate(`${libBox}.closest('.decision-card').scrollIntoView({ block: 'start' })`);
      const png = await call("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(boxShots, `${prefix}-answer-box.png`), Buffer.from(png.data, "base64"));
    }
    await call("Emulation.clearDeviceMetricsOverride");
  }
  await evaluate(`(async () => { const f = window.fetch.bind(window); window.__realFetch = f; const kept = await (await f('/api/backlog')).text(); window.__answerReplies = []; window.fetch = async (...a) => { const u = String(a[0]); if (u === '/api/backlog' && (!a[1] || !a[1].method || a[1].method === 'GET')) return new Response(kept, { status: 200, headers: { 'content-type': 'application/json' } }); if (!u.includes('/api/backlog/306/answer')) return f(...a); try { const r = await f(...a); window.__answerReplies.push({ status: r.status, body: await r.clone().text() }); return r; } catch (e) { window.__answerReplies.push({ failed: String(e) }); throw e; } }; return true; })()`);
  libComments = libQuestion("## 判断待ち\n**問い**: lib の置き場所を、新しい案のどちらにするか", LIB_QUESTION_AT_2);
  await fetch(`${base}/api/backlog?refresh=1`);
  await until(async () => (await libDecisionOf())?.decision?.at === LIB_QUESTION_AT_2, "the daemon holds the newer question of lib #306");
  const writesBeforeStale = issueWrites.length;
  await click("回答する");
  const screenReply = await until(() => evaluate(`window.__answerReplies[0] ?? null`), "the screen's answer is replied to") as { status?: number };
  assert(screenReply.status === 409, `the screen's stale answer: ${JSON.stringify(screenReply)}`);
  await until(() => evaluate(`document.body.textContent.includes('#306 に回答できませんでした')`), "the screen says the answer failed");
  // an answer the daemon took is kept at once and reaches gh only after its send window: look at what it kept as well
  const staleKept = () => core.db.listPendingBacklogOperations().filter((o) => o.kind === "comment" && JSON.stringify(o.payload).includes("古い問いへの回答（画面から）")).length;
  await Bun.sleep(500);
  assert(issueWrites.length === writesBeforeStale && staleKept() === 0, `kept or written after the stale answer: ${staleKept()} ${JSON.stringify(issueWrites.slice(writesBeforeStale))}`);
  // the screen reads again: lib `#306` is still waiting, on the newer question
  await evaluate(`window.fetch = window.__realFetch`);
  await click("再読込");
  await until(() => evaluate(`(document.querySelector('section[data-stage="needs-decision"] pre.wrap')?.textContent ?? '').includes('新しい案のどちらにするか')`), "the screen shows the newer question", 30_000);
  const libNow = await libDecisionOf();
  assert(libNow?.stage === "needs-decision" && libNow.decision?.at === LIB_QUESTION_AT_2, `lib #306 after the screen's stale answer: ${JSON.stringify(libNow)}`);
  const staleScreenAnswer = { status: screenReply.status, written: issueWrites.length - writesBeforeStale + staleKept() };
  console.log(`staleScreenAnswer: ${JSON.stringify(staleScreenAnswer)}`);

  // 実装中: each row says whether it moves, its Project Status, how long since the Issue changed, its last stage
  // Task, and the head of its newest ## 状況; 状況を確認 starts a check and the row turns 実行中
  // a list row with what ▶ opened under it; its own buttons are the line's and its facts', not the ▶ or the details'
  const ipRow = (n: number) => `[...document.querySelectorAll('section[data-stage="in-progress"] .backlog-item')].find(r => r.querySelector('a').href === '${issuePage(metaId, n)}')?.closest('.backlog-listrow')`;
  const rowButtons = `.backlog-item button:not([data-open-row]), .backlog-row-facts button`;
  const clickIn = (rowExpr: string, prefix: string) => press(`[...(${rowExpr})?.querySelectorAll('button') ?? []].find(b => b.textContent.trim().startsWith(${JSON.stringify(prefix)}))`, `clickable ${prefix}`);
  const rowText = (n: number) => evaluate(`${ipRow(n)}?.textContent ?? ""`) as Promise<string>;
  // (a) `#305`: In review, and the newest ## 状況 — its date and first 3 lines after the heading, the rest cut
  const report = await evaluate(`(() => { const r = ${ipRow(305)}.querySelector('.backlog-report'); return r?.classList.contains('backlog-report') ? { at: r.querySelector('.hint').textContent, head: r.querySelector('pre').textContent } : null; })()`) as { at: string; head: string } | null;
  const n305 = await rowText(305);
  assert(n305.includes("In review") && report?.at === "2026/09/27 14:00:00 の状況" && report.head === "### 済んだこと\n- #310 をマージ\n### 残り\n…", `#305: ${n305} ${JSON.stringify(report)}`);
  // (b) `#307`: every Task done with the PBI open, and days since its last update; no ## 状況 → nothing under the row
  const n307 = await rowText(307);
  assert(n307.includes("In progress") && n307.includes("止まっている: Task は全部完了、PBI は開いたまま") && /更新 \d+ 日前/.test(n307) && !(await evaluate(`!!${ipRow(307)}.querySelector('.backlog-report')`)), `#307: ${n307}`);
  // every Task closed and no 利用者確認 left → 閉じられる, and a 閉じる next to 状況を確認 (pressed below)
  const closableShown = n307.includes("閉じられる") && !(await rowText(305)).includes("閉じられる") && !(await rowText(308)).includes("閉じられる");
  assert(closableShown, `閉じられる: #307 ${n307}`);
  const stoppedState = await evaluate(`${ipRow(307)}.querySelector('[data-state]').dataset.state`);
  assert(stoppedState === "stopped" && n305.includes("止まっている: 工程 Task なし"), `states: ${stoppedState} / ${n305}`);
  // (c) a finished stage Task of `#305` → 最後の Task: 完了, which opens that Task
  const meta = core.db.listWorkspaces().find((w) => w.kind === "meta")!;
  const finishedAt = Date.now() - 3 * 60 * 60_000;
  const finished = core.db.insertTask({ id: "task_e2e305", workspaceId: meta.id, title: "#305 実装: PBI: 実装中の PBI", runner: "claude", cwd: meta.path, scope: [meta.path], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, forkOf: null, forkSeq: null, forkTurn: null, shadowOf: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: 305, action: "complete" }, statusAt: finishedAt, createdAt: finishedAt, updatedAt: finishedAt });
  await click("再読込");
  await until(() => evaluate(`${read} && (${ipRow(305)}?.textContent ?? "").includes("最後の Task: 完了（")`), "#305 last Task");
  const lastTaskShown = (await rowText(305)).includes("止まっている: 最後の工程 Task は完了");
  assert(lastTaskShown, `#305 after its Task: ${await rowText(305)}`);
  await clickIn(ipRow(305), "最後の Task:");
  await until(() => evaluate(`document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].some(e => e.textContent.trim().startsWith('#305 実装: '))`), "the last Task's screen");
  await click("Backlog");
  // the 承認待ち link (read after the list) pushes the rows down when it arrives: click after it is there
  await until(() => evaluate(`${read} && !!(${ipRow(307)}) && [...document.querySelectorAll('.backlog button')].some(b => b.textContent.trim().startsWith('承認待ち'))`), "backlog after the last Task");
  // 返事待ち: task_e2e305 ended asking the person (needs_action, not reviewed; the Issue is older) → the row says
  // 止まっている: 返事待ち and 最後の Task: 返事待ち, which opens it; marked reviewed, the row is back to 完了
  core.db.updateTask(finished.id, { outcome: "needs_action" });
  await click("再読込");
  const asked305 = await until(async () => { const t = await rowText(305); return t.includes("止まっている: 返事待ち（Task の会話で答える）") && t.includes("最後の Task: 返事待ち（") ? t : null; }, "#305 waiting for a reply");
  await clickIn(ipRow(305), "最後の Task: 返事待ち");
  await until(() => evaluate(`document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].some(e => e.textContent.trim().startsWith('#305 実装: '))`), "#305's waiting Task screen");
  await click("Backlog");
  await until(() => evaluate(`${read} && !!(${ipRow(305)})`), "backlog after the waiting Task");
  assert((await fetch(`${base}/api/tasks/${finished.id}/outcome`, { method: "POST", body: JSON.stringify({ reviewed: true }) })).ok, "reviewed");
  await click("再読込");
  const reviewed305 = await until(async () => { const t = await rowText(305); return t.includes("止まっている: 最後の工程 Task は完了") && t.includes("最後の Task: 完了（") && !t.includes("返事待ち") ? t : null; }, "#305 back to 完了 once reviewed");
  const replyWaiting: Record<string, unknown> = { inProgress: asked305.includes("止まっている: 返事待ち"), inProgressReviewed: !!reviewed305 };
  // 待ち: `#307` stopped on an overlap with PR `#778` and Task `#30501` of `#305`; `#305` still records a wait on PR `#779`,
  // which the line no longer reaches (the chain behind `#30501` is not followed once that wait is met).
  // The line under the row names them with their states and links, how it comes undone, and whether backlog-next goes
  // on by itself (an enabled バックログを進める); no session works on `#305`, so the wait on `#30501` is met and has no chain
  const comments = (n: number) => ((decisions.data.repository[`i${n}`] as { comments: { nodes: Array<{ body: string; createdAt: string }> } }).comments.nodes);
  // after `#305`'s 実装 above: the releases are written later, so that 実装 is not one started after the waits
  let at = Date.now();
  const release = (n: number, reason: string, waits: number[] = [], overlap = false) => comments(n).push({ body: releaseBody(reason, waits, overlap), createdAt: new Date((at += 60_000)).toISOString() });
  release(307, "後回し: #30x（PR #778 と重なる）", [778, 30501], true);
  release(305, "後回し: #31x（前提 PR #779）", [779]);
  Object.assign(waitStates, { w778: { __typename: "PullRequest", state: "OPEN" }, w779: { __typename: "PullRequest", state: "OPEN" }, w30501: { __typename: "Issue", state: "OPEN", parent: { number: 305 } } });
  const sweep = (await (await fetch(`${base}/api/schedules`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "待ちの E2E", cron: "0 0 1 1 *", workspaceId: meta.id, runner: "claude", prompt: "", action: "backlog-next", enabled: true }) })).json()) as { id: string };
  const waitsOf = (n: number) => `document.querySelector('.backlog-waits[data-issue="https://github.com/acme/app/issues/${n}"]')`;
  const waitsText = (n: number) => evaluate(`${waitsOf(n)}?.textContent ?? ""`) as Promise<string>;
  /** Back on the backlog (it reads the schedules when opened) and 再読込 until `#307`'s line says `text`. */
  const waitsSay = async (text: string, label: string) => {
    await click("Schedules");
    await until(() => evaluate(`!!document.querySelector('main.schedules')`), "Schedules");
    await click("Backlog");
    await until(() => evaluate(read), "backlog");
    await click("再読込");
    return until(async () => ((await waitsText(307)).includes(text) ? waitsText(307) : null), label);
  };
  // `#30501` is open, but no session works on `#305` (its stage Task is finished, no claim): an overlap wait on it is met,
  // and nothing is followed behind it
  const open307 = await waitsSay("待ち: PR #778（開いている） ← 不明・#30501（完了） ← #305 PBI: 実装中の PBI の Task task_e2e305", "#307 waits");
  const links307 = await evaluate(`[...${waitsOf(307)}.children[0].querySelectorAll('a')].map(a => [a.textContent, a.href, a.target].join(' '))`) as string[];
  assert(open307.includes("相手が閉じてファイルの重なりが解けたら") && open307.includes("待ちが解けたら再開") && JSON.stringify(links307) === JSON.stringify(["PR #778 https://github.com/acme/app/pull/778 _blank", `#30501 ${issuePage(metaId, 30501)} `, `#305 PBI: 実装中の PBI ${issuePage(metaId, 305)} `]), `#307 waits: ${open307} ${JSON.stringify(links307)}`);
  const chain307 = await evaluate(`${waitsOf(307)}.querySelector('details')?.textContent ?? ""`) as string;
  assert(chain307 === "", `chain: ${chain307}`);
  // 相手の PBI: PR `#778` closes `#30501` of `#305`, whose stage Task task_e2e305 has stopped → its Task opens, and
  // 続きを始める resumes `#305` (complete); while that runs the line only opens it, with no second start
  Object.assign(waitStates.w778!, { body: "Closes #30501", headRefName: "sb/30501-link" });
  const owner307 = await waitsSay("PR #778（開いている） ← #305 PBI: 実装中の PBI の Task task_e2e305（止まっている: 完了） 続きを始める", "#307 wait's PBI and its stopped Task");
  const inWaits = (prefix: string) => press(`[...${waitsOf(307)}.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(prefix)}))`, `wait's ${prefix}`);
  const taskScreen = (prefix: string) => `document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].some(e => e.textContent.trim().startsWith(${JSON.stringify(prefix)}))`;
  await inWaits("Task task_e2e305");
  await until(() => evaluate(taskScreen("#305 実装: ")), "the wait's stopped Task screen");
  await click("Backlog");
  await until(() => evaluate(`${read} && !!${waitsOf(307)}`), "backlog after the wait's Task");
  const before305 = core.db.listTasks().filter((t) => t.title.startsWith("#305 実装: ")).length;
  await inWaits("続きを始める");
  await until(() => evaluate(taskScreen("#305 実装: ")), "the resumed Task screen");
  const resumed = core.db.listTasks().filter((t) => t.title.startsWith("#305 実装: ")).find((t) => t.id !== finished.id)!;
  assert(core.db.listTasks().filter((t) => t.title.startsWith("#305 実装: ")).length === before305 + 1 && prompts.at(-1)!.includes("実装中のまま止まっています"), `resume: ${prompts.at(-1)}`);
  await click("Backlog");
  await until(() => evaluate(read), "backlog after the resume");
  await click("再読込");
  const running307 = await until(async () => { const t = await waitsText(307); return t.includes(`Task ${resumed.id}（動いている）`) ? t : null; }, "#307 wait's PBI moving");
  assert(!running307.includes("続きを始める"), `moving: ${running307}`);
  await inWaits(`Task ${resumed.id}`);
  await until(() => evaluate(taskScreen("#305 実装: ")), "the moving Task screen");
  assert(core.db.listTasks().filter((t) => t.title.startsWith("#305 実装: ")).length === before305 + 1, "opening the moving Task started nothing");
  // 390px: the line wraps, every link and button stays on screen and the Task opens
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await click("Backlog");
  await until(() => evaluate(`${read} && !!${waitsOf(307)}`), "backlog at 390px");
  const narrow = await evaluate(`(() => ({ scroll: document.documentElement.scrollWidth, right: Math.max(...[...${waitsOf(307)}.querySelectorAll('a, button')].map(e => e.getBoundingClientRect().right)) }))()`) as { scroll: number; right: number };
  assert(narrow.scroll <= 390 && narrow.right <= 390, `390px: ${JSON.stringify(narrow)}`);
  await inWaits(`Task ${resumed.id}`);
  await until(() => evaluate(taskScreen("#305 実装: ")), "the Task screen at 390px");
  await call("Emulation.clearDeviceMetricsOverride");
  await click("Backlog");
  await until(() => evaluate(read), "backlog back at full width");
  const waitOwner: Record<string, unknown> = { stopped: owner307.includes("止まっている: 完了"), started: resumed.id, moving: !running307.includes("続きを始める"), narrow };
  // backlog-next off: the person's button
  await fetch(`${base}/api/schedules/${sweep.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
  const off307 = await waitsSay("定期実行が無効: /pbi-complete 307 を手で始める", "#307 waits with backlog-next off");
  // a number GitHub does not know: 未取得, not taken as closed
  release(307, "後回し: #30x（#999 と重なる）", [778, 999], true);
  const unread307 = await waitsSay("#999（未取得）", "#307 waits for a number not found");
  assert(unread307.includes("PR #778（開いている）") && unread307.includes("未取得の相手は状態が分からない") && unread307.includes("定期実行は再開しない"), `unread: ${unread307}`);
  // all closed, backlog-next on again: 待ちが解けた
  release(307, "後回し: #30x（PR #778 と重なる）", [778], true);
  waitStates.w778!.state = "MERGED";
  await fetch(`${base}/api/schedules/${sweep.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  const done307 = await waitsSay("待ちが解けた: PR #778（完了）", "#307 waits closed");
  // a closed wait still names its PBI and Task, with no 続きを始める
  assert(done307.includes("待ちが解けたら再開") && done307.includes("PR #778（完了） ← #305 PBI: 実装中の PBI の Task") && !done307.includes("続きを始める") && (await evaluate(`${waitsOf(307)}.dataset.done`)) === "true", `done: ${done307}`);
  const waits = { open307, off: off307.includes("定期実行が無効"), unread: unread307.includes("未取得"), done307 };
  // (d) 状況を確認 on `#307`, its wait still recorded (the button starts all the same) → its check Task's screen;
  // back on the backlog the row is 実行中 without the button
  await clickIn(ipRow(307), "状況を確認");
  const checkTitle = await until(() => evaluate(`document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].map(e => e.textContent.trim()).find(t => t.startsWith('#307 状況確認: ')) ?? null`), "check Task screen");
  assert(prompts.at(-1)!.includes("PBI #307 の今の状況を確認してください") && core.db.getTask(finished.id)!.status === "done", `check prompt: ${prompts.at(-1)}`);
  await click("Backlog");
  await until(() => evaluate(`${read} && [...(${ipRow(307)})?.querySelectorAll('button') ?? []].some(b => /^(実行中|承認待ち)（/.test(b.textContent.trim()))`), "backlog after the check with #307 実行中");
  const checkRow = await evaluate(`(() => { const r = ${ipRow(307)}; return { buttons: [...r.querySelectorAll(${JSON.stringify(rowButtons)})].map(b => b.textContent.trim()), state: r.querySelector('[data-state]').dataset.state, text: r.textContent }; })()`) as { buttons: string[]; state: string; text: string };
  const checkRunning = checkRow.buttons.length === 1 && /^(実行中|承認待ち)（/.test(checkRow.buttons[0]!) && checkRow.state === "running" && checkRow.text.includes("動いている");
  assert(checkRunning, `#307 while checking: ${JSON.stringify(checkRow)}`);
  const inProgress = { report: report!.head.split("\n").length, lastTaskShown, checkTitle, checkRunning, waits };
  // the waits leave with a release without them, and the scene's schedule too: the firing below starts what it did before
  release(307, "完了");
  release(305, "完了");
  await fetch(`${base}/api/schedules/${sweep.id}`, { method: "DELETE" });
  await until(async () => ((await (await fetch(`${base}/api/backlog?refresh=1`)).json()) as { items: Array<{ number: number; waitsAt: string | null }> }).items.every((i) => i.waitsAt === null), "waits cleared");

  // 前提: `#304`'s body names `#940` (an Issue not done), PR `#941` (closed unmerged), `#942` (GitHub does not know it)
  // and `#305`, whose body names `#304` back (a cycle) → under the meta row 「前提: `#940`（未完）」 and, in the warning colour,
  // 「進められない: PR `#941` 取り下げ・`#942` 見つからない・`#305` と循環」, linked; lib's `#304` names none and says nothing.
  // `#940` completed and `#941` merged → the 前提 line leaves; the bodies back as they were → nothing is left
  const nodeOf = (n: number) => pages.flatMap((p) => p.data.repository.issues.nodes).find((x) => x.number === n) as unknown as { body: string };
  const [body304, body305] = [nodeOf(304).body, nodeOf(305).body];
  nodeOf(304).body = `${body304}\n\n**前提**: #940, #941, #942, #305`;
  nodeOf(305).body = `${body305}\n\n**前提**: #304`;
  Object.assign(waitStates, { w940: { __typename: "Issue", state: "OPEN" }, w941: { __typename: "PullRequest", state: "CLOSED" } });
  const prereqsOf = (repo: string) => `document.querySelector('.backlog-prereqs[data-issue="https://github.com/acme/${repo}/issues/304"]')`;
  const prereqsNow = () => evaluate(`(() => { const p = ${prereqsOf("app")}; return p && { lines: [...p.children].map(d => [d.className, d.textContent]), links: [...p.querySelectorAll('a')].map(a => a.href) }; })()`) as Promise<{ lines: string[][]; links: string[] } | null>;
  await click("再読込");
  const prereqLines = await until(async () => { const p = await prereqsNow(); return p?.lines.length === 2 ? p : null; }, "#304 prerequisites");
  const libPrereqs = await evaluate(`!!${prereqsOf("lib")}`);
  const stuckLine = "進められない: PR #941 取り下げ・#942 見つからない・#305 と循環";
  assert(JSON.stringify(prereqLines.lines) === JSON.stringify([["", "前提: #940（未完）"], ["warn", stuckLine]]) && JSON.stringify(prereqLines.links) === JSON.stringify([issuePage(metaId, 940), "https://github.com/acme/app/pull/941", issuePage(metaId, 942), issuePage(metaId, 305)]) && !libPrereqs, `prerequisites: ${JSON.stringify(prereqLines)} lib ${libPrereqs}`);
  Object.assign(waitStates, { w940: { __typename: "Issue", state: "CLOSED", stateReason: "COMPLETED" }, w941: { __typename: "PullRequest", state: "MERGED" } });
  await click("再読込");
  const left = await until(async () => { const p = await prereqsNow(); return p?.lines.length === 1 ? p : null; }, "#304 prerequisites done but the stuck ones");
  assert(JSON.stringify(left.lines) === JSON.stringify([["warn", "進められない: #942 見つからない・#305 と循環"]]), `left: ${JSON.stringify(left)}`);
  [nodeOf(304).body, nodeOf(305).body] = [body304, body305];
  await click("再読込");
  await until(() => evaluate(`${read} && !${prereqsOf("app")}`), "#304 prerequisites gone");
  const prereqs = { lines: prereqLines.lines.map((l) => l[1]), links: prereqLines.links.length, lib: libPrereqs, left: left.lines.map((l) => l[1]), done: true };

  // A backlog-next schedule: + 追加 → 種類「バックログを進める」→ 作成 → 今すぐ実行 → a stage Task and "#N を" in the log.
  // The stage Task started above is still in flight (waiting on its approval) and would make the firing skip, so stop it first.
  const stopAll = async () => {
    for (const t of [...core.db.listTasksByStatus("running"), ...core.db.listTasksByStatus("waiting")]) { // waiting: on its approval
      await fetch(`${base}/api/tasks/${t.id}/abort`, { method: "POST" });
      await until(() => !isWorkingStatus(core.db.getTask(t.id)?.status ?? "idle"), "stage Task stopped");
    }
  };
  await stopAll();
  // a Ready row's last stage Task: the meta's `#304`, started above and stopped → 最後の Task: 中断, which opens it
  const readyRow = (n: number) => `[...document.querySelectorAll('section[data-stage="ready"] .backlog-item')].find(r => r.querySelector('a').href === '${issuePage(metaId, n)}')?.closest('.backlog-listrow')`;
  await click("再読込");
  await until(() => evaluate(`${read} && (${readyRow(304)}?.textContent ?? "").includes("最後の Task: 中断")`), "Ready #304's last Task");
  await clickIn(readyRow(304), "最後の Task:");
  await until(() => evaluate(`document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].some(e => e.textContent.trim().startsWith('#304 実装: '))`), "Ready #304's last Task screen");
  waitOwner.readyLastTask = true;
  await click("Backlog");
  await until(() => evaluate(read), "backlog after Ready #304's last Task");
  // 返事待ち on a Ready row: that 中断 Task ended asking the person → 最後の Task: 返事待ち, which opens it; reviewed
  // before the firing below (which would leave a waiting `#304` as 返事待ち, not for its overlap)
  const ready304 = ((await (await fetch(`${base}/api/backlog`)).json()) as { items: Array<{ number: number; workspaceId: string; lastTask: { id: string } | null }> }).items.find((i) => i.number === 304 && i.workspaceId === meta.id)!.lastTask!.id;
  // an aborted Task cannot store needs_action (only a done / background one can): the stopped Task is taken back through running and ends done asking the person
  core.db.updateTask(ready304, { status: "running" });
  core.db.updateTask(ready304, { status: "done", outcome: "needs_action" });
  await click("再読込");
  await until(() => evaluate(`${read} && (${readyRow(304)}?.textContent ?? "").includes("最後の Task: 返事待ち（")`), "Ready #304 waiting for a reply");
  await clickIn(readyRow(304), "最後の Task: 返事待ち");
  await until(() => evaluate(taskScreen("#304 実装: ")), "Ready #304's waiting Task screen");
  await click("Backlog");
  await until(() => evaluate(read), "backlog after Ready #304's waiting Task");
  assert((await fetch(`${base}/api/tasks/${ready304}/outcome`, { method: "POST", body: JSON.stringify({ reviewed: true }) })).ok, "#304 reviewed");
  await click("再読込");
  await until(() => evaluate(`${read} && (${readyRow(304)}?.textContent ?? "").includes("最後の Task: 完了")`), "Ready #304 back to 完了 once reviewed");
  replyWaiting.ready = true;
  // 重なり: `#304`'s two Tasks name `src/overlap.ts` and an open PR (not its own) changes it → under the row
  // 「重なり: PR `#950`（src/overlap.ts）」 with the PR linked; the row's 実装する starts no Task and says why in the error
  // banner, as the log words it; the scheduled firing below leaves it and logs why
  const dec304 = decisions.data.repository.i304 as { subIssues?: unknown };
  dec304.subIssues = { nodes: [3041, 3042].map((number) => ({ number, state: "OPEN", labels: { nodes: [{ name: "type:task" }] }, body: "触る場所: `src/overlap.ts`", comments: { nodes: [] } })) };
  openPulls = [{ number: 950, files: ["src/overlap.ts"], headRefName: "sb/999-x" }];
  const overlapOf = (repo: string) => `document.querySelector('.backlog-overlap[data-issue="https://github.com/acme/${repo}/issues/304"]')`;
  await click("再読込");
  const overlapShown = await until(() => evaluate(`(() => { const o = ${overlapOf("app")}; return o && { text: o.textContent, links: [...o.querySelectorAll('a')].map(a => a.href) }; })()`) as Promise<{ text: string; links: string[] } | null>, "#304's overlap line");
  assert(overlapShown.text === "重なり: PR #950（src/overlap.ts）" && JSON.stringify(overlapShown.links) === JSON.stringify(["https://github.com/acme/app/pull/950"]) && !(await evaluate(`!!${overlapOf("lib")}`)), `overlap: ${JSON.stringify(overlapShown)}`);
  const startedBefore = prompts.length;
  await clickIn(readyRow(304), "実装する");
  const refused = await until(() => evaluate(`[...document.querySelectorAll('.banner.error[role="alert"]')].map((b) => b.textContent).find((t) => t.includes('重なり')) ?? null`) as Promise<string | null>, "#304's overlap refusal in the error banner");
  assert(refused.includes("重なり: #304（PR #950: src/overlap.ts）") && prompts.length === startedBefore && !!(await evaluate(read)), `overlap button: ${refused} prompts ${prompts.length - startedBefore}`);
  // the band also has 「調査を頼む」: 閉じる is found by its name, not as the first button
  await evaluate(`[...([...document.querySelectorAll('.banner.error[role="alert"]')].find((b) => b.textContent.includes('重なり'))?.querySelectorAll('button') ?? [])].find((x) => x.textContent.trim() === '閉じる')?.click()`);
  // (e) 閉じる on `#307`, its check Task stopped above → the close Task's screen, its prompt asks for pbi-complete's
  // step 6; back on the backlog the row is 実行中 without 閉じられる
  // the list still has the check Task as running until it is read again
  await click("再読込");
  await until(() => evaluate(`${read} && [...(${ipRow(307)})?.querySelectorAll('button') ?? []].some(b => b.textContent.trim() === '閉じる')`), "#307 閉じる after its check stopped");
  await clickIn(ipRow(307), "閉じる");
  const closeTitle = await until(() => evaluate(`document.querySelector('.backlog') ? null : [...document.querySelectorAll('h1,h2,h3,h4,h5,.title,.t')].map(e => e.textContent.trim()).find(t => t.startsWith('#307 閉じる: ')) ?? null`), "close Task screen");
  assert(prompts.at(-1)!.includes("pbi-complete/SKILL.md の「6. PBI を閉じる」") && prompts.at(-1)!.includes("PBI #307"), `close prompt: ${prompts.at(-1)}`);
  await click("Backlog");
  await until(() => evaluate(`${read} && [...(${ipRow(307)})?.querySelectorAll('button') ?? []].some(b => /^(実行中|承認待ち)（/.test(b.textContent.trim()))`), "backlog after 閉じる with #307 実行中");
  const closeRow = await evaluate(`(() => { const r = ${ipRow(307)}; return { buttons: [...r.querySelectorAll(${JSON.stringify(rowButtons)})].map(b => b.textContent.trim()), text: r.textContent }; })()`) as { buttons: string[]; text: string };
  assert(closeRow.buttons.length === 1 && /^(実行中|承認待ち)（/.test(closeRow.buttons[0]!) && !closeRow.text.includes("閉じられる"), `#307 while closing: ${JSON.stringify(closeRow)}`);
  const closable = closableShown && closeTitle.startsWith("#307 閉じる: ");
  await stopAll();
  // the meta's `#304` was updated after its stopped Task (a minute ahead: the Task's row may still be written as its process goes), or backlog-next leaves it
  for (const p of pages) for (const n of p.data.repository.issues.nodes) if (n.number === 304) (n as { updatedAt?: string }).updatedAt = new Date(Date.now() + 60_000).toISOString();
  // 自動で始まる Task の既定: the new schedule's form starts from the saved runner and model
  await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(choicePatch("autoStart", { model: "m-e2e" })) });
  await click("Schedules");
  await until(() => evaluate(`!!document.querySelector('main.schedules')`), "Schedules screen");
  await click("+ 追加");
  await until(() => evaluate(`!!document.querySelector('main.schedules .fields select')`), "the new schedule form");
  const setField = (selector: string, value: string) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error(${JSON.stringify(`no field ${selector}`)}); const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); })()`);
  await until(() => evaluate(`document.querySelector('main.schedules .fields select[aria-label="モデル"]')?.value === "m-e2e"`), "the form's model starts at the saved default");
  await setField(`main.schedules .fields select:has(option[value="backlog-next"])`, "backlog-next");
  await until(() => evaluate(`!!document.querySelector('.backlog-next-hint') && !document.querySelector('main.schedules .fields textarea') && !document.querySelector('main.schedules .fields select[aria-label="モデル"]')`), "hint instead of the prompt box, and no model to choose");
  await setField("main.schedules .fields input", "バックログを進める");
  await click("作成");
  await until(async () => ((await (await fetch(`${base}/api/schedules`)).json()) as Array<{ action: string; model: string }>).some((x) => x.action === "backlog-next" && x.model === ""), "the schedule is saved with no model of its own");
  await until(() => evaluate(`[...document.querySelectorAll('main.schedules .tag')].some(t => t.textContent === 'バックログを進める')`), "schedule row with its tag");
  // `#307` has every Task closed, so backlog-next closes it first and it takes one of the meta's implement slots: the gate
  // holds a start only when it repeats an earlier automatic start with no event since, and this 閉じる (inserted below) was
  // not one, so its ending with no update to the Issue does not leave `#307` held
  const closedAt = Date.now();
  core.db.insertTask({ ...core.db.getTask(finished.id)!, id: "task_e2e307close", title: "#307 閉じる: PBI", stage: { issue: 307, action: "close" }, status: "done", createdAt: closedAt, updatedAt: closedAt });
  const tasksBefore = core.db.listTasks().length;
  // three implement slots for this firing (the most a slot box takes): `#307`'s 閉じる and `#305`'s 実装 come before the meta's
  // Ready `#304`, which would take the third but for its overlap, so the overlap is the only thing that stops it. `#306` (also a resume,
  // ahead of `#304`) is put on hold for this firing, or it would take that slot
  // every workspace's
  const setSweep = async (implement: number) => {
    for (const w of core.db.listWorkspaces()) {
      const r = await fetch(`${base}/api/workspaces/${w.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ sweep: { implement } }) });
      assert(r.status === 200, `sweep of ${w.name}: ${r.status}`);
    }
  };
  await setSweep(3);
  for (const p of pages) for (const n of p.data.repository.issues.nodes) if (n.number === 306) n.labels.nodes.push({ name: "on-hold" });
  const promptsBeforeFiring = prompts.length;
  // the Tasks above still wait for an answer and fill the default of 3 running at once: a firing's Tasks would wait in the queue with no prompt sent
  assert((await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxRunners: 8 }) })).status === 200, "maxRunners");
  libRequest = true;
  // this schedule's own 今すぐ実行: the meta also has the schedule samples (（サンプル）床・天井・壁の点検 and the others), listed before it
  await clickIn(`[...document.querySelectorAll('main.schedules .schedule-row')].find(r => r.querySelector('.schedule-title')?.textContent.trim() === 'バックログを進める')`, "今すぐ実行");
  await until(() => core.db.listTasks().length > tasksBefore, "scheduled stage Task");
  // the screen moves to the started Task when the daemon answers, which is after the Task is in the DB: go back after that
  await until(() => evaluate(`!document.querySelector('main.schedules')`), "今すぐ実行 opens the Task");
  await click("Schedules");
  await until(() => evaluate(`!!document.querySelector('main.schedules pre.diff')`), "Schedules screen with its log");
  // one line per repository and slot. Nothing holds the Tasks stopped above any more (the gate reads what happened since an
  // automatic start, not how the last Task ended), so the meta's implement slots go to `#307` (closable: closed
  // first), then `#305` (stalled, resumed), before Ready `#304`; `#306` is on hold. The plan slot takes
  // 分解待ち `#303`. lib's Ready `#304` is implemented, and its 要望 `#308` is made a PBI (the sweep starts every request in to-pbi)
  const expectedStarts = [`${metaName} #307 を close で開始`, `${metaName} #305 を complete で開始`, `${metaName} #303 を to-tasks で開始`, "lib #304 を complete で開始", "lib #308 を to-pbi で開始"];
  const scheduleLog = await until(async () => {
    const lines = (await evaluate(`[...document.querySelectorAll('main.schedules pre.diff')].map(p => p.textContent).join('').split('\\n')`) as string[]).filter((l) => l.includes(" で開始 "));
    return expectedStarts.every((e) => lines.some((l) => l.includes(e))) ? lines.map((l) => l.replace(/^\S+ /, "")) : null;
  }, "a log line per workspace and slot");
  libRequest = false;
  for (const p of pages) for (const n of p.data.repository.issues.nodes) if (n.number === 306) n.labels.nodes = n.labels.nodes.filter((l) => l.name !== "on-hold");
  // `#304` overlaps PR `#950`: the firing does not start it and the log names the PR; GitHub was not written to for that
  const overlapLog = await evaluate(`[...document.querySelectorAll('main.schedules pre.diff')].map(p => p.textContent).join('')`) as string;
  assert(overlapLog.includes(`${metaName}: 実装の枠: 重なり: #304（PR #950: src/overlap.ts）`), `overlap log: ${overlapLog}`);
  const startedFor304 = core.db.listTasks().filter((t) => t.scheduleId && t.workspaceId === metaId && t.title.startsWith("#304 実装: "));
  assert(startedFor304.length === 0, `#304 was started by the firing: ${startedFor304.map((t) => t.title).join(" / ")}`);
  await setSweep(1);
  openPulls = [];
  delete dec304.subIssues;
  // one firing starts implement and plan stage Tasks per workspace; the meta's implementation includes the resume of
  // `#305`, which goes on with pbi-complete's SKILL.md and leaves the merge procedure to the skill (it names the merge gate's scope only).
  // Only the prompts sent since the firing are read: the earlier button resume of `#305` has the same opening
  const scheduled = core.db.listTasks().find((t) => t.scheduleId && t.title.startsWith("#305 実装: ") && t.workspaceId === core.db.listWorkspaces().find((w) => w.kind === "meta")!.id);
  const scheduledPrompt = await until(() => [...prompts.slice(promptsBeforeFiring)].reverse().find((p) => p.startsWith("PBI #305 は実装中のまま止まっています")), "the scheduled implementation's prompt");
  assert(scheduled && scheduledPrompt.includes(".claude/skills/pbi-complete/SKILL.md") && scheduledPrompt.includes("マージ判定（`scripts/merge-gate.ts`）が merge を返した PR のマージ") && !scheduledPrompt.includes("gh stack merge") && !scheduledPrompt.includes("--allow-large"), `scheduled: ${core.db.listTasks().filter((t) => t.scheduleId).map((t) => t.title).join(" / ")}`);

  // the slots per workspace: on the 設定 screen, the meta's implement 1 → 2, 保存, and a reload still shows 2
  const sweepOf = async () => ((await (await fetch(`${base}/api/workspaces`)).json()) as Array<{ id: string; sweep: unknown }>).find((w) => w.id === metaId)!.sweep;
  const implBox = `input[aria-label="${metaName} の実装の枠"]`;
  const planBox = `input[aria-label="${metaName} の計画の枠"]`;
  await click("Settings");
  for (const c of ["バックログを進める", "どの仕事をどのランナーで"]) await openSettingsCard(c);
  await until(() => evaluate(`!!document.querySelector('main.settings')`), "設定 screen");
  await until(() => evaluate(`document.querySelector('${implBox}')?.value === "1" && document.querySelector('${planBox}')?.value === "1" && !!document.querySelector('input[aria-label="lib の実装の枠"]')`), "a row per workspace at its value");
  await setField(implBox, "2");
  await clickIn(`document.querySelector('.backlog-sweep')`, "保存"); // the slots' own (another section has one too)
  await until(async () => JSON.stringify(await sweepOf()) === JSON.stringify({ implement: 2, plan: 1 }), "slots saved");
  await call("Page.reload");
  await until(() => evaluate(`!!document.querySelector('.rail')`), "Rail after the reload");
  await click("Settings");
  for (const c of ["バックログを進める", "どの仕事をどのランナーで"]) await openSettingsCard(c);
  const slotsAfterReload = await until(() => evaluate(`(() => { const i = document.querySelector('${implBox}'); const p = document.querySelector('${planBox}'); return i && p && i.value !== "" ? i.value + "/" + p.value : null; })()`), "slots after the reload") as string;
  assert(slotsAfterReload === "2/1", `slots: ${slotsAfterReload}`);
  // an emptied box is refused, not saved as 0 (which would switch the slot off)
  await setField(planBox, "");
  await clickIn(`document.querySelector('.backlog-sweep')`, "保存");
  await until(() => evaluate(`document.body.textContent.includes('枠の数は 0〜3 の整数で入力してください')`), "blank slot refused");
  const afterBlank = await sweepOf();
  assert(JSON.stringify(afterBlank) === JSON.stringify({ implement: 2, plan: 1 }), `after a blank: ${JSON.stringify(afterBlank)}`);

  // the kinds of 自動で始まる Task (the 12 kinds): 12 lines on 共通 with the common selects only; 変える on 実装 → codex; a reload
  // shows the selects on 実装 alone. lib's 実装する below then starts on codex
  // the two lists of kinds (フィードバック / バックログの工程); the third .auto-start-kinds is 上限のときの代わり
  const kindLines = `[...document.querySelectorAll('.auto-start-kinds')].slice(0, 2).flatMap(d => [...d.querySelectorAll('.row')]).map(r => r.textContent.trim())`;
  // 実装's line also says how its Tasks are implemented, between 共通 and 変える
  const onCommon = (line: string) => /共通(Task ごとの実装: .+)?変える$/.test(line);
  const runnerSelects = `[...document.querySelector('.auto-start-kinds').closest('.card').querySelectorAll('select')].map(s => s.getAttribute('aria-label')).filter(l => l.endsWith('のランナー') || l === '自動で始まる Task（共通）: ランナー')`;
  const kindsBefore = await until(async () => { const l = await evaluate(kindLines) as string[]; return l.length === 12 ? l : null; }, "12 kind lines") as string[];
  assert(kindsBefore.every(onCommon) && JSON.stringify(await evaluate(runnerSelects)) === JSON.stringify(["自動で始まる Task（共通）: ランナー"]), `kinds: ${kindsBefore.join(" / ")}`);
  await clickIn(`[...document.querySelectorAll('.auto-start-kinds .row')].find(r => r.textContent.startsWith('実装'))`, "変える");
  await until(() => evaluate(`!!document.querySelector('select[aria-label="実装 のランナー"]')`), "実装's selects");
  await setField('select[aria-label="実装 のランナー"]', "codex");
  await until(async () => choiceFor(await (await fetch(`${base}/api/settings`)).json() as Settings, "kind:complete").runner === "codex", "実装 saved as codex");
  await call("Page.reload");
  await until(() => evaluate(`!!document.querySelector('.rail')`), "Rail after the reload");
  await click("Settings");
  for (const c of ["バックログを進める", "どの仕事をどのランナーで"]) await openSettingsCard(c);
  const kindsAfter = await until(async () => { const l = await evaluate(kindLines) as string[]; return l.length === 12 ? l : null; }, "12 kind lines after the reload") as string[];
  const selectsAfter = await evaluate(runnerSelects) as string[];
  const kindRunner = await evaluate(`document.querySelector('select[aria-label="実装 のランナー"]')?.value`);
  const savedSettings = await (await fetch(`${base}/api/settings`)).json() as Settings;
  const savedKinds = savedSettings.autoStart.byKind;
  const savedKindChoice = choiceFor(savedSettings, "kind:complete");
  assert(kindsAfter.filter(onCommon).length === 11 && JSON.stringify(selectsAfter) === JSON.stringify(["自動で始まる Task（共通）: ランナー", "実装 のランナー"]) && kindRunner === "codex" && JSON.stringify(savedKinds) === "{}" && savedKindChoice.runner === "codex" && !savedKindChoice.model && !savedKindChoice.effort, `after the reload: ${kindsAfter.join(" / ")} ${JSON.stringify(selectsAfter)} ${kindRunner} ${JSON.stringify(savedKinds)} ${JSON.stringify(savedKindChoice)}`);

  // another workspace's stage button: the Task runs in that repository and reads the skills from the meta workspace
  await stopAll();
  await click("Backlog");
  await until(() => evaluate(read), "backlog");
  await tab("lib");
  await until(() => evaluate(`(() => { const rows = [...document.querySelectorAll('section[data-stage="ready"] .backlog-item')]; return rows.length === 1 && rows[0].querySelector('a').href.includes('/backlog/${libId}/') && rows[0].textContent.includes('実装する'); })()`), "lib's Ready row");
  await click("実装する");
  await until(() => evaluate(`!document.querySelector('.backlog')`), "lib's Task screen");
  const libTask = await until(() => core.db.listTasks().find((t) => t.workspaceId === libId && isWorkingStatus(t.status)) ?? null, "lib stage Task");
  assert(libTask.title.startsWith("#304 実装: ") && libTask.runner === "codex" && libTask.cwd === libDir && prompts.at(-1)!.includes(".agents/skills/pbi-complete/SKILL.md に従い、PBI #304") && prompts.at(-1)!.includes("Switchboard のリポジトリ"), `lib task: ${libTask.title} ${libTask.cwd} ${prompts.at(-1)}`);
  await stopAll();
  // 共通に戻す: 実装 is one word again and the saved byKind is empty
  await click("Settings");
  for (const c of ["バックログを進める", "どの仕事をどのランナーで"]) await openSettingsCard(c);
  await until(() => evaluate(`!!document.querySelector('select[aria-label="実装 のランナー"]')`), "実装's selects again");
  await click("共通に戻す");
  await until(async () => { const l = await evaluate(kindLines) as string[]; return l.length === 12 && l.every(onCommon); }, "every kind on 共通 again");
  const resetSettings = await (await fetch(`${base}/api/settings`)).json() as Settings;
  const resetKinds = resetSettings.autoStart.byKind;
  assert(JSON.stringify(resetKinds) === "{}" && !resetSettings.choices["kind:complete"] && choiceFor(resetSettings, "kind:complete").runner === undefined, `after 共通に戻す: ${JSON.stringify(resetKinds)} ${JSON.stringify(resetSettings.choices["kind:complete"])}`);
  // 承認モード・予算・並走 of one kind: 状況確認 → 変える → 承認モード 計画 and 予算 5; after a reload 状況確認 alone shows its selects (no runner of
  // its own: 共通), the other lines stay 共通, and a mode that skips confirmations is not offered
  const modeBox = 'select[aria-label="状況確認 の承認モード"]';
  const savedCheck = async () => ((await (await fetch(`${base}/api/settings`)).json()) as { autoStart: { byKind: { check?: { runner?: string; permissionMode?: string; budgetUsd?: number; shadow?: string } } } }).autoStart.byKind.check;
  await clickIn(`[...document.querySelectorAll('.auto-start-kinds .row')].find(r => r.textContent.startsWith('状況確認'))`, "変える");
  await until(() => evaluate(`!!document.querySelector('${modeBox}')`), "状況確認's approval select");
  assert(JSON.stringify(await evaluate(`[...document.querySelector('${modeBox}').options].map(o => o.textContent)`)) === JSON.stringify(["承認: 既定に従う", "承認: 確認", "承認: 計画"]), "approval options");
  await setField(modeBox, "plan");
  await until(async () => (await savedCheck())?.permissionMode === "plan", "状況確認 saved with plan");
  await setField('input[aria-label="状況確認 の予算"]', "5");
  await evaluate(`document.querySelector('input[aria-label="状況確認 の予算"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`); // Enter commits
  await until(async () => (await savedCheck())?.budgetUsd === 5, "状況確認 budget saved");
  // 並走: the kind's own runner (共通 = claude here) is not offered
  const shadowBox = 'select[aria-label="状況確認 の並走"]';
  assert(JSON.stringify(await evaluate(`[...document.querySelector('${shadowBox}').options].map(o => o.textContent)`)) === JSON.stringify(["並走: 全体の設定に従う", "並走: しない", "並走: codex"]), "並走 options");
  await setField(shadowBox, "codex");
  await until(async () => (await savedCheck())?.shadow === "codex", "状況確認 saved with 並走 codex");
  await call("Page.reload");
  await until(() => evaluate(`!!document.querySelector('.rail')`), "Rail after the reload");
  await click("Settings");
  for (const c of ["バックログを進める", "どの仕事をどのランナーで"]) await openSettingsCard(c);
  await until(() => evaluate(`!!document.querySelector('${modeBox}')`), "状況確認's approval select after the reload");
  const checkAfter = await savedCheck();
  const modeShown = await evaluate(`document.querySelector('${modeBox}').value + "/" + document.querySelector('select[aria-label="状況確認 のランナー"]').selectedOptions[0].textContent`);
  const othersAfter = await evaluate(kindLines) as string[];
  assert(checkAfter?.permissionMode === "plan" && checkAfter.shadow === "codex" && checkAfter.runner === undefined && modeShown === "plan/共通" && othersAfter.filter(onCommon).length === 11 && !(await evaluate(`!!document.querySelector('select[aria-label="実装 の承認モード"]')`)), `状況確認: ${JSON.stringify(checkAfter)} ${modeShown} ${othersAfter.join(" / ")}`);
  // an emptied budget removes it (null); 並走 back to 全体の設定に従う removes that
  await setField('input[aria-label="状況確認 の予算"]', "");
  await evaluate(`document.querySelector('input[aria-label="状況確認 の予算"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await until(async () => { const c = await savedCheck(); return c?.budgetUsd === undefined && c?.permissionMode === "plan"; }, "状況確認 budget removed");
  await setField(shadowBox, "");
  await until(async () => { const c = await savedCheck(); return c?.shadow === undefined && c?.permissionMode === "plan"; }, "状況確認 並走 removed");
  await click("共通に戻す");
  await until(async () => (await savedCheck()) === undefined, "状況確認 back on 共通");
  await click("Backlog");
  await until(() => evaluate(read), "backlog again");
  await tab("すべて");

  // gh failing: the screen says which workspace could not be read and why, instead of showing empty stages
  await until(() => evaluate(`!!document.querySelector('.backlog') && !document.querySelector('.backlog button.ghost')?.disabled`), "backlog with 再読込 enabled");
  failing = true;
  await click("再読込");
  const failures = await until(async () => {
    const lines = await evaluate(`[...document.querySelectorAll('.backlog .backlog-error-msg')].map(e => e.textContent)`) as string[];
    return lines.length === 2 ? lines.sort() : null;
  }, "failure message per workspace");
  assert(JSON.stringify(failures) === JSON.stringify([metaName, "lib"].sort().map((n) => `${n} を読めませんでした: gh repo view: unexpected response`)), `failures: ${JSON.stringify(failures)}`);

  // the failing row takes the repository variable its Project URL is under; saved per workspace, shown again after a reload
  const libInput = `#pv-${libId}`;
  // the backlog may be read again meanwhile (the stage Tasks stopped above): wait for the row's input to be there
  await until(() => evaluate(`!!document.querySelector(${JSON.stringify(libInput)})`), "lib's projectVar input");
  await setField(libInput, "LIB_PROJECT_URL");
  await evaluate(`document.querySelector(${JSON.stringify(libInput)}).closest('.backlog-error').querySelector('button').click()`);
  await until(() => core.db.getWorkspace(libId)?.projectVar === "LIB_PROJECT_URL" || null, "projectVar saved");
  await click("Schedules");
  await until(() => evaluate(`!document.querySelector('.backlog')`), "Schedules before the backlog again");
  await click("Backlog");
  const shownVar = await until(async () => ((await evaluate(`document.querySelector(${JSON.stringify(libInput)})?.value ?? ""`)) as string) || null, "saved projectVar shown");
  assert(shownVar === "LIB_PROJECT_URL" && core.db.listWorkspaces().find((w) => w.kind === "meta")!.projectVar === undefined, `projectVar: ${shownVar}`);

  // coming back to the tab shows the last list at once, with when it was read, while a slow GitHub is read again;
  // the screen stays on the backlog (no /_auth/, no Home) and the new list replaces it
  failing = false;
  await until(() => evaluate(`!document.querySelector('.backlog button.ghost')?.disabled`), "再読込 enabled");
  await click("再読込");
  await until(() => evaluate(`document.querySelectorAll('.backlog .backlog-item').length > 0 && !document.querySelector('.backlog-error-msg')`), "the list again");

  // the token cannot read lib's Project: its row says so, instead of every PBI as 分解待ち
  projectUnreadable = true;
  await click("再読込");
  const unreadable = await until(async () => ((await evaluate(`[...document.querySelectorAll('.backlog .backlog-error-msg')].map(e => e.textContent).join("\\n")`)) as string) || null, "the unreadable Project's reason");
  assert(/^lib を読めませんでした: Project .+\/\d+ を読めない（トークンの権限）$/.test(unreadable), `unreadable Project: ${unreadable}`);
  projectUnreadable = false;
  await until(() => evaluate(`!document.querySelector('.backlog button.ghost')?.disabled`), "再読込 enabled");
  await click("再読込");
  await until(() => evaluate(`!document.querySelector('.backlog-error-msg')`), "the unreadable Project's reason gone");
  const hintNow = () => evaluate(`document.querySelector('.backlog .head .hint')?.textContent ?? ""`) as Promise<string>;
  const readAt = (await hintNow()).replace(/ に GitHub から取得.*/, "");
  // GitHub slow: 再読込 imports first, six calls here at 2.5 s — longer than Bun's default idle timeout
  await until(() => evaluate(`!document.querySelector('.backlog button.ghost')?.disabled`), "再読込 enabled");
  delayMs = 2_500;
  await Bun.sleep(1_100); // the hint shows seconds: the import below starts in another second than the one shown
  await click("再読込");
  const back = Date.now();
  const lastShown = await until(async () => (await hintNow()).includes("取り込み中") && (await evaluate(`document.querySelectorAll('.backlog .backlog-item').length`)) as number || null, "the last list");
  const lastShownMs = Date.now() - back;
  const loadingHint = await hintNow();
  assert(lastShownMs < 1_000 && loadingHint === `${readAt} に GitHub から取得 · GitHub から取り込み中…`, `last list after ${lastShownMs} ms, hint: ${loadingHint}`);
  const onBacklog = () => evaluate(`location.pathname === "/backlog" && !!document.querySelector('.backlog') && document.querySelector('nav.tabs button.on')?.textContent.trim() === "Backlog"`) as Promise<boolean>;
  while (Date.now() - back < 15_000) { assert(await onBacklog(), `left the backlog after ${Date.now() - back} ms`); await Bun.sleep(250); }
  let replaced = "";
  while (Date.now() - back < 45_000 && !replaced) { assert(await onBacklog(), `left the backlog after ${Date.now() - back} ms`); const h = await hintNow(); if (!h.includes("取り込み中") && !h.startsWith(readAt)) replaced = h; else await Bun.sleep(250); }
  assert(replaced, `the list was not replaced: ${await hintNow()}`);
  const slowGitHub = { lastShown, lastShownMs, loadingHint, stayedMs: Date.now() - back, replaced };

  // two answers in flight at once: the one answered first does not come back when the second one lands (found in review)
  for (const p of pages) for (const n of p.data.repository.issues.nodes) if (n.number === 306) n.labels.nodes.push({ name: "needs-decision" });
  delayMs = 0;
  await click("再読込");
  await until(async () => (await evaluate(`${read} && document.querySelectorAll('section[data-stage="needs-decision"] .decision-card').length === 2`)) || null, "both 判断待ち again");
  writeDelayMs = (cwd) => (cwd === libDir ? 1_000 : 300);
  delayMs = 3_000; // the reads after the answers stay out until the check below
  const writesBefore = issueWrites.length;
  await evaluate(`(() => { for (const c of document.querySelectorAll('section[data-stage="needs-decision"] .decision-card')) { const t = c.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'A で'); t.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
  await evaluate(`[...document.querySelectorAll('section[data-stage="needs-decision"] .decision-card button')].forEach((b) => b.click())`);
  // the reads after the answers (3 s) end long before the comments leave their 60 s send window, so look while they are in flight
  await Bun.sleep(1_500);
  const cardsWhileReading = await evaluate(`document.querySelectorAll('section[data-stage="needs-decision"] .decision-card').length`) as number;
  assert(cardsWhileReading === 0 && (await hintNow()).includes("取り込み中"), `判断待ち after both answers: ${cardsWhileReading}, hint: ${await hintNow()}`);
  await until(() => issueWrites.length >= writesBefore + 4 || null, "both answers written", SEND_WAIT_MS); // comment + label, per answer
  writeDelayMs = () => 0;
  delayMs = 0;
  await fetch(`${base}/api/workspaces/${libId}`, { method: "PATCH", body: JSON.stringify({ projectVar: null }) });

  // a Task's 判断待ち: Task `#330` of in-progress `#307` asks → `#307` waits with "Task `#330` の判断待ち" → the answer goes to `#330`
  decisions.data.repository.i307!.subIssues!.nodes.push({ number: 330, state: "OPEN", labels: { nodes: [{ name: "type:task" }, { name: "needs-decision" }] }, comments: { nodes: [{ body: "## 判断待ち\n**問い**: 表示をどちらにするか", createdAt: "2026-09-28T03:00:00Z" }] } } as never);
  const card307 = `[...document.querySelectorAll('section[data-stage="needs-decision"] .decision-card')].find(c => c.querySelector('a').href === '${issuePage(metaId, 307)}')`;
  await until(async () => (await evaluate(read)) || null, "read before 再読込");
  await click("再読込");
  await until(async () => (await evaluate(`${read} && !!${card307}`)) || null, "#307 waits on its Task");
  const taskDecision = await evaluate(`(() => { const c = ${card307}; const l = c.querySelector('.task-decision'); return { line: l?.textContent ?? "", href: l?.querySelector('a')?.href ?? "", question: c.querySelector('pre.wrap').textContent }; })()`) as { line: string; href: string; question: string };
  assert(taskDecision.line === "Task #330 の判断待ち" && taskDecision.href === issuePage(metaId, 330) && taskDecision.question.includes("表示をどちらにするか"), `task decision: ${JSON.stringify(taskDecision)}`);
  const writesBeforeTask = issueWrites.length;
  await evaluate(`(() => { const t = ${card307}.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'A で'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await evaluate(`${card307}.querySelector('button').click()`);
  await until(async () => (await evaluate(`${read} && !${card307}`)) || null, "#307 leaves 判断待ち");
  await until(() => issueWrites.length >= writesBeforeTask + 2 || null, "the Task's answer sent", SEND_WAIT_MS);
  const taskAnswer = issueWrites.slice(writesBeforeTask).map((a) => a.slice(0, 3).join(" ") + (a.includes("--remove-label") ? " --remove-label " + a[a.indexOf("--remove-label") + 1] : ""));
  assert(JSON.stringify(taskAnswer) === JSON.stringify(["issue comment 330", "issue edit 330 --remove-label needs-decision"]), `task answer: ${JSON.stringify(taskAnswer)}`);

  // a permission sentence typed in the answer box: the first press saves nothing and shows the head, a push after it is
  // shown again, and the press after that saves and says what the permission is for. Seen at 390px: nothing runs off
  decisions.data.repository.i307!.subIssues!.nodes.push({ number: 331, state: "OPEN", labels: { nodes: [{ name: "type:task" }, { name: "needs-decision" }] }, comments: { nodes: [{ body: "## 判断待ち\n**問い**: PR #12 を進めるか", createdAt: "2026-09-28T03:30:00Z" }] } } as never);
  await click("再読込");
  await until(async () => (await evaluate(`${read} && !!${card307}`)) || null, "#307 waits again");
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const grantShot = async (name: string, target: string) => {
    if (!process.env.SCREENSHOT_DIR) return;
    for (const [prefix, width, height, mobile] of [["1280", 1280, 900, false], ["390", 390, 844, true]] as const) {
      await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      // the lines that name this machine's temporary directory are left out of the picture
      await evaluate(`(() => { const s = document.createElement('style'); s.id = 'shot'; s.textContent = '.banner.error, .statusbar { display: none !important; }'; document.head.append(s); })()`);
      await Bun.sleep(300);
      await evaluate(`(${target}).scrollIntoView({ block: 'center' })`);
      const png = await call("Page.captureScreenshot", { format: "png" });
      await Bun.write(join(process.env.SCREENSHOT_DIR, `${prefix}-${name}.png`), Buffer.from(png.data, "base64"));
      await evaluate(`document.getElementById('shot').remove()`);
    }
  };
  const fits = async (selector: string) => assert((await evaluate(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('${selector}')].every((e) => e.getBoundingClientRect().right <= innerWidth && e.scrollWidth <= e.clientWidth)`)) === true, `${selector} runs off at 390px`);
  const writesBeforeGrant = issueWrites.length;
  await evaluate(`${card307}.querySelector('details.decision').open = true`);
  await evaluate(`(() => { const t = ${card307}.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'PR #12 を判定の外でマージしてよい'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const pressAnswer = () => evaluate(`${card307}.querySelector('button.pri').click()`);
  const refusalShows = (word: string) => until(() => evaluate(`(() => { const r = ${card307}?.querySelector('.reply-grant.refused'); return r && r.textContent.includes('${word}') ? r.textContent : null; })()`), `the refusal with ${word}`) as Promise<string>;
  await pressAnswer();
  const grantUnsaved = await refusalShows("head 1a2b3c4d5");
  assert(grantUnsaved.startsWith("まだ保存していません") && grantUnsaved.includes("acme/app の PR #12"), `first press: ${grantUnsaved}`);
  await fits(".decision-card .reply-grant");
  await grantShot("grant-unsaved", `${card307}.querySelector('.reply-grant')`);
  pr12Head = "9f8e7d6c5".padEnd(40, "0");
  await pressAnswer();
  const grantPushed = await refusalShows("head 9f8e7d6c5");
  assert(grantPushed.includes("新しい push") && grantPushed.includes("1a2b3c4d5 → 9f8e7d6c5"), `after a push: ${grantPushed}`);
  await grantShot("grant-pushed", `${card307}.querySelector('.reply-grant')`);
  assert(issueWrites.length === writesBeforeGrant, `written before the head was shown: ${JSON.stringify(issueWrites.slice(writesBeforeGrant))}`);
  await pressAnswer();
  const grantSaved = await until(() => evaluate(`document.querySelector('.backlog .backlog-said [role="status"]')?.textContent ?? null`), "what was permitted") as string;
  assert(grantSaved.startsWith("#307 に回答しました。許可の付く先:") && grantSaved.includes("head 9f8e7d6c5"), `saved: ${grantSaved}`);
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await fits(".backlog-said, .backlog-said .reply-grant");
  await grantShot("grant-saved", `document.querySelector('.backlog-said')`);
  await until(() => issueWrites.length >= writesBeforeGrant + 2 || null, "the permission's answer sent", SEND_WAIT_MS);
  await click("閉じる");
  await until(() => evaluate(`!document.querySelector('.backlog-said')`), "the line closes");
  await call("Emulation.clearDeviceMetricsOverride");
  console.log(`grant answer: ${JSON.stringify({ grantUnsaved, grantPushed, grantSaved })}`);

  // The promotion line: a newer tag while a Task runs → 昇格待ち; that tag went back by itself → 失敗 + 救援画面.
  git("commit", "-q", "--allow-empty", "-m", "feat: second (#2)");
  git("tag", "v0.2.0");
  const tagged = git("rev-parse", "HEAD");
  const busyTasks = () => core.db.listTasksByStatus("running").length + core.db.listTasksByStatus("waiting").length;
  // a Task that runs (it waits on its approval) for the promotion to wait on
  assert((await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ workspaceId: libId, title: "動いている Task", prompt: "ls" }) })).status === 201, "a running Task");
  await until(() => busyTasks() > 0, "the Task runs");
  const scheduleId = ((await (await fetch(`${base}/api/schedules`)).json()) as Array<{ id: string; action?: string }>).find((x) => x.action === "backlog-next")!.id;
  const promotionShown = async () => {
    await fetch(`${base}/api/schedules/${scheduleId}/run`, { method: "POST" });
    await until(async () => (await evaluate(read)) || null, "read before 再読込");
    await click("再読込");
    return until(async () => (await evaluate(`(() => { const l = document.querySelector('.backlog .promotion'); return l && { text: l.textContent, href: l.querySelector('a')?.href ?? null, target: l.querySelector('a')?.target ?? null }; })()`)) as { text: string; href: string | null; target: string | null } | null, "promotion line");
  };
  const waiting = await promotionShown();
  assert(waiting.text === `v0.2.0 の昇格待ち: 動いている・待っている Task ${busyTasks()} 件が終わると入る` && waiting.href === null && promoted.length === 0, `waiting: ${JSON.stringify(waiting)}`);
  // the band and the line are made from one value: the wait read with the Backlog is in the band too, and when the health the
  // app reads again says the restart was asked for, and then that it is over, the line on the open screen follows without 再読込 (sb-rescue does not answer while asked: the line has only the band's value, and neither goes)
  const bandText = () => evaluate(`document.querySelector('.promotion-drain summary')?.textContent ?? ""`) as Promise<string>;
  await until(async () => (await bandText()).includes("v0.2.0 の昇格待ち") || null, "the band says the same wait");
  await evaluate(`(() => { window.realFetch = window.fetch; window.drainSaid = { tag: "v0.2.0", since: Date.now(), asked: Date.now(), queued: 0 };
    window.fetch = async (...a) => { const path = new URL(a[0]?.url ?? a[0], location.href).pathname; if (path === "/api/daemon/release" && window.drainSaid) { window.unread = (window.unread ?? 0) + 1; return Response.json({ managed: false, error: "sb-rescue did not answer" }); } const r = await window.realFetch(...a); const key = { "/api/health": "promotionDrain", "/api/daemon/release": "drain" }[path];
      return key ? new Response(JSON.stringify({ ...(await r.json()), [key]: window.drainSaid, ...(key === "drain" ? { hold: null } : {}) }), { status: r.status, headers: { "content-type": "application/json" } }) : r; }; })()`);
  const rereadHealth = () => evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
  const lineText = () => evaluate(`document.querySelector('.backlog .promotion')?.textContent ?? ""`) as Promise<string>;
  await rereadHealth();
  const askedText = "v0.2.0 の昇格中。新しいターンは再起動後に始まります";
  await until(async () => ((await lineText()) === askedText && (await bandText()).includes(askedText)) || null, "the line and the band say the restart was asked for, without 再読込");
  await until(async () => (await evaluate(`window.unread ?? 0`)) || null, "the release read again without an answer");
  await Bun.sleep(300);
  assert((await lineText()) === askedText && (await bandText()).includes(askedText), `an answer without the status cleared the wait: ${JSON.stringify([await lineText(), await bandText()])}`);
  await evaluate(`window.drainSaid = null`);
  await rereadHealth();
  await until(async () => ((await lineText()) === "" && (await bandText()) === "") || null, "the line does not go back to the old wait once it is over");
  await evaluate(`window.fetch = window.realFetch`);
  releaseHistory.unshift({ ts: Date.now(), action: "auto-rollback", from: tagged, to: running, ok: false, reason: "went back by itself: health" });
  const failed = await until(async () => { const l = await promotionShown(); return l.text.startsWith("昇格に失敗した版のまま") ? l : null; }, "failed promotion line");
  assert(failed.text === "昇格に失敗した版のまま: v0.2.0 救援画面 →" && failed.href === `${rescueUrl}/` && failed.target === "_blank" && promoted.length === 0, `failed: ${JSON.stringify(failed)}`);
  const promotionLine = { waiting: waiting.text, failed: failed.text, rescueLink: failed.href };

  // 自分で書いて保存 (＋ 指示 → 詳細): saved while the Backlog is open, the list is read again and the row appears
  {
    const newTitle = "PBI: 指示の欄から保存した";
    await until(async () => (await evaluate(read)) || null, "backlog before the new Issue");
    await click("＋ 指示");
    await until(() => evaluate(`!!document.querySelector('dialog.feedback-dialog[open] details.compose-details')`), "the 指示 dialog for the new Issue");
    const saveForm = `document.querySelector('dialog.feedback-dialog[open] details.compose-save')`;
    if (!(await evaluate(`document.querySelector('dialog.feedback-dialog[open] details.compose-details').open`))) await press(`document.querySelector('dialog.feedback-dialog[open] details.compose-details > summary')`, "詳細");
    await until(() => evaluate(`!!${saveForm}`), "自分で書いて保存");
    if (!(await evaluate(`${saveForm}.open`))) await press(`${saveForm}.querySelector('summary')`, "自分で書いて保存を開く");
    await until(() => evaluate(`${saveForm}.open`), "自分で書いて保存 is open");
    await evaluate(`(() => { const set = (e, v) => { Object.getOwnPropertyDescriptor(e.constructor.prototype, 'value').set.call(e, v); e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); }; const f = ${saveForm}; set(f.querySelectorAll('select')[1], 'type:pbi'); set(f.querySelector('input'), ${JSON.stringify(newTitle)}); })()`);
    await press(`[...${saveForm}.querySelectorAll('button')].find(b => b.textContent.trim() === '手元に保存')`, "手元に保存");
    await until(() => evaluate(`!![...${saveForm}.querySelectorAll('*')].find(e => e.textContent.includes('手元に保存しました'))`), "the save answered");
    await press(`[...document.querySelectorAll('dialog.feedback-dialog[open] button')].find(b => b.textContent.trim() === "やめる")`, "the dialog's やめる");
    await until(() => evaluate(`!document.querySelector('dialog.feedback-dialog[open]')`), "the dialog closes after saving");
    await until(() => evaluate(`!!document.querySelector('.backlog') && document.querySelector('.backlog').textContent.includes(${JSON.stringify(newTitle)})`), "the saved Issue's row appears with the Backlog still open");
  }

  // 選択バー: rows are ticked, the bar sends them to the queue or into a bundle. Clicks only, no key input. Last, because (e) starts a real
  // bundle, which holds the schedules and the promotion until it is released (nothing after this reads either)
  const selKeys = (prefix = "") => evaluate(`[...new Set([...document.querySelectorAll('[data-select]')].map(b => b.dataset.select).filter(k => k.startsWith(${JSON.stringify(prefix)})))]`) as Promise<string[]>;
  const selCount = () => evaluate(`Number(document.querySelector('[data-select-bar] [data-select-count], [data-select-count]')?.textContent.match(/\\d+/)?.[0] ?? 0)`) as Promise<number>;
  const barShown = () => evaluate(`!!document.querySelector('[data-select-bar]')`) as Promise<boolean>;
  const queueNow = async () => ((await (await fetch(`${base}/api/backlog/queue`)).json()) as { items: Array<{ workspaceId: string; number: number }> }).items.map((i) => ({ workspaceId: i.workspaceId, number: i.number }));
  const keyOf = (k: string) => ({ workspaceId: k.slice(0, k.lastIndexOf(":")), number: Number(k.slice(k.lastIndexOf(":") + 1)) });
  const showLayout = async (label: string) => {
    await evaluate(`(() => { const d = document.querySelector('.backlog details.backlog-view'); if (d) d.open = true; })()`);
    await press(`[...document.querySelectorAll('.backlog .backlog-view .chip')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`, `layout ${label}`);
    await until(() => evaluate(`${read} && [...document.querySelectorAll('.backlog .backlog-view .chip')].some(b => b.textContent.trim() === ${JSON.stringify(label)} && b.getAttribute('aria-pressed') === 'true')`), `layout ${label} shown`);
  };
  const tick = async (key: string) => {
    await evaluate(`document.querySelector('[data-select="${key}"]')?.scrollIntoView({ block: 'center' })`);
    await press(`document.querySelector('[data-select="${key}"]')`, `row box ${key}`);
  };
  const clearSelection = async () => {
    if (await barShown()) await press(`document.querySelector('[data-select-clear]')`, "選択を外す");
    await until(async () => !(await barShown()), "the select bar gone");
  };
  const countIs = (n: number, label: string) => until(async () => ((await selCount()) === n ? true : null), label);
  const dialogText = () => evaluate(`document.querySelector('dialog[data-bundle-confirm]')?.textContent ?? ''`) as Promise<string>;
  const pbiTitle = async (workspaceId: string, number: number) => ((await (await fetch(`${base}/api/backlog`)).json()) as { items: Array<{ workspaceId: string; number: number; title: string }> }).items.find((i) => i.workspaceId === workspaceId && i.number === number)!.title;
  await click("Backlog");
  await until(() => evaluate(`${read} && !!document.querySelector('[data-select]')`), "the backlog with row boxes");
  const selectBar: Record<string, unknown> = {};
  // (a) in each of the three views two ticks make a count of 2, the count stays through a change of view, 選択を外す removes the bar
  const views = ["一覧", "ボード", "キュー"];
  for (const [i, view] of views.entries()) {
    await showLayout(view);
    await clearSelection();
    await until(async () => ((await selKeys()).length >= 2 ? true : null), `two row boxes in ${view}`);
    for (const key of (await selKeys()).slice(0, 2)) await tick(key);
    await countIs(2, `${view}: count 2`);
    await showLayout(views[(i + 1) % views.length]!);
    await countIs(2, `${view}: count 2 after the view changed`);
    await clearSelection();
  }
  selectBar.views = views.length;
  await showLayout("一覧");
  const metaKeys = await selKeys(`${metaId}:`);
  const libKeys = await selKeys(`${libId}:`);
  assert(metaKeys.length >= 3 && libKeys.length >= 1, `row boxes: ${metaKeys.length} of ${metaName}, ${libKeys.length} of lib`);
  // (b) acme/app's row, then acme/lib's: the queue's end holds them in that order; the same two again change nothing
  // two PBIs: a bundle refuses a request
  const openItems = ((await (await fetch(`${base}/api/backlog`)).json()) as { items: Array<{ workspaceId: string; number: number; type: string }> }).items;
  const metaPbis = metaKeys.filter((k) => openItems.some((i) => i.type === "pbi" && i.workspaceId === keyOf(k).workspaceId && i.number === keyOf(k).number));
  const [appKey, appKey2] = [metaPbis[0]!, metaPbis[1]!];
  const libKey = libKeys[0]!;
  const queueBefore = await queueNow();
  assert(!queueBefore.some((q) => [appKey, libKey].some((k) => q.workspaceId === keyOf(k).workspaceId && q.number === keyOf(k).number)), `already queued: ${JSON.stringify(queueBefore)}`);
  await tick(appKey);
  await tick(libKey);
  await countIs(2, "two rows of two workspaces");
  await press(`document.querySelector('[data-select-last]')`, "末尾に入れる");
  const queued = await until(async () => { const q = await queueNow(); return q.length === queueBefore.length + 2 ? q : null; }, "the queue holds the two rows");
  assert(JSON.stringify(queued.slice(-2)) === JSON.stringify([keyOf(appKey), keyOf(libKey)]), `queue end: ${JSON.stringify(queued.slice(-2))}`);
  assert(metaId !== libId && queued.at(-2)!.workspaceId === metaId && queued.at(-1)!.workspaceId === libId, "each item names its workspace");
  await clearSelection();
  await tick(appKey);
  await tick(libKey);
  await countIs(2, "the same two rows again");
  await evaluate(`document.querySelector('[data-select-last]')?.click()`); // pressable: the two are the queue's last already, so placing them last keeps the queue as it is
  await Bun.sleep(1_500);
  assert(JSON.stringify(await queueNow()) === JSON.stringify(queued), `the same rows queued twice: ${JSON.stringify(await queueNow())}`);
  await clearSelection();
  selectBar.queued = queued.slice(-2).map((q) => q.number);
  // (b2)-(b4) what 「末尾に入れる」 sends is `place`, so a write from elsewhere after the screen read the queue stays; a failed save puts the rows back; the button waits for the answer
  const sameKey = (a: { workspaceId: string; number: number }, k: string) => a.workspaceId === keyOf(k).workspaceId && a.number === keyOf(k).number;
  const queuePut = (body: unknown) => fetch(`${base}/api/backlog/queue`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const removedNow = async () => ((await (await fetch(`${base}/api/backlog/queue`)).json()) as { ended: Array<{ reason: string }> }).ended.filter((e) => e.reason === "removed").length;
  const free = [...metaKeys, ...libKeys].filter((k) => !queued.some((q) => sameKey(q, k)));
  assert(free.length >= 3, `rows not queued: ${free.length}`);
  const [otherKey, pickA, pickB] = [free[0]!, free[1]!, free[2]!];
  // (b2) another writer puts a PBI in after the screen read the queue; two rows chosen on the screen are added after it
  const removedBefore = await removedNow();
  assert((await queuePut({ items: [...queued, keyOf(otherKey)] })).ok, "the other writer's PUT");
  await tick(pickA);
  await tick(pickB);
  await countIs(2, "b2: two rows");
  await press(`document.querySelector('[data-select-last]')`, "末尾に入れる (b2)");
  const afterOther = await until(async () => { const q = await queueNow(); return q.length === queued.length + 3 ? q : null; }, "b2: the queue holds the other writer's PBI and the two rows");
  assert(JSON.stringify(afterOther) === JSON.stringify([...queued, keyOf(otherKey), keyOf(pickA), keyOf(pickB)]), `b2 queue: ${JSON.stringify(afterOther)}`);
  assert((await removedNow()) === removedBefore, "b2: nothing was recorded as removed");
  selectBar.otherWriter = { kept: true, removed: (await removedNow()) - removedBefore };
  assert((await queuePut({ items: queued })).ok, "b2: back to the queue before");
  // (b3) a 503 on the PUT: the error line shows, the count is what it was, and pressing again sends the PUT again
  let puts = 0;
  let held = null as string | null;
  let mode: "fail" | "hold" | "pass" = "fail";
  onPaused = async (p) => {
    const isPut = p.request.method === "PUT" && new URL(p.request.url).pathname === "/api/backlog/queue";
    if (isPut) puts++;
    if (isPut && mode === "fail") await call("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 503, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from('{"error":"unavailable"}').toString("base64") }).catch(() => undefined);
    else if (isPut && mode === "hold") held = p.requestId;
    else await call("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined);
  };
  await call("Fetch.enable", { patterns: [{ urlPattern: "*/api/backlog/queue", requestStage: "Request" }] });
  await clearSelection();
  await tick(pickA);
  await tick(pickB);
  await countIs(2, "b3: two rows");
  await press(`document.querySelector('[data-select-last]')`, "末尾に入れる (b3, refused)");
  await until(() => evaluate(`[...document.querySelectorAll('.banner.error[role="alert"]')].some((b) => b.textContent.includes('キューを保存できませんでした'))`), "b3: the save failure line");
  await countIs(2, "b3: the rows are chosen again");
  assert(puts === 1 && JSON.stringify(await queueNow()) === JSON.stringify(queued), `b3: ${puts} PUT, queue ${JSON.stringify(await queueNow())}`);
  // the button can be pressed again once the failed save has been answered and the queue read back
  mode = "hold";
  await press(`document.querySelector('[data-select-last]')`, "末尾に入れる (b3, again)");
  await until(() => (held ? true : null), "b3: the second PUT");
  assert(puts === 2, `b3: PUTs ${puts}`);
  selectBar.failedSave = { count: 2, puts };
  // (b4) while that PUT is held, rows chosen again show the button off; once the answer is back it can be pressed
  await tick(otherKey);
  await countIs(1, "b4: one row chosen while the save is held");
  const whileHeld = await evaluate(`document.querySelector('[data-select-last]')?.disabled`);
  assert(whileHeld === true, `b4: button while the PUT is held: ${whileHeld}`);
  mode = "pass";
  await call("Fetch.continueRequest", { requestId: held as unknown as string });
  await until(() => evaluate(`document.querySelector('[data-select-last]')?.disabled === false`), "b4: the button can be pressed after the answer");
  await press(`document.querySelector('[data-select-last]')`, "末尾に入れる (b4)");
  await until(async () => { const q = await queueNow(); return q.length === queued.length + 3 ? q : null; }, "b4: the queue holds the rows");
  selectBar.heldDisabled = { whileHeld, afterAnswer: false };
  await call("Fetch.disable");
  onPaused = null;
  assert((await queuePut({ items: queued })).ok, "b4: back to the queue before");
  await clearSelection();
  // (c) 条件で選ぶ (選ぶ) only ticks rows: the queue stays, the count is what it ticked
  await showLayout("キュー");
  await clearSelection();
  const queueBeforePick = await queueNow();
  await press(`(() => { const b = document.querySelector('[data-queue-pick-add]'); b?.closest('details')?.setAttribute('open', ''); return b; })()`, "選ぶ");
  const picked = await until(() => selCount(), "rows ticked by 選ぶ");
  await Bun.sleep(500);
  assert(JSON.stringify(await queueNow()) === JSON.stringify(queueBeforePick), `選ぶ changed the queue: ${JSON.stringify(await queueNow())}`);
  const ticked = await evaluate(`document.querySelectorAll('[data-select]:checked').length`) as number;
  assert(picked === ticked, `選ぶ: count ${picked}, ticked ${ticked}`);
  await clearSelection();
  selectBar.picked = picked;
  // (d) a row of acme/app and one of acme/lib: no bundle (one repository per bundle); the line under the button names both repositories
  await showLayout("一覧");
  await tick(appKey);
  await tick(libKey);
  await countIs(2, "one row of each workspace");
  const mixed = await evaluate(`(() => { const b = document.querySelector('[data-select-bundle]'); return { disabled: b?.disabled ?? null, reason: document.querySelector('[data-select-bundle-reason]')?.textContent ?? '' }; })()`) as { disabled: boolean | null; reason: string };
  assert(mixed.disabled === true && mixed.reason.includes("lib") && mixed.reason.includes("app"), `mixed bundle: ${JSON.stringify(mixed)}`);
  await clearSelection();
  // (i)-(iii) the bundle's hold and the workspace list are read again each time the list is read, and a failed read says so under the button.
  // Answers are made up in the page's requests (CDP Fetch); the daemon is not touched
  type Answer = { status: number; body: string };
  const requests = new Map<string, number>();
  const intercept = async (answer: (path: string, n: number) => Answer | null) => {
    requests.clear();
    onPaused = async (p) => {
      const path = new URL(p.request.url).pathname;
      const n = (requests.get(path) ?? 0) + 1;
      requests.set(path, n);
      const a = p.request.method === "GET" ? answer(path, n) : null;
      const sent = a
        ? call("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: a.status, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(a.body).toString("base64") })
        : call("Fetch.continueRequest", { requestId: p.requestId });
      await sent.catch(() => undefined);
    };
    await call("Fetch.enable", { patterns: [{ urlPattern: "*/api/*", requestStage: "Request" }] });
  };
  const stopIntercept = async () => {
    await call("Fetch.disable");
    onPaused = null;
  };
  const reopenBacklog = async () => {
    await click("Schedules");
    await until(() => evaluate(`!!document.querySelector('main.schedules')`), "Schedules");
    await click("Backlog");
    await until(() => evaluate(`${read} && !!document.querySelector('[data-select]')`), "the backlog reopened");
  };
  const gateNow = () => evaluate(`(() => ({ disabled: document.querySelector('[data-select-bundle]')?.disabled ?? null, reason: document.querySelector('[data-select-bundle-reason]')?.textContent ?? '' }))()`) as Promise<{ disabled: boolean | null; reason: string }>;
  const tickTwo = async () => {
    await clearSelection();
    await tick(appKey);
    await tick(appKey2);
    await countIs(2, "two rows of acme/app");
  };
  const holdBody = JSON.stringify([{ taskId: "task_e2ehold", workspaceId: keyOf(appKey).workspaceId, since: Date.now() - 60_000, schedules: ["a", "b"], base: "v1.0.0", promotion: true }]);
  // (i) the hold is read on opening and again by 再読込, even when the list answers with the same fetchedAt: the line goes when the second answer is the empty list
  const listBody = await (await fetch(`${base}/api/backlog`)).text();
  const fetchedAt = (JSON.parse(listBody) as { fetchedAt: number }).fetchedAt;
  const listAnswers: number[] = [];
  await intercept((path, n) => {
    if (path === "/api/backlog") {
      listAnswers.push((JSON.parse(listBody) as { fetchedAt: number }).fetchedAt);
      return { status: 200, body: listBody };
    }
    if (path === "/api/bundle") return { status: 200, body: n === 1 ? holdBody : "[]" };
    return null;
  });
  await reopenBacklog();
  await until(() => evaluate(`!!document.querySelector('[data-bundle-hold]')`), "the hold line read on opening");
  await click("再読込");
  await until(() => evaluate(`!document.querySelector('[data-bundle-hold]')`), "the hold line gone after 再読込");
  assert((requests.get("/api/bundle") ?? 0) === 2, `bundle reads: ${requests.get("/api/bundle")}`);
  assert(listAnswers.length >= 2 && listAnswers.every((f) => f === fetchedAt), `list answers: ${JSON.stringify(listAnswers)} / ${fetchedAt}`);
  await stopIntercept();
  // (ii) the workspace list fails on opening: two PBIs of acme/app give the reason; 再読込 (answered this time) lets the button work
  let failWorkspaces = true;
  await intercept((path) => {
    if (path === "/api/workspaces" && failWorkspaces) {
      failWorkspaces = false;
      return { status: 503, body: JSON.stringify({ error: "unavailable" }) };
    }
    return null;
  });
  await reopenBacklog();
  await tickTwo();
  const wsGate = await until(async () => { const g = await gateNow(); return g.reason ? g : null; }, "a reason for the unread workspaces");
  assert(wsGate.disabled === true && wsGate.reason.includes("リポジトリの一覧を読めなかった"), `unread workspaces: ${JSON.stringify(wsGate)}`);
  await click("再読込");
  await until(async () => (await gateNow()).disabled === false, "the bundle button after 再読込");
  await stopIntercept();
  // (iii) the hold fails: the reason says the hold could not be read
  await intercept((path) => (path === "/api/bundle" ? { status: 503, body: JSON.stringify({ error: "unavailable" }) } : null));
  await reopenBacklog();
  await tickTwo();
  const holdGate = await until(async () => { const g = await gateNow(); return g.reason ? g : null; }, "a reason for the unread hold");
  assert(holdGate.disabled === true && holdGate.reason.includes("束の作業中かどうかを読めなかった"), `unread hold: ${JSON.stringify(holdGate)}`);
  await stopIntercept();
  await click("再読込");
  await until(async () => (await gateNow()).disabled === false, "the bundle button once the hold reads again");
  await clearSelection();
  selectBar.reread = { holdReads: 2, workspaces: wsGate.reason, hold: holdGate.reason };
  // (iv) a row is unticked while the confirmation is open: it closes, and the line under the button says why; opening it again clears the line
  await tickTwo();
  await press(`document.querySelector('[data-select-bundle]')`, "the bundle button");
  await until(() => evaluate(`!!document.querySelector('dialog[data-bundle-confirm]')?.open`), "the confirmation before a row changes");
  await evaluate(`document.querySelector('[data-select="${appKey2}"]').click()`);
  await until(() => evaluate(`!document.querySelector('dialog[data-bundle-confirm]')`), "the confirmation closed by the changed selection");
  const closedLine = await until(async () => { const g = await gateNow(); return g.reason ? g : null; }, "the closed reason under the button");
  assert(closedLine.reason.includes("選んだ行が変わったため確認を閉じました"), `closed reason: ${JSON.stringify(closedLine)}`);
  await tick(appKey2);
  await countIs(2, "two rows again");
  await press(`document.querySelector('[data-select-bundle]')`, "the bundle button again");
  await until(() => evaluate(`!!document.querySelector('dialog[data-bundle-confirm]')?.open`), "the confirmation opened again");
  assert((await gateNow()).reason === "", "the closed reason stays after opening again");
  await press(`document.querySelector('dialog[data-bundle-confirm] [data-bundle-cancel]')`, "やめる");
  await until(() => evaluate(`!document.querySelector('dialog[data-bundle-confirm]')?.open`), "the confirmation closed by やめる");
  await clearSelection();
  selectBar.closedReason = closedLine.reason;
  // (e) two of acme/app: the button opens the confirmation (both titles, the warning); やめる starts nothing; まとめて始める starts the bundle
  const [pa, pb] = [keyOf(appKey).number, keyOf(appKey2).number];
  const titles = [await pbiTitle(metaId, pa), await pbiTitle(metaId, pb)];
  const openConfirm = async () => {
    await clearSelection();
    await tick(appKey);
    await tick(appKey2);
    await countIs(2, "two rows of acme/app");
    await press(`document.querySelector('[data-select-bundle]')`, "the bundle button");
    await until(() => evaluate(`!!document.querySelector('dialog[data-bundle-confirm]')?.open`), "the bundle confirmation");
  };
  assert(((await (await fetch(`${base}/api/bundle`)).json()) as unknown[]).length === 0, "no bundle before");
  await openConfirm();
  const confirmText = await dialogText();
  const warning = "始めると、有効な定期実行を全部止め、入れ切るまで昇格を止めます";
  assert(titles.every((t) => confirmText.includes(t)) && confirmText.includes(warning), `confirmation: ${confirmText}`);
  const confirmShape = await evaluate(`(() => { const d = document.querySelector('dialog[data-bundle-confirm]'); const w = [...d.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.includes(${JSON.stringify(warning)})); return { inputs: d.querySelectorAll('input, textarea').length, warningShown: !!w && w.checkVisibility() && !w.closest('details'), right: d.getBoundingClientRect().right }; })()`) as { inputs: number; warningShown: boolean; right: number };
  assert(confirmShape.inputs === 0 && confirmShape.warningShown, `confirmation shape: ${JSON.stringify(confirmShape)}`);
  await press(`document.querySelector('dialog[data-bundle-confirm] [data-bundle-cancel]')`, "やめる");
  await until(() => evaluate(`!document.querySelector('dialog[data-bundle-confirm]')?.open`), "the confirmation closed");
  await Bun.sleep(1_000);
  assert(((await (await fetch(`${base}/api/bundle`)).json()) as unknown[]).length === 0, "やめる started a bundle");
  await openConfirm();
  await press(`document.querySelector('dialog[data-bundle-confirm] [data-bundle-start]')`, "まとめて始める");
  const hold = await until(async () => ((await (await fetch(`${base}/api/bundle`)).json()) as Array<{ taskId: string }>)[0] ?? null, "the bundle's hold") as { taskId: string };
  const bundleTitle = `まとめて入れる: #${pa}, #${pb}`;
  const bundleTask = await until(async () => ((await (await fetch(`${base}/api/tasks`)).json()) as Array<{ id: string; title: string }>).find((t) => t.title === bundleTitle) ?? null, "the bundle's Task");
  assert(bundleTask.id === hold.taskId, `hold ${hold.taskId} / Task ${bundleTask.id}`);
  // (f) the hold's line stays above the list with 止めを解く (not pressed: it asks for a confirmation), and a new bundle is refused with its reason
  // starting opens the bundle's Task like every start: back to the Backlog for the hold's line
  await click("Backlog");
  await until(() => evaluate(`${read} && !!document.querySelector('[data-select]')`), "the backlog after the bundle's Task");
  await click("再読込");
  await until(() => evaluate(`${read} && !!document.querySelector('[data-bundle-hold]')`), "the hold line");
  const holdLine = await evaluate(`(() => { const h = document.querySelector('[data-bundle-hold]'); const b = [...h.querySelectorAll('button')].find((x) => x.textContent.trim() === '止めを解く'); return { release: b ? !b.disabled : null, text: h.textContent }; })()`) as { release: boolean | null; text: string };
  assert(holdLine.release === true, `hold line: ${JSON.stringify(holdLine)}`);
  await clearSelection();
  await tick(appKey);
  await tick(appKey2);
  await countIs(2, "two rows while the bundle works");
  const heldGate = await evaluate(`(() => ({ disabled: document.querySelector('[data-select-bundle]')?.disabled ?? null, reason: document.querySelector('[data-select-bundle-reason]')?.textContent ?? '' }))()`) as { disabled: boolean | null; reason: string };
  assert(heldGate.disabled === true && heldGate.reason.includes("の束の作業中は、") && heldGate.reason.includes("の束を始められません"), `held gate: ${JSON.stringify(heldGate)}`);
  await clearSelection();
  selectBar.bundle = { task: bundleTask.title, hold: hold.taskId };
  // (g) the old doors are gone: no folded bundle section, no per-row queue button, and 「まとめて入れる」 is on no screen but in the Task's title
  const oldDoors = async () => evaluate(`(() => ({ queueAdd: document.querySelectorAll('[data-queue-add]').length, bundleSections: [...document.querySelectorAll('.backlog details.backlog-new, .backlog details')].filter((d) => /まとめて/.test(d.querySelector('summary')?.textContent ?? '')).length, text: document.body.innerText.replace(/まとめて入れる: #\\d+(, #\\d+)*/g, '').includes('まとめて入れる') }))()`) as Promise<{ queueAdd: number; bundleSections: number; text: boolean }>;
  for (const view of ["一覧", "キュー"]) {
    await showLayout(view);
    const doors = await oldDoors();
    assert(doors.queueAdd === 0 && doors.bundleSections === 0 && !doors.text, `old doors in ${view}: ${JSON.stringify(doors)}`);
  }
  selectBar.oldDoors = 0;
  console.log(`select bar: ${JSON.stringify(selectBar)}`);

  assert(!errors.length, `console errors: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ columns: Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, v.length])), workspaceNames, workspaceSwitch, libTask: libTask.title, feedbackOpened, startedTitle, rowShowsRunning, approvalsLink, decisionShown, answered, ghCalls, scheduleLog, slotsAfterReload, kinds: { after: kindsAfter, selects: selectsAfter, saved: savedKinds, libRunner: libTask.runner, reset: resetKinds }, failures: failures.length, shownVar, slowGitHub, overlappingAnswers: cardsWhileReading, inProgress, replyWaiting, closable, waitOwner, prereqs, overlap: overlapShown.text, taskDecision: taskDecision.line, taskAnswer, promotionLine, mockups: { buttons: mockupButtons, opened: mockupOpened.trim(), button390Right: mockup390, scroll390: mockupScroll390 }, selectBar, consoleErrors: errors.length }));
} finally {
  ws?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rescue.stop(true);
  rmSync(home, { recursive: true, force: true });
}
