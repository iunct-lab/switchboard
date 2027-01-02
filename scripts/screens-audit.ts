/**
 * Every screen, photographed on a phone held upright and on a PC: run after `bun run --cwd apps/web build`.
 *
 *   bun scripts/screens-audit.ts [--home <dir>] [--out <dir>] [--screens home,backlog-queue,…] [--scope <workspaceId>] [--widths phone,phone-short,pc,phone-keyboard,pixel7,pixel7-keyboard] [--max-frames 8] [--events-days <n|all>]
 *
 * A candidate daemon (SWITCHBOARD_CANDIDATE=1: nothing it holds is sent or resumed; no runner; a gh that answers
 * nothing, so the stored backlog only) runs on a copy of the data: `--home` names a SWITCHBOARD_HOME to use as it is;
 * without it `~/.switchboard/switchboard.db` (`copyDbForScreens` in `scripts/db-copy.ts`: every table whole, but `events`
 * only for the Tasks updated in the last `--events-days` days, 7 by default, `all` for every event), its artifacts and
 * attachments, and `~/Knowledge` are copied under `~/.cache` (not `/tmp`, which is RAM) and removed at the end (the pictures stay; the work directory goes too when nothing is left in it).
 * It refuses a build older than what it reads (`BUILD_INPUTS`: a rebase or an edit not built would show the old screens).
 * Each screen is opened at 390×844 (phone, touch), 390×664 (phone-short: the same phone with the browser's own toolbars
 * taken off its height, an estimate: 844 less the toolbars is about 664) and 1280×900 (pc), and the widest element that scrolls down is moved
 * one screen at a time, each frame saved as `<width>-<screen>-<n>.png` in `--out`. One line per screen counts what
 * is wrong whatever it looks like (`judge`): elements reaching past the right edge, and text squeezed into a column
 * of one character; and rows a bar (`header`) takes beyond what its items need (`extraRows`), the header measured
 * once more per width with 新しい版 in it (`<width>-header-new-version.png`). The rest is for a person to look at — open the pictures. CHROME_BIN overrides Chrome.
 * Not in the default: `phone-keyboard` (390×844 with the visible area 450 while the keyboard is up), `pixel7` (412×915) and
 * `pixel7-keyboard` (412×915, visible 521). A keyboard size shoots only the screens with a field (`Screen.focus`), once, as the visible area.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { taskLane } from "../packages/protocol/src/index.ts";
import { join, resolve } from "node:path";
import { copyDbForScreens, parseEventsDays } from "./db-copy.ts";

export type Width = "phone" | "phone-short" | "phone-keyboard" | "pc" | "pixel7" | "pixel7-keyboard";
/** `visibleHeight`: the keyboard is up, so the visible area is this tall and the page keeps its height (an estimate of an iPhone's keyboard and toolbar, not measured on a device). */
export const WIDTHS: Record<Width, { width: number; height: number; mobile: boolean; visibleHeight?: number }> = {
  phone: { width: 390, height: 844, mobile: true },
  // 664 = 844 less the browser's toolbars (an estimate, not measured on a device); the short height a phone's browser leaves
  "phone-short": { width: 390, height: 664, mobile: true },
  "phone-keyboard": { width: 390, height: 844, mobile: true, visibleHeight: 450 },
  pc: { width: 1280, height: 900, mobile: false },
  pixel7: { width: 412, height: 915, mobile: true },
  "pixel7-keyboard": { width: 412, height: 915, mobile: true, visibleHeight: 521 },
};

/** A screen: its path, and the Backlog 表示 (layout, open or closed) to keep before it opens (the 表示 is kept in the browser). */
export interface Screen {
  name: string;
  path: string;
  layout?: "list" | "board" | "queue";
  state?: "closed";
  /** An expression run once after the screen is open and read, before it is measured (a click that selects rows, say). */
  prepare?: string;
  /** Named with this screen's name too: `--screens insights` picks `insights-pinned` and `insights-page` as well. */
  under?: string;
  /** The pinned reports are taken off on the copy before this screen opens (the screen shows none; the copy is disposable). */
  clearPins?: boolean;
  /** The field (a selector) the keyboard is up for: a keyboard size focuses it before the picture. */
  focus?: string;
}

/** Whether `--screens` picks the screen (by its name, or by the screen it sits under). */
export const wanted = (s: Screen, names: string[] | null): boolean => !names || names.includes(s.name) || (s.under !== undefined && names.includes(s.under));

