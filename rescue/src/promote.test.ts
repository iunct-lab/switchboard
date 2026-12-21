// test-reads: rescue/ ops-kit/bin/ops-kit ops-kit/src/cli.ts ops-kit/src/heavy.ts packages/core/src/daemon-reads.ts
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as zlib from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitFile, daemonSource, freePort, health, makeRepo, until } from "./fixture.ts";
import { CONFIRM_LIMIT_MS, DiskShortError, checkDaemon, checkFeatures, diskReserve, KEEP_SNAPSHOTS, listSnapshots, liveBytes, prepareCandidateHome, promote, pruneSnapshots, restoreDb, rollback, snapshotDb, snapshotNeeds, tryCandidate, type Ctx } from "./promote.ts";
import { appendHistory, buildRelease, currentOf, daemonReadsOf, previousOf, readHistory, releasesDir, restartNeeded, run, switchTo } from "./releases.ts";
import { startRescue } from "./server.ts";
import { Supervisor } from "./supervisor.ts";

const FAST = { candidateMs: 8000, confirmMs: 6000, settleMs: 800 };
let f: Awaited<ReturnType<typeof makeRepo>>;
let ctx: Ctx;
const rows = () => {
  const db = new Database(join(f.home, "switchboard.db"));
  try {
    return (db.query("select name from notes order by name").all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
};

beforeAll(async () => {
  f = await makeRepo();
  switchTo(f.home, await buildRelease(f.repo, "HEAD", f.home));
  const db = new Database(join(f.home, "switchboard.db"));
  db.exec("PRAGMA journal_mode = WAL; create table notes (name text); insert into notes values ('before')");
  db.close();
  const port = await freePort();
  ctx = { home: f.home, repo: f.repo, source: null, port, sup: new Supervisor({ home: f.home, repo: f.repo, port, backoffMs: 50 }) };
  ctx.sup.start();
  await until(() => health(port), "v1 up");
});
afterAll(async () => {
  await ctx.sup.stop();
  rmSync(f.root, { recursive: true, force: true });
});

test("a release that throws at boot is rejected: current does not move and the reason is recorded", async () => {
  const bad = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("bad", `throw new Error("boom at boot");`), "throws");
  const r = await promote(ctx, bad, FAST);
  expect(r).toMatchObject({ action: "rejected", ok: false, to: bad });
  expect(r.reason).toContain("boom at boot");
  expect(currentOf(f.home)).toBe(f.v1);
  expect((await health(ctx.port))?.version).toBe("v1"); // the running daemon was never touched
  expect(readHistory(f.home).at(-1)).toEqual(r);
});

test("a release that dies after the switch goes back by itself, and previous is not left pointing at it", async () => {
  const dies = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("dies", `if (!process.env.SWITCHBOARD_CANDIDATE) setTimeout(() => process.exit(1), 400);`), "dies after the switch");
  const r = await promote(ctx, dies, FAST);
  expect(r).toMatchObject({ action: "auto-rollback", ok: false, from: dies, to: f.v1 });
  expect(r.reason).toContain("crashed after the switch");
  expect([currentOf(f.home), previousOf(f.home)]).toEqual([f.v1, null]);
  expect((await until(() => health(ctx.port), "v1 back")).version).toBe("v1");
});

test("a good release is promoted with a database snapshot; the snapshot brings the database back; rollback returns to previous", async () => {
  const v2 = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v2"), "v2");
  const r = await promote(ctx, v2, FAST);
  expect(r).toMatchObject({ action: "promote", ok: true, from: f.v1, to: v2 });
  expect([currentOf(f.home), previousOf(f.home)]).toEqual([v2, f.v1]);
  expect((await health(ctx.port))?.version).toBe("v2");
  const snapshot = listSnapshots(f.home).find((s) => s.includes(`before-${v2.slice(0, 7)}`))!;
  expect(snapshot).toBeDefined();

  const db = new Database(join(f.home, "switchboard.db"));
  db.exec("insert into notes values ('after')");
  db.close();
  expect(rows()).toEqual(["after", "before"]);
  await expect(restoreDb(ctx, "../switchboard.db")).rejects.toThrow(/no such snapshot/);
  const restored = await restoreDb(ctx, snapshot);
  expect(restored.action).toBe("restore-db");
  expect(rows()).toEqual(["before"]);
  expect(listSnapshots(f.home).some((s) => s.includes("pre-restore"))).toBe(true); // what was replaced is kept
  expect((await until(() => health(ctx.port), "v2 back after restore")).version).toBe("v2");

  expect(await rollback(ctx)).toMatchObject({ action: "rollback", from: v2, to: f.v1 });
  expect((await until(() => health(ctx.port), "v1 after rollback")).version).toBe("v1");
  expect((await promote(ctx, f.v1, FAST)).reason).toContain("already current");
}, 30_000);

test("a release that first answers late in the window still gets its full settle time", async () => {
  const slow = await commitFile(f.repo, "packages/core/src/main.ts", `if (!process.env.SWITCHBOARD_CANDIDATE) await Bun.sleep(1000);\n${daemonSource("slow")}`, "slow start");
  const r = await promote(ctx, slow, { candidateMs: 8000, confirmMs: 1500, settleMs: 1000 }); // first answer at ~1.1 s, settled at ~2.1 s > 1.5 s
  expect(r).toMatchObject({ action: "promote", ok: true, to: slow });
  expect(currentOf(f.home)).toBe(slow);
}, 30_000);

// After the switch (not as a candidate), /api/health answers through \`wrap\`: it gets the request and the real answer, and may replace it.
const afterSwitch = (wrap: string) => `if (!process.env.SWITCHBOARD_CANDIDATE) { const serve = Bun.serve; (Bun as any).serve = (o: any) => { const real = o.fetch; o.fetch = (req: Request, srv: unknown) => { const answer = real(req, srv); return new URL(req.url).pathname === "/api/health" ? (${wrap})(answer) : answer; }; return serve(o); }; }`;

test("a release whose first answer comes after the old 60 s window is promoted once it settles", async () => {
  expect(CONFIRM_LIMIT_MS).toBeGreaterThan(87_000); // the longest start measured on the cloud host, with the database copy
  const late = await commitFile(f.repo, "packages/core/src/main.ts", `if (!process.env.SWITCHBOARD_CANDIDATE) await Bun.sleep(2500);\n${daemonSource("late")}`, "answers late");
  const r = await promote(ctx, late, { candidateMs: 8000, confirmMs: 8000, settleMs: 800 }); // the first answer at ~2.6 s; a first-answer deadline of 2 s would reject it
  expect(r).toMatchObject({ action: "promote", ok: true, to: late });
  expect(currentOf(f.home)).toBe(late);
}, 30_000);

test("a release that exits while the switch waits goes back at once, not at the limit", async () => {
  const exits = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("exits", `if (!process.env.SWITCHBOARD_CANDIDATE) setTimeout(() => process.exit(1), 600);`), "exits while waited for");
  const before = currentOf(f.home);
  const t0 = Date.now();
  const r = await promote(ctx, exits, { candidateMs: 8000, confirmMs: 20_000, settleMs: 5000 });
  expect(r).toMatchObject({ action: "auto-rollback", ok: false, from: exits, to: before });
  expect(r.reason).toContain("crashed after the switch");
  expect(Date.now() - t0).toBeLessThan(12_000); // the limit is 20 s
  expect(currentOf(f.home)).toBe(before);
}, 40_000);

test("a release that runs but never answers goes back at the limit and says the seconds", async () => {
  const mute = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("mute", afterSwitch(`() => new Response("not yet", { status: 503 })`)), "runs but does not answer");
  const before = currentOf(f.home);
  const r = await promote(ctx, mute, { candidateMs: 8000, confirmMs: 3000, settleMs: 800 });
  expect(r).toMatchObject({ action: "auto-rollback", ok: false, from: mute, to: before });
  expect(r.reason).toContain("not confirmed within 3 s");
  expect(currentOf(f.home)).toBe(before);
}, 40_000);

test("a release that misses one check after its first answer is still promoted", async () => {
  const flaky = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("flaky", `let answered = 0; ` + afterSwitch(`(real: Response | Promise<Response>) => (answered++ === 1 ? new Response("blip", { status: 503 }) : real)`)), "one missed check");
  const r = await promote(ctx, flaky, { candidateMs: 8000, confirmMs: 8000, settleMs: 800 });
  expect(r).toMatchObject({ action: "promote", ok: true, to: flaky });
  expect(currentOf(f.home)).toBe(flaky);
}, 30_000);

