/**
 * Run after `bun run --cwd apps/web build`: bun scripts/skills-e2e.ts. Requires Chrome (CHROME_BIN overrides).
 * Settings' スキル card end to end on a daemon with a fake runner, whose meta checkout is a temporary folder holding one
 * small sample: added as it is, changed (the name and an attached file) and from nothing; the list's words for each; a
 * refusal of the API shown with the typed text kept; edited, removed; and what a Task started then finds in its folder.
 * A sample gone from Git is listed and can be removed. No sideways scroll at 1280 and 390 wide. Last, with this checkout's
 * real samples copied in: the API lists them and each can be added as it is.
 * SCREENSHOT_DIR=<dir> saves the card (the list, the form from a sample, the form from nothing) at both widths.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../packages/core/src/config.ts";
import { startServer } from "../packages/core/src/server.ts";
import type { RunnerAdapter, Task, WorkspaceSkill } from "@switchboard/protocol";

const root = mkdtempSync(join(tmpdir(), "sb-skills-e2e-"));
const home = join(root, "home");
const meta = join(root, "meta");
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const skillMd = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
const SAMPLE = { "SKILL.md": skillMd("slides", "資料をスライドにする", "# スライド"), "template.html": "<p>sample</p>" };
for (const [path, text] of Object.entries(SAMPLE)) write(join(meta, "ops-kit/skill-samples/slides", path), text);
const repo = (name: string) => {
  const path = join(root, name);
  write(join(path, "README.md"), name);
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "init"]]) {
    if (Bun.spawnSync(["git", ...args], { cwd: path }).exitCode !== 0) throw new Error(`git ${args.join(" ")}`);
  }
  return path;
};
/** The folder each Task's runner was started in, by its prompt. */
const started = new Map<string, string>();
const adapter: RunnerAdapter = {
  id: "claude", detect: async () => ({ available: true }),
  permissionModes: [{ value: "auto", label: "Auto", description: "the runner decides" }],
  defaultPermissionMode: "auto",
  start(opts, emit) {
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (exit = r));
    started.set(opts.prompt, opts.cwd);
    queueMicrotask(() => {
      emit({ t: "session.start", runner: "claude", runnerSessionId: "s-skills", cwd: opts.cwd });
      emit({ t: "session.end", status: "ok" });
      exit(0);
    });
    return { send() {}, respondPermission() {}, async abort() { exit(null); }, async close() { exit(0); }, exited };
  },
};
const cfg = { ...loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" }), repoRoot: meta };
const gh = async () => ({ code: 1, stdout: "", stderr: "no gh in this e2e" });
const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh, judge: () => new Promise(() => undefined) });
const app = core.db.upsertWorkspace({ path: repo("app"), name: "app", kind: "repo" });
const other = core.db.upsertWorkspace({ path: repo("other"), name: "other", kind: "repo" });
const base = `http://127.0.0.1:${core.server.port}`;
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until<T>(fn: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value as NonNullable<T>; await Bun.sleep(50); }
  throw new Error(`Timeout: ${label}`);
}
const skillsOf = async (workspaceId: string) => (await (await fetch(`${base}/api/skills/${workspaceId}`)).json()) as WorkspaceSkill[];
/** Starts a Task in the workspace and answers the folder its runner was started in. */
let runs = 0;
const startTask = async (workspaceId: string): Promise<string> => {
  const prompt = `run ${++runs}`;
  const path = core.db.getWorkspace(workspaceId)!.path;
  const response = await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: path, title: prompt, prompt, runner: "claude" }) });
  assert(response.ok, `start a Task: ${response.status} ${await response.clone().text()}`);
  const task = (await response.json()) as Task;
  const cwd = await until(() => started.get(prompt), prompt);
  await until(() => core.db.getTask(task.id)?.status !== "running", `${prompt} ends`);
  return cwd;
};
const placed = (cwd: string, name: string, file = "SKILL.md") => join(cwd, ".claude/skills", name, file);

