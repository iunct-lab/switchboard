import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, type Task, type Workspace } from "@switchboard/protocol";
import { checkAutoInvestigate, startAutoInvestigate } from "./auto-investigate.ts";
import { Db } from "./db.ts";
import type { ServerContext } from "./server/context.ts";
import { SETTINGS_KEY } from "./server/helpers.ts";
import { settings } from "./server/settings.ts";

// The real setting, the real DB and the real archive file; the only fakes are sb-rescue's release status and the start
// of a Task (a row in the DB, the way startMetaTask writes it). Nothing here names an Issue.

const T0 = Date.UTC(2026, 11, 18, 0, 0, 0);
const HOUR = 3600_000;

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard.autoinvestigate."));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const mkTask = (id: string, title: string, status: Task["status"]): Task => {
  const at = Date.now();
  return { id, workspaceId: null, title, stage: null, runner: "claude", cwd: dir, scope: [dir], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};

const setAuto = (over: Partial<Settings["autoInvestigate"]>) => {
  const s = Settings.parse({});
  db.setSetting(SETTINGS_KEY, { ...s, autoInvestigate: { enabled: false, since: null, seenAt: null, ...over } });
};

const failedPromotion = (ts: number) => ({ action: "promote", from: "1111111", to: "abcdef1234567", ok: false, reason: "did not start", ts });

/** A daemon's context for the check: the real settings and DB, a release status and started Tasks that the test controls. */
let taskNo = 0;
function ctx(opts: { history?: ReturnType<typeof failedPromotion>[]; candidate?: boolean; startError?: string; developSelf?: boolean; duringRead?: () => void } = {}) {
  const started: Array<{ id: string; kind: string; title: string; prompt: string; ws: Workspace | undefined }> = [];
  const sc = {
    db,
    settings: () => settings({ db }),
    cfg: { home: dir, uplink: { mode: null }, candidate: opts.candidate ?? false },
    releaseStatus: async () => (opts.duringRead?.(), { managed: true, current: "v1", previous: null, state: "running", busy: null, lastError: null, history: opts.history ?? [] }),
    metaWorkspace: () => ({ id: "meta", path: dir }) as unknown as Workspace,
    backlogReads: () => opts.developSelf ?? true,
    upstreamFor: () => ({ url: "https://example.invalid/new", text: "" }),
    startMetaTask: async (req: { kind: string; title: string; prompt: string | ((runner: string) => string); ws?: Workspace }) => {
      const prompt = typeof req.prompt === "function" ? req.prompt("claude") : req.prompt;
      const task = mkTask(`t_${++taskNo}`, req.title, "running");
      started.push({ id: task.id, kind: req.kind, title: req.title, prompt, ws: req.ws });
      if (opts.startError) return { error: opts.startError, status: 409 };
      db.insertTask(task);
      return { task };
    },
  };
  return { sc: sc as unknown as Pick<ServerContext, "db" | "settings" | "releaseStatus" | "cfg" | "metaWorkspace" | "startMetaTask" | "backlogReads" | "upstreamFor">, started };
}

test("starts: the newest failed promotion after since starts one investigation, its prompt says it is automatic, and the place read to is saved", async () => {
  setAuto({ enabled: true, since: T0 });
  const { sc, started } = ctx({ history: [failedPromotion(T0 + HOUR)] });
  await checkAutoInvestigate(sc);
  expect(started.length).toBe(1);
  expect(started[0]!.kind).toBe("investigate");
  expect(started[0]!.title).toBe("調査（自動）: promote abcdef1: did not start");
  expect(started[0]!.prompt).toContain(`自動（昇格、${new Date(T0 + HOUR).toISOString()}）`);
  expect(started[0]!.prompt).toContain("did not start");
  expect(settings({ db }).autoInvestigate).toEqual({ enabled: true, since: T0, seenAt: T0 + HOUR });
});

test("starts: a failed archive run starts one too, with the exit code and the journal's pointer", async () => {
  setAuto({ enabled: true, since: T0 });
  writeFileSync(join(dir, "archive.status"), `failed ${(T0 + HOUR) / 1000} 3\n`);
  const { sc, started } = ctx();
  await checkAutoInvestigate(sc);
  expect(started.length).toBe(1);
  expect(started[0]!.title).toContain("調査（自動）: アーカイブ");
  expect(started[0]!.prompt).toContain(`自動（アーカイブ、${new Date(T0 + HOUR).toISOString()}）`);
  expect(started[0]!.prompt).toContain("終了コード 3");
  expect(started[0]!.prompt).toContain("journalctl -u sb-archive");
});