test("restoring the oldest snapshot at the retention limit keeps that snapshot and brings its rows back", async () => {
  while (listSnapshots(f.home).length < KEEP_SNAPSHOTS) {
    await snapshotDb(f.home, `filler${listSnapshots(f.home).length}`);
    await Bun.sleep(5);
  }
  const oldest = listSnapshots(f.home).at(-1)!;
  await restoreDb(ctx, oldest); // the pre-restore snapshot is the newest: pruning must not take the one being restored
  expect(existsSync(join(f.home, "snapshots", oldest))).toBe(true);
  expect(listSnapshots(f.home).length).toBe(KEEP_SNAPSHOTS + 1);
  expect(rows()).toEqual(["before"]);
  expect((await until(() => health(ctx.port), "daemon up after the restore")).ok).toBe(true);
}, 30_000);

test("snapshots keep only the newest KEEP_SNAPSHOTS and the one being restored", async () => {
  expect(KEEP_SNAPSHOTS).toBe(3); // the decided value
  for (let i = 0; i < KEEP_SNAPSHOTS + 1; i++) {
    await snapshotDb(f.home, `n${i}`);
    await Bun.sleep(5);
  }
  const all = listSnapshots(f.home);
  expect(all.length).toBe(KEEP_SNAPSHOTS);
  expect(all[0]).toContain(`n${KEEP_SNAPSHOTS}`);
  expect(all.some((n) => n.includes("n0"))).toBe(false);
  const oldest = all.at(-1)!;
  await restoreDb(ctx, oldest);
  const after = listSnapshots(f.home);
  expect(after).toContain(oldest);
  expect(after.some((n) => n.includes("pre-restore"))).toBe(true);
  expect(after.length).toBe(KEEP_SNAPSHOTS + 1); // the newest KEEP_SNAPSHOTS plus the protected one
}, 30_000);

test("restoring with too little disk", async () => {
  await snapshotDb(f.home, "room");
  const snapshot = listSnapshots(f.home)[0]!;
  const live = new Database(join(f.home, "switchboard.db"), { readonly: true });
  const need = snapshotNeeds(live);
  live.close();
  const rowsBefore = rows();
  const snapshotsBefore = listSnapshots(f.home);
  const pid = ctx.sup.pid;
  expect(pid).not.toBeNull();
  // what the pre-restore snapshot would prune when short (the snapshots past the newest two, not the chosen one) counts as room
  const room = () => listSnapshots(f.home).slice(KEEP_SNAPSHOTS - 1).filter((n) => n !== snapshot).reduce((sum, n) => sum + statSync(join(f.home, "snapshots", n)).size, 0);
  // the free space as the disk reports it: what the snapshot prunes when short is gone from the disk once it has pruned
  const freeOf = () => need - room();
  await expect(restoreDb(ctx, snapshot, () => freeOf() - 1)).rejects.toThrow(/not enough disk to restore the database: needs \d+ MB, \d+ MB free/);
  expect(existsSync(join(f.home, "switchboard.db.restore"))).toBe(false);
  expect(rows()).toEqual(rowsBefore);
  expect(listSnapshots(f.home)).toEqual(snapshotsBefore);
  expect(ctx.sup.pid).toBe(pid); // the daemon was never stopped
  for (const label of ["a", "b", "c"]) await snapshotDb(f.home, label, snapshot);
  expect(room()).toBeGreaterThan(0);
  await expect(restoreDb(ctx, snapshot, () => freeOf() - 1)).rejects.toThrow(/not enough disk to restore/);
  expect(existsSync(join(f.home, "switchboard.db.restore"))).toBe(false);
  expect(ctx.sup.pid).toBe(pid);
  await restoreDb(ctx, snapshot, freeOf); // with the prunable ones counted it is exactly enough: it restores
  expect((await until(() => health(ctx.port), "daemon up after the restore")).ok).toBe(true);
}, 30_000);

test("the pre-restore snapshot is taken before the expansion", async () => {
  const before = rows();
  const snapshot = (await snapshotDb(f.home, "order"))!;
  const db = new Database(join(f.home, "switchboard.db"));
  db.exec("insert into notes values ('live-only')");
  db.close();
  const staged = join(f.home, "switchboard.db.restore");
  // every free-space check the restore makes: the two before the daemon stops and the snapshot's own, after it
  const seen: boolean[] = [];
  const roomy = () => {
    seen.push(existsSync(staged));
    return 2 ** 50;
  };
  await restoreDb(ctx, snapshot, roomy);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.includes(true)).toBe(false); // nothing was expanded yet when the snapshot of what was there was taken
  expect(rows()).toEqual(before); // the chosen snapshot is back, without the row added after it was taken
  const kept = listSnapshots(f.home).find((n) => n.includes("pre-restore"))!;
  const copy = join(f.home, "kept.db");
  writeFileSync(copy, Bun.gunzipSync(readFileSync(join(f.home, "snapshots", kept))));
  const keptDb = new Database(copy, { readonly: true });
  try {
    expect((keptDb.query("select name from notes order by name").all() as Array<{ name: string }>).map((r) => r.name)).toEqual([...before, "live-only"].sort());
  } finally {
    keptDb.close();
    rmSync(copy);
  }
  expect((await until(() => health(ctx.port), "daemon up after the restore")).ok).toBe(true);
}, 30_000);

const unzipped = (name: string) => Bun.gunzipSync(readFileSync(join(f.home, "snapshots", name)));

test("a snapshot is gzipped and smaller than the database; it opens once unpacked", async () => {
  const db = new Database(join(f.home, "switchboard.db"));
  db.exec("create table bulk (x); insert into bulk select hex(zeroblob(2000)) from (with recursive c(n) as (select 1 union all select n + 1 from c where n < 500) select n from c)");
  db.close();
  const name = (await snapshotDb(f.home, "gz"))!;
  expect(name).toEndWith(".db.gz");
  expect(statSync(join(f.home, "snapshots", name)).size).toBeLessThan(statSync(join(f.home, "switchboard.db")).size / 4);
  expect(readdirSync(join(f.home, "snapshots")).filter((n) => !n.endsWith(".db.gz"))).toEqual([]);
  const copy = Database.deserialize(unzipped(name));
  expect(copy.query("select count(*) n from bulk").get()).toEqual({ n: 500 });
  copy.close();
});

test("a .db already in the folder is compressed with the next snapshot: one a killed run left, one from before gzip", async () => {
  const dir = join(f.home, "snapshots");
  mkdirSync(dir, { recursive: true });
  const old = new Database(join(dir, "2026-01-01T00-00-00-000Z-old.db"));
  old.exec("create table marker (x)");
  old.close();
  await snapshotDb(f.home, "new");
  expect(readdirSync(dir).filter((n) => !n.endsWith(".db.gz"))).toEqual([]);
});

test("a failed compression stops the snapshot and leaves no half-written file", async () => {
  const dir = join(f.home, "snapshots");
  mkdirSync(dir, { recursive: true });
  const stuck = join(dir, "2026-01-01T00-00-00-000Z-stuck.db");
  writeFileSync(stuck, "x");
  chmodSync(stuck, 0o000);
  try {
    await expect(snapshotDb(f.home, "failed")).rejects.toThrow();
    expect(readdirSync(dir).filter((n) => n.endsWith(".part") || n.endsWith(".tmp") || n.endsWith("-failed.db"))).toEqual([]);
  } finally {
    rmSync(stuck, { force: true });
  }
});

test("what a killed run left is gone with the next snapshot", async () => {
  const dir = join(f.home, "snapshots");
  mkdirSync(dir, { recursive: true });
  for (const n of ["2026-01-01T00-00-00-000Z-a.db.tmp", "2026-01-01T00-00-00-000Z-b.db.gz.part", "2026-01-01T00-00-00-000Z-c.db.tmp-journal"]) writeFileSync(join(dir, n), "x");
  await snapshotDb(f.home, "after-kill");
  expect(readdirSync(dir).filter((n) => n.endsWith(".part") || n.endsWith(".tmp") || n.endsWith("-journal"))).toEqual([]);
});

test("a snapshot that does not fit first drops the snapshots beyond the kept ones, then stops before writing and says how much it needs", async () => {
  const dir = join(f.home, "snapshots");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const old = ["01", "02", "03", "04", "05"].map((d) => `2026-01-${d}T00-00-00-000Z-old.db.gz`);
  for (const n of old) writeFileSync(join(dir, n), "x");
  const gz = () => readdirSync(dir).filter((n) => n.endsWith(".db.gz"));
  // room only once every snapshot beyond the newest KEEP_SNAPSHOTS - 1 is gone (old[2] is the newest of them); the one being restored stays
  const name = (await snapshotDb(f.home, "fits-after-drop", old[0], () => (existsSync(join(dir, old[2]!)) ? 0 : Number.MAX_SAFE_INTEGER)))!;
  expect(gz().sort()).toEqual([old[0]!, old[3]!, old[4]!, name].sort());
  // no room even then: nothing new is written, and the error names both amounts
  const before = readdirSync(dir).sort();
  await expect(snapshotDb(f.home, "no-room", undefined, () => 0)).rejects.toThrow(/not enough disk for the database snapshot: needs \d+ MB, 0 MB free/);
  expect(readdirSync(dir).filter((n) => n.includes("no-room"))).toEqual([]);
  expect(readdirSync(dir).every((n) => before.includes(n))).toBe(true);
});