/** Waits until the page has what the next click needs, then runs `body`: a screen reads the daemon after it opens. */
const afterRows = (selector: string, body: string) => `(async () => { for (let i = 0; i < 100 && !document.querySelector(${JSON.stringify(selector)}); i++) await new Promise((r) => setTimeout(r, 100)); ${body} })()`;
/** The first two row boxes of the Backlog, ticked. */
const SELECT_TWO = afterRows("[data-select]", "for (const b of [...document.querySelectorAll('[data-select]')].slice(0, 2)) b.click(); await new Promise((r) => setTimeout(r, 300)); if (document.querySelectorAll('[data-select]:checked').length !== 2) throw new Error('two rows are not ticked');");
/** Settings' 「GitHub 同期」 card opened (its folds too), with a workspace's 変更の道 select in it: the select must show, or the screen is not what it says. */
const OPEN_GITHUB_SYNC = afterRows("details.card h5", `const card = [...document.querySelectorAll('details')].find((d) => d.querySelector(':scope > summary h5')?.textContent.trim() === 'GitHub 同期'); if (!card) throw new Error('the GitHub 同期 card is not on the page'); for (let p = card; p; p = p.parentElement?.closest('details')) p.open = true; for (let i = 0; i < 100 && !document.querySelector('select[aria-label="変更の道"]'); i++) await new Promise((r) => setTimeout(r, 100)); if (!document.querySelector('select[aria-label="変更の道"]')) throw new Error('the 変更の道 select did not show in the GitHub 同期 card');`);
/** The queue's 選ぶ (marks the rows the conditions pick; the queue itself stays as it is). */
const PICK_FOR_QUEUE = afterRows("[data-queue-pick-add]", "document.querySelector('[data-queue-pick-add]')?.click(); await new Promise((r) => setTimeout(r, 300)); if (!document.querySelector('[data-select-bar]')) throw new Error('no selection bar after 選ぶ');");
/** Two rows of one workspace (the first with two or more; a bundle starts in any single repository), ticked, then the bundle button, which opens its confirmation; 「まとめて始める」 is not pressed. */
const OPEN_BUNDLE_CONFIRM = afterRows("[data-select]", `const ids = [...document.querySelectorAll('[data-select]')]; const ws = ids.map((b) => b.dataset.select.split(':')[0]).find((w, _, all) => all.filter((x) => x === w).length >= 2); for (const b of ids.filter((b) => b.dataset.select.startsWith(ws + ':')).slice(0, 2)) b.click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector('[data-select-bundle]:not([disabled])')?.click(); await new Promise((r) => setTimeout(r, 300)); if (!document.querySelector('dialog[data-bundle-confirm][open]')) throw new Error('the bundle confirmation did not open (a hold standing in this data, or fewer than two PBIs of one workspace)');`);
/** One row ticked (the drive button asks for exactly one PBI). */
const SELECT_ONE = afterRows("[data-select]", "document.querySelector('[data-select]')?.click(); await new Promise((r) => setTimeout(r, 300)); if (document.querySelectorAll('[data-select]:checked').length !== 1) throw new Error('one row is not ticked');");
/** The first row ticked, then the PR-after-daemon button, which opens its confirmation; 「始める」 is not pressed. */
const OPEN_DRIVE_CONFIRM = afterRows("[data-select]", `for (const b of [...document.querySelectorAll('[data-select]')]) { b.click(); await new Promise((r) => setTimeout(r, 300)); if (document.querySelector('[data-select-drive]:not([disabled])')) break; b.click(); } document.querySelector('[data-select-drive]:not([disabled])')?.click(); await new Promise((r) => setTimeout(r, 300)); if (!document.querySelector('dialog[data-drive-confirm][open]')) throw new Error('the drive confirmation did not open (no PBI with exactly one Task in this data)');`);

/**
 * The Backlog row with the most child Tasks, or null. A row's `.num` is `Task d/t` for its child Tasks and `PBI d/t` for
 * a request's child PBIs (the row of a request with 19 PBIs reads `PBI 3/19`, which is not a Task count), so only a `.num`
 * that starts with `Task ` is counted. Runs in the page as its source (`toString`), and in a test on a fake page.
 */
export function pickMostChildren<R extends { querySelectorAll(selector: string): ArrayLike<{ textContent: string | null }> }>(page: { querySelectorAll(selector: string): ArrayLike<R> }): R | null {
  let best: R | null = null;
  let most = 0;
  for (const row of Array.from(page.querySelectorAll(".backlog-listrow"))) {
    for (const num of Array.from(row.querySelectorAll(".num"))) {
      const count = /^Task \d+\/(\d+)/.exec((num.textContent ?? "").trim());
      if (count && Number(count[1]) > most) {
        most = Number(count[1]);
        best = row;
      }
    }
  }
  return best;
}

/** The Backlog row with the most child Tasks (the `Task d/t` count), opened: its child Tasks show under it. A list with none throws. */
const OPEN_MOST_CHILDREN = afterRows(".backlog-listrow", `const best = (${pickMostChildren.toString()})(document); if (!best) throw new Error('no PBI with child Tasks in this data'); best.querySelector('[data-open-row]').click(); for (let i = 0; i < 100 && !document.querySelector('.child-task'); i++) await new Promise((r) => setTimeout(r, 100)); if (!document.querySelector('.child-task')) throw new Error('the child Tasks did not show');`);

/** The closed list with its rows drawn: an empty one is not the screen it says. */
const CLOSED_ROWS = afterRows(".closed-row", "if (!document.querySelector('.closed-row')) throw new Error('no closed row on the screen (none in this data, or not read)');");

/** The Issue page's 編集 opened: the form must show (it is read when opened). */
const OPEN_ISSUE_EDIT = afterRows(".issue-page .backlog-editor > summary", "document.querySelector('.issue-page .backlog-editor > summary').click(); for (let i = 0; i < 100 && !document.querySelector('.issue-page .backlog-editor input'); i++) await new Promise((r) => setTimeout(r, 100)); if (!document.querySelector('.issue-page .backlog-editor input')) throw new Error('the edit form did not show');");

/** The Tasks list: on a phone it is behind the 一覧 button (the rail opens), on a PC the column is already there. */
const OPEN_LIST = afterRows(".rail-tasks", "const b = document.querySelector('.rail-tasks'); if (getComputedStyle(b).display !== 'none') { b.click(); await new Promise((r) => setTimeout(r, 300)); if (!document.querySelector('.rail.open')) throw new Error('the list did not open'); }");

/** The Task screen's 状況 tab, opened (found by its name: a Task that waits has 「いま」 before 会話). */
const OPEN_OVERVIEW = afterRows(".subtabs button", "const tab = [...document.querySelectorAll('.subtabs button')].find((b) => b.textContent.trim() === '状況'); tab?.click(); await new Promise((r) => setTimeout(r, 1200)); if (!document.querySelector('.overview:not([hidden]) .ov-card')) throw new Error('the 状況 tab did not open');");

