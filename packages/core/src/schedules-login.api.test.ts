import { afterEach, expect, spyOn, test, type Mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerAdapter, RunnerDetection, RunnerId, Schedule, ScheduleInput } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { Scheduler } from "./scheduler.ts";
import type { CoreServer } from "./server.ts";
import { nextWakeAt } from "./server/promotion.ts";
import { loginLapsed } from "./server/start.ts";
import { NO_GH, NO_HISTORY, holdingClaude, startServer } from "./api-test-harness.ts";

/**
 * A scheduled run waits while its runner's login is lapsed. The daemon, its Scheduler, database, login recheck and wake
 * time are the real ones; only the runners are fakes, whose `detect()` answers what `logins` holds at that moment.
 */
type Login = { login: NonNullable<RunnerDetection["login"]>; gate?: Promise<void> };

let core: CoreServer | undefined;
let home: string | undefined;
let base = "";
/** The daemon's own Scheduler, taken when it starts its ticker (which stays off: the tests call `tick`). */
let scheduler: Scheduler;
let logins: { claude: Login; codex: Login };
let clock: Mock<() => number> | undefined;
let ahead = 0;

async function boot(state: { claude?: Login["login"]; codex?: Login["login"] } = {}, bedrock = false) {
  home ??= mkdtempSync(join(tmpdir(), "switchboard-test-login-"));
  logins = { claude: { login: state.claude ?? "ok" }, codex: { login: state.codex ?? "ok" } };
  const fake = (id: "claude" | "codex"): RunnerAdapter => ({
    ...holdingClaude().adapter,
    id,
    ...(bedrock && id === "claude" ? { bedrockModel: (m: { value: string; label: string }) => m } : {}),
    detect: async () => {
      const { login, gate } = logins[id];
      await gate;
      return { available: true, login };
    },
  });
  const ticker = spyOn(Scheduler.prototype, "start").mockImplementation(function (this: Scheduler) { scheduler = this; });
  try {
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fake("claude"), fake("codex")], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH });
  } finally {
    ticker.mockRestore();
  }
  base = `http://127.0.0.1:${core.server.port}`;
}

/** The first boot of a test: the schedules a new daemon starts with are turned off, so only the test's own are read. */
async function fresh(state: Parameters<typeof boot>[0] = {}, bedrock = false) {
  await boot(state, bedrock);
  for (const s of core!.db.listSchedules()) core!.db.updateSchedule(s.id, { enabled: false });
}

async function stop() {
  clock?.mockRestore();
  clock = undefined;
  await core?.stop();
  core = undefined;
}

/** The login is read again only when the last answer is over a minute old. */
function aMinutePasses() {
  if (!clock) {
    ahead = 0;
    const now = Date.now.bind(Date);
    clock = spyOn(Date, "now").mockImplementation(() => now() + ahead) as Mock<() => number>;
  }
  ahead += 61_000;
}

afterEach(async () => {
  await stop();
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

const YEARLY = "0 0 1 1 *";
/** 1 January, `years` from this one, local time: a run of `YEARLY`. */
const newYear = (years: number) => new Date(new Date().getFullYear() + years, 0, 1).getTime();

async function add(title: string, over: Partial<ScheduleInput> = {}): Promise<Schedule> {
  const meta = core!.db.listWorkspaces().find((w) => w.kind === "meta")!.id;
  const r = await fetch(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ title, cron: YEARLY, workspaceId: meta, runner: "claude", prompt: "p", ...over }) });
  expect(r.status).toBe(201);
  return (await r.json()) as Schedule;
}
const due = (id: string, at = newYear(0)) => void core!.db.updateSchedule(id, { nextRunAt: at });
const get = (id: string) => core!.db.getSchedule(id)!;
const tasks = () => core!.db.listTasks();
const lines = () => scheduler.recentLog().map((l) => l.slice(l.indexOf(" ") + 1));
const held = (title: string, runner: RunnerId) => `${title}: 飛ばした (due): ${runner} のログインが切れている: 戻ったら 1 回だけ始める`;
const wake = () => nextWakeAt({ db: core!.db, savedAutoResume: () => true, scheduler });