test("disk: short of room the snapshot reclaims once and measures again; room after it goes on, none after it stops with the amounts and leaves no partial file", async () => {
  const dir = join(f.home, "snapshots");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const partial = () => readdirSync(dir).filter((n) => n.endsWith(".tmp") || n.endsWith("-journal") || n.endsWith(".part") || (n.endsWith(".db") && !n.endsWith(".db.gz")));
  // (a) the reclaim makes room: the snapshot is taken after it
  let room = false, calls = 0;
  const name = await snapshotDb(f.home, "after-reclaim", undefined, () => (room ? Number.MAX_SAFE_INTEGER : 0), async () => { calls++; room = true; });
  expect(name).toEndWith(".db.gz");
  expect(calls).toBe(1);
  // (b) still short after it: refused with values, once, nothing partial
  calls = 0;
  const short = await snapshotDb(f.home, "no-room", undefined, () => 5, async () => { calls++; }).catch((e) => e);
  expect(short).toBeInstanceOf(DiskShortError);
  expect([short.needBytes > 5, short.freeBytes, short.message]).toEqual([true, 5, expect.stringMatching(/^not enough disk for the database snapshot: needs \d+ MB, 0 MB free$/)]);
  expect(calls).toBe(1);
  expect(partial()).toEqual([]);
  // (c) a reclaim that throws is the same as (b)
  const thrown = await snapshotDb(f.home, "no-room", undefined, () => 5, async () => { throw new Error("sweep broke"); }).catch((e) => e);
  expect(thrown).toBeInstanceOf(DiskShortError);
  expect(partial()).toEqual([]);
  // (d) a reclaim that never settles (docker does not answer) is waited for only so long, then the same as (b)
  const hung = await snapshotDb(f.home, "no-room", undefined, () => 5, () => new Promise(() => {}), 50).catch((e) => e);
  expect(hung).toBeInstanceOf(DiskShortError);
  expect(partial()).toEqual([]);
  // the promotion: refused with the same sentence, and the history row carries the amounts as values
  const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-disk", ""), "good but no room");
  const cur = currentOf(f.home);
  let asked = 0;
  const r = await promote({ ...ctx, freeBytes: () => 7, reclaim: async () => { asked++; } }, good, FAST);
  expect(r).toMatchObject({ action: "rejected", ok: false, to: good, from: cur });
  expect(r.reason).toMatch(/^could not take the database snapshot: not enough disk for the database snapshot: needs \d+ MB, 0 MB free$/);
  expect(r.disk).toEqual({ needBytes: short.needBytes, freeBytes: 7 });
  expect(asked).toBe(1);
  expect(readHistory(f.home).at(-1)).toEqual(r);
  expect(currentOf(f.home)).toBe(cur);
  expect(partial()).toEqual([]);
  // the promotion goes on when the reclaim makes room
  let made = false;
  const on = await promote({ ...ctx, freeBytes: () => (made ? Number.MAX_SAFE_INTEGER : 0), reclaim: async () => { made = true; } }, good, FAST);
  expect(made).toBe(true);
  expect(on).toMatchObject({ ok: true, to: good });
  expect(on.disk).toBeUndefined();
}, 60_000);

test("disk: a build short of room is reclaimed once and built again; a build still short is refused with the amounts; another build failure is not retried", async () => {
  // the build reads its mode from a file outside the repository (the shell's own read: the bin without `cat` runs builds too): `enospc` fails with the disk-full words until the reclaim
  // sets it to `ok`; `boom` is another failure
  const mode = join(f.root, "build-mode");
  const pkg = { name: "web", private: true, scripts: { build: `m=$(<'${mode}'); if [ "$m" = ok ]; then mkdir -p dist && echo built > dist/index.html; elif [ "$m" = enospc ]; then echo "write: No space $(echo left on device)" >&2; exit 1; else echo boom >&2; exit 1; fi` } };
  writeFileSync(join(f.repo, "apps", "web", "package.json"), JSON.stringify(pkg));
  // (a) the first build is short of room, the reclaim makes room: the build runs again and the promotion goes on
  writeFileSync(mode, "enospc");
  const once = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("disk-build-once", ""), "build short of room once");
  let reclaims = 0;
  const reclaim = async () => {
    reclaims++;
    writeFileSync(mode, "ok");
  };
  const went = await promote({ ...ctx, reclaim }, once, FAST);
  expect(reclaims).toBe(1);
  expect(went).toMatchObject({ action: "promote", ok: true, to: once });
  expect(went.disk).toBeUndefined();
  // (b) still short after the reclaim: refused with the reason and the amounts, the reclaim asked once
  writeFileSync(mode, "enospc");
  const stuck = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("disk-build-stuck", ""), "build still short");
  const need = diskReserve(f.home);
  const cur = currentOf(f.home);
  reclaims = 0;
  const refused = await promote({ ...ctx, freeBytes: () => 7, reclaim: async () => { reclaims++; } }, stuck, FAST);
  expect(reclaims).toBe(1);
  expect(refused).toMatchObject({ action: "rejected", ok: false, to: stuck, from: cur });
  expect(refused.reason).toStartWith("could not build the release: ");
  expect(refused.reason).toContain("No space left on device");
  expect(refused.disk).toEqual({ needBytes: need ?? 0, freeBytes: 7 });
  expect(readHistory(f.home).at(-1)).toEqual(refused);
  expect(currentOf(f.home)).toBe(cur);
  // (b2) the build did not fit in what is free after it (its half-built tree removed), even when that is more than the
  // snapshot's reserve: the need is above the free space, so the refusal never reads as "room is back" by its own amounts
  const roomy = (need ?? 0) + 1_000_000;
  const refusedRoomy = await promote({ ...ctx, freeBytes: () => roomy, reclaim: async () => {} }, stuck, FAST);
  expect(refusedRoomy.disk).toEqual({ needBytes: roomy + 1, freeBytes: roomy });
  // (c) a build failure that is not a full disk: no reclaim, no retry, no amounts
  writeFileSync(mode, "boom");
  const other = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("disk-build-other", ""), "build fails otherwise");
  reclaims = 0;
  const failed = await promote({ ...ctx, reclaim }, other, FAST);
  expect(reclaims).toBe(0);
  expect(failed).toMatchObject({ action: "rejected", ok: false, to: other });
  expect(failed.reason).toStartWith("could not build the release: ");
  expect(failed.disk).toBeUndefined();
  writeFileSync(mode, "ok"); // the builds of the tests after this one run as before
}, 120_000);

test("a snapshot that does not unpack leaves the database alone and the daemon running", async () => {
  const name = (await snapshotDb(f.home, "broken"))!;
  const file = join(f.home, "snapshots", name);
  writeFileSync(file, readFileSync(file).subarray(0, 40));
  const before = rows();
  const snapshotsBefore = listSnapshots(f.home);
  await expect(restoreDb(ctx, name)).rejects.toThrow();
  expect(existsSync(join(f.home, "switchboard.db.restore"))).toBe(false);
  expect(existsSync(join(f.home, "switchboard.db.restore.part"))).toBe(false);
  expect(rows()).toEqual(before);
  // the pre-restore snapshot taken before the unpack is gone again (older ones it pruned on the way are not brought back)
  expect(listSnapshots(f.home).filter((n) => !snapshotsBefore.includes(n))).toEqual([]);
  expect((await until(() => health(ctx.port), "daemon up after the failed restore")).ok).toBe(true);
}, 30_000);

test("SWITCHBOARD_DB moves the database sb-rescue snapshots, like it does for the daemon", async () => {
  const elsewhere = join(f.root, "elsewhere.db");
  const db = new Database(elsewhere);
  db.exec("create table marker (x)");
  db.close();
  process.env.SWITCHBOARD_DB = elsewhere;
  try {
    const name = (await snapshotDb(f.home, "elsewhere"))!;
    const copy = Database.deserialize(unzipped(name));
    expect((copy.query("select name from sqlite_master where name = 'marker'").all() as unknown[]).length).toBe(1);
    copy.close();
  } finally {
    delete process.env.SWITCHBOARD_DB;
  }
});