/** Five reports pinned in the band, one at a time: each press waits until the band has taken it (the list is read first). */
const PIN_FIVE = afterRows("[data-pin]", "for (let k = 0; k < 5; k++) { const before = document.querySelectorAll('.insights-band-item').length; const b = document.querySelector('[data-pin=\"pin\"]'); if (!b) throw new Error('no report left to pin'); b.click(); for (let i = 0; i < 100 && document.querySelectorAll('.insights-band-item').length <= before; i++) await new Promise((r) => setTimeout(r, 100)); if (document.querySelectorAll('.insights-band-item').length <= before) throw new Error('the band did not take the pinned report'); } if (document.querySelectorAll('.insights-band-item').length !== 6) throw new Error('the band does not show 5 pinned reports');");
/**
 * The first pinned report of the band opened as its page. The frame must take what the screen's panel leaves under the
 * band (the panel's height less its padding, the gap and the band), within 8 px; the panel is measured, not the window,
 * because a banner, the status bar and a bar below the panel differ from one screen state to another. A page with no frame throws.
 */
const OPEN_PINNED_PAGE = afterRows(".insights-band-item", "const first = document.querySelectorAll('.insights-band-item')[1]; if (!first) throw new Error('no pinned report in the band'); first.click(); for (let i = 0; i < 100 && !document.querySelector('.insights-paged .art-frame'); i++) await new Promise((r) => setTimeout(r, 100)); const frame = document.querySelector('.insights-paged .art-frame'); if (!frame) throw new Error('the pinned page has no frame'); await new Promise((r) => setTimeout(r, 300)); const band = document.querySelector('.insights-band').getBoundingClientRect(); const main = document.querySelector('.insights-paged'); const st = getComputedStyle(main); const want = main.clientHeight - (parseFloat(st.paddingTop) || 0) - (parseFloat(st.paddingBottom) || 0) - (parseFloat(st.rowGap) || 0) - band.height; const got = frame.getBoundingClientRect().height; if (Math.abs(got - want) > 8) throw new Error('the frame is ' + Math.round(got) + ' px, the panel leaves ' + Math.round(want) + ' px');");

/** The header's screens and the Backlog's three layouts; `issue` is the page of the open PBI with the most comments; `task` opens the newest stage Task (`taskId`), `task-now` the newest Task that waits on the person or is on hold (`nowTaskId`; it opens on 「いま」). */
export function screens(taskId: string | null, nowTaskId: string | null = null, issue: { workspaceId: string; number: number } | null = null, change: { workspaceId: string; number: number } | null = null): Screen[] {
  return [
    { name: "home", path: "/", focus: ".conductor-box textarea" },
    { name: "rail", path: "/", prepare: OPEN_LIST },
    ...(taskId ? [{ name: "task", path: `/task/${taskId}`, focus: ".composer textarea" }, { name: "task-overview", path: `/task/${taskId}`, prepare: OPEN_OVERVIEW }] : []),
    ...(nowTaskId ? [{ name: "task-now", path: `/task/${nowTaskId}` }] : []),
    { name: "ledger", path: "/ledger" },
    { name: "insights", path: "/insights", clearPins: true },
    { name: "insights-pinned", path: "/insights", under: "insights", clearPins: true, prepare: PIN_FIVE },
    { name: "insights-page", path: "/insights", under: "insights", prepare: OPEN_PINNED_PAGE },
    { name: "backlog-list", path: "/backlog", layout: "list" as const },
    { name: "backlog-closed", path: "/backlog", layout: "list" as const, state: "closed" as const, prepare: CLOSED_ROWS },
    { name: "backlog-board", path: "/backlog", layout: "board" as const },
    { name: "backlog-queue", path: "/backlog", layout: "queue" as const },
    { name: "backlog-list-selected", path: "/backlog", layout: "list" as const, prepare: SELECT_TWO },
    { name: "backlog-queue-selected", path: "/backlog", layout: "queue" as const, prepare: PICK_FOR_QUEUE },
    { name: "backlog-bundle-confirm", path: "/backlog", layout: "list" as const, prepare: OPEN_BUNDLE_CONFIRM },
    { name: "backlog-drive-selected", path: "/backlog", layout: "list" as const, prepare: SELECT_ONE },
    { name: "backlog-drive-confirm", path: "/backlog", layout: "list" as const, prepare: OPEN_DRIVE_CONFIRM },
    { name: "backlog-list-children", path: "/backlog", layout: "list" as const, prepare: OPEN_MOST_CHILDREN },
    ...(issue ? [{ name: "backlog-issue", path: `/backlog/${encodeURIComponent(issue.workspaceId)}/${issue.number}` }, { name: "backlog-issue-edit", path: `/backlog/${encodeURIComponent(issue.workspaceId)}/${issue.number}`, prepare: OPEN_ISSUE_EDIT }] : []),
    ...(change ? [{ name: "backlog-change", path: `/backlog/${encodeURIComponent(change.workspaceId)}/changes/${change.number}` }] : []),
    { name: "resources", path: "/resources" },
    { name: "schedules", path: "/schedules" },
    { name: "approvals", path: "/approvals" },
    { name: "settings", path: "/settings" },
    { name: "settings-sync", path: "/settings", prepare: OPEN_GITHUB_SYNC },
  ];
}

