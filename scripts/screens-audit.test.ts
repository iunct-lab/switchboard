// test-reads: none
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedOne, commentedCandidates, evaluateValue, extraRows, frameCount, headerPlan, judge, keyboardSteps, openSteps, parseArgs, pickMostChildren, removeIfEmpty, screens, staleBuild, WIDTHS, wanted, type Box } from "./screens-audit.ts";

const box = (over: Partial<Box>): Box => ({ left: 0, right: 100, width: 100, contentWidth: 100, height: 20, textLines: 1, fontSize: 13, text: "", inHeaderTabs: false, hidden: false, inSideScroller: false, ...over });

describe("screens-audit", () => {
  test("judge counts what reaches past the right edge, but not the header's tabs", () => {
    expect(judge([box({ right: 392 }), box({ right: 500, inHeaderTabs: true }), box({ right: 390 }), box({ right: 450, width: 0 })], 390)).toEqual({ overflow: 1, squeezed: 0 });
  });

  test("judge leaves out what is not drawn and what sits in a box that scrolls sideways", () => {
    expect(judge([box({ right: 500, hidden: true }), box({ right: 500, inSideScroller: true }), box({ right: 500 }), box({ contentWidth: 14, textLines: 5, text: "空きメモリ", hidden: true })], 390)).toEqual({ overflow: 1, squeezed: 0 });
  });

  test("extraRows counts the rows a bar takes beyond what its items need, in their order", () => {
    const tab = (top: number, width = 50) => ({ top, bottom: top + 28, width });
    // the phone header of 2026-11-07: 9 tabs on two rows, 救援画面 alone on a third, where it fits on the second
    expect(extraRows({ width: 344, gap: 6, items: [...[0, 0, 0, 0, 0, 0].map((t) => tab(t)), ...[30, 30, 30].map((t) => tab(t)), { top: 64, bottom: 78, width: 40 }] })).toBe(1);
    // the same items on two rows, 救援画面 centred beside the tabs (a shorter item overlapping a row joins it)
    expect(extraRows({ width: 344, gap: 6, items: [...[0, 0, 0, 0, 0, 0].map((t) => tab(t)), ...[30, 30, 30].map((t) => tab(t)), { top: 22, bottom: 36, width: 40 }] })).toBe(0);
    // squeezed onto four rows where two hold them (five of 60 with their gaps fit 344)
    expect(extraRows({ width: 344, gap: 6, items: [0, 0, 0, 30, 30, 60, 60, 90, 90].map((t) => tab(t, 60)) })).toBe(2);
    // the first try at it: the tabs in a box beside 新しい版 and 救援画面, squeezed onto four rows; the two links, centred,
    // straddle the second and third rows and do not make them one; three rows hold them all
    expect(extraRows({ width: 344, gap: 6, items: [...[0, 0, 0, 30, 30, 60, 60, 90, 90].map((t) => tab(t, 60)), { top: 52, bottom: 66, width: 110 }, { top: 52, bottom: 66, width: 40 }] })).toBe(1);
    // one row, and an item wider than the bar on a row of its own
    expect(extraRows({ width: 344, gap: 6, items: [tab(0), tab(0)] })).toBe(0);
    expect(extraRows({ width: 100, gap: 6, items: [tab(0, 150), tab(30)] })).toBe(0);
  });

  test("staleBuild names what the build reads changed after it, not the tests", () => {
    const root = mkdtempSync(join(tmpdir(), "screens-audit."));
    try {
      for (const d of ["apps/web/dist", "apps/web/src/components", "packages/protocol/src/model"]) mkdirSync(join(root, d), { recursive: true });
      const at = (f: string, t: number) => { writeFileSync(join(root, f), ""); utimesSync(join(root, f), t, t); };
      at("apps/web/dist/index.html", 2000);
      at("apps/web/src/a.ts", 1000);
      at("apps/web/src/components/B.tsx", 3000);
      at("apps/web/src/c.test.ts", 3000);
      at("apps/web/index.html", 3000);
      at("packages/protocol/src/model/task.ts", 3000);
      expect(staleBuild(root).sort()).toEqual(["apps/web/index.html", "apps/web/src/components/B.tsx", "packages/protocol/src/model/task.ts"].map((f) => join(root, f)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("judge counts text squeezed into a column of one character, on four lines or more", () => {
    expect(judge([box({ contentWidth: 14, textLines: 5, text: "空きメモリ" }), box({ contentWidth: 14, textLines: 2, text: "空き" }), box({ contentWidth: 14, textLines: 0, text: "" }), box({ contentWidth: 40, textLines: 10, text: "長い文" }), box({ width: 34, contentWidth: 14, textLines: 4, text: "待ち時間" })], 390)).toEqual({ overflow: 0, squeezed: 2 });
    // a short number in a cell made tall by the others of its row: one line, not a column
    expect(judge([box({ contentWidth: 20, height: 120, textLines: 1, text: "3.4" })], 390)).toEqual({ overflow: 0, squeezed: 0 });
  });

  test("parseArgs: the defaults, each flag, and an unknown flag or width refused", () => {
    expect(parseArgs([])).toEqual({ home: null, out: null, screens: null, widths: ["phone", "phone-short", "pc"], scope: null, maxFrames: 8, eventsDays: 7 });
    expect(parseArgs(["--events-days", "all"]).eventsDays).toBe("all");
    expect(parseArgs(["--events-days", "30"]).eventsDays).toBe(30);
    expect(() => parseArgs(["--events-days", "0"])).toThrow("whole number");
    expect(parseArgs(["--widths", "phone-short"]).widths).toEqual(["phone-short"]);
    expect(parseArgs(["--home", "/h", "--out", "/o", "--screens", "home,schedules", "--widths", "phone", "--scope", "ws_1", "--max-frames", "20"])).toEqual({ home: "/h", out: "/o", screens: ["home", "schedules"], widths: ["phone"], scope: "ws_1", maxFrames: 20, eventsDays: 7 });
    expect(() => parseArgs(["--max-frames", "0"])).toThrow("whole number");
    expect(() => parseArgs(["--widths", "tablet"])).toThrow("unknown width");
    expect(() => parseArgs(["--size", "1"])).toThrow("unknown flag");
    expect(() => parseArgs(["--out"])).toThrow("needs a value");
  });

  test("parseArgs: the keyboard and Pixel 7 sizes are named by --widths, and the default leaves them out", () => {
    expect(parseArgs(["--widths", "phone-keyboard,pixel7,pixel7-keyboard"]).widths).toEqual(["phone-keyboard", "pixel7", "pixel7-keyboard"]);
    expect(parseArgs([]).widths).not.toContain("phone-keyboard");
    expect(WIDTHS["phone-keyboard"]).toEqual({ width: 390, height: 844, mobile: true, visibleHeight: 450 });
    expect(WIDTHS.pixel7).toEqual({ width: 412, height: 915, mobile: true });
    expect(WIDTHS["pixel7-keyboard"]).toEqual({ width: 412, height: 915, mobile: true, visibleHeight: 521 });
  });

  test("keyboardSteps focuses the field first, then sets the visible height and resizes, and says when the state does not come up", () => {
    const [focus, up] = keyboardSteps(".composer textarea", 450);
    expect(focus).toMatchObject({ settle: 300 });
    expect("prepare" in focus! && focus.prepare).toContain('".composer textarea"');
    expect("prepare" in up! && up.prepare).toContain("window.__vvH = 450");
    expect("prepare" in up! && up.prepare).toContain("window.__kb");
  });

  test("screens: every header tab and the Backlog's three layouts; the Task only when there is one", () => {
    expect(screens("task_1").map((s) => s.name)).toEqual(["home", "rail", "task", "task-overview", "ledger", "insights", "insights-pinned", "insights-page", "backlog-list", "backlog-closed", "backlog-board", "backlog-queue", "backlog-list-selected", "backlog-queue-selected", "backlog-bundle-confirm", "backlog-drive-selected", "backlog-drive-confirm", "backlog-list-children", "resources", "schedules", "approvals", "settings", "settings-sync"]);
    expect(screens(null).map((s) => s.name)).not.toContain("task");
    // the PBI's page only when there is a PBI with comments to open it on
    expect(screens(null).map((s) => s.name)).not.toContain("backlog-issue");
    expect(screens(null, null, { workspaceId: "ws a", number: 7 }).find((s) => s.name === "backlog-issue")).toEqual({ name: "backlog-issue", path: "/backlog/ws%20a/7" });
    expect(screens(null, null, { workspaceId: "ws a", number: 7 }).find((s) => s.name === "backlog-issue-edit")?.path).toBe("/backlog/ws%20a/7");
    // 「いま」 is pictured on the Task that waits, and found by the name 状況 so the extra tab does not move it
    expect(screens("task_1", "task_2").map((s) => s.name).slice(0, 5)).toEqual(["home", "rail", "task", "task-overview", "task-now"]);
    expect(screens("task_1", "task_2").find((s) => s.name === "task-now")!.path).toBe("/task/task_2");
    expect(screens("task_1").map((s) => s.name)).not.toContain("task-now");
    expect(screens(null).find((s) => s.name === "backlog-queue")).toEqual({ name: "backlog-queue", path: "/backlog", layout: "queue" });
    // the selected states open on the layout they select in, and only they have something to run before the measuring
    const prepared = screens(null).filter((s) => s.prepare);
    expect(prepared.map((s) => [s.name, s.layout])).toEqual([["rail", undefined], ["insights-pinned", undefined], ["insights-page", undefined], ["backlog-closed", "list"], ["backlog-list-selected", "list"], ["backlog-queue-selected", "queue"], ["backlog-bundle-confirm", "list"], ["backlog-drive-selected", "list"], ["backlog-drive-confirm", "list"], ["backlog-list-children", "list"], ["settings-sync", undefined]]);
    expect(prepared.map((s) => s.prepare!.includes("[data-select-bundle]"))).toEqual([false, false, false, false, false, false, true, false, false, false, false]);
    expect(prepared.every((s) => !s.prepare!.includes("data-bundle-start") && !s.prepare!.includes("data-drive-start"))).toBe(true);
  });

  test("the change's page: shot only when there is a change; the open one first, else the newest", async () => {
    expect(screens(null).map((s) => s.name)).not.toContain("backlog-change");
    expect(screens(null, null, null, { workspaceId: "ws a", number: 4 }).find((s) => s.name === "backlog-change")).toEqual({ name: "backlog-change", path: "/backlog/ws%20a/changes/4" });
    let changes: Array<{ workspaceId: string; number: number; state: string }> = [];
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ changes }) });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      expect(await changedOne(base)).toBeNull();
      changes = [{ workspaceId: "w", number: 3, state: "CLOSED" }, { workspaceId: "w", number: 2, state: "OPEN" }];
      expect(await changedOne(base)).toEqual({ workspaceId: "w", number: 2 });
      changes = [{ workspaceId: "w", number: 3, state: "CLOSED" }, { workspaceId: "w", number: 1, state: "CLOSED" }];
      expect(await changedOne(base)).toEqual({ workspaceId: "w", number: 3 });
    } finally {
      server.stop(true);
    }
  });

  test("--screens insights picks the three Insights screens; a name picks one; the pinned screens clear the copy's pins first", () => {
    const all = screens(null);
    expect(all.filter((s) => wanted(s, ["insights"])).map((s) => s.name)).toEqual(["insights", "insights-pinned", "insights-page"]);
    expect(all.filter((s) => wanted(s, ["insights-page"])).map((s) => s.name)).toEqual(["insights-page"]);
    expect(all.filter((s) => wanted(s, null)).length).toBe(all.length);
    expect(all.filter((s) => s.clearPins).map((s) => s.name)).toEqual(["insights", "insights-pinned"]);
  });

  test("frameCount pages through with 60 px shown twice, at least one, at most the cap", () => {
    expect(frameCount(844, 844)).toBe(2);
    expect(frameCount(300, 844)).toBe(1);
    expect(frameCount(100000, 844)).toBe(8);
    expect(frameCount(2000, 844, 3)).toBe(3);
  });

  test("removeIfEmpty removes an empty work directory and keeps one with shots", () => {
    const root = mkdtempSync(join(tmpdir(), "screens-audit-rmdir-"));
    try {
      mkdirSync(join(root, "empty"));
      mkdirSync(join(root, "kept", "shots"), { recursive: true });
      writeFileSync(join(root, "kept", "shots", "a.png"), "x");
      expect(removeIfEmpty(join(root, "empty"))).toBe(true);
      expect(existsSync(join(root, "empty"))).toBe(false);
      expect(removeIfEmpty(join(root, "kept"))).toBe(false);
      expect(existsSync(join(root, "kept", "shots", "a.png"))).toBe(true);
      expect(removeIfEmpty(join(root, "missing"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("openSteps: a Backlog layout is kept before the screen opens, and prepare runs last", () => {
    const base = "http://x";
    const all = screens("t1");
    const layoutOnly = all.find((s) => s.name === "backlog-queue")!;
    const steps = openSteps(layoutOnly, base);
    const keep = steps.findIndex((st) => "evaluate" in st && st.evaluate.includes("switchboard.backlog.view") && st.evaluate.includes("layout: 'queue'"));
    const open = steps.findIndex((st) => "navigate" in st && st.navigate === base + layoutOnly.path);
    expect(keep).toBeGreaterThanOrEqual(0);
    expect(keep).toBeLessThan(open);
    const prepared = all.find((s) => s.name === "backlog-queue-selected")!;
    expect(openSteps(prepared, base).at(-1)).toEqual({ prepare: prepared.prepare!, settle: 500 });
    expect(openSteps(all.find((s) => s.name === "home")!, base)).toEqual([{ navigate: base + "/", settle: 5000 }]);
  });

  test("headerPlan opens the screen it names the way that screen was opened", () => {
    const base = "http://x";
    const all = screens(null);
    const first = all.find((s) => s.name === "backlog-queue-selected")!;
    const plan = headerPlan([first, ...all.filter((s) => s !== first)], [], "phone", base)!;
    expect(plan.screen).toBe(first);
    expect(plan.steps).toEqual(openSteps(first, base));
    expect(plan.steps.some((st) => "evaluate" in st && st.evaluate.includes("layout: 'queue'"))).toBe(true);
    expect(plan.steps.some((st) => "prepare" in st && st.prepare === first.prepare)).toBe(true);
  });

  test("headerPlan picks the first screen pictured at this width", () => {
    const all = screens(null);
    expect(headerPlan(all, [], "phone", "http://x")!.screen).toBe(all[0]!);
    // left out at phone: skipped there, and not at pc
    expect(headerPlan(all, ["phone home"], "phone", "http://x")!.screen).toBe(all[1]!);
    expect(headerPlan(all, ["phone home"], "pc", "http://x")!.screen).toBe(all[0]!);
    expect(headerPlan(all, all.map((s) => `phone ${s.name}`), "phone", "http://x")).toBeNull();
  });

  test("evaluateValue fails on an answer with no error and no result, and reads the value of one with a result", () => {
    expect(() => evaluateValue({})).toThrow("Chrome: no result for the expression");
    expect(() => evaluateValue({ error: { message: "gone" } })).toThrow("Chrome: gone");
    expect(() => evaluateValue({ result: { exceptionDetails: { exception: { description: "boom" } } } })).toThrow("in the page: boom");
    expect(evaluateValue<number>({ result: { result: { value: 1 } } })).toBe(1);
    // an expression that returns undefined still has a result (Chrome sends no value)
    expect(evaluateValue({ result: { result: {} } })).toBeUndefined();
  });

  test("the child-Tasks row is the one with the most Tasks, not a request whose PBI count is larger", () => {
    // the page's rows as the list draws them: each `.num` is a string of its own; `PBI 3/19` is a request's PBI count
    const row = (...nums: string[]) => ({ querySelectorAll: (s: string) => (s === ".num" ? nums.map((textContent) => ({ textContent })) : []) });
    const request = row("PBI 3/19");
    const small = row("Task 2/5");
    const most = row("PBI 1/2", "Task 12/12");
    const page = (...rows: ReturnType<typeof row>[]) => ({ querySelectorAll: (s: string) => (s === ".backlog-listrow" ? rows : []) });
    expect(pickMostChildren(page(request, small, most))).toBe(most);
    // a request's row alone (PBI only) is not picked: the screen throws, as it does with no child Task at all
    expect(pickMostChildren(page(request))).toBeNull();
    expect(pickMostChildren(page())).toBeNull();
  });

  test("a PBI waiting on a decision or with a Task running is not a candidate for the comment picture, and the newest 20 are taken after that", () => {
    // 25 PBIs with comments, the newest first: the 20 newest are all waiting or running, so the 5 older ones are the candidates
    const items = Array.from({ length: 25 }, (_, n) => ({
      type: "pbi",
      number: 100 + n,
      workspaceId: "ws_1",
      commentedAt: `2026-12-${String(31 - n).padStart(2, "0")}T00:00:00Z`,
      stage: n < 10 ? "needs-decision" : "in-progress",
      activeTaskId: n >= 10 && n < 20 ? "tsk_running" : null,
    }));
    expect(commentedCandidates(items).map((i) => i.number)).toEqual([120, 121, 122, 123, 124]);
    // a PBI with no comments, and a Request, are not candidates either
    const more = [{ ...items[20]!, commentedAt: null }, { ...items[21]!, type: "request" }, items[22]!];
    expect(commentedCandidates(more).map((i) => i.number)).toEqual([122]);
  });
});