test("off: with the setting off nothing starts, whatever the errors", async () => {
  setAuto({ enabled: false, since: T0 });
  writeFileSync(join(dir, "archive.status"), `failed ${(T0 + HOUR) / 1000} 3\n`);
  const { sc, started } = ctx({ history: [failedPromotion(T0 + HOUR)] });
  await checkAutoInvestigate(sc);
  expect(started).toEqual([]);
  expect(settings({ db }).autoInvestigate.seenAt).toBeNull();
});

test("before since: an error at or before the time it was switched on does not start one", async () => {
  setAuto({ enabled: true, since: T0 });
  writeFileSync(join(dir, "archive.status"), `failed ${T0 / 1000} 3\n`);
  const { sc, started } = ctx({ history: [failedPromotion(T0 - HOUR), failedPromotion(T0)] });
  await checkAutoInvestigate(sc);
  expect(started).toEqual([]);
});

test("once: the same error does not start a second investigation, not even when the check runs again after the first one ended", async () => {
  setAuto({ enabled: true, since: T0 });
  const { sc, started } = ctx({ history: [failedPromotion(T0 + HOUR)] });
  await checkAutoInvestigate(sc);
  expect(started.length).toBe(1);
  db.updateTask(started[0]!.id, { status: "done" });
  await checkAutoInvestigate(sc);
  // a restart of the daemon is the same check with the same saved place
  await checkAutoInvestigate(ctx({ history: [failedPromotion(T0 + HOUR)] }).sc);
  expect(started.length).toBe(1);
});

test("busy: while an investigation the daemon started is going, a new error waits; a button's investigation does not hold it", async () => {
  setAuto({ enabled: true, since: T0 });
  const first = ctx({ history: [failedPromotion(T0 + HOUR)] });
  await checkAutoInvestigate(first.sc);
  expect(first.started.length).toBe(1);
  const later = [failedPromotion(T0 + 2 * HOUR), failedPromotion(T0 + HOUR)];
  const { sc, started } = ctx({ history: later });
  await checkAutoInvestigate(sc);
  expect(started).toEqual([]);
  expect(settings({ db }).autoInvestigate.seenAt).toBe(T0 + HOUR);
  db.updateTask(first.started[0]!.id, { status: "done" });
  // a button's investigation (「調査: 」) running does not count as the daemon's
  db.insertTask(mkTask("t_button", "調査: 落ちた", "running"));
  await checkAutoInvestigate(sc);
  expect(started.length).toBe(1);
  expect(started[0]!.title).toBe("調査（自動）: promote abcdef1: did not start");
  expect(settings({ db }).autoInvestigate.seenAt).toBe(T0 + 2 * HOUR);
});

test("candidate: a candidate daemon starts nothing, and its timer is not made", async () => {
  setAuto({ enabled: true, since: T0 });
  const { sc, started } = ctx({ history: [failedPromotion(T0 + HOUR)], candidate: true });
  await checkAutoInvestigate(sc);
  expect(started).toEqual([]);
  expect(startAutoInvestigate(sc as Parameters<typeof startAutoInvestigate>[0], 60_000)).toBeNull();
});

test("candidate: an ordinary daemon has its timer, which stops with clearInterval", () => {
  const { sc } = ctx();
  const timer = startAutoInvestigate(sc as Parameters<typeof startAutoInvestigate>[0], 60_000);
  expect(timer).not.toBeNull();
  clearInterval(timer!);
});

test("a failed start is saved as read: the same error is not tried again", async () => {
  setAuto({ enabled: true, since: T0 });
  const failing = ctx({ history: [failedPromotion(T0 + HOUR)], startError: "meta workspace がありません" });
  await checkAutoInvestigate(failing.sc);
  expect(failing.started.length).toBe(1);
  const again = ctx({ history: [failedPromotion(T0 + HOUR)] });
  await checkAutoInvestigate(again.sc);
  expect(again.started).toEqual([]);
});

test("starts: without developSelf the automatic prompt keeps the button's rule and files no Issue", async () => {
  setAuto({ enabled: true, since: T0 });
  const { sc, started } = ctx({ history: [failedPromotion(T0 + HOUR)], developSelf: false });
  await checkAutoInvestigate(sc);
  expect(started.length).toBe(1);
  expect(started[0]!.prompt).toContain("この Task では Issue を作らず");
  expect(started[0]!.prompt).toContain("https://example.invalid/new");
});

test("off: switched off while the release status is being read, the check starts nothing", async () => {
  setAuto({ enabled: true, since: T0 });
  const { sc, started } = ctx({ history: [failedPromotion(T0 + HOUR)], duringRead: () => setAuto({ enabled: false, since: T0 }) });
  await checkAutoInvestigate(sc);
  expect(started).toEqual([]);
  expect(settings({ db }).autoInvestigate.seenAt).toBeNull();
});