/** Takes every pinned report off on the copy, so the screen that shows none does not follow a pinned one (widths run one after the other). */
export async function clearPins(base: string): Promise<void> {
  const rows = (await (await fetch(`${base}/api/reports/pinned`)).json()) as Array<{ id: string }>;
  for (const r of rows) await fetch(`${base}/api/artifacts/${encodeURIComponent(r.id)}/pin`, { method: "DELETE" });
}

/**
 * The newest 20 PBIs with comments that the page can show with its buttons: a PBI waiting on a decision (`needs-decision`)
 * or with a Task running (`activeTaskId`) has no stage button to picture, so it is left out before the 20 are taken.
 */
export function commentedCandidates<T extends { type: string; commentedAt: string | null; stage: string; activeTaskId: string | null }>(items: T[]): T[] {
  return items
    .filter((i) => i.type === "pbi" && i.commentedAt && i.stage !== "needs-decision" && !i.activeTaskId)
    .sort((a, b) => b.commentedAt!.localeCompare(a.commentedAt!))
    .slice(0, 20);
}

/** The PBI with the most comments among the newest 20 that have any (the page's body and comments need something to show); null when none has. */
export async function commentedPbi(base: string): Promise<{ workspaceId: string; number: number } | null> {
  const list = (await (await fetch(`${base}/api/backlog`)).json()) as { items: Array<{ workspaceId: string; number: number; type: string; commentedAt: string | null; stage: string; activeTaskId: string | null }> };
  const candidates = commentedCandidates(list.items);
  let best: { workspaceId: string; number: number; comments: number } | null = null;
  for (const i of candidates) {
    const r = await fetch(`${base}/api/backlog/${i.number}?workspaceId=${encodeURIComponent(i.workspaceId)}`);
    if (!r.ok) continue;
    const comments = ((await r.json()) as { comments: unknown[] }).comments.length;
    if (!best || comments > best.comments) best = { workspaceId: i.workspaceId, number: i.number, comments };
  }
  return best && { workspaceId: best.workspaceId, number: best.number };
}

/** A local change to open as its page: the newest open one (the list's first), else the newest of all; null when the workspaces have none. */
export async function changedOne(base: string): Promise<{ workspaceId: string; number: number } | null> {
  const list = (await (await fetch(`${base}/api/backlog`)).json()) as { changes?: Array<{ workspaceId: string; number: number; state: string }> };
  const changes = list.changes ?? [];
  const pick = changes.find((c) => c.state === "OPEN") ?? changes[0];
  return pick ? { workspaceId: pick.workspaceId, number: pick.number } : null;
}

/** What Chrome answers to `Runtime.evaluate`: `error` when it could not run the expression at all, `result.exceptionDetails` when the page threw. */
export type EvaluateAnswer = { result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }; error?: { message?: string } };

/** The value of an evaluated expression. An answer with neither an error nor a result is a failure, not an `undefined` value. */
export function evaluateValue<T>(answer: EvaluateAnswer): T {
  // Chrome could not run it at all (the page's context went away): not an empty result
  if (answer.error) throw new Error(`Chrome: ${answer.error.message ?? "the expression was not evaluated"}`);
  const r = answer.result;
  if (!r) throw new Error("Chrome: no result for the expression");
  if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "an exception"}`);
  return r.result?.value as T;
}

/** One move in opening a screen: go to a page, run an expression in it, or run the screen's `prepare` (whose failure means the screen cannot be pictured). Each waits `settle` ms after. */
export type Step = { navigate: string; settle: number } | { evaluate: string; settle: number } | { prepare: string; settle: number };

/** How a screen is opened: keep its Backlog layout (kept in the browser, so from a page of this origin), open it, run its `prepare`. The header's picture opens the screen it names the same way. */
export function openSteps(s: Screen, base: string): Step[] {
  return [
    ...(s.layout
      ? [
          { navigate: base + "/", settle: 800 },
          { evaluate: `localStorage.setItem('switchboard.backlog.view', JSON.stringify({ sort: 'default', stages: [], types: [], priorities: [], query: '', layout: '${s.layout}', state: '${s.state ?? "open"}' }))`, settle: 0 },
        ]
      : []),
    // the screens read the daemon after they open: wait for the requests to settle
    { navigate: base + s.path, settle: 5000 },
    ...(s.prepare ? [{ prepare: s.prepare, settle: 500 }] : []),
  ];
}

/**
 * Added to every document before its own scripts, for a keyboard size: the visible area's height is `window.__vvH` once a
 * keyboard step sets it (before that, the browser's own), and its scale is 1. A new document gets it again; it is removed before the next width.
 */
export const VISUAL_VIEWPORT_OVERRIDE = `(() => { const native = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get; Object.defineProperty(VisualViewport.prototype, 'height', { configurable: true, get() { return window.__vvH ?? native.call(this); } }); Object.defineProperty(VisualViewport.prototype, 'scale', { configurable: true, get() { return 1; } }); })()`;

/**
 * The keyboard coming up on a phone, in the order iOS does it: the page is loaded at its full height, the field is focused
 * and scrolled to the bottom of the page, then the visible area shrinks to `visible` px and the browser says so (`resize`).
 * `apps/web/src/keyboard.ts` takes the state from that event. Whether the state came up is recorded in the line (a field whose
 * group is already inside the visible area keeps its layout, by design), not taken as a failure.
 */
export function keyboardSteps(field: string, visible: number): Step[] {
  const sel = JSON.stringify(field);
  return [
    { prepare: afterRows(field, `const el = document.querySelector(${sel}); if (!el) throw new Error('the field is not on the page'); el.focus(); el.scrollIntoView({ block: 'end' }); await new Promise((r) => setTimeout(r, 300)); if (document.activeElement !== el) throw new Error('the field did not take the focus');`), settle: 300 },
    // a field whose group is already inside the visible area keeps its layout (keyboard.ts): that is recorded, not failed
    { prepare: `(() => { window.__vvH = ${visible}; visualViewport.dispatchEvent(new Event('resize')); window.__kb = document.documentElement.dataset.keyboard !== undefined; })()`, settle: 300 },
  ];
}

/** The screen the header is pictured on (the first one pictured at this width; one left out is not) and how to open it; null when none was pictured. */
export function headerPlan(list: Screen[], unprepared: string[], w: Width, base: string): { screen: Screen; steps: Step[] } | null {
  const screen = list.find((s) => !unprepared.includes(`${w} ${s.name}`));
  return screen ? { screen, steps: openSteps(screen, base) } : null;
}

export interface Args {
  home: string | null;
  out: string | null;
  screens: string[] | null;
  widths: Width[];
  /** The Workspace id every screen is opened scoped to (`?ws=<id>`); null opens them on 「すべて」. */
  scope: string | null;
  /** The most frames per screen and width (8 = about 6,000 px of a phone panel); a longer screen is cut there, and says so. */
  maxFrames: number;
  /** The days of events the copy of the database keeps (`all`: every event). */
  eventsDays: number | "all";
}

/** The command line; an unknown flag or width throws. */
export function parseArgs(argv: string[]): Args {
  const args: Args = { home: null, out: null, screens: null, widths: ["phone", "phone-short", "pc"], scope: null, maxFrames: 8, eventsDays: 7 };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i]!, argv[i + 1]];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    if (flag === "--home") args.home = value;
    else if (flag === "--out") args.out = value;
    else if (flag === "--screens") args.screens = value.split(",").filter(Boolean);
    else if (flag === "--scope") args.scope = value;
    else if (flag === "--events-days") args.eventsDays = parseEventsDays(value);
    else if (flag === "--max-frames") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--max-frames needs a whole number of 1 or more: ${value}`);
      args.maxFrames = n;
    }
    else if (flag === "--widths") {
      const ws = value.split(",").filter(Boolean);
      for (const w of ws) if (!(w in WIDTHS)) throw new Error(`unknown width: ${w} (${Object.keys(WIDTHS).join(", ")})`);
      args.widths = ws as Width[];
    } else throw new Error(`unknown flag: ${flag}`);
    i++;
  }
  return args;
}