test("a promotion removes releases beyond KEEP_RELEASES; a rejected one removes nothing; the candidate boots on the unpacked database, without sb-rescue's starter token", async () => {
  const fakes = Array.from({ length: 8 }, (_, i) => (i + 1).toString(16).repeat(40));
  for (const sha of fakes) {
    mkdirSync(join(f.home, "releases", sha), { recursive: true });
    appendHistory(f.home, { action: "promote", from: null, to: sha, ok: true, reason: "old" });
  }
  const bad = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("bad2", `throw new Error("boom again");`), "throws again");
  expect((await promote(ctx, bad, FAST)).action).toBe("rejected");
  for (const sha of fakes) expect(existsSync(join(f.home, "releases", sha))).toBe(true);
  const cur = currentOf(f.home)!;
  const opens = `const { Database } = require("bun:sqlite"); new Database(process.env.SWITCHBOARD_DB ?? process.env.SWITCHBOARD_HOME + "/switchboard.db").query("select name from notes").all();`;
  const refuses = `if (process.env.SWITCHBOARD_STARTER_TOKEN) throw new Error("the candidate got the starter token");`;
  const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-keep", opens + refuses), "good again");
  // sb-rescue's own secret for 作り直す: the daemon never gets it (supervisor.ts), and neither does a candidate
  process.env.SWITCHBOARD_STARTER_TOKEN = "tok";
  let r: Awaited<ReturnType<typeof promote>>;
  try {
    r = await promote(ctx, good, FAST);
  } finally {
    delete process.env.SWITCHBOARD_STARTER_TOKEN;
  }
  expect(((await health(ctx.port)) as { starterToken?: string | null } | null)?.starterToken ?? null).toBeNull();
  expect(r).toMatchObject({ action: "promote", ok: true, to: good });
  expect(r.reason).toMatch(/removed \d+ old releases/);
  expect(fakes.slice(0, 3).some((sha) => existsSync(join(f.home, "releases", sha)))).toBe(false);
  expect(fakes.slice(3).every((sha) => existsSync(join(f.home, "releases", sha)))).toBe(true);
  expect([currentOf(f.home), previousOf(f.home)]).toEqual([good, cur]);
}, 60_000);

test("checkDaemon says why the daemon is unhealthy, in the same words", async () => {
  const asked: string[] = [];
  const fake = (health: () => Response, upgrade = true) =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => {
        const url = new URL(req.url);
        const path = url.pathname;
        asked.push(path === "/ws" ? `${path}${url.search}` : path);
        if (path === "/api/health") return health();
        if (path === "/ws" && upgrade) return srv.upgrade(req) ? undefined : new Response("upgrade failed", { status: 400 });
        return new Response("no", { status: 404 });
      },
      websocket: { message() {} },
    });
  const down = await freePort();
  expect(await checkDaemon(down, f.home)).toStartWith(`no answer on port ${down} (`);
  const servers = [fake(() => new Response("boom", { status: 500 })), fake(() => Response.json({ ok: false })), fake(() => Response.json({ ok: true }), false), fake(() => Response.json({ ok: true }))];
  try {
    const [err, notOk, noWs, fine] = servers.map((s) => s.port as number);
    expect(await checkDaemon(err!, f.home)).toBe("/api/health answered 500");
    expect(await checkDaemon(notOk!, f.home)).toBe("/api/health answered 200");
    expect(["WebSocket /ws refused", "WebSocket /ws did not open"]).toContain((await checkDaemon(noWs!, f.home))!);
    expect(await checkDaemon(fine!, f.home)).toBeNull();
    expect(asked).toContain("/ws?probe=1"); // a probe: the daemon does not count it as someone using the app
    expect(asked).not.toContain("/api/tasks"); // the features are checkFeatures, asked once, not every 200 ms
  } finally {
    for (const s of servers) await s.stop(true);
  }
});

test("a release whose task list fails is rejected on the candidate; one that breaks it after the switch goes back by itself; an empty list passes", async () => {
  const cur = currentOf(f.home);
  const noList = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("no-list", `tasks = "500";`), "task list 500");
  const rejected = await promote(ctx, noList, FAST);
  expect(rejected).toMatchObject({ action: "rejected", ok: false, to: noList });
  expect(rejected.reason).toContain("/api/tasks answered 500");
  expect(currentOf(f.home)).toBe(cur);

  const late = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("late-list", `if (!process.env.SWITCHBOARD_CANDIDATE) tasks = "500";`), "task list 500 after the switch");
  const back = await promote(ctx, late, FAST);
  expect(back).toMatchObject({ action: "auto-rollback", ok: false, from: late, to: cur });
  expect(back.reason).toContain("/api/tasks answered 500");
  expect(currentOf(f.home)).toBe(cur);
  expect((await until(() => health(ctx.port), "back after the task list failed")).ok).toBe(true);

  const empty = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("empty-list", `tasks = "empty";`), "no task yet");
  expect(await promote(ctx, empty, FAST)).toMatchObject({ action: "promote", ok: true, to: empty });

  // the first task does not read back (as the API answers it: `{ task, … }`): rejected with the path
  const now = currentOf(f.home);
  for (const [name, why] of [["html", "/api/tasks answered something that is not a list"], ["detail500", "/api/tasks/t1 answered 500"], ["other", "/api/tasks/t1 answered another task"]] as const) {
    const bad = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource(`detail-${name}`, `tasks = "${name}";`), `task detail ${name}`);
    const r = await promote(ctx, bad, FAST);
    expect(r).toMatchObject({ action: "rejected", ok: false, to: bad });
    expect(r.reason).toContain(why);
    expect(currentOf(f.home)).toBe(now);
  }
}, 90_000);

test("a promotion whose database snapshot fails is rejected with the reason in the history and current stays", async () => {
  const dir = join(f.home, "snapshots");
  const aside = `${dir}.aside`;
  renameSync(dir, aside);
  writeFileSync(dir, "not a folder"); // the snapshot cannot make its folder
  try {
    const cur = currentOf(f.home);
    const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-snap", ""), "good but no snapshot");
    const r = await promote(ctx, good, FAST);
    expect(r).toMatchObject({ action: "rejected", ok: false, to: good, from: cur });
    expect(r.reason).toStartWith("could not take the database snapshot: ");
    expect(readHistory(f.home).at(-1)).toEqual(r);
    expect(currentOf(f.home)).toBe(cur);
  } finally {
    rmSync(dir, { force: true });
    renameSync(aside, dir);
  }
}, 30_000);

test("a promotion whose candidate cannot be set up is rejected with the reason in the history and current stays", async () => {
  const taken = join(f.home, `candidate-${process.pid}`);
  mkdirSync(join(taken, "locked"), { recursive: true });
  chmodSync(join(taken, "locked"), 0); // a leftover the candidate cannot clear, so it cannot make its home
  try {
    const cur = currentOf(f.home);
    const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-cand", ""), "good but no candidate home");
    const r = await promote(ctx, good, FAST);
    expect(r).toMatchObject({ action: "rejected", ok: false, to: good, from: cur });
    expect(r.reason).toStartWith("could not start the candidate: ");
    expect(readHistory(f.home).at(-1)).toEqual(r);
    expect(currentOf(f.home)).toBe(cur);
  } finally {
    chmodSync(join(taken, "locked"), 0o700);
    rmSync(taken, { recursive: true, force: true });
  }
}, 30_000);

test("candidate: with room its home is under the sb-rescue home and is gone afterwards; one whose process is gone is swept at the start", async () => {
  const sha = currentOf(f.home)!;
  await snapshotIntoCandidate("candidate-ok");
  const orphan = join(f.home, "candidate-99999999");
  mkdirSync(orphan);
  writeFileSync(join(orphan, "switchboard.db"), "left by a killed run");
  const mine = join(f.home, `candidate-${process.pid}`);
  let during = false;
  const watch = setInterval(() => (during ||= existsSync(mine)), 20);
  try {
    expect(await tryCandidate(ctx, sha, 8000)).toBeNull();
  } finally {
    clearInterval(watch);
  }
  expect(during).toBe(true);
  expect(existsSync(mine)).toBe(false);
  expect(existsSync(orphan)).toBe(false);
}, 30_000);

/** What promoteHeld does before the candidate: its home made, and the snapshot's copy of the database moved into it. */
const snapshotIntoCandidate = (label: string) => snapshotDb(f.home, label, undefined, undefined, undefined, undefined, join(prepareCandidateHome(f.home), "switchboard.db"));

