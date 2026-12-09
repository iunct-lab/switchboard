import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogQueue, BacklogSource } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { EMPTY_QUEUE, ENDED_KEEP, noteQueue, numbered, placeEntries, pruneClosed, QUEUE_KEY, readQueue, saveQueue, withDerived } from "./backlog-queue.ts";
import { startServer } from "./server.ts";

const NO_HISTORY = { SWITCHBOARD_CLAUDE_PROJECTS: join(tmpdir(), "switchboard-test-no-claude-projects"), SWITCHBOARD_HISTORY_POLL_MS: "0" };
const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
const NO_GH = async () => ({ code: 1, stdout: "", stderr: "no gh in this test" });

const withDb = (fn: (db: Db) => void) => {
  const h = mkdtempSync(join(tmpdir(), "switchboard-test-queue-"));
  const db = new Db(join(h, "db.sqlite"));
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(h, { recursive: true, force: true });
  }
};

describe("backlog queue", () => {
  test("readQueue: none stored, or a row that does not parse, is the empty disabled queue", () =>
    withDb((db) => {
      expect(readQueue(db)).toEqual(EMPTY_QUEUE);
      db.setSetting(QUEUE_KEY, { enabled: "yes" });
      expect(readQueue(db)).toEqual(EMPTY_QUEUE);
    }));

  test("a queue stored before lastNoteAt existed is read with it null after the migration", () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-queue-migrate-"));
    try {
      const first = new Db(join(h, "db.sqlite"));
      const old = { enabled: true, concurrency: 2 as const, items: [{ workspaceId: "w", number: 4 }], ended: [], lastNote: "キューが空" };
      first.setSetting(QUEUE_KEY, old);
      expect(readQueue(first)).toEqual(EMPTY_QUEUE);
      first.close();
      const again = new Db(join(h, "db.sqlite"));
      expect(readQueue(again)).toEqual({ ...old, lastNoteAt: null, stall: null, limits: {} });
      again.close();
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("noteQueue keeps the lines and their time", () =>
    withDb((db) => {
      saveQueue(db, { items: [{ workspaceId: "w", number: 1 }] });
      expect(noteQueue(db, ["a", "b"], 42)).toMatchObject({ lastNote: "a\nb", lastNoteAt: 42, items: [{ workspaceId: "w", number: 1 }] });
    }));

  test("saveQueue keeps the order, each PBI once, the fields left out, and moves the dropped ones to ended as removed", () =>
    withDb((db) => {
      const a = { workspaceId: "w1", number: 3 };
      const b = { workspaceId: "w2", number: 3 };
      const c = { workspaceId: "w1", number: 7 };
      expect(saveQueue(db, { items: [c, a, c, b] }, () => null, 1).items).toEqual([c, a, b]);
      saveQueue(db, { enabled: true, concurrency: 2 }, () => null, 2);
      expect(readQueue(db)).toMatchObject({ enabled: true, concurrency: 2, items: [c, a, b], ended: [] });
      const q = saveQueue(db, { items: [b, c] }, (e) => (e.workspaceId === "w1" && e.number === 3 ? "PBI three" : null), 3);
      expect(q.items).toEqual([b, c]);
      expect(q.ended).toEqual([{ workspaceId: "w1", number: 3, title: "PBI three", at: 3, reason: "removed" }]);
      expect(readQueue(db)).toEqual(q);
    }));

  test("saveQueue add appends only the pairs not queued, in sent order, and moves nothing to ended", () =>
    withDb((db) => {
      const a = { workspaceId: "w1", number: 3 };
      const b = { workspaceId: "w1", number: 4 };
      const c = { workspaceId: "w1", number: 5 };
      const bOther = { workspaceId: "w2", number: 4 };
      saveQueue(db, { items: [a, b] }, () => null, 1);
      const q = saveQueue(db, { add: [b, c, bOther, c] }, () => null, 2);
      expect(q.items).toEqual([a, b, c, bOther]);
      expect(q.ended).toEqual([]);
      expect(readQueue(db)).toEqual(q);
    }));

  test("placeEntries: the named go first or last in the order named, the others keep their order, a name not queued is added, a repeated name is once", () => {
    const a = { workspaceId: "w", number: 1 };
    const b = { workspaceId: "w", number: 2 };
    const c = { workspaceId: "w", number: 3 };
    const d = { workspaceId: "w", number: 4 };
    const x = { workspaceId: "w", number: 120 };
    const items = [a, b, c, d];
    const none = () => false;
    expect(placeEntries(items, { entries: [c, x], at: "first" }, none)).toEqual([c, x, a, b, d]);
    expect(placeEntries(items, { entries: [a], at: "last" }, none)).toEqual([b, c, d, a]);
    expect(placeEntries(items, { entries: [d, d], at: "first" }, none)).toEqual([d, a, b, c]);
    // the same number in another workspace is another PBI
    const other = { workspaceId: "v", number: a.number };
    expect(placeEntries(items, { entries: [other], at: "first" }, none)).toEqual([other, a, b, c, d]);
  });

  test("placeEntries: a PBI running stays in its place and the others fill around it; a running name is not moved", () => {
    const a = { workspaceId: "w", number: 1 };
    const b = { workspaceId: "w", number: 2 };
    const c = { workspaceId: "w", number: 3 };
    const d = { workspaceId: "w", number: 4 };
    const running = (e: { number: number | null }) => e.number === b.number;
    expect(placeEntries([a, b, c, d], { entries: [c], at: "first" }, running)).toEqual([c, b, a, d]);
    expect(placeEntries([a, b, c, d], { entries: [b], at: "first" }, running)).toEqual([a, b, c, d]);
    expect(placeEntries([a, b, c, d], { entries: [b, d], at: "last" }, running)).toEqual([a, b, c, d]);
  });

  test("placeEntries: a named PBI not queued yet is added even when its stage Task runs", () => {
    const a = { workspaceId: "w", number: 1 };
    const b = { workspaceId: "w", number: 2 };
    const x = { workspaceId: "w", number: 9 };
    const running = (e: { number: number | null }) => e.number === x.number;
    expect(placeEntries([a, b], { entries: [x], at: "first" }, running)).toEqual([x, a, b]);
    expect(placeEntries([a, b], { entries: [x], at: "last" }, running)).toEqual([a, b, x]);
  });

  test("saveQueue with place keeps every entry queued (none to ended) and takes the running check it is given", () =>
    withDb((db) => {
      const a = { workspaceId: "w", number: 1 };
      const b = { workspaceId: "w", number: 2 };
      const c = { workspaceId: "w", number: 3 };
      saveQueue(db, { items: [a, b, c] }, () => null, 1);
      const q = saveQueue(db, { place: { entries: [c], at: "first" } }, () => null, 2, (e) => e.number === a.number);
      expect(q.items).toEqual([a, c, b]);
      expect(q.ended).toEqual([]);
      expect(readQueue(db)).toEqual(q);
    }));

  test("saveQueue keeps the newest ENDED_KEEP of the ended", () =>
    withDb((db) => {
      const items = Array.from({ length: ENDED_KEEP + 5 }, (_, i) => ({ workspaceId: "w", number: i + 1 }));
      saveQueue(db, { items });
      const q = saveQueue(db, { items: [] });
      expect(q.ended.length).toBe(ENDED_KEEP);
    }));

  test("pruneClosed moves the PBIs answered closed to ended as closed and keeps the rest (not stored, not read) in order", () => {
    const queue: BacklogQueue = { ...EMPTY_QUEUE, items: [{ workspaceId: "w1", number: 1 }, { workspaceId: "w1", number: 2 }, { workspaceId: "w2", number: 9 }] };
    expect(pruneClosed(queue, () => null)).toBe(queue);
    const pruned = pruneClosed(queue, (e) => (e.number === 1 ? { title: "closed one" } : null), 5);
    expect(pruned.items).toEqual([{ workspaceId: "w1", number: 2 }, { workspaceId: "w2", number: 9 }]);
    expect(pruned.ended).toEqual([{ workspaceId: "w1", number: 1, title: "closed one", at: 5, reason: "closed" }]);
  });

  test("PUT then reopen keeps the order, enabled and concurrency; a bad body is 400", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-queue-api-"));
    const cfg = loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY });
    const boot = () => startServer(cfg, [], { port: 0, selfdevChecks: false, gh: NO_GH });
    let c = await boot();
    const url = () => `http://127.0.0.1:${c.server.port}/api/backlog/queue`;
    const put = (body: unknown) => fetch(url(), { method: "PUT", body: JSON.stringify(body) });
    try {
      expect(await (await fetch(url())).json()).toEqual(EMPTY_QUEUE);
      const items = [{ workspaceId: "w2", number: 5 }, { workspaceId: "w1", number: 8 }];
      const r = await put({ items, enabled: true, concurrency: 3 });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ items, enabled: true, concurrency: 3 });
      expect((await put({ concurrency: 9 })).status).toBe(400);
      expect((await put({ items: [{ workspaceId: "w", number: 0 }] })).status).toBe(400);
      expect((await put({ other: 1 })).status).toBe(400);
      await c.stop();
      c = await boot();
      expect(await (await fetch(url())).json()).toMatchObject({ enabled: true, concurrency: 3, items, ended: [] });
      // the stored Issue closed: GET moves it to ended with its title, and stores that; one still open or not stored stays
      const ws = c.db.upsertWorkspace({ name: "app", path: h, kind: "repo" });
      const issue = (n: number, state: "OPEN" | "CLOSED"): BacklogSnapshotEntry => ({ objectKind: "issue", externalId: `I_${n}`, fetchState: "fetched", remote: { number: n, title: `PBI ${n}`, url: `https://github.com/acme/app/issues/${n}`, state, stateReason: null, body: "", labels: ["type:pbi"], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null } });
      c.db.putBacklogSnapshot(SOURCE, { records: [issue(5, "OPEN"), issue(8, "CLOSED")], cursor: null, syncedAt: 5000 });
      c.db.setWorkspaceBacklogSource(ws.id, SOURCE);
      const queued = [{ workspaceId: ws.id, number: 8 }, { workspaceId: ws.id, number: 5 }, { workspaceId: ws.id, number: 77 }];
      await put({ items: queued });
      const got = (await (await fetch(url())).json()) as BacklogQueue;
      expect(got.items).toEqual(queued.slice(1));
      expect(got.ended[0]).toMatchObject({ workspaceId: ws.id, number: 8, title: "PBI 8", reason: "closed" });
      expect(readQueue(c.db).items).toEqual(queued.slice(1));
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  }, 30_000);
  test("withDerived: a request whose PBIs are made takes them in its place, in order, and goes to ended as derived", () => {
    const r = { workspaceId: "w", number: 2 };
    const x = { workspaceId: "w", number: 9 };
    const queue: BacklogQueue = { ...EMPTY_QUEUE, items: [r, x] };
    const derivedOf = (e: { workspaceId: string; number: number | null }) => (e.number === 2 ? { title: "要望 R", numbers: [11, 12] } : null);
    const out = withDerived(queue, derivedOf, 7);
    expect(out.items).toEqual([{ workspaceId: "w", number: 11 }, { workspaceId: "w", number: 12 }, x]);
    expect(out.ended).toEqual([{ workspaceId: "w", number: 2, title: "要望 R", at: 7, reason: "derived" }]);
    expect(withDerived(queue, () => null)).toBe(queue);
    // a request with no PBI made stays where it is
    expect(withDerived(queue, () => ({ title: "R", numbers: [] }))).toBe(queue);
  });

  test("withDerived: a PBI already queued is not queued twice (it stays where it first is), and the same number in another workspace is kept", () => {
    const queue: BacklogQueue = { ...EMPTY_QUEUE, items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 11 }, { workspaceId: "v", number: 2 }] };
    const out = withDerived(queue, (e) => (e.workspaceId === "w" && e.number === 2 ? { title: "R", numbers: [11, 12] } : null), 1);
    expect(out.items).toEqual([{ workspaceId: "w", number: 11 }, { workspaceId: "w", number: 12 }, { workspaceId: "v", number: 2 }]);
    expect(out.ended.map((e) => [e.workspaceId, e.number, e.reason])).toEqual([["w", 2, "derived"]]);
  });

  test("withDerived: the queue it returns, stored, is read back in the new order", () =>
    withDb((db) => {
      saveQueue(db, { items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 9 }] }, () => null, 1);
      const q = withDerived(readQueue(db), (e) => (e.number === 2 ? { title: "R", numbers: [11] } : null), 2);
      db.setSetting(QUEUE_KEY, q);
      expect(readQueue(db).items).toEqual([{ workspaceId: "w", number: 11 }, { workspaceId: "w", number: 9 }]);
    }));

  test("withDerived: a PBI taken out of the queue (ended as removed) is not put back; the rest take the request's place", () =>
    withDb((db) => {
      saveQueue(db, { items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 9 }, { workspaceId: "w", number: 11 }] }, () => null, 1);
      saveQueue(db, { items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 9 }] }, () => null, 2);
      const q = withDerived(readQueue(db), (e) => (e.number === 2 ? { title: "R", numbers: [10, 11] } : null), 3);
      expect(q.items).toEqual([{ workspaceId: "w", number: 10 }, { workspaceId: "w", number: 9 }]);
      expect(q.ended[0]).toMatchObject({ workspaceId: "w", number: 2, reason: "derived" });
    }));

  test("withDerived: a PBI taken out and added again is queued again, where it stands", () =>
    withDb((db) => {
      saveQueue(db, { items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 9 }, { workspaceId: "w", number: 11 }] }, () => null, 1);
      saveQueue(db, { items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 9 }] }, () => null, 2);
      saveQueue(db, { add: [{ workspaceId: "w", number: 11 }] }, () => null, 3);
      const q = withDerived(readQueue(db), (e) => (e.number === 2 ? { title: "R", numbers: [10, 11] } : null), 4);
      expect(q.items).toEqual([{ workspaceId: "w", number: 10 }, { workspaceId: "w", number: 9 }, { workspaceId: "w", number: 11 }]);
    }));

  test("withDerived: when every PBI of the request was taken out, the request goes to ended and nothing is put in", () => {
    const removed = (number: number) => ({ workspaceId: "w", number, title: `#${number}`, at: 1, reason: "removed" as const });
    const queue: BacklogQueue = { ...EMPTY_QUEUE, items: [{ workspaceId: "w", number: 2 }, { workspaceId: "w", number: 9 }], ended: [removed(10), removed(11)] };
    const out = withDerived(queue, (e) => (e.number === 2 ? { title: "R", numbers: [10, 11] } : null), 5);
    expect(out.items).toEqual([{ workspaceId: "w", number: 9 }]);
    expect(out.ended.map((e) => [e.number, e.reason])).toEqual([[2, "derived"], [10, "removed"], [11, "removed"]]);
  });

  test("withDerived: only a removal in the same workspace keeps a PBI out; the same number in another workspace or closed is kept", () => {
    const ended = [
      { workspaceId: "v", number: 10, title: "#10", at: 1, reason: "removed" as const },
      { workspaceId: "w", number: 11, title: "#11", at: 1, reason: "closed" as const },
    ];
    const queue: BacklogQueue = { ...EMPTY_QUEUE, items: [{ workspaceId: "w", number: 2 }], ended };
    const out = withDerived(queue, () => ({ title: "R", numbers: [10, 11] }), 5);
    expect(out.items).toEqual([{ workspaceId: "w", number: 10 }, { workspaceId: "w", number: 11 }]);
  });

  test("readQueue: a row saved without limits reads with limits {} and keeps its order, enabled and concurrency", () =>
    withDb((db) => {
      const row = { enabled: true, concurrency: 3 as const, items: [{ workspaceId: "w", number: 4 }, { workspaceId: "v", number: 1 }], ended: [], lastNote: null, lastNoteAt: null, stall: null };
      db.setSetting(QUEUE_KEY, row);
      expect(readQueue(db)).toEqual({ ...row, limits: {} });
    }));

  test("saveQueue: limits sent replace the stored ones whole; a save without them keeps them", () =>
    withDb((db) => {
      saveQueue(db, { limits: { w: 1, v: 0 } });
      expect(readQueue(db).limits).toEqual({ w: 1, v: 0 });
      saveQueue(db, { limits: { v: 2 } });
      expect(readQueue(db).limits).toEqual({ v: 2 });
      saveQueue(db, { enabled: true, items: [{ workspaceId: "w", number: 4 }] });
      expect(readQueue(db)).toMatchObject({ enabled: true, limits: { v: 2 }, items: [{ workspaceId: "w", number: 4 }] });
    }));

  test("numbered: a row waiting for its number takes the number in its place, keeping its localId and auto; a number already queued takes the later row out", () => {
    const waiting = { workspaceId: "w", number: null, localId: "loc", auto: true as const };
    const x = { workspaceId: "w", number: 3 };
    const y = { workspaceId: "w", number: 7 };
    const queue = { ...EMPTY_QUEUE, items: [waiting, x, y] };
    expect(numbered(queue, () => 5).items).toEqual([{ workspaceId: "w", number: 5, localId: "loc", auto: true }, x, y]);
    // a number that another row has already: the first row stays, the waiting one that came later is taken out
    expect(numbered({ ...EMPTY_QUEUE, items: [x, y, waiting] }, () => 3).items).toEqual([x, y]);
    // no number came: the same object
    expect(numbered(queue, () => null)).toBe(queue);
  });
});