/** One box of an element on the page as the browser measured it (CSS px), its text, and whether it is a tab of the header. */
export interface Box {
  left: number;
  right: number;
  width: number;
  /** The width inside the padding and the border: what the text has. */
  contentWidth: number;
  height: number;
  /** How many lines its own text takes as drawn (the line boxes of its text nodes): a tall table cell holding one short line is 1. */
  textLines: number;
  fontSize: number;
  text: string;
  inHeaderTabs: boolean;
  /** Not drawn (`checkVisibility()`: inside a closed `<details>`, `display: none`). */
  hidden: boolean;
  /**
   * Inside a box below the screen's `main` that scrolls sideways only (`overflow-x: auto | scroll` and nothing to scroll
   * down: a wide table's `.table-scroll`): it does not widen the page. A box that scrolls down has `overflow-x: auto` too
   * (CSS turns the other axis to auto), so what reaches past its edge still counts.
   */
  inSideScroller: boolean;
}

/**
 * What is wrong whatever it looks like: `overflow` = elements whose right edge is past the viewport (left out: the
 * header's tabs and what sits in a box that scrolls sideways, which do not widen the page, and what is not drawn), `squeezed` = elements with their own text of two characters or more,
 * narrower than two characters of their font and with that text on four lines or more (a column of one character per
 * line). An element inside one counted is counted too.
 */
export function judge(boxes: Box[], viewport: number): { overflow: number; squeezed: number } {
  const overflow = boxes.filter((b) => !b.inHeaderTabs && !b.inSideScroller && !b.hidden && b.width > 0 && b.right > viewport + 1).length;
  const squeezed = boxes.filter((b) => {
    if (b.hidden) return false;
    return b.text.trim().length >= 2 && b.contentWidth > 0 && b.contentWidth < b.fontSize * 2 && b.textLines >= 4;
  }).length;
  return { overflow, squeezed };
}

/** A bar (a `header`) as drawn: the width its items may take, the gap between them, and its items in their order. */
export interface Band {
  width: number;
  gap: number;
  items: Array<{ top: number; bottom: number; width: number }>;
}

/**
 * Rows a bar takes beyond what its items need (2026-11-07: the phone's header took a third row for 救援画面 alone, and
 * a fourth beside 新しい版). Taken: the tall items (the tabs; 80 % of the tallest or more) make the rows, top first,
 * an item starting above a row's bottom joining it; a shorter item (a link centred on the bar) touching no row takes
 * one of its own. Needed: the items in their order, put on a row while they fit the bar's width with its gap between
 * them. A row an item cannot share (wider than the bar) is needed too.
 */
export function extraRows(band: Band): number {
  const tallest = Math.max(0, ...band.items.map((it) => it.bottom - it.top));
  const rows: Array<{ top: number; bottom: number }> = [];
  for (const it of [...band.items].filter((it) => it.bottom - it.top >= tallest * 0.8).sort((a, b) => a.top - b.top)) {
    const row = rows.at(-1);
    if (row && it.top < row.bottom) row.bottom = Math.max(row.bottom, it.bottom);
    else rows.push({ top: it.top, bottom: it.bottom });
  }
  for (const it of band.items.filter((it) => it.bottom - it.top < tallest * 0.8))
    if (!rows.some((r) => it.top < r.bottom && it.bottom > r.top)) rows.push({ top: it.top, bottom: it.bottom });
  const taken = rows.length;
  let needed = 0;
  let used = Infinity;
  for (const it of band.items) {
    if (used + band.gap + it.width <= band.width + 0.5) used += band.gap + it.width;
    else (needed++, (used = it.width));
  }
  return Math.max(0, taken - needed);
}