const profile = join(root, "chrome");
const chrome = Bun.spawn([process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", ...(process.platform === "linux" ? ["--no-sandbox"] : []), "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });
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
    if (m.method === "Runtime.exceptionThrown") errors.push(m);
  };
  const call = (method: string, params: object = {}): Promise<any> => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws!.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression: string) => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const CARD = `[...document.querySelectorAll('.settings details.card')].find((d) => d.querySelector('summary').textContent.trim() === 'スキル')`;
  /** Runs in the page with the card as `card`; `field` is the form's control under the label that starts with its words. */
  const page = (body: string) => evaluate(`(() => {
    const card = ${CARD};
    const set = (el, v) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })); };
    const field = (label) => [...card.querySelectorAll('.skill-form label')].find((l) => l.firstChild.textContent === label)?.querySelector('input, select, textarea');
    const button = (text, root = card) => [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
    const row = (name) => card.querySelector('.skill-row[data-skill="' + name + '"]');
    ${body}
  })()`);
  /** Sets the form's control, once it is there. */
  const put = async (label: string, value: string) => {
    await until(() => page(`const el = field(${JSON.stringify(label)}); if (!el) return false; set(el, ${JSON.stringify(value)}); return true;`), `the field ${label}`);
  };
  const press = async (text: string, row?: string) => {
    await until(() => page(`const b = button(${JSON.stringify(text)}${row ? `, row(${JSON.stringify(row)}) ?? document.createElement('div')` : ""}); if (!b || b.disabled) return false; b.click(); return true;`), `the button ${text} ${row ?? ""}`);
  };
  const listed = () => page(`return [...card.querySelectorAll('.skill-row')].map((r) => r.querySelector('.skill-name').textContent + ' / ' + r.querySelector('.skill-origin').textContent)`) as Promise<string[]>;
  const listIs = (rows: string[]) => until(async () => JSON.stringify(await listed()) === JSON.stringify(rows), `rows ${rows}`).catch(async (e) => { console.error(await listed()); throw e; });
  const cardText = () => page(`return card.innerText`) as Promise<string>;
  const value = (label: string) => page(`return field(${JSON.stringify(label)})?.value ?? null`) as Promise<string | null>;
  const open = async (scope: string = app.id) => {
    await call("Page.navigate", { url: `${base}/settings?ws=${scope}` });
    await until(() => evaluate(`(() => { const d = ${CARD}; if (d) d.open = true; return !!d; })()`), "the スキル card");
    await until(() => page(`return !!button('+ 追加')`), "the card is read");
    await evaluate(`window.confirm = () => true`);
  };
  const viewport = (width: number, height = width < 500 ? 844 : 900) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  /** At both widths: nothing reaches past the screen; with SCREENSHOT_DIR, the card from its top. */
  const widths = async (name: string) => {
    for (const width of [1280, 390]) {
      await viewport(width);
      const wide = await page(`const main = document.querySelector('.main.settings'); const edge = card.getBoundingClientRect().right; return { page: document.documentElement.scrollWidth - innerWidth, main: main.scrollWidth - main.clientWidth, over: [...card.querySelectorAll('*')].filter((e) => e.tagName !== 'OPTION' && e.getBoundingClientRect().right > edge + 1).length };`);
      assert(wide.page <= 0 && wide.main <= 0 && wide.over === 0, `${name} at ${width}: ${JSON.stringify(wide)}`);
      if (!process.env.SCREENSHOT_DIR) continue;
      // a tall screen, so the whole card is in view inside Settings' own scroll
      await viewport(width, 1800);
      const clip = await page(`card.scrollIntoView(); const r = card.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 };`);
      const s = await call("Page.captureScreenshot", { format: "png", clip });
      await Bun.write(join(process.env.SCREENSHOT_DIR, `${width}-skills-${name}.png`), Buffer.from(s.data, "base64"));
    }
    await viewport(1280);
  };
  await call("Runtime.enable");
  await call("Page.enable");
  await viewport(1280);

  // 1. the card starts on the screen's scope; a sample as it is
  await open();
  assert((await page(`return card.querySelector('select[aria-label="Workspace"]').value`)) === app.id, "the card starts on the scope's Workspace");
  await press("+ 追加");
  await put("サンプルから", "slides");
  await until(async () => (await value("名前")) === "slides", "the sample's name");
  assert((await cardText()).includes("変えなければサンプルの更新に追従"), "the follow hint");
  await widths("add-sample");
  await press("追加");
  await listIs(["slides / サンプルのまま"]);
  const first = await startTask(app.id);
  assert(readFileSync(placed(first, "slides"), "utf8").includes("# スライド"), "the sample's SKILL.md in the Task's folder");
  assert(!existsSync(placed(await startTask(other.id), "slides")), "not placed for another workspace");

  // 2. the name already added cannot be sent; under another name, with the attached file changed
  await press("+ 追加");
  await put("サンプルから", "slides");
  await until(async () => (await cardText()).includes("同じ名前のスキルがあります"), "the taken name is said");
  assert(await page(`return button('追加').disabled`), "the taken name cannot be sent");
  await put("名前", "mine");
  await put("ファイル", "template.html");
  await put("中身", "<p>mine</p>");
  await press("追加");
  await listIs(["mine / slides から変更", "slides / サンプルのまま"]);
  const mine = (await skillsOf(app.id)).find((s) => s.name === "mine")!;
  assert(mine.files["template.html"] === "<p>mine</p>" && mine.files["SKILL.md"]!.includes("\nname: mine\n"), `mine: ${JSON.stringify(mine)}`);

  // the same name added elsewhere while the form is open: the card reads again and holds the add back (a PUT would replace it)
  await press("+ 追加");
  await put("名前", "elsewhere");
  await put("中身", skillMd("elsewhere", "別の画面", "ここで書いた文"));
  await fetch(`${base}/api/skills/${app.id}/elsewhere`, { method: "PUT", body: JSON.stringify({ sample: null, files: { "SKILL.md": skillMd("elsewhere", "別の画面", "先に足した文") } }) });
  await until(() => page(`return button('追加').disabled && card.innerText.includes('同じ名前のスキルがあります')`), "a name added elsewhere holds the add back");
  assert((await value("中身"))!.includes("ここで書いた文"), "the typed text stays over the read");
  await press("やめる");
  await press("外す", "elsewhere");
  await listIs(["mine / slides から変更", "slides / サンプルのまま"]);

  // 3. from nothing; the API's refusal is shown and the typed text stays
  await press("+ 追加");
  await put("名前", "Tone");
  await until(async () => (await cardText()).includes("description が空です"), "the empty description is said");
  await put("中身", skillMd("Tone", "文の調子", "書いた本文"));
  await press("追加");
  const refused = await until(() => page(`return card.querySelector('[role="alert"]')?.textContent`), "the API's reason");
  assert(refused.includes("小文字・数字・ハイフン") && (await value("中身"))!.includes("書いた本文"), `refusal: ${refused}`);
  await put("名前", "tone");
  await press("追加");
  await listIs(["mine / slides から変更", "slides / サンプルのまま", "tone / 独自"]);
  const second = await startTask(app.id);
  assert(readFileSync(placed(second, "tone"), "utf8").includes("書いた本文"), "the own skill in the Task's folder");
  assert(readFileSync(placed(second, "mine", "template.html"), "utf8") === "<p>mine</p>", "the changed file in the Task's folder");

  // 4. edit: the name is fixed; a refusal keeps the text; then saved
  await press("編集", "tone");
  assert(await page(`return field('名前').readOnly && !field('サンプルから')`), "the name is fixed while editing");
  await put("中身", skillMd("else", "文の調子", "直した本文"));
  await press("保存");
  await until(() => page(`return card.querySelector('[role="alert"]')?.textContent.includes('name を tone にしてください')`), "the name mismatch is refused");
  assert((await value("中身"))!.includes("直した本文"), "the edit is kept");
  await put("中身", skillMd("tone", "文の調子", "直した本文"));
  await press("保存");
  await until(async () => (await page(`return !card.querySelector('.skill-form')`)) && (await skillsOf(app.id)).find((s) => s.name === "tone")?.files["SKILL.md"]!.includes("直した本文"), "saved");
  // a sample opened and saved untouched still follows it
  await press("編集", "slides");
  await press("保存");
  await until(() => page(`return !card.querySelector('.skill-form')`), "the form closes");
  assert((await skillsOf(app.id)).find((s) => s.name === "slides")?.follows, "saved untouched, it follows the sample");
  await widths("list");
  await press("+ 追加");
  await put("名前", "article-tone");
  await widths("add-blank");
  await press("やめる");

  // 5. removed: the next Task's folder no longer has it
  await press("外す", "tone");
  await listIs(["mine / slides から変更", "slides / サンプルのまま"]);
  await press("外す", "mine");
  await listIs(["slides / サンプルのまま"]);
  const third = await startTask(app.id);
  assert(!existsSync(placed(third, "tone")) && !existsSync(placed(third, "mine")) && existsSync(placed(third, "slides")), "removed skills are not placed");

  // 6. the sample gone from Git: listed with that, nothing to edit, removable
  rmSync(join(meta, "ops-kit/skill-samples/slides"), { recursive: true });
  await open();
  await listIs(["slides / サンプル slides は Git にありません"]);
  assert(await page(`return !button('編集', row('slides'))`), "nothing to edit");
  await press("外す", "slides");
  await listIs([]);

  // 7. an open form stays with the workspace it was opened in: another one that comes first in the list does not take it
  const ownIn = (id: string, text: string) => fetch(`${base}/api/skills/${id}/tone`, { method: "PUT", body: JSON.stringify({ sample: null, files: { "SKILL.md": skillMd("tone", "文の調子", text) } }) });
  await evaluate(`localStorage.clear()`);
  await open("all");
  const target = () => page(`return card.querySelector('select[aria-label="Workspace"]')?.value`); // undefined while the card reads
  assert((await target()) === app.id, "all starts on the first Workspace");
  await press("+ 追加");
  await put("名前", "kept");
  await put("中身", skillMd("kept", "開いた先に残る", "本文"));
  const register = await fetch(`${base}/api/workspaces`, { method: "POST", body: JSON.stringify({ path: repo("aaa"), name: "aaa", backlog: "switchboard" }) });
  assert(register.ok, `register: ${register.status} ${await register.clone().text()}`);
  await until(() => page(`return card.querySelector('select[aria-label="Workspace"] option')?.textContent === 'aaa'`), "the new Workspace comes first");
  assert((await target()) === app.id, "the open form keeps its Workspace");
  await press("追加");
  await listIs(["kept / 独自"]);
  assert((await skillsOf(app.id)).some((s) => s.name === "kept"), "added where the form was opened");
  // and an edit whose workspace is unregistered closes instead of moving to the same name in another one
  const aaa = core.db.listWorkspaces().find((w) => w.name === "aaa")!;
  await ownIn(aaa.id, "aaa の本文");
  await ownIn(other.id, "other の本文");
  await page(`set(card.querySelector('select[aria-label="Workspace"]'), ${JSON.stringify(other.id)})`);
  await listIs(["tone / 独自"]);
  await press("編集", "tone");
  await until(async () => (await value("中身"))?.includes("other の本文"), "the edit in other");
  const removed = await fetch(`${base}/api/workspaces/${other.id}`, { method: "DELETE" });
  assert(removed.ok, `unregister: ${removed.status} ${await removed.clone().text()}`);
  await until(async () => (await target()) === aaa.id, "the card moves to the first Workspace");
  await listIs(["tone / 独自"]);
  assert(await page(`return !card.querySelector('.skill-form')`), "the edit is closed with its Workspace");

  // 8. this checkout's real samples: listed by the API, each added as it is and placed for the next Task
  cpSync(join(import.meta.dir, "../ops-kit/skill-samples"), join(meta, "ops-kit/skill-samples"), { recursive: true });
  const real = ((await (await fetch(`${base}/api/skills/samples`)).json()) as Array<{ name: string; description: string }>);
  assert(JSON.stringify(real.map((s) => s.name)) === JSON.stringify(["doc-to-slides", "public-release-gate"]) && real.every((s) => s.description), `real samples: ${JSON.stringify(real.map((s) => s.name))}`);
  for (const { name } of real) {
    const added = await fetch(`${base}/api/skills/${app.id}/${name}`, { method: "PUT", body: JSON.stringify({ sample: name, files: null }) });
    assert(added.ok, `add ${name}: ${added.status} ${await added.clone().text()}`);
  }
  const fourth = await startTask(app.id);
  for (const { name } of real) assert(readFileSync(placed(fourth, name), "utf8").includes(`\nname: ${name}\n`), `${name} in the Task's folder`);

  assert(errors.length === 0, `page errors: ${JSON.stringify(errors)}`);
  console.log("skills-e2e: ok");
} finally {
  ws?.close();
  chrome.kill();
  await chrome.exited;
  await core.stop();
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
