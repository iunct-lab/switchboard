// A newest tag sb-rescue refused only for room on the disk: the hold and its one notice stay until the tag goes in or a
// newer tag takes its place, whatever else the decision sees on the way (another sb-rescue operation, a newest release
// that cannot be read for a moment, the room coming back under `auto` `off` or `review`).
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { type CoreServer } from "./server.ts";
import { promotionStep, type ReleaseState } from "./promotion.ts";
import { backlogNextSchedule, boot, endableClaude, fakeGh, holdingClaude, metaId, releasedDaemon, runSchedule, settle, useBacklogDaemon } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const rejected = (to = "SHA") => ({ action: "rejected", from: "old", to, ok: false, reason: "no room", disk: { needBytes: 500, freeBytes: 100 } });
const short = { freeBytes: 100, needBytes: 500, largest: null };
const back = { freeBytes: 600, needBytes: 500, largest: null };
type Ask = { id: string; state: string; reason: string | null };
const asks = async (base: string) => ((await (await fetch(`${base}/api/asks`)).json()) as { asks: Ask[] }).asks;
const diskNotices = async (base: string, tag = "v0.2.0") => (await asks(base)).filter((a) => a.id === `notice:promotion-disk:${tag}`);

describe("a tag refused for room keeps its hold and notice until it goes in", () => {
  test("disk: sb-rescue busy with another operation keeps the room hold (no backlog hold), under every setting", () => {
    const status: ReleaseState = { managed: true, current: "aaa", busy: "restore-db", disk: short, history: [rejected("bbb")] };
    for (const auto of ["off", "review", "promote"] as const) {
      expect(promotionStep({ status, latest: { tag: "v0.2.0", sha: "bbb" }, busyTasks: 0, auto })).toMatchObject({ action: "wait", diskShort: { tag: "v0.2.0" } });
    }
  });

  test("disk: needBytes unknown now shows the amounts of the refusal, both from it", () => {
    const status: ReleaseState = { managed: true, current: "aaa", disk: { freeBytes: 600 * 1_048_576, needBytes: null, largest: null }, history: [{ ...rejected("bbb"), disk: { needBytes: 500 * 1_048_576, freeBytes: 100 * 1_048_576 } }] };
    const s = promotionStep({ status, latest: { tag: "v0.2.0", sha: "bbb" }, busyTasks: 0 });
    expect(s).toMatchObject({ action: "wait", diskShort: { needBytes: 500 * 1_048_576, freeBytes: 100 * 1_048_576 } });
    expect((s as { reason: string }).reason).toContain("必要 500 MB・空き 100 MB（却下の時の値）");
  });

  test("disk: a build refused for room (its reason says the disk is full, with the amounts) waits for the room and asks the same tag once it is back", () => {
    const row = { ...rejected("bbb"), reason: "could not build the release: write: No space left on device" };
    const status: ReleaseState = { managed: true, current: "aaa", disk: short, history: [row] };
    const latest = { tag: "v0.2.0", sha: "bbb" };
    const waiting = promotionStep({ status, latest, busyTasks: 0 });
    expect(waiting).toMatchObject({ action: "wait", diskShort: { tag: "v0.2.0" } });
    expect((waiting as { failed?: unknown }).failed).toBeUndefined();
    expect(promotionStep({ status: { ...status, disk: back }, latest, busyTasks: 0, auto: "promote" })).toEqual({ action: "promote", tag: "v0.2.0", sha: "bbb" });
  });

  test("disk: a refusal that needed more than sb-rescue's reserve now waits for that much, not only for the reserve", () => {
    // the build did not fit in 1,500 MB; sb-rescue's live need is only the next snapshot's 500 MB
    const row = { ...rejected("bbb"), reason: "could not build the release: ENOSPC", disk: { needBytes: 1_500 * 1_048_576 + 1, freeBytes: 1_500 * 1_048_576 } };
    const latest = { tag: "v0.2.0", sha: "bbb" };
    const live = (freeMb: number) => ({ managed: true, current: "aaa", disk: { freeBytes: freeMb * 1_048_576, needBytes: 500 * 1_048_576, largest: null }, history: [row] }) as ReleaseState;
    const still = promotionStep({ status: live(1_500), latest, busyTasks: 0, auto: "promote" });
    expect(still).toMatchObject({ action: "wait", diskShort: { tag: "v0.2.0", needBytes: 1_500 * 1_048_576 + 1, retry: true } });
    expect(promotionStep({ status: live(1_600), latest, busyTasks: 0, auto: "promote" })).toEqual({ action: "promote", tag: "v0.2.0", sha: "bbb" });
  });

  for (const [name, auto, origin] of [["off", "off", undefined], ["review, development origin", "review", undefined], ["review, public copy whose diff was never checked", "review", "https://github.com/o/pub.git"]] as const) {
    test(`disk: room back under ${name}: nothing is asked and the one notice stays open, saying the room is back`, async () => {
      const r = await releasedDaemon([{ ...rejected(), ...(origin ? { from: "x" } : {}) }], false, origin ? { origin } : {});
      r.state.disk = short;
      try {
        const base = await boot(fakeGh().gh, holdingClaude().adapter, r.env);
        expect((await fetch(`${base}/api/settings`, { method: "PATCH", body: JSON.stringify({ release: { auto } }) })).status).toBe(200);
        const id = await backlogNextSchedule(base);
        await runSchedule(base, id);
        await Bun.sleep(300);
        expect((await diskNotices(base)).map((a) => a.state)).toEqual(["open"]);
        r.state.disk = back;
        await runSchedule(base, id);
        await Bun.sleep(300);
        expect(r.promoted).toEqual([]);
        const told = await diskNotices(base);
        expect(told.map((a) => a.state)).toEqual(["open"]);
        expect((await asks(base)).filter((a) => a.id.startsWith("notice:promotion") && a.state === "open").length).toBe(1);
      } finally {
        r.rescue.stop(true);
        rmSync(r.repo, { recursive: true, force: true });
      }
    }, 30_000);
  }

  test("disk: restore-db with the room still short keeps the notice open", async () => {
    const r = await releasedDaemon([rejected()]);
    r.state.disk = short;
    try {
      const base = await boot(fakeGh().gh, holdingClaude().adapter, r.env);
      const id = await backlogNextSchedule(base);
      await runSchedule(base, id);
      await Bun.sleep(300);
      expect((await diskNotices(base)).map((a) => a.state)).toEqual(["open"]);
      r.state.busy = "restore-db";
      await runSchedule(base, id);
      await Bun.sleep(300);
      expect(r.promoted).toEqual([]);
      expect((await diskNotices(base)).map((a) => a.state)).toEqual(["open"]);
    } finally {
      r.rescue.stop(true);
      rmSync(r.repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("disk: an update source's newest release unread for a moment keeps the notice open", async () => {
    const sha = "a".repeat(40);
    const r = await releasedDaemon([rejected(sha)], false, { source: true });
    r.state.disk = short;
    let down = false;
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const u = new URL(req.url);
      if (down && u.pathname === "/api/latest-release") return new Response("rate limited", { status: 503 });
      return fetch(`http://127.0.0.1:${r.rescue.port}${u.pathname}${u.search}`, { method: req.method, ...(req.method === "GET" ? {} : { body: await req.text() }) });
    } });
    try {
      const base = await boot(fakeGh().gh, holdingClaude().adapter, { ...r.env, SWITCHBOARD_RESCUE_URL: `http://127.0.0.1:${proxy.port}` }, undefined, undefined, { sourceLatestKeepMs: 1 });
      const id = await backlogNextSchedule(base);
      await runSchedule(base, id);
      await Bun.sleep(300);
      expect((await diskNotices(base, "v0.3.0")).map((a) => a.state)).toEqual(["open"]);
      down = true;
      await Bun.sleep(20);
      await runSchedule(base, id);
      await Bun.sleep(300);
      expect(r.promoted).toEqual([]);
      expect((await diskNotices(base, "v0.3.0")).map((a) => a.state)).toEqual(["open"]);
    } finally {
      proxy.stop(true);
      r.rescue.stop(true);
      rmSync(r.repo, { recursive: true, force: true });
    }
  }, 30_000);
  test("disk: a Task ending while an update source's newest release cannot be read keeps the notice open", async () => {
    const sha = "a".repeat(40);
    const r = await releasedDaemon([rejected(sha)], false, { source: true });
    r.state.disk = short;
    let down = false;
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const u = new URL(req.url);
      if (down && u.pathname === "/api/latest-release") return new Response("rate limited", { status: 503 });
      return fetch(`http://127.0.0.1:${r.rescue.port}${u.pathname}${u.search}`, { method: req.method, ...(req.method === "GET" ? {} : { body: await req.text() }) });
    } });
    const claude = endableClaude();
    try {
      const base = await boot(fakeGh().gh, claude.adapter, { ...r.env, SWITCHBOARD_RESCUE_URL: `http://127.0.0.1:${proxy.port}` }, undefined, undefined, { sourceLatestKeepMs: 1 });
      const id = await backlogNextSchedule(base);
      const task = (await (await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ workspaceId: metaId(), title: "t", prompt: "t", runner: "claude" }) })).json()) as { id: string };
      await claude.started(1);
      await runSchedule(base, id);
      await Bun.sleep(300);
      expect((await diskNotices(base, "v0.3.0")).map((a) => a.state)).toEqual(["open"]);
      down = true;
      await Bun.sleep(20);
      // every running Task's turn ends (the firing may have started a stage Task too): the last one runs promoteWhenIdle
      for (let i = 0; i < claude.count(); i++) { claude.end(i); await Bun.sleep(200); }
      await settle(() => core!.db.getTask(task.id)?.status === "done");
      await Bun.sleep(500);
      expect(r.promoted).toEqual([]);
      expect((await diskNotices(base, "v0.3.0")).map((a) => a.state)).toEqual(["open"]);
    } finally {
      proxy.stop(true);
      r.rescue.stop(true);
      rmSync(r.repo, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("a room-refused tag whose check of the diff stopped on a usage limit", () => {
  // auto-resume is off by default: nothing goes on with the check, so the notice must not say the tag goes in by itself
  test("with auto-resume off, the disk notice does not promise an automatic promotion", async () => {
    const r = await releasedDaemon([{ ...rejected(), from: "x" }], false, { origin: "https://github.com/o/pub.git" });
    r.state.disk = short;
    const claude = endableClaude([{ value: "plan", label: "plan", description: "" }]);
    try {
      const base = await boot(fakeGh().gh, claude.adapter, r.env);
      expect((await fetch(`${base}/api/daemon/release/review`, { method: "POST", body: "{}" })).status).toBe(202);
      const reviews = () => core!.db.listTasks().filter((t) => t.origin === "release-review");
      await settle(() => reviews().length === 1 && claude.count() >= 1);
      claude.emit(claude.count() - 1, { t: "session.end", status: "error", summary: "You've hit your session limit · resets 4:10am (Asia/Tokyo)" });
      await settle(() => core!.db.getTask(reviews()[0]!.id)?.resumeAt != null);
      await runSchedule(base, await backlogNextSchedule(base));
      await Bun.sleep(500);
      const notice = (await asks(base)).find((a) => a.id.startsWith("notice:promotion-disk:"));
      expect(notice).toBeDefined();
      expect(JSON.stringify(notice)).not.toContain("空きが必要量に戻れば自動で昇格する");
      expect(JSON.stringify(notice)).toContain("差分を確かめられなかったので");
    } finally {
      r.rescue.stop(true);
      rmSync(r.repo, { recursive: true, force: true });
    }
  }, 60_000);
});