/**
 * What the page runs to read its bars: each `header`'s items (its children, and a `nav`'s children in place of the
 * `nav`), drawn ones only, in their order. A slot held by an invisible copy (`visibility: hidden`) takes its room, so it
 * counts. The gap is the bar's own (the larger one when its items sit in a box with another).
 */
const MEASURE_BANDS = `[...document.querySelectorAll('header')].map((h) => { const st = getComputedStyle(h); const items = [...h.children].flatMap((c) => c.tagName === 'NAV' ? [...c.children] : [c]).filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width })); return { width: h.clientWidth - (parseFloat(st.paddingLeft) || 0) - (parseFloat(st.paddingRight) || 0), gap: parseFloat(st.columnGap) || 0, items }; })`;

/**
 * `GET /api/daemon/release` as sb-rescue's daemon answers it with nothing newer: the copy runs without sb-rescue, so its
 * own answer (`managed: false`) would leave 救援画面 out of the header, which the daemon in use always shows.
 */
export const RELEASE_AS_MANAGED = { managed: true, rescuePage: "/rescue/", ahead: 0, busyTasks: 0, dirty: false, current: null, previous: null, state: "idle", busy: false, lastError: null, history: [], hold: null };

/** The same with a newer version to promote and three tools that wait for a rebuild: the header carries 新しい版 and 作り直し待ち too, its widest form. Measured once per width. */
export const RELEASE_WITH_NEW_VERSION = {
  ...RELEASE_AS_MANAGED,
  ahead: 3,
  head: "0123456789abcdef0123456789abcdef01234567",
  headSubject: "screens-audit",
  hostTools: ["Docker Compose", "SAM CLI", "Playwright MCP"].map((label) => ({ name: label, label, installed: "1.0.0", pinned: "1.0.1", state: "differs" })),
  lastRebuild: 1795644720000,
};

/** What the page runs to measure: every element with a box, as `Box`. */
const MEASURE = `(() => { const textLines = (e) => { const tops = new Set(); for (const n of e.childNodes) { if (n.nodeType !== 3 || !n.textContent.trim()) continue; const r = document.createRange(); r.selectNodeContents(n); for (const q of r.getClientRects()) if (q.width > 0) tops.add(Math.round(q.top)); } return tops.size; }; const sideScroller = (e) => { for (let x = e.parentElement; x && !x.matches('main, body'); x = x.parentElement) if (['auto', 'scroll'].includes(getComputedStyle(x).overflowX) && x.scrollHeight <= x.clientHeight + 1) return true; return false; }; return [...document.querySelectorAll('body *')].map((e) => {
  const r = e.getBoundingClientRect();
  const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
  const st = getComputedStyle(e);
  const inner = r.width - ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((a, k) => a + (parseFloat(st[k]) || 0), 0);
  return { left: r.left, right: r.right, width: r.width, contentWidth: inner, height: r.height, textLines: textLines(e), fontSize: parseFloat(getComputedStyle(e).fontSize) || 0, text: own, inHeaderTabs: !!e.closest('nav.tabs'), hidden: !e.checkVisibility(), inSideScroller: sideScroller(e) };
}).filter((b) => b.width > 0 && b.height > 0); })()`;

/**
 * The widest element that scrolls down (the page's own, or the screen's main panel; on a PC the Task list on the left
 * often scrolls further but is not the screen), the one scrolling furthest among equals, kept on window for the frames.
 */
const SCROLLER = `(() => { const els = [document.scrollingElement, ...document.querySelectorAll('*')].filter((e) => e && e.scrollHeight > e.clientHeight + 20 && getComputedStyle(e).overflowY !== 'hidden' && e.clientHeight > 300); els.sort((a, b) => (b.clientWidth - a.clientWidth) || ((b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))); window.__sc = els[0] || document.scrollingElement; return { sh: window.__sc.scrollHeight, ch: window.__sc.clientHeight }; })()`;

/** What the build of the screens reads (`apps/web` and the protocol's values it imports), from the repository's root. */
export const BUILD_INPUTS = ["apps/web/src", "apps/web/public", "apps/web/index.html", "apps/web/vite.config.ts", "packages/protocol/src"];

/** The inputs of the build changed after it, tests left out: the pictures would show the screens as they were before. */
export function staleBuild(root: string): string[] {
  const built = statSync(join(root, "apps/web/dist/index.html")).mtimeMs;
  const files = BUILD_INPUTS.map((p) => join(root, p)).filter((p) => existsSync(p)).flatMap((p) =>
    statSync(p).isDirectory() ? readdirSync(p, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name)) : [p],
  );
  return files.filter((f) => !/\.test\.tsx?$/.test(f) && statSync(f).mtimeMs > built);
}