for (const runner of ["claude", "codex"] as const) {
  test(`schedule login hold: with ${runner}'s login expired three ticks start no Task, keep the run due and write one line`, async () => {
    await fresh({ [runner]: "expired" });
    const s = await add("nightly", { runner });
    due(s.id);
    for (let i = 0; i < 3; i++) expect(await scheduler.tick()).toEqual([]);
    expect(tasks()).toHaveLength(0);
    expect(lines()).toEqual([held("nightly", runner)]);
    expect(get(s.id).nextRunAt).toBe(newYear(0));
  });
}

test("schedule login hold: an insights firing waits for claude, and a claude prompt waits for the fallback it would start on", async () => {
  await fresh({ claude: "expired" });
  const insights = await add("insights", { action: "insights" });
  due(insights.id);
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  expect(lines()).toEqual([held("insights", "claude")]);
  await stop();
  rmSync(home!, { recursive: true, force: true });
  home = undefined;
  await fresh({ codex: "expired" });
  core!.db.upsertQuota("claude", "seven_day", 1, Math.floor(Date.now() / 1000) + 3600);
  core!.db.setSetting("settings", { autoStart: { runner: "claude", fallback: ["codex"] } });
  const prompt = await add("nightly");
  due(prompt.id);
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  expect(lines()).toEqual([held("nightly", "codex")]);
});

test("schedule login hold: a run by hand ends the wait, and the next lapsed run says so again", async () => {
  await fresh({ claude: "expired" });
  const s = await add("nightly");
  due(s.id);
  await scheduler.tick();
  expect((await fetch(`${base}/api/schedules/${s.id}/run`, { method: "POST" })).status).toBe(201);
  await scheduler.tick();
  due(s.id, Date.now());
  await scheduler.tick();
  expect(lines().filter((l) => l === held("nightly", "claude"))).toHaveLength(2);
});

test("schedule login recheck: the login is read again when the run is due, with no screen open", async () => {
  await fresh();
  const s = await add("nightly");
  due(s.id);
  logins.claude = { login: "expired" };
  aMinutePasses();
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  expect(lines()).toEqual([held("nightly", "claude")]);
});