test("a promotion writes one whole copy of the database: the candidate boots on the snapshot's copy, and a row it adds is in neither the live database nor the snapshot", async () => {
  // bulk, so a whole copy is big enough to tell from the gzip; the rows of this test are kept out of the other tests
  const live = new Database(join(f.home, "switchboard.db"));
  live.exec("create table copied (x); insert into copied select hex(zeroblob(2000)) from (with recursive c(n) as (select 1 union all select n + 1 from c where n < 500) select n from c)");
  live.close();
  // what a whole copy of the database is written by: VACUUM INTO, or the gunzip of a snapshot into the candidate's home
  const vacuums = spyOn(Database.prototype, "exec");
  const gunzips = spyOn(zlib, "createGunzip");
  const candidateRow = `if (process.env.SWITCHBOARD_CANDIDATE) { const { Database } = require("bun:sqlite"); const db = new Database(process.env.SWITCHBOARD_HOME + "/switchboard.db"); db.exec("insert into notes values ('candidate-only')"); db.close(); }`;
  const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-copy", candidateRow), "one copy");
  let r: Awaited<ReturnType<typeof promote>>;
  let copies: number;
  try {
    r = await promote(ctx, good, FAST);
  } finally {
    copies = vacuums.mock.calls.filter(([sql]) => String(sql).startsWith("VACUUM INTO")).length + gunzips.mock.calls.length; // before the mocks are restored: that clears them
    vacuums.mockRestore();
    gunzips.mockRestore();
  }
  expect(r).toMatchObject({ action: "promote", ok: true, to: good });
  expect(copies).toBe(1);
  expect(rows()).not.toContain("candidate-only");
  const snapshot = listSnapshots(f.home).find((s) => s.includes(`before-${good.slice(0, 7)}`))!;
  const copy = Database.deserialize(unzipped(snapshot));
  expect((copy.query("select name from notes order by name").all() as Array<{ name: string }>).map((x) => x.name)).not.toContain("candidate-only");
  copy.close();
}, 60_000);

test("a snapshot that needs exactly the room the disk has is taken; one byte less refuses the promotion with the snapshot's reason", async () => {
  const live = new Database(join(f.home, "switchboard.db"), { readonly: true });
  const need = snapshotNeeds(live);
  live.close();
  const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-exact", ""), "exact room");
  const cur = currentOf(f.home);
  const short = await promote({ ...ctx, freeBytes: () => need - 1 }, good, FAST);
  expect(short).toMatchObject({ action: "rejected", ok: false, to: good, from: cur });
  expect(short.reason).toMatch(/^could not take the database snapshot: not enough disk/);
  expect(currentOf(f.home)).toBe(cur);
  const exact = await promote({ ...ctx, freeBytes: () => need }, good, FAST);
  expect(exact).toMatchObject({ action: "promote", ok: true, to: good });
}, 60_000);

test("a candidate that is rejected takes its own snapshot away: the list is what it was, with KEEP_SNAPSHOTS kept", async () => {
  pruneSnapshots(f.home);
  while (listSnapshots(f.home).length < KEEP_SNAPSHOTS) {
    await snapshotDb(f.home, `keep${listSnapshots(f.home).length}`);
    await Bun.sleep(5);
  }
  const before = listSnapshots(f.home);
  expect(before.length).toBe(KEEP_SNAPSHOTS);
  const refused = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-refused", `throw new Error("refused at boot");`), "refused at boot");
  const r = await promote(ctx, refused, FAST);
  expect(r).toMatchObject({ action: "rejected", ok: false, to: refused });
  expect(r.reason).toContain("refused at boot");
  expect(listSnapshots(f.home)).toEqual(before);
}, 60_000);

test("short of room, a promotion deletes no older snapshot to make it: it is refused and the list is what it was", async () => {
  pruneSnapshots(f.home);
  while (listSnapshots(f.home).length < KEEP_SNAPSHOTS) {
    await snapshotDb(f.home, `keep${listSnapshots(f.home).length}`);
    await Bun.sleep(5);
  }
  const before = listSnapshots(f.home);
  // the disk would be enough once the oldest is gone
  const freeBytes = () => (listSnapshots(f.home).length >= KEEP_SNAPSHOTS ? 0 : Number.MAX_SAFE_INTEGER);
  const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-short", ""), "short of room");
  const r = await promote({ ...ctx, freeBytes }, good, FAST);
  expect(r).toMatchObject({ action: "rejected", ok: false, to: good });
  expect(r.reason).toMatch(/^could not take the database snapshot: not enough disk/);
  expect(listSnapshots(f.home)).toEqual(before);
}, 60_000);

test("a leftover candidate home that cannot be removed rejects the promotion without leaving the moved copy of the database on disk", async () => {
  const stuck = join(f.home, "candidate-99999998"); // a gone process's leftover: the promotion's start logs it, the candidate's start throws
  mkdirSync(join(stuck, "locked", "inner"), { recursive: true });
  chmodSync(join(stuck, "locked"), 0);
  const mine = join(f.home, `candidate-${process.pid}`);
  try {
    const good = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-stuck", ""), "stuck leftover");
    const had = listSnapshots(f.home);
    const r = await promote(ctx, good, FAST);
    expect(r).toMatchObject({ action: "rejected", ok: false });
    expect(r.reason).toStartWith("could not start the candidate: ");
    expect(existsSync(join(mine, "switchboard.db"))).toBe(false);
    expect(listSnapshots(f.home)).toEqual(had);
  } finally {
    chmodSync(join(stuck, "locked"), 0o700);
    rmSync(stuck, { recursive: true, force: true });
    rmSync(mine, { recursive: true, force: true });
  }
}, 60_000);