/** Remove `dir` only when it is empty (the work directory once the copy and the profile are gone); false when it is missing or holds something. */
export function removeIfEmpty(dir: string): boolean {
  try {
    if (readdirSync(dir).length > 0) return false;
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/** How many frames page through `scrollHeight` with `clientHeight` per frame (60 px shown twice), at most `max`. */
export const frameCount = (scrollHeight: number, clientHeight: number, max = 8) => Math.max(1, Math.min(max, Math.ceil(scrollHeight / Math.max(1, clientHeight - 60))));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(import.meta.dir, "..");
  if (!existsSync(join(root, "apps/web/dist/index.html"))) throw new Error("build the screens first: bun run --cwd apps/web build");
  const stale = staleBuild(root);
  if (stale.length) throw new Error(`changed after the build (${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ", …" : ""}): bun run --cwd apps/web build`);
  const chromeBin = [process.env.CHROME_BIN, "/usr/bin/google-chrome", "/usr/local/bin/chromium"].find((p) => p && existsSync(p));
  if (!chromeBin) throw new Error("Chrome not found: set CHROME_BIN");
  mkdirSync(join(homedir(), ".cache"), { recursive: true });
  const work = mkdtempSync(join(homedir(), ".cache", "switchboard.screens-audit."));
  // everything made from here (the copy, the daemon, Chrome) goes in the finally, however it ends
  let home = args.home;
  const profile = join(work, "chrome");
  let core: Awaited<ReturnType<typeof import("../packages/core/src/server.ts").startServer>> | null = null;
  let chrome: ReturnType<typeof Bun.spawn> | null = null;
  let ws: WebSocket | undefined;
  // prepared screens whose state did not come up (said in their line, not pictured)
  const unprepared: string[] = [];
  try {
    if (!home) {
      home = join(work, "home");
      mkdirSync(home);
      const live = join(homedir(), ".switchboard");
      const db = join(live, "switchboard.db");
      copyDbForScreens(db, join(home, "switchboard.db"), { eventsDays: args.eventsDays });
      // what the screens show besides the database (Knowledge's notes, Insights' reports, attachments): copied too, so the
      // copy's start finds them (a missing note's index entry would be dropped) and nothing of the real ones is written
      for (const [from, to] of [[join(live, "artifacts"), join(home, "artifacts")], [join(live, "attachments"), join(home, "attachments")], [join(homedir(), "Knowledge"), join(home, "knowledge")]] as const)
        if (existsSync(from)) cpSync(from, to, { recursive: true });
    }
    const out = resolve(args.out ?? join(work, "shots"));
    mkdirSync(out, { recursive: true });
    const { loadConfig } = await import("../packages/core/src/config.ts");
    const { startServer } = await import("../packages/core/src/server.ts");
    core = await startServer(
      loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), SWITCHBOARD_PORT: "0", SWITCHBOARD_CANDIDATE: "1", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "no-history"), SWITCHBOARD_HISTORY_POLL_MS: "0" }),
      [],
      { port: 0, gh: async () => ({ code: 1, stdout: "", stderr: "no gh in screens-audit" }) },
    );
    const base = `http://127.0.0.1:${core.server.port}`;
    const task = core.db.listTasks().filter((t) => t.stage).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? null;
    const nowTask = core.db.listTasks().filter((t) => t.executionMode !== "cloud" && ["needs", "waits"].includes(taskLane(t))).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? null;
    // only when the page is shot: picking it reads up to 21 Issues
    const issue = !args.screens || args.screens.some((n) => n.startsWith("backlog-issue")) ? await commentedPbi(base) : null;
    const change = !args.screens || args.screens.includes("backlog-change") ? await changedOne(base) : null;
    const list = screens(task, nowTask, issue, change).filter((s) => wanted(s, args.screens)).map((s) => (args.scope === null ? s : { ...s, path: `${s.path}?ws=${encodeURIComponent(args.scope)}` }));
    chrome = Bun.spawn([chromeBin, "--headless=new", "--no-sandbox", "--no-first-run", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "ignore" });
    const until = async <T>(f: () => T | Promise<T>, label: string): Promise<NonNullable<T>> => {
      for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(200)) {
        const v = await f();
        if (v) return v as NonNullable<T>;
      }
      throw new Error(`timeout: ${label}`);
    };
    const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return null; } }, "Chrome");
    const url = await until(async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>).find((t) => t.type === "page")?.webSocketDebuggerUrl, "page");
    ws = new WebSocket(url);
    await new Promise<void>((r) => (ws!.onopen = () => r()));
    let seq = 0;
    const pending = new Map<number, (m: { result?: { result?: { value?: unknown }; data?: string }; error?: { message?: string } }) => void>();
    let release: object = RELEASE_AS_MANAGED;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id) pending.get(m.id)?.(m), pending.delete(m.id);
      // the release's answer as under sb-rescue (`release`), so the header carries 救援画面 as it does in use
      else if (m.method === "Fetch.requestPaused")
        ws!.send(JSON.stringify({ id: ++seq, method: "Fetch.fulfillRequest", params: { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify(release)).toString("base64") } }));
    };
    const call = (method: string, params: object = {}) => new Promise<EvaluateAnswer & { result?: { data?: string; identifier?: string } }>((r) => { const id = ++seq; pending.set(id, r); ws!.send(JSON.stringify({ id, method, params })); });
    // an expression that throws is an error here, not an empty result (a prepared screen's is caught by `openScreen` below, which returns its first line; the screen loop and the header each print that line and leave the picture out; any other ends the audit)
    const evaluate = async <T>(expression: string) => evaluateValue<T>(await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }));
    // opens a screen by its steps; a `prepare` that throws is a state that cannot come up on this data (a bundle hold standing, too few PBIs): its first line comes back and nothing is measured as if it had
    const openScreen = async (steps: Step[]): Promise<string | null> => {
      for (const st of steps) {
        if ("navigate" in st) await call("Page.navigate", { url: st.navigate });
        else if ("evaluate" in st) await evaluate(st.evaluate);
        else {
          const why = await evaluate(st.prepare).then(() => null, (e) => String((e as Error).message ?? e).split("\n")[0]!);
          if (why !== null) return why;
        }
        await Bun.sleep(st.settle);
      }
      return null;
    };
    await call("Page.enable");
    await call("Runtime.enable");
    // a page the window does not focus fires no focus event: what a field does when it takes the focus would not be pictured
    await call("Emulation.setFocusEmulationEnabled", { enabled: true });
    await call("Fetch.enable", { patterns: [{ urlPattern: "*/api/daemon/release*", requestStage: "Request" }] });
    for (const w of args.widths) {
      const size = WIDTHS[w];
      await call("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
      await call("Emulation.setTouchEmulationEnabled", { enabled: size.mobile });
      // a keyboard size: the visible area's height and scale come from the override on every new document (removed below)
      const visible = size.visibleHeight;
      const override = visible !== undefined ? (await call("Page.addScriptToEvaluateOnNewDocument", { source: VISUAL_VIEWPORT_OVERRIDE })).result?.identifier : undefined;
      for (const s of list) {
        if (visible !== undefined && !s.focus) {
          console.log(`${w} ${s.name}: キーボードが出る状態は入力欄のある画面（home・task）だけなので撮らない`);
          continue;
        }
        if (s.clearPins) await clearPins(base);
        const why = await openScreen(visible !== undefined && s.focus ? [...openSteps(s, base), ...keyboardSteps(s.focus, visible)] : openSteps(s, base));
        if (why !== null) {
          console.log(`${w} ${s.name}: 用意できなかったので撮らない（${why}）`);
          unprepared.push(`${w} ${s.name}`);
          continue;
        }
        const verdict = judge(await evaluate<Box[]>(MEASURE), size.width);
        const extra = ((await evaluate<Band[]>(MEASURE_BANDS)) ?? []).reduce((n, b) => n + extraRows(b), 0);
        if (visible !== undefined) {
          // the keyboard is up: the picture is the visible area only, from the top (the page keeps its height under it, and is not scrolled)
          const shot = await call("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: size.width, height: visible, scale: 1 } });
          await Bun.write(join(out, `${w}-${s.name}-0.png`), Buffer.from(shot.result!.data!, "base64"));
          const entered = (await evaluate<boolean>("window.__kb === true")) === true;
          console.log(`${w} ${s.name}: はみ出し ${verdict.overflow} / 1 字幅の縦書き ${verdict.squeezed} / 帯の余分な段 ${extra} / 1 枚（見えている範囲 ${visible} px、${entered ? "キーボードの並びに入った" : "並びは変えない（入力欄とその行が見えている範囲の中にある）"}）`);
          continue;
        }
        const sc = await evaluate<{ sh: number; ch: number }>(SCROLLER);
        const needed = frameCount(sc?.sh ?? size.height, sc?.ch ?? size.height, Number.MAX_SAFE_INTEGER);
        const frames = Math.min(needed, args.maxFrames);
        for (let i = 0; i < frames; i++) {
          await evaluate(`window.__sc.scrollTop = ${i} * (window.__sc.clientHeight - 60)`);
          await Bun.sleep(300);
          const shot = await call("Page.captureScreenshot", { format: "png" });
          await Bun.write(join(out, `${w}-${s.name}-${i}.png`), Buffer.from(shot.result!.data!, "base64"));
        }
        console.log(`${w} ${s.name}: はみ出し ${verdict.overflow} / 1 字幅の縦書き ${verdict.squeezed} / 帯の余分な段 ${extra} / ${frames} 枚${needed > frames ? `（全体は ${needed} 枚分。--max-frames ${needed} で全部）` : ""}`);
      }
      if (override) await call("Page.removeScriptToEvaluateOnNewDocument", { identifier: override });
      // the header once more with 新しい版 in it (the screens' own answer has none): its rows and a picture
      // on a screen that was pictured at this width (one left out above is not shown here either). Not at a keyboard size:
      // the keyboard hides the header, so its rows are not the header's
      const plan = visible === undefined ? headerPlan(list, unprepared, w, base) : null;
      if (plan) {
        release = RELEASE_WITH_NEW_VERSION;
        try {
          if (plan.screen.clearPins) await clearPins(base);
          const why = await openScreen(plan.steps);
          if (why !== null) {
            console.log(`${w} ヘッダー（新しい版あり、${plan.screen.name}）: 用意できなかったので撮らない（${why}）`);
            unprepared.push(`${w} ヘッダー（新しい版あり、${plan.screen.name}）`);
          } else {
            const extra = ((await evaluate<Band[]>(MEASURE_BANDS)) ?? []).reduce((n, b) => n + extraRows(b), 0);
            const shot = await call("Page.captureScreenshot", { format: "png" });
            await Bun.write(join(out, `${w}-header-new-version.png`), Buffer.from(shot.result!.data!, "base64"));
            console.log(`${w} ヘッダー（新しい版あり、${plan.screen.name}）: 帯の余分な段 ${extra}`);
          }
        } finally {
          release = RELEASE_AS_MANAGED;
        }
      }
    }
    console.log(`画面: ${out}`);
  } finally {
    ws?.close();
    chrome?.kill();
    await core?.stop();
    rmSync(profile, { recursive: true, force: true });
    // the copy of the data made here goes (its events cut to the recent Tasks); the pictures stay
    if (!args.home) rmSync(join(work, "home"), { recursive: true, force: true });
    removeIfEmpty(work);
  }
  // asked for by name and not pictured: not a success. In the run of every screen it is one line among the others
  process.exit(args.screens && unprepared.length ? 1 : 0);
}

if (import.meta.main) await main();