test("schedule login recheck: a schedule turned off while its login is being read starts nothing, and an overlapping tick fires nothing twice", async () => {
  await fresh();
  const off = await add("off");
  const on = await add("on");
  due(off.id);
  let answer!: () => void;
  logins.claude = { login: "ok", gate: new Promise<void>((r) => (answer = r)) };
  aMinutePasses();
  const first = scheduler.tick();
  const second = scheduler.tick();
  expect((await fetch(`${base}/api/schedules/${off.id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) })).status).toBe(200);
  due(on.id);
  answer();
  expect(await second).toEqual([]);
  await first;
  await scheduler.tick();
  expect(tasks().map((t) => t.scheduleId)).toEqual([on.id]);
});

test("schedule login recheck: a status command that cannot answer keeps a lapsed login lapsed", async () => {
  await fresh({ claude: "expired" });
  const s = await add("nightly");
  due(s.id);
  await scheduler.tick();
  logins.claude = { login: "unknown" };
  aMinutePasses();
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  expect(lines()).toEqual([held("nightly", "claude")]);
});

test("schedule login recheck: a status command that never answers is waited for only so long, then its last answer decides", async () => {
  const never = () => new Promise<void>(() => {});
  const lapsed = (login: "ok" | "expired") => loginLapsed({ refreshLogins: never, runnerInfo: () => [{ id: "claude", login }] } as unknown as Parameters<typeof loginLapsed>[0], "claude", 5);
  expect([await lapsed("ok"), await lapsed("expired")]).toEqual([false, true]);
});

/** A tick stopped in the middle of reading claude's login; `answer` lets it go on. */
async function reading() {
  await fresh();
  const s = await add("nightly");
  due(s.id);
  let answer!: () => void;
  logins.claude = { login: "ok", gate: new Promise<void>((r) => (answer = r)) };
  aMinutePasses();
  return { s, tick: scheduler.tick(), answer };
}

test("schedule login recheck: a scheduler stopped while the login is being read starts nothing and keeps the run due", async () => {
  const { s, tick, answer } = await reading();
  scheduler.stop();
  answer();
  expect(await tick).toEqual([]);
  expect(tasks()).toHaveLength(0);
  expect(get(s.id).nextRunAt).toBe(newYear(0));
});

test("schedule login recheck: a runner that changes while the login is being read is checked itself", async () => {
  const { s, tick, answer } = await reading();
  logins.codex = { login: "expired" };
  core!.db.upsertQuota("claude", "seven_day", 1, Math.floor(Date.now() / 1000) + 3600);
  core!.db.setSetting("settings", { autoStart: { runner: "claude", fallback: ["codex"] } });
  answer();
  expect(await tick).toEqual([]);
  expect(get(s.id).nextRunAt).toBe(newYear(0));
  aMinutePasses();
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  expect(lines()).toEqual([held("nightly", "codex")]);
});

/** Two schedules that waited: `two` has two runs behind it, `one` has one. */
async function waiting() {
  await fresh({ claude: "expired" });
  const two = await add("two");
  const one = await add("one");
  due(two.id, newYear(-1));
  due(one.id);
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  return { two, one };
}

/** Each started once, moved on to its next run, and only the one with a run behind the waiting one says it passed. */
async function startedOnce({ two, one }: { two: Schedule; one: Schedule }, passed: string) {
  await scheduler.tick();
  await scheduler.tick();
  expect(tasks().map((t) => t.scheduleId).sort()).toEqual([two.id, one.id].sort());
  expect([get(two.id).nextRunAt, get(one.id).nextRunAt]).toEqual([newYear(1), newYear(1)]);
  expect(lines().filter((l) => l.includes("過ぎた"))).toEqual([`two: ${passed} 1 回を飛ばした (due)`]);
}

test("schedule login return: once the login is back each waiting schedule starts exactly once", async () => {
  const s = await waiting();
  logins.claude = { login: "ok" };
  aMinutePasses();
  await startedOnce(s, "ログインを待つ間に過ぎた");
});

test("schedule login return: a restart while the login is still expired keeps the runs waiting", async () => {
  const s = await waiting();
  await stop();
  await boot({ claude: "expired" });
  expect(wake()).toBeNull();
  await scheduler.tick();
  expect(tasks()).toHaveLength(0);
  expect(lines()).toEqual([held("two", "claude"), held("one", "claude")]);
  logins.claude = { login: "ok" };
  aMinutePasses();
  await startedOnce(s, "ログインを待つ間に過ぎた");
});

test("schedule login return: a daemon started after the login is back starts each waiting schedule once", async () => {
  const s = await waiting();
  await stop();
  await boot();
  await startedOnce(s, "ログインを待つ間に過ぎた");
});

test("schedule login idle: a waiting run is no wake time; a later one is", async () => {
  await fresh({ claude: "expired" });
  const s = await add("waits");
  due(s.id);
  expect(wake()).toBe(newYear(0));
  await scheduler.tick();
  expect(wake()).toBeNull();
  const later = await add("later", { cron: "0 0 1 6 *" });
  expect(later.nextRunAt).toBeGreaterThan(Date.now());
  expect(wake()).toBe(later.nextRunAt);
});

test("schedule login not held: a run by hand starts while the login is expired", async () => {
  await fresh({ claude: "expired" });
  const s = await add("nightly");
  expect((await fetch(`${base}/api/schedules/${s.id}/run`, { method: "POST" })).status).toBe(201);
  expect(tasks()).toHaveLength(1);
});

for (const [name, login, bedrock] of [["an unknown login", "unknown", false], ["claude on Bedrock", "expired", true]] as const) {
  test(`schedule login not held: ${name} starts when due`, async () => {
    await fresh({ claude: login }, bedrock);
    if (bedrock) core!.db.setSetting("settings", { bedrock: { claude: { region: "ap-northeast-1" } } });
    const s = await add("nightly");
    due(s.id);
    expect(await scheduler.tick()).toHaveLength(1);
  });
}

test("schedule login not held: the kinds that start no runner fire", async () => {
  await fresh({ claude: "expired", codex: "expired" });
  const ran = [await add("scan", { action: "secret-scan" }), await add("window", { action: "approval-window" })];
  for (const s of ran) due(s.id);
  await scheduler.tick();
  for (const s of ran) expect(get(s.id).lastRunAt).not.toBeNull();
  expect(lines().some((l) => l.includes("ログインが切れている"))).toBe(false);
});