test("from a source repository (no git): promote by tag builds from the tarball, the page lists tags, rollback goes back; a wrong tarball is rejected without a build", async () => {
  const short = (sha: string) => sha.slice(0, 7);
  const tarOf = async (tag: string, top: string, daemon: string) => {
    const sha = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource(daemon), tag);
    const head = (await run(["git", "rev-parse", "HEAD"], f.repo)) as string;
    const out = join(f.root, `${tag}-${top}.tgz`);
    await run(["git", "archive", "--format=tar.gz", `--prefix=${top === "ok" ? `o-n-${short(head)}` : top}/`, "-o", out, head], f.repo);
    return { sha: head, out, parent: sha };
  };
  const t2 = await tarOf("v0.2.0", "ok", "s2");
  const t3 = await tarOf("v0.3.0", "ok", "s3");
  const t3other = await tarOf("v0.3.1", "o-n-fffffff", "s31"); // the top directory names another commit
  const shaOf: Record<string, string> = { "v0.2.0": t2.sha, "v0.3.0": t3.sha, "v0.3.1": t3other.sha };
  const files: Record<string, string> = { "v0.2.0": t2.out, "v0.3.0": t3.out, "v0.3.1": t3other.out };
  let cut = false;
  let down = false;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const parts = new URL(req.url).pathname.split("/");
      const tag = parts.at(-1) ?? "";
      if (down) return new Response("unavailable", { status: 503 });
      if (parts[4] === "commits") return shaOf[tag] ? Response.json({ sha: shaOf[tag] }) : new Response("no", { status: 404 });
      const body = readFileSync(files[tag]!);
      return new Response(cut ? body.subarray(0, 30) : body, { headers: { "content-length": String(body.length) } });
    },
  });
  const home = join(f.root, "home-src");
  mkdirSync(home, { recursive: true });
  const bin = join(f.root, "bin-no-git"); // tar, gzip and mkdir (the fixture build), nothing else: a git that is called is not found
  mkdirSync(bin, { recursive: true });
  for (const tool of ["tar", "gzip", "mkdir"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  const oldPath = process.env.PATH;
  const port = await freePort();
  const sup = new Supervisor({ home, repo: join(home, "releases", "current"), source: "o/n", port, backoffMs: 50 });
  const sctx: Ctx = { home, repo: join(home, "releases", "current"), source: "o/n", port, sup };
  process.env.SWITCHBOARD_GITHUB_API = `http://localhost:${api.port}`;
  process.env.PATH = bin;
  try {
    expect(await promote(sctx, "v0.2.0", FAST)).toMatchObject({ action: "promote", ok: true, from: null, to: t2.sha });
    expect(await promote(sctx, "v0.3.0", FAST)).toMatchObject({ action: "promote", ok: true, from: t2.sha, to: t3.sha });
    expect([currentOf(home), previousOf(home)]).toEqual([t3.sha, t2.sha]);
    const h = await until(() => health(port), "s3 up");
    // the meta workspace is the link, not the release under it: a promotion that removes old releases leaves it in place
    expect([h.version, h.repoRoot]).toEqual(["s3", join(home, "releases", "current")]);
    expect(JSON.parse(readFileSync(join(home, "releases", t3.sha, ".release.json"), "utf8"))).toEqual({ tag: "v0.3.0", sha: t3.sha });

    const rescue = startRescue(sctx, { port: 0 });
    const base = `http://127.0.0.1:${rescue.server.port}`;
    try {
      const st = (await fetch(`${base}/api/status`).then((r) => r.json())) as { releases: Array<{ sha: string; subject: string; tag: string | null }> };
      expect(st.releases.map((r) => [r.tag, r.subject]).sort()).toEqual([["v0.2.0", "v0.2.0"], ["v0.3.0", "v0.3.0"]]);
      expect((await fetch(`${base}/api/rollback`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(202);
      await until(() => currentOf(home) === t2.sha && health(port).then((x) => x?.version === "s2"), "back to s2");
    } finally {
      await rescue.stop();
    }

    // rejected without building: nothing new under releases/, and the reason is in the history
    const before = readdirSync(join(home, "releases")).sort();
    const bad = async (tag: string) => {
      const r = await promote(sctx, tag, FAST);
      expect(r).toMatchObject({ action: "rejected", ok: false });
      expect(readdirSync(join(home, "releases")).sort()).toEqual(before);
      return r.reason;
    };
    expect(await bad("v0.3.1")).toContain("is not the tree of");
    // the caller checked another commit than the tag now points at: nothing is built
    const moved = await promote(sctx, "v0.3.0", FAST, "f".repeat(40));
    expect(moved).toMatchObject({ action: "rejected", ok: false });
    expect(moved.reason).toContain("checked version");
    expect(moved.to).toBe("f".repeat(40)); // the commit the daemon asked for: it finds the failure by commit
    // GitHub not reached (a limit, a server error): the version is held like any failure, named by the checked commit
    down = true;
    const unreached = await promote(sctx, "v0.3.0", FAST, "f".repeat(40));
    down = false;
    expect([unreached.action, unreached.to]).toEqual(["rejected", "f".repeat(40)]); // held like any failure: the daemon reports it
    // a download cut short is held the same way (a stub fetch: Bun.serve sets content-length itself)
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) =>
      String(url).includes("/tarball/") ? new Response("short", { headers: { "content-length": "999" } }) : realFetch(url, init)) as typeof fetch;
    let cutShort: Awaited<ReturnType<typeof promote>>;
    try {
      cutShort = await promote(sctx, "v0.3.1", FAST, t3other.sha);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect([cutShort.action, cutShort.to]).toEqual(["rejected", t3other.sha]);
    expect(cutShort.reason).toContain("cut short");
    expect(readdirSync(join(home, "releases")).sort()).toEqual(before);
    expect(readdirSync(join(home, "releases")).sort()).toEqual(before);
    expect(await bad("v0.3.0-rc")).toContain("version tag");
    cut = true;
    expect(await bad("v0.3.1")).toMatch(/cut short|unexpected end of file/);
  } finally {
    process.env.PATH = oldPath;
    delete process.env.SWITCHBOARD_GITHUB_API;
    await sup.stop();
    api.stop(true);
  }
}, 120_000);

test("a promotion that restarts the daemon starts the new version with its own snapshot's name; the candidate gets none", async () => {
  const log = join(f.root, "promotion-starts.log");
  // each start records its kind and SWITCHBOARD_PROMOTION_SNAPSHOT (or "-") to a file outside the homes, which the candidate's home does not hold
  const record = `require("node:fs").appendFileSync(${JSON.stringify(log)}, [process.env.SWITCHBOARD_CANDIDATE ? "candidate" : "daemon", process.env.SWITCHBOARD_PROMOTION_SNAPSHOT ?? "-"].join(" ") + String.fromCharCode(10));`;
  const v = await commitFile(f.repo, "packages/core/src/main.ts", daemonSource("v-start", record), "records its start");
  const r = await promote(ctx, v, FAST);
  expect(r).toMatchObject({ action: "promote", ok: true, to: v });
  const snapshot = listSnapshots(f.home).find((s) => s.includes(`before-${v.slice(0, 7)}`))!;
  expect(snapshot).toBeDefined();
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  expect(lines.filter((l) => l.startsWith("candidate "))).toEqual(["candidate -"]); // a candidate is started by promote, not by the supervisor
  expect(lines.filter((l) => l.startsWith("daemon "))).toEqual([`daemon ${snapshot}`]); // the one start after the switch
}, 30_000);

// A release whose difference from the running daemon's is only the Web UI is read again by the daemon (SIGHUP), not restarted.
// These tests share one repository and one running daemon, one after the other: what the daemon started from moves only with a restart.
let w: Awaited<ReturnType<typeof makeRepo>> & { ctx: Ctx; web: (page: string, extra?: Record<string, string>) => Promise<string> };
const webTimes = { ...FAST, webMs: 2500 };
const rootPage = async (port: number) => (await fetch(`http://127.0.0.1:${port}/`)).text();
async function webFixture() {
  if (w) return w;
  const g = await makeRepo();
  switchTo(g.home, await buildRelease(g.repo, "HEAD", g.home));
  const port = await freePort();
  const wctx: Ctx = { home: g.home, repo: g.repo, source: null, port, sup: new Supervisor({ home: g.home, repo: g.repo, port, backoffMs: 50 }) };
  wctx.sup.start();
  await until(() => health(port), "web fixture up");
  // The Web UI of a release is what its build writes from `page.txt` (the daemon serves apps/web/dist/index.html).
  const web = async (page: string, extra: Record<string, string> = {}) => {
    for (const [name, content] of Object.entries(extra)) writeFileSync(join(g.repo, name), content);
    const pkg = { name: "web", private: true, scripts: { build: "mkdir -p dist && cp page.txt dist/index.html" } };
    writeFileSync(join(g.repo, "apps", "web", "package.json"), JSON.stringify(pkg));
    return commitFile(g.repo, "apps/web/page.txt", page, `web ${page}`);
  };
  return (w = { ...g, ctx: wctx, web });
}
afterAll(async () => {
  if (!w) return;
  await w.ctx.sup.stop();
  rmSync(w.root, { recursive: true, force: true });
});

/** A git repository with one commit; `commit(paths)` makes a commit on top of that first one that adds or changes `paths`. */
async function diffRepo() {
  const root = mkdtempSync(join(tmpdir(), "sb-rescue-reads-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  await run(["git", "init", "-q", "-b", "main"], repo);
  const base = await commitFile(repo, "README.txt", "base", "base");
  let n = 0;
  const commit = async (paths: string[]) => {
    await run(["git", "checkout", "-q", "--detach", base], repo);
    for (const p of paths) {
      mkdirSync(join(repo, p, ".."), { recursive: true });
      writeFileSync(join(repo, p), `changed ${++n}`);
    }
    await run(["git", "add", "-A"], repo);
    await run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", paths.join(" ")], repo);
    return run(["git", "rev-parse", "HEAD"], repo);
  };
  return { root, repo, base, commit };
}

/** Only the yes or no of `restartNeeded`; the files it names have their own checks. */
const needsRestart = async (...a: Parameters<typeof restartNeeded>) => (await restartNeeded(...a)).restart;

test("restartNeeded with the real list of what the daemon reads: tests, CI settings and documents it does not read need no restart; a skill, an imported script and scratch-apps.md do", async () => {
  // this repository's root stands for the running release: the list is what its own command says
  const reads = await daemonReadsOf(join(import.meta.dir, "..", ".."), 10_000);
  expect(reads).not.toBeNull();
  const g = await diffRepo();
  try {
    const unread = ["packages/core/src/x.test.ts", ".github/workflows/ci.yml", "docs/design/local-ci.md"];
    expect(await needsRestart(g.repo, g.base, await g.commit(unread), reads)).toBe(false);
    // the files named are the ones that need it: not the unread ones, nor the Web UI
    expect(await restartNeeded(g.repo, g.base, await g.commit([...unread, "apps/web/src/a.ts", "scripts/parallel-guard.ts"]), reads)).toEqual({ restart: true, files: ["scripts/parallel-guard.ts"] });
    expect(await restartNeeded(g.repo, null, g.base, reads)).toEqual({ restart: true, files: [] });
    expect(await needsRestart(g.repo, g.base, await g.commit([...unread, "apps/web/src/a.ts"]), reads)).toBe(false);
    for (const read of ["ops-kit/skills/pbi-to-tasks/SKILL.md", "scripts/parallel-guard.ts", "docs/design/scratch-apps.md", "packages/core/src/main.ts"]) {
      expect([read, await needsRestart(g.repo, g.base, await g.commit([...unread, read]), reads)]).toEqual([read, true]);
    }
    // a read file moved away shows up under its old path as well
    await run(["git", "checkout", "-q", "--detach", g.base], g.repo);
    await commitFile(g.repo, "scripts/parallel-guard.ts", "export const guard = 1;\n".repeat(20), "add");
    const added = await run(["git", "rev-parse", "HEAD"], g.repo);
    await run(["git", "mv", "scripts/parallel-guard.ts", "scripts/x.test.ts"], g.repo);
    await run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "move"], g.repo);
    expect(await needsRestart(g.repo, added, await run(["git", "rev-parse", "HEAD"], g.repo), reads)).toBe(true);
    // a read file whose name git would quote (not ASCII) is still matched by its real path
    expect(await needsRestart(g.repo, g.base, await g.commit([...unread, "ops-kit/skills/スキル/SKILL.md"]), reads)).toBe(true);
    // with a list as well, nothing to compare with is a restart
    const tests = await g.commit(unread);
    expect(await needsRestart(g.repo, tests, tests, reads)).toBe(true); // nothing differs
    expect(await needsRestart(g.repo, null, tests, reads)).toBe(true); // the daemon is not known to have started from anything
    expect(await needsRestart(g.repo, "0".repeat(40), tests, reads)).toBe(true); // git cannot compare
    expect(await needsRestart(join(g.root, "not-a-repo"), g.base, tests, reads)).toBe(true);
  } finally {
    rmSync(g.root, { recursive: true, force: true });
  }
});

test("restartNeeded: no list (an older release without the command, a failure, a timeout, an incomplete answer) keeps the two reloadable places only", async () => {
  const g = await diffRepo();
  const release = (name: string, cli?: string) => {
    const dir = join(g.root, name);
    mkdirSync(join(dir, "packages", "core", "src"), { recursive: true });
    if (cli !== undefined) writeFileSync(join(dir, "packages", "core", "src", "daemon-reads.ts"), cli);
    return dir;
  };
  try {
    const cases = {
      "older release": release("older"),
      failure: release("fails", "process.exit(3);"),
      timeout: release("slow", "await Bun.sleep(60_000);"),
      incomplete: release("incomplete", `console.log(JSON.stringify({ complete: false, files: [], dirs: [], unknown: ["x.ts"] }));`),
    };
    // the release's command does not get sb-rescue's starter token, like the daemon and the candidate
    const before = process.env.SWITCHBOARD_STARTER_TOKEN;
    process.env.SWITCHBOARD_STARTER_TOKEN = "tok";
    try {
      const env = release("env", `console.log(JSON.stringify({ complete: true, files: [process.env.SWITCHBOARD_STARTER_TOKEN ? "token-present" : "token-absent"], dirs: [], unknown: [] }));`);
      expect(await daemonReadsOf(env, 10_000)).toEqual({ files: new Set(["token-absent"]), dirs: [] });
    } finally {
      if (before === undefined) delete process.env.SWITCHBOARD_STARTER_TOKEN;
      else process.env.SWITCHBOARD_STARTER_TOKEN = before;
    }
    // the same command answering completely is taken, so the four below are refused for what they are
    expect(await daemonReadsOf(release("whole", `console.log(JSON.stringify({ complete: true, files: ["a.ts"], dirs: ["b/"], unknown: [] }));`), 10_000)).toEqual({ files: new Set(["a.ts"]), dirs: ["b/"] });
    const tests = await g.commit(["packages/core/src/x.test.ts"]);
    const web = await g.commit(["apps/web/src/a.ts", "packages/core/config/routing.yaml"]);
    for (const [why, dir] of Object.entries(cases)) {
      const started = Date.now();
      const reads = await daemonReadsOf(dir, 1000);
      expect([why, reads, Date.now() - started < 5000]).toEqual([why, null, true]);
      expect([why, await needsRestart(g.repo, g.base, tests, reads)]).toEqual([why, true]);
      expect([why, await needsRestart(g.repo, g.base, web, reads)]).toEqual([why, false]);
    }
  } finally {
    rmSync(g.root, { recursive: true, force: true });
  }
});

test("a Web UI only release is read again by the running daemon: same process, new page, history says so; a later release with core changes restarts it", async () => {
  const g = await webFixture();
  const pid = (await health(g.ctx.port))!.pid;
  writeFileSync(join(g.home, "busy"), ""); // a task is running: a restart would stop it
  const w1 = await g.web("UI one");
  const r = await promote(g.ctx, w1, webTimes);
  expect(r).toMatchObject({ action: "promote-web", ok: true, from: g.v1, to: w1 });
  expect(g.ctx.sup.running).toBe(g.v1); // the daemon was not started again
  expect(g.ctx.sup.nextStartSnapshot).toBeNull(); // nothing was restarted, so no start is named a promotion's snapshot
  const h = (await health(g.ctx.port))!;
  expect([h.pid, h.webRelease, currentOf(g.home), previousOf(g.home)]).toEqual([pid, w1, w1, g.v1]);
  expect(await rootPage(g.ctx.port)).toBe("UI one");
  expect(readHistory(g.home).at(-1)).toEqual(r);

  // compared with what the daemon started from (v1), not with the Web UI release before: this one differs in core code
  const core = await commitFile(g.repo, "packages/core/src/main.ts", daemonSource("v2"), "core");
  expect(await promote(g.ctx, core, webTimes)).toMatchObject({ action: "promote", ok: true, to: core });
  const after = (await until(() => health(g.ctx.port), "restarted"))!;
  expect([after.pid === pid, after.version, g.ctx.sup.running]).toEqual([false, "v2", core]);

  // and the next Web UI release is compared with the core release that runs now: no restart, and what it started from stays on disk
  const w2 = await g.web("UI two");
  const second = await promote(g.ctx, w2, webTimes);
  expect(second).toMatchObject({ action: "promote-web", ok: true, from: core, to: w2 });
  expect([(await health(g.ctx.port))!.pid, g.ctx.sup.running]).toEqual([after.pid, core]);
  rmSync(join(g.home, "busy"));
});

test("a file outside apps/web/ in the difference means a restart, also when the Web UI changed too", async () => {
  const g = await webFixture();
  const pid = (await health(g.ctx.port))!.pid;
  const mixed = await g.web("UI mixed", { "notes.txt": "outside the web ui" });
  expect(await promote(g.ctx, mixed, webTimes)).toMatchObject({ action: "promote", ok: true, to: mixed });
  const h = (await until(() => health(g.ctx.port), "restarted"))!;
  expect([h.pid === pid, g.ctx.sup.running, await rootPage(g.ctx.port)]).toEqual([false, mixed, "UI mixed"]);
});

test("a Web UI only release whose candidate fails is rejected and nothing moves; one the daemon does not take up is put back", async () => {
  const g = await webFixture();
  const pid = (await health(g.ctx.port))!.pid;
  const was = currentOf(g.home);
  const bad = await g.web("BAD page");
  expect(await promote(g.ctx, bad, webTimes)).toMatchObject({ action: "rejected", ok: false, to: bad });
  expect([currentOf(g.home), (await health(g.ctx.port))!.pid]).toEqual([was, pid]);

  writeFileSync(join(g.home, "no-reload"), ""); // SIGHUP changes nothing: the daemon keeps serving the old release
  const stuck = await g.web("UI stuck");
  const r = await promote(g.ctx, stuck, webTimes);
  expect(r).toMatchObject({ action: "auto-rollback", ok: false, from: stuck, to: was });
  expect(r.reason).toContain("did not report");
  // going back restarts the daemon on the older release: a fresh process serves the older page
  const back = (await until(() => health(g.ctx.port), "restarted on the older release"))!;
  expect([currentOf(g.home), back.pid === pid, g.ctx.sup.running, await rootPage(g.ctx.port)]).toEqual([was, false, was, "UI mixed"]);
  rmSync(join(g.home, "no-reload"));
});

test("a daemon that does not report its web release is not sent SIGHUP: the release is switched by a restart", async () => {
  const g = await webFixture();
  const pid = (await health(g.ctx.port))!.pid;
  writeFileSync(join(g.home, "no-web-release"), ""); // an old daemon, for which SIGHUP would end the process
  const rescue = startRescue(g.ctx, { port: 0 });
  try {
    const ui = await g.web("UI old daemon");
    const ask = await fetch(`http://127.0.0.1:${rescue.server.port}/api/promote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commit: ui, ifNoRestart: true }) });
    expect(ask.status).toBe(409);
    expect(await ask.json()).toEqual({ error: "this release needs a restart", restart: true, files: [], fileCount: 0 });
    expect(currentOf(g.home)).not.toBe(ui);
    // the question is asked again after the build and the candidate: a caller that asked for no restart never gets one
    const was = currentOf(g.home);
    const history = readHistory(g.home).length;
    await expect(promote(g.ctx, ui, webTimes, undefined, true)).rejects.toThrow("needs a restart now");
    expect([currentOf(g.home), (await health(g.ctx.port))!.pid, readHistory(g.home).length]).toEqual([was, pid, history]);
    expect(await promote(g.ctx, ui, webTimes)).toMatchObject({ action: "promote", ok: true, to: ui });
    expect((await until(() => health(g.ctx.port), "restarted"))!.pid).not.toBe(pid);
  } finally {
    await rescue.stop();
    rmSync(join(g.home, "no-web-release"), { force: true });
  }
});

test("ifNoRestart on a Web UI only release is taken: 202, the running daemon reads it again, its process and tasks stay", async () => {
  const g = await webFixture();
  const pid = (await health(g.ctx.port))!.pid;
  writeFileSync(join(g.home, "busy"), "");
  const rescue = startRescue(g.ctx, { port: 0 });
  try {
    const ui = await g.web("UI asked quietly");
    const ask = await fetch(`http://127.0.0.1:${rescue.server.port}/api/promote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commit: ui, ifNoRestart: true }) });
    expect(ask.status).toBe(202);
    const done = await until(() => readHistory(g.home).find((e) => e.to === ui), "promoted", 30_000);
    expect(done).toMatchObject({ action: "promote-web", ok: true });
    expect([(await health(g.ctx.port))!.pid, await rootPage(g.ctx.port)]).toEqual([pid, "UI asked quietly"]);
  } finally {
    await rescue.stop();
    rmSync(join(g.home, "busy"), { force: true });
  }
});

test("ifNoRestart builds only inside one of the machine's heavy-process slots: while another heavy job holds the slot it is refused (409) before anything is built, and once the slot is free it is taken, built in it, and the slot given back", async () => {
  const g = await webFixture();
  const pid = (await health(g.ctx.port))!.pid;
  // the kit's own wrapper, with a home of its own: one slot, no memory floor (this test is not about the host's memory)
  const hh = mkdtempSync(join(tmpdir(), "sb-rescue-heavy-"));
  mkdirSync(join(hh, ".config", "ops-kit"), { recursive: true });
  writeFileSync(join(hh, ".config", "ops-kit", "heavy.json"), JSON.stringify({ max: 1, minFreeMb: 0 }));
  const kit = ["env", `HOME=${hh}`, join(import.meta.dir, "..", "..", "ops-kit", "bin", "ops-kit"), "heavy"];
  const slots = () => { try { return readdirSync(join(hh, ".local", "state", "ops-kit", "heavy")).filter((f) => f.startsWith("slot-")); } catch { return []; } };
  writeFileSync(join(g.home, "busy"), "");
  const rescue = startRescue({ ...g.ctx, heavy: [...kit, "--name", "sb-rescue promote", "--"] }, { port: 0, heavyWaitMs: 1500 });
  const other = Bun.spawn([...kit, "--name", "local-ci 123", "--", "sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  try {
    await until(async () => (slots().length === 1 ? true : null), "the other job holds the slot");
    const ui = await g.web("UI under a heavy job");
    const history = readHistory(g.home).length;
    const ask = (commit: string) => fetch(`http://127.0.0.1:${rescue.server.port}/api/promote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commit, ifNoRestart: true }) });
    const refused = await ask(ui);
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { error: string; heavy?: boolean; restart?: boolean };
    expect(body).toMatchObject({ heavy: true });
    expect(body.restart).toBeUndefined();
    expect(body.error).toContain("local-ci 123"); // the wrapper's own line: what holds the slot
    // nothing was built, nothing recorded, the daemon untouched
    expect([existsSync(join(releasesDir(g.home), ui)), readHistory(g.home).length, (await health(g.ctx.port))!.pid, currentOf(g.home) === ui]).toEqual([false, history, pid, false]);
    // the same by a direct call (no caller took a slot): it throws before the build
    await expect(promote({ ...g.ctx, heavy: [...kit, "--name", "sb-rescue promote", "--"] }, ui, { ...webTimes, heavyWaitMs: 1000 }, undefined, true)).rejects.toThrow("no heavy-process slot");
    expect(existsSync(join(releasesDir(g.home), ui))).toBe(false);
    // the other job ends: the slot is free, the promotion takes it and gives it back
    other.kill();
    await other.exited;
    const taken = await ask(ui);
    expect(taken.status).toBe(202);
    const done = await until(() => readHistory(g.home).find((e) => e.to === ui), "promoted", 30_000);
    expect(done).toMatchObject({ action: "promote-web", ok: true });
    expect((await health(g.ctx.port))!.pid).toBe(pid);
    await until(async () => (slots().length === 0 ? true : null), "the slot is given back");
  } finally {
    other.kill();
    await rescue.stop();
    rmSync(join(g.home, "busy"), { force: true });
    rmSync(hh, { recursive: true, force: true });
  }
}, 60_000);

test("ifNoRestart never ends in a restart: a reload that is not confirmed is put back with the same process, and the release is rejected with the reason", async () => {
  const g = await webFixture();
  const was = currentOf(g.home);
  const pid = (await health(g.ctx.port))!.pid;
  const page = await rootPage(g.ctx.port);
  writeFileSync(join(g.home, "no-reload"), ""); // SIGHUP changes nothing: the daemon never reports the new release
  try {
    const stuck = await g.web("UI stuck quietly");
    const r = await promote(g.ctx, stuck, webTimes, undefined, true);
    expect(r).toMatchObject({ action: "rejected", ok: false, from: was, to: stuck });
    expect(r.reason).toContain("the daemon was not restarted");
    expect(r.reason).toContain("did not report");
    // the tasks' process is the one that was there, on the older release; nothing says auto-rollback (a restart)
    expect([currentOf(g.home), (await health(g.ctx.port))!.pid, g.ctx.sup.pid, await rootPage(g.ctx.port)]).toEqual([was, pid, pid, page]);
    expect(readHistory(g.home).some((e) => e.action === "auto-rollback" && e.from === stuck)).toBe(false);
  } finally {
    rmSync(join(g.home, "no-reload"), { force: true });
  }
}, 60_000);

test("a daemon that dies on SIGHUP and is started again by the supervisor is not a switch without a restart: it goes back, and says why", async () => {
  const g = await webFixture();
  const was = currentOf(g.home);
  const pid = (await health(g.ctx.port))!.pid;
  writeFileSync(join(g.home, "die-on-reload"), ""); // reports webRelease, but SIGHUP ends it; the retry starts from the new current
  try {
    const ui = await g.web("UI crash");
    const r = await promote(g.ctx, ui, webTimes);
    expect(r).toMatchObject({ action: "auto-rollback", ok: false, from: ui, to: was });
    expect(r.reason).toMatch(/did not survive the reload|stopped after the reload/); // which one depends on whether the retry has started yet
    expect(currentOf(g.home)).toBe(was);
  } finally {
    rmSync(join(g.home, "die-on-reload"), { force: true });
  }
  expect((await until(() => health(g.ctx.port), "started again"))!.pid).not.toBe(pid);
});

test("a promotion asked with ifNoRestart whose difference is a test file switches without a restart and the daemon keeps its pid", async () => {
  const g = await webFixture();
  // a release whose own command says what its daemon reads; switching to it is a restart (the running one has no such command)
  const cli = `console.log(JSON.stringify({ complete: true, files: ["package.json", "packages/core/src/main.ts"], dirs: ["apps/web/dist/"], unknown: [] }));`;
  const listed = await commitFile(g.repo, "packages/core/src/daemon-reads.ts", cli, "daemon reads");
  expect(await promote(g.ctx, listed, webTimes)).toMatchObject({ action: "promote", ok: true, to: listed });
  const pid = (await until(() => health(g.ctx.port), "restarted on the release with the list"))!.pid;
  expect(g.ctx.sup.running).toBe(listed);
  writeFileSync(join(g.home, "busy"), ""); // a task is running: a restart would stop it
  const rescue = startRescue(g.ctx, { port: 0 });
  try {
    const ask = (commit: string) => fetch(`http://127.0.0.1:${rescue.server.port}/api/promote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commit, ifNoRestart: true }) });
    const tests = await commitFile(g.repo, "packages/core/src/x.test.ts", "// a test", "a test only");
    expect((await ask(tests)).status).toBe(202);
    expect(await until(() => readHistory(g.home).find((e) => e.to === tests), "promoted", 30_000)).toMatchObject({ action: "promote-web", ok: true, from: listed });
    expect([(await health(g.ctx.port))!.pid, g.ctx.sup.running, currentOf(g.home)]).toEqual([pid, listed, tests]);
    // a file the list names is a restart, refused before anything is built
    const read = await commitFile(g.repo, "packages/core/src/main.ts", daemonSource("v1", "// read by the daemon"), "core");
    const refused = await ask(read);
    expect([refused.status, await refused.json()]).toEqual([409, { error: "this release needs a restart", restart: true, files: ["packages/core/src/main.ts"], fileCount: 1 }]);
    expect(existsSync(join(releasesDir(g.home), read))).toBe(false);
  } finally {
    await rescue.stop();
    rmSync(join(g.home, "busy"), { force: true });
  }
}, 60_000);
