// test-reads: packages/core/src/main.ts packages/core/src/schema-baseline.json packages/core/src/db.ts packages/core/src/db/
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, closeSync, createWriteStream, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter, StartOptions, Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { copyRoom, Db, liveBytes } from "./db.ts";
import { startServer as startDaemon } from "./server.ts";

/**
 * The judge is on by default and would ask these daemons' fake runners to judge every finished turn, adding
 * sessions the tests count. Here it never answers, unless a test passes its own.
 */
const startServer: typeof startDaemon = (cfg, adapters, opts = {}) => startDaemon(cfg, adapters, { judge: () => new Promise(() => undefined), rubricJudge: () => new Promise(() => undefined), summarize: () => new Promise(() => undefined), ...opts });
import { exportHistory, importHistory, type Manifest, sweepExportStages, writeTarZst } from "./transfer.ts";

const tmp = mkdtempSync(join(tmpdir(), "sb-transfer-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function task(id: string, cwd: string): Task {
  return { id, workspaceId: null, title: id, runner: "claude", cwd, scope: [cwd], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1_000, createdAt: 1_000, updatedAt: 1_000 };
}

/** A HOME with a little of everything the package carries. */
function fakeHistory(root: string) {
  const env = {
    SWITCHBOARD_HOME: join(root, "sb"),
    SWITCHBOARD_CLAUDE_PROJECTS: join(root, "claude", "projects"),
    SWITCHBOARD_CODEX_HOME: join(root, "codex"),
    SWITCHBOARD_KNOWLEDGE: join(root, "Knowledge"),
    SWITCHBOARD_PORT: "0",
  };
  const cfg = loadConfig(env);
  const db = new Db(cfg.dbPath);
  db.insertTask(task("t1", "/Users/dev/repo"));
  db.insertTask(task("t2", "/Users/dev/repo"));
  db.close();
  mkdirSync(join(cfg.claudeProjectsDir, "-Users-dev-repo"), { recursive: true });
  writeFileSync(join(cfg.claudeProjectsDir, "-Users-dev-repo", "a.jsonl"), '{"type":"user"}\n');
  mkdirSync(join(cfg.codexHome, "sessions", "2026"), { recursive: true });
  writeFileSync(join(cfg.codexHome, "sessions", "2026", "x.jsonl"), '{"type":"session_meta"}\n');
  mkdirSync(cfg.attachmentsDir, { recursive: true });
  writeFileSync(join(cfg.attachmentsDir, "shot.png"), new Uint8Array([137, 80, 78, 71]));
  mkdirSync(cfg.knowledgeDir, { recursive: true });
  writeFileSync(join(cfg.knowledgeDir, "README.md"), "# notes\n");
  Bun.spawnSync(["git", "init", "-q"], { cwd: cfg.knowledgeDir });
  Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "init", "--allow-empty"], { cwd: cfg.knowledgeDir });
  return { env, cfg };
}

function unpack(file: string, into: string) {
  mkdirSync(into, { recursive: true });
  writeFileSync(join(into, "..", "pkg.tar"), Bun.zstdDecompressSync(readFileSync(file)));
  const r = Bun.spawnSync(["tar", "-xf", join(into, "..", "pkg.tar"), "-C", into]);
  expect(r.exitCode).toBe(0);
}

function walk(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((p) => statSync(join(dir, p)).isFile());
}

describe("export", () => {
  test("export packs the database snapshot, both runners' logs, attachments and Knowledge with a manifest that matches", async () => {
    const { cfg } = fakeHistory(join(tmp, "a"));
    const out = join(tmp, "a.tar.zst");
    const m = await exportHistory(cfg, out);

    const dir = join(tmp, "a-unpacked", "x");
    unpack(out, dir);
    const onDisk = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
    expect(onDisk).toEqual(m);
    expect(m.version).toBe(2);
    expect(m.counts).toEqual({ tasks: 2, claudeSessions: 1, codexSessions: 1, attachments: 1, knowledge: walk(cfg.knowledgeDir).length, repos: 0 });
    expect(m.repos).toEqual([]);
    expect(m.notCarried).toEqual([]);

    const files = walk(dir).filter((f) => f !== "manifest.json");
    expect(Object.keys(m.files).sort()).toEqual(files.sort());
    for (const f of files) expect(m.files[f]).toBe(new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, f))).digest("hex"));
    expect(files).toContain("switchboard.db");
    expect(files).toContain("claude/projects/-Users-dev-repo/a.jsonl");
    expect(files).toContain("codex/sessions/2026/x.jsonl");
    expect(files).toContain("attachments/shot.png");
    expect(files).toContain("knowledge/README.md");
    expect(files.some((f) => f.startsWith("knowledge/.git/"))).toBe(true);
    expect(files.some((f) => f.split("/").some((s) => s.startsWith("._")))).toBe(false);

    expect(statSync(out).mode & 0o777).toBe(0o600);
    const snap = new Db(join(dir, "switchboard.db"));
    expect(snap.listTasks().map((t) => t.id).sort()).toEqual(["t1", "t2"]);
    snap.close();
  });

  test("export records a source that does not exist as null and skips it", async () => {
    const { cfg } = fakeHistory(join(tmp, "b"));
    rmSync(join(cfg.codexHome, "sessions"), { recursive: true });
    rmSync(cfg.knowledgeDir, { recursive: true });
    const m = await exportHistory(cfg, join(tmp, "b.tar.zst"));
    expect(m.counts.codexSessions).toBeNull();
    expect(m.counts.knowledge).toBeNull();
    expect(m.counts.tasks).toBe(2);
    expect(Object.keys(m.files).some((f) => f.startsWith("codex/") || f.startsWith("knowledge/"))).toBe(false);

    // An empty folder (count 0) carries no entries; import must accept it as 0, not as missing.
    rmSync(join(cfg.attachmentsDir, "shot.png"));
    const out = join(tmp, "b-empty.tar.zst");
    expect((await exportHistory(cfg, out)).counts.attachments).toBe(0);
    expect((await importHistory(emptyHome(join(tmp, "b-into")), out)).counts.tasks).toBe(2);
  });

  test("export carries a symlinked folder as its contents and never overwrites an existing file", async () => {
    const { cfg } = fakeHistory(join(tmp, "c"));
    renameSync(cfg.claudeProjectsDir, join(tmp, "c", "real-projects"));
    symlinkSync(join(tmp, "c", "real-projects"), cfg.claudeProjectsDir);
    const m = await exportHistory(cfg, join(tmp, "c.tar.zst"));
    expect(m.counts.claudeSessions).toBe(1);
    expect(Object.keys(m.files)).toContain("claude/projects/-Users-dev-repo/a.jsonl");

    const before = readFileSync(cfg.dbPath);
    await expect(exportHistory(cfg, cfg.dbPath)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(cfg.dbPath).equals(before)).toBe(true);
  });

  test("export takes its snapshot while another connection holds the write lock (the daemon at midnight)", async () => {
    const { cfg } = fakeHistory(join(tmp, "lock"));
    const d = new Db(cfg.dbPath);
    d.insertTask(task("t3", "/Users/dev/repo")); // committed, still in the WAL: the snapshot must have it
    const writer = new Database(cfg.dbPath);
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("DELETE FROM tasks WHERE id = 't1'"); // uncommitted: the snapshot must still have it
    expect(statSync(`${cfg.dbPath}-wal`).size).toBeGreaterThan(0); // t3 is in the WAL, not yet in the database file
    try {
      const m = await exportHistory(cfg, join(tmp, "lock.tar.zst"));
      expect(m.counts.tasks).toBe(3);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
      d.close(); // open until here: closing the last connection would checkpoint t3 into the database file
    }
  });
});

describe("export streams", () => {
  test("export streams files one at a time: a 150-byte-plus non-ASCII path and a file appended between runs round-trip", async () => {
    const { cfg } = fakeHistory(join(tmp, "sa"));
    const dir = join(cfg.knowledgeDir, "長い名前のフォルダ".normalize("NFC"));
    const name = `${"が".repeat(40)}.md`.normalize("NFC"); // 120 bytes of UTF-8: past ustar's 100 and not ASCII
    mkdirSync(dir);
    writeFileSync(join(dir, name), "が\n");
    const log = join(cfg.claudeProjectsDir, "-Users-dev-repo", "a.jsonl");
    for (const run of ["1", "2"]) {
      const out = join(tmp, `sa-${run}.tar.zst`);
      const m = await exportHistory(cfg, out);
      const rel = `knowledge/長い名前のフォルダ/${name}`.normalize("NFC");
      expect(Buffer.byteLength(rel)).toBeGreaterThan(150);
      expect(Object.keys(m.files)).toContain(rel);
      const b = emptyHome(join(tmp, `sb-${run}`));
      await importHistory(b, out);
      expect(readdirSync(join(b.knowledgeDir, "長い名前のフォルダ".normalize("NFC")))).toEqual([name]);
      expect(readFileSync(join(b.claudeProjectsDir, "-Users-dev-repo", "a.jsonl"))).toEqual(readFileSync(log));
      writeFileSync(log, '{"type":"assistant"}\n', { flag: "a" });
    }
  });

  test("export leaves its own package out when <out> is inside a folder it exports, and removes it when it cannot start", async () => {
    const { cfg } = fakeHistory(join(tmp, "oa"));
    mkdirSync(join(cfg.knowledgeDir, "backups"));
    const out = join(cfg.knowledgeDir, "backups", "backup.tar.zst");
    const m = await exportHistory(cfg, out);
    expect(Object.keys(m.files)).not.toContain("knowledge/backups/backup.tar.zst");
    expect(m.emptyDirs).toContain("knowledge/backups"); // the folder still arrives, as it was before the export
    const b = emptyHome(join(tmp, "ob"));
    await importHistory(b, out);
    expect(readdirSync(join(b.knowledgeDir, "backups"))).toEqual([]);

    const failing = join(tmp, "oa-failed.tar.zst");
    chmodSync(cfg.home, 0o500); // the stage cannot be made
    try {
      await expect(exportHistory(cfg, failing)).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(cfg.home, 0o700);
    }
    expect(existsSync(failing)).toBe(false);
  });

  test("export packs a file that changes after the walk with the sha256 of the bytes it wrote", async () => {
    const { cfg } = fakeHistory(join(tmp, "wa"));
    const log = join(cfg.claudeProjectsDir, "-Users-dev-repo", "a.jsonl");
    for (let i = 0; i < 64; i++) writeFileSync(join(cfg.claudeProjectsDir, "-Users-dev-repo", `pad-${i}.jsonl`), Buffer.alloc(256 * 1024, 120));
    // A runner still writing its log while the export reads it: another process appends the whole time.
    const writer = Bun.spawn(["sh", "-c", `while :; do echo '{"type":"assistant"}' >> '${log}'; done`]);
    try {
      const out = join(tmp, "wa.tar.zst");
      await exportHistory(cfg, out);
      writer.kill();
      await writer.exited;
      const m = await importHistory(emptyHome(join(tmp, "wb")), out); // checks every sha256 against the bytes unpacked
      expect(m.counts.claudeSessions).toBe(65);
    } finally {
      writer.kill();
    }
  });
  test("export leaves out a session log a runner deletes after the walk listed it, and the package still imports", async () => {
    const { cfg } = fakeHistory(join(tmp, "rm"));
    const dir = join(cfg.claudeProjectsDir, "-Users-dev-repo-suggest");
    mkdirSync(dir, { recursive: true });
    const gone = join(dir, "gone.jsonl");
    writeFileSync(gone, '{"type":"user"}\n');
    const out = join(tmp, "rm.tar.zst");
    // The runner removes its own log between the walk and the export's turn to read it.
    const m = await exportHistory(cfg, out, { beforePack: (p) => p === gone && unlinkSync(gone) });
    expect(Object.keys(m.files)).not.toContain("claude/projects/-Users-dev-repo-suggest/gone.jsonl");
    expect(m.counts.claudeSessions).toBe(1);
    const back = await importHistory(emptyHome(join(tmp, "rm-in")), out); // checks every file and count in the manifest
    expect(back.counts.claudeSessions).toBe(1);
  });
  test("export still fails on a link whose target is missing, instead of leaving it out", async () => {
    const { cfg } = fakeHistory(join(tmp, "dl"));
    symlinkSync(join(cfg.knowledgeDir, "missing.md"), join(cfg.knowledgeDir, "dangling.md"));
    const out = join(tmp, "dl.tar.zst");
    await expect(exportHistory(cfg, out)).rejects.toThrow("is a link to nothing");
    expect(existsSync(out)).toBe(false);
  });
  // While exportHistory cleans up, other work of the same process opens a file as soon as the package's descriptor
  // number is free. exportHistory must not close that file: exactly one owner closes the descriptor.
  const stolenDescriptors = async (kind: "success" | "failure", rounds: number) => {
    const { cfg } = fakeHistory(join(tmp, `owner-${kind}`));
    if (kind === "failure") symlinkSync(join(cfg.knowledgeDir, "missing.md"), join(cfg.knowledgeDir, "dangling.md"));
    const probe = join(tmp, `owner-${kind}-probe`);
    writeFileSync(probe, "x");
    const link = (fd: number | string) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        return null;
      }
    };
    let stolen = 0;
    let took = 0; // rounds in which the watcher found the package's descriptor and took its number once it was free
    const real = realpathSync(tmp); // /proc/self/fd shows resolved paths
    for (let i = 0; i < rounds; i++) {
      const out = join(tmp, `owner-${kind}-${i}.tar.zst`);
      const outLink = join(real, `owner-${kind}-${i}.tar.zst`);
      let other: number | undefined;
      let running = true;
      let watching = false;
      let n: string | undefined; // the package's descriptor number, once the watcher found it
      const beforePack = () => {
        if (watching) return;
        watching = true;
        n = readdirSync("/proc/self/fd").find((f) => link(f) === outLink);
        if (n === undefined) return;
        const watch = () => {
          if (!running || other !== undefined) return;
          try {
            fstatSync(Number(n));
            setImmediate(watch);
          } catch {
            other = openSync(probe, "r"); // the number is free: take it
          }
        };
        setImmediate(watch);
      };
      await exportHistory(cfg, out, { beforePack }).catch((e) => {
        if (kind === "success") throw e;
      });
      running = false;
      if (n !== undefined && other === undefined) {
        // The export settled before the watcher saw the number free (a slow machine): look once more, so a round
        // is not lost to timing.
        try {
          fstatSync(Number(n));
        } catch {
          other = openSync(probe, "r");
        }
      }
      if (other !== undefined) {
        took++;
        await Bun.sleep(2); // a close that arrives late lands before the link is read
        if (link(other) === realpathSync(probe)) closeSync(other);
        else stolen++;
      }
    }
    return { stolen, took };
  };
  test("a failed export does not close a descriptor someone else opened", async () => {
    const { stolen, took } = await stolenDescriptors("failure", 60);
    expect(took).toBeGreaterThan(0); // the watcher saw the package's descriptor, so a 0 below is not vacuous
    expect(stolen).toBe(0);
  }, 30_000);
  test("a successful export does not close a descriptor someone else opened", async () => {
    const { stolen, took } = await stolenDescriptors("success", 60);
    expect(took).toBeGreaterThan(0); // the watcher saw the package's descriptor, so a 0 below is not vacuous
    expect(stolen).toBe(0);
  }, 30_000);
  test("a failed writeTarZst leaves no late close behind for the descriptor number it freed", async () => {
    const dir = mkdtempSync(join(tmp, "wtz-"));
    const probe = join(dir, "probe");
    writeFileSync(probe, "x");
    let stolen = 0;
    for (let i = 0; i < 60; i++) {
      const path = join(dir, `big-${i}.bin`);
      writeFileSync(path, "0123456789");
      // the name is read for the header, after the size was taken: the file is cut there, and the write fails
      const entry = {
        path,
        get name() {
          truncateSync(path, 0);
          return "big.bin";
        },
      };
      await expect(writeTarZst(join(dir, `out-${i}.tar.zst`), [entry])).rejects.toThrow("shrank");
      // the package's descriptor number is free again: this open gets it, and a close still on its way would take it
      const other = openSync(probe, "r");
      await Bun.sleep(2);
      try {
        fstatSync(other);
        closeSync(other);
      } catch {
        stolen++;
      }
    }
    expect(stolen).toBe(0);
  }, 30_000);
});

describe("a close error of the package", () => {
  // A filesystem that reports a delayed write error at close (EIO, ENOSPC, EDQUOT): injected where the stream's close
  // answers, the real close still runs.
  const proto = Object.getPrototypeOf(createWriteStream(join(tmp, "close-sample"))) as { _destroy: (e: Error | null, cb: (e?: Error | null) => void) => void };
  const original = proto._destroy;
  const failClose = async <T>(run: () => Promise<T>): Promise<{ result: T | Error; injected: number }> => {
    let injected = 0;
    proto._destroy = function (this: unknown, err, cb) {
      original.call(this, err, (e) => {
        injected++;
        cb(e ?? Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" }));
      });
    };
    try {
      return { result: await run().catch((e: Error) => e), injected };
    } finally {
      proto._destroy = original;
    }
  };
  test("writeTarZst rejects when closing the package fails after a good write", async () => {
    const { result, injected } = await failClose(() => writeTarZst(join(tmp, "ce-w.tar.zst"), [{ name: "a.txt", bytes: Buffer.from("a") }]));
    expect(injected).toBeGreaterThan(0);
    expect((result as Error).message).toContain("EIO");
  });
  test("exportHistory rejects when closing the package fails after a good write", async () => {
    const { cfg } = fakeHistory(join(tmp, "ce-e"));
    const { result, injected } = await failClose(() => exportHistory(cfg, join(tmp, "ce-e.tar.zst")));
    expect(injected).toBeGreaterThan(0);
    expect((result as Error).message).toContain("EIO");
  });
  test("a failed pipeline reports its own error, not the close error", async () => {
    const { cfg } = fakeHistory(join(tmp, "ce-f"));
    symlinkSync(join(cfg.knowledgeDir, "missing.md"), join(cfg.knowledgeDir, "dangling.md"));
    const { result } = await failClose(() => exportHistory(cfg, join(tmp, "ce-f.tar.zst")));
    expect((result as Error).message).toContain("is a link to nothing");
  });
});

describe("export stage", () => {
  const sbExports = () => readdirSync(tmpdir()).filter((f) => f.startsWith("sb-export-")).length;

  test("export stages under the Switchboard home, not tmpdir", async () => {
    const { cfg } = fakeHistory(join(tmp, "ga"));
    const before = sbExports();
    const running = exportHistory(cfg, join(tmp, "ga.tar.zst"));
    // The stage is made before exportHistory first yields, and the database is not copied into it (its pages stream out).
    expect(readdirSync(join(cfg.home, `export-${process.pid}`))).toEqual([]);
    expect(statSync(join(cfg.home, `export-${process.pid}`)).mode & 0o777).toBe(0o700);
    expect(sbExports()).toBe(before);
    await running;
    expect(readdirSync(cfg.home).filter((f) => /^export-\d+$/.test(f))).toEqual([]);
    expect(sbExports()).toBe(before);
  });

  const liveOf = (cfg: { dbPath: string }) => {
    const probe = new Database(cfg.dbPath, { readonly: true });
    try {
      return liveBytes(probe);
    } finally {
      probe.close();
    }
  };

  test("not enough disk for the export: it needs the last output plus 0.3 of the live pages, throws needs/free, and leaves no export-<pid> or package", async () => {
    const { cfg } = fakeHistory(join(tmp, "nd"));
    const P = liveOf(cfg);
    const probe = new Database(cfg.dbPath, { readonly: true });
    const pragma = (p: string) => (probe.query(`PRAGMA ${p}`).get() as Record<string, number>)[p]!;
    expect(P).toBe((pragma("page_count") - pragma("freelist_count")) * pragma("page_size")); // the live pages, not 0
    expect(copyRoom(probe)).toBe(Math.ceil(P * 1.25));
    probe.close();
    const need = P + Math.ceil(0.3 * P); // no record of a last export: the live pages stand in for the output
    const out = join(tmp, "nd.tar.zst");
    await expect(exportHistory(cfg, out, { freeBytes: () => need - 1 })).rejects.toThrow(/not enough disk for the export: needs \d+ MB, \d+ MB free/);
    expect(readdirSync(cfg.home).filter((f) => /^export-\d+$/.test(f))).toEqual([]);
    expect(existsSync(out)).toBe(false);
    await exportHistory(cfg, out, { freeBytes: () => need }); // exactly enough
    expect(existsSync(out)).toBe(true);
  });

  test("not enough disk: the last output's size is added to 0.3 of the live pages; without a record the live pages stand in for it", async () => {
    const { cfg } = fakeHistory(join(tmp, "nd2"));
    const P = liveOf(cfg);
    const wal = Math.ceil(0.3 * P);
    const O = 50 * (1 << 20);
    writeFileSync(join(cfg.home, "export-last-bytes"), `${O}\n`);
    const out = join(tmp, "nd2.tar.zst");
    await expect(exportHistory(cfg, out, { freeBytes: () => O + wal - 1 })).rejects.toThrow(/needs \d+ MB, \d+ MB free/);
    expect(readdirSync(cfg.home).filter((f) => f.startsWith("export-") && f !== "export-last-bytes")).toEqual([]);
    expect(existsSync(out)).toBe(false);
    await exportHistory(cfg, out, { freeBytes: () => O + wal }); // exactly enough
    expect(existsSync(out)).toBe(true);
    rmSync(join(cfg.home, "export-last-bytes"));
    await expect(exportHistory(cfg, join(tmp, "nd2b.tar.zst"), { freeBytes: () => P + wal - 1 })).rejects.toThrow(/not enough disk/);
    expect(existsSync(join(tmp, "nd2b.tar.zst"))).toBe(false);
  });

  test("without sqlite3 on PATH the export stops with 'sqlite3 is not installed' and leaves no package or stage", async () => {
    // A child process: Bun.which reads PATH once at startup, so the empty PATH has to be in the child's environment.
    const { cfg, env } = fakeHistory(join(tmp, "nosql"));
    const out = join(tmp, "nosql.tar.zst");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "export", out], { env: { ...process.env, ...env, PATH: "" }, stdout: "ignore", stderr: "pipe" });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).not.toBe(0);
    expect(err).toContain("sqlite3 is not installed");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(cfg.home).filter((f) => /^export-\d+$/.test(f))).toEqual([]);
  });

  test("not enough disk: a successful export records its size, and the sweep of stale stages keeps the record", async () => {
    const { cfg } = fakeHistory(join(tmp, "nd3"));
    const out = join(tmp, "nd3.tar.zst");
    await exportHistory(cfg, out);
    const last = join(cfg.home, "export-last-bytes");
    expect(readFileSync(last, "utf8")).toBe(`${statSync(out).size}\n`);
    expect(statSync(last).mode & 0o777).toBe(0o600);
    expect(sweepExportStages(cfg.home)).toEqual([]);
    expect(readFileSync(last, "utf8")).toBe(`${statSync(out).size}\n`);
  });

  test("a stage left by a killed export is removed at the next export", async () => {
    const { cfg, env } = fakeHistory(join(tmp, "ka2"));
    // Enough to keep the child exporting for a while after it has staged the database.
    for (let i = 0; i < 48; i++) writeFileSync(join(cfg.claudeProjectsDir, "-Users-dev-repo", `big-${i}.jsonl`), crypto.getRandomValues(new Uint8Array(1 << 20)));
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "export", join(tmp, "ka2-killed.tar.zst")], { env: { ...process.env, ...env }, stdout: "ignore", stderr: "ignore" });
    const stage = join(cfg.home, `export-${child.pid}`);
    const until = Date.now() + 20_000;
    while (!existsSync(stage) && Date.now() < until) await Bun.sleep(5);
    child.kill("SIGKILL");
    await child.exited;
    expect(existsSync(stage)).toBe(true); // SIGKILL skips the finally

    await exportHistory(cfg, join(tmp, "ka2.tar.zst"));
    expect(existsSync(stage)).toBe(false);
    expect(readdirSync(cfg.home).filter((f) => /^export-\d+$/.test(f))).toEqual([]);
  }, 30_000);

  test("a stage whose process is alive is kept", async () => {
    const { cfg } = fakeHistory(join(tmp, "la"));
    const alive = join(cfg.home, `export-${process.ppid}`); // another export, still running
    mkdirSync(alive);
    writeFileSync(join(alive, "switchboard.db"), "");
    await exportHistory(cfg, join(tmp, "la.tar.zst"));
    expect(readdirSync(alive)).toEqual(["switchboard.db"]);
  });
});

describe("export of the database's pages", () => {
  const MIB = 1 << 20;

  test("a workspace whose folder has a non-ASCII name is read from the pages' transaction and carried", async () => {
    const { cfg } = fakeHistory(join(tmp, "utf8"));
    const repo = join(tmp, "プロジェクト");
    mkdirSync(repo);
    writeFileSync(join(repo, "f.txt"), "x\n");
    const sql = new Database(cfg.dbPath);
    sql.run("INSERT INTO workspaces (id, name, path, kind, created_at) VALUES ('w1', 'repo', ?, 'repo', 1)", [repo]);
    sql.close();
    const m = await exportHistory(cfg, join(tmp, "utf8.tar.zst"), { home: "/nowhere" });
    expect(m.notCarried).toEqual([]);
    expect(m.repos).toEqual([{ entry: "repos/0", kind: "files", from: repo }]);
  });

  test("a user's sqliterc does not change the lines the export reads", async () => {
    // The CLI reads the sqliterc in the passwd home, which a test must not write: a wrapper on PATH passes `-init <rc>`
    // first, as that file would be read, and the export's own `-init` comes after it.
    const { cfg, env } = fakeHistory(join(tmp, "rc"));
    const bin = join(tmp, "rc-bin");
    mkdirSync(bin);
    const rc = join(tmp, "rc-sqliterc");
    writeFileSync(rc, ".headers on\n.mode box\n");
    writeFileSync(join(bin, "sqlite3"), `#!/bin/sh\nexec ${Bun.which("sqlite3")} -init ${rc} "$@"\n`);
    chmodSync(join(bin, "sqlite3"), 0o755);
    const out = join(tmp, "rc.tar.zst");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "export", out], { env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` }, stdout: "ignore", stderr: "pipe" });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(existsSync(cfg.dbPath)).toBe(true);
  });

  test("a 100 MB database goes out with no copy of it on disk: the disk's peak is 0.3 of the live pages plus the output, and switchboard.db never appears in the stage", async () => {
    const { cfg } = fakeHistory(join(tmp, "big"));
    const w = new Database(cfg.dbPath);
    const ins = w.query("INSERT INTO events (task_id, seq, ts, json) VALUES ('t1', ?, 0, ?)");
    const body = "x".repeat(MIB);
    w.exec("BEGIN");
    for (let i = 0; i < 110; i++) ins.run(5000 + i, body);
    w.exec("COMMIT");
    w.close(); // checkpointed into the file: a copy of it would be P bytes
    const probe = new Database(cfg.dbPath, { readonly: true });
    const P = liveBytes(probe);
    probe.close();
    expect(P).toBeGreaterThanOrEqual(100 * MIB);
    const outDir = join(tmp, "big-out");
    mkdirSync(outDir);
    const out = join(outDir, "big.tar.zst");
    const stage = join(cfg.home, `export-${process.pid}`);
    // Bytes on disk under a folder, the database's own file left out (it is the source). A file removed while it is
    // summed is skipped: the stage's files come and go during the export.
    const bytes = (dir: string) => {
      let sum = 0;
      try {
        for (const rel of walk(dir)) if (!(dir === cfg.home && rel === "switchboard.db")) sum += statSync(join(dir, rel)).size;
      } catch {
        // a file went away mid-walk
      }
      return sum;
    };
    let peak = 0;
    let samples = 0;
    let dbSeen = false;
    const timer = setInterval(() => {
      samples++;
      if (existsSync(join(stage, "switchboard.db"))) dbSeen = true;
      peak = Math.max(peak, bytes(cfg.home) + bytes(outDir));
    }, 10);
    try {
      await exportHistory(cfg, out, { withoutRepos: true });
    } finally {
      clearInterval(timer);
    }
    const outSize = statSync(out).size;
    expect(samples).toBeGreaterThan(3); // the export ran long enough to be sampled
    expect(dbSeen).toBe(false);
    expect(peak).toBeLessThanOrEqual(Math.ceil(0.3 * P) + outSize);
  }, 60_000);

  test("a copy written while another connection keeps writing imports back with the snapshot's rows, and each table's contents match", async () => {
    const { cfg } = fakeHistory(join(tmp, "live"));
    const w = new Database(cfg.dbPath); // stays open: its commits stay in the WAL while the export reads
    w.run("INSERT INTO knowledge_fts (path, title, body) VALUES ('a.md', 'title', 'some body text')");
    const ins = w.query("INSERT INTO events (task_id, seq, ts, json) VALUES ('t1', ?, 0, ?)");
    const BASE = 100_000;
    let next = 0;
    let writing = true;
    const writer = (async () => {
      while (writing) {
        ins.run(BASE + next, `{"n":${next}}`);
        next++;
        await Bun.sleep(1);
      }
    })();
    const out = join(tmp, "live.tar.zst");
    let m: Manifest;
    try {
      m = await exportHistory(cfg, out);
    } finally {
      writing = false;
      await writer;
    }
    w.close(); // the last commit checkpoints into the file
    expect(m.counts.tasks).toBe(2);
    const b = emptyHome(join(tmp, "live-b"));
    await importHistory(b, out);
    const got = new Database(b.dbPath, { readonly: true });
    const src = new Database(cfg.dbPath, { readonly: true });
    try {
      expect((got.query("PRAGMA integrity_check").get() as Record<string, string>).integrity_check).toBe("ok");
      // Rows the writer committed during the export may or may not be in the snapshot; it is a prefix of them (seq
      // only grows), so the imported events are the source's rows up to the last one imported.
      const k = (got.query("SELECT count(*) AS n FROM events WHERE seq >= ?").get(BASE) as { n: number }).n;
      expect(k).toBeLessThanOrEqual(next);
      // Rows as JSON, sorted, so the order a table is read in does not matter (a table may have no rowid).
      const hashOf = (db: Database, table: string, where = "1 = 1") => {
        const rows = (db.query(`SELECT * FROM "${table}" WHERE ${where}`).all() as unknown[]).map((r) => JSON.stringify(r)).sort();
        return `${rows.length}:${new Bun.CryptoHasher("sha256").update(rows.join("\n")).digest("hex")}`;
      };
      const names = (src.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(names).toContain("knowledge_fts");
      expect(names).toContain("knowledge_fts_data"); // the FTS5 shadow tables are compared too
      for (const name of names) {
        const want = name === "events" ? hashOf(src, name, `seq < ${BASE + k}`) : hashOf(src, name);
        expect({ table: name, hash: hashOf(got, name) }).toEqual({ table: name, hash: want });
      }
    } finally {
      got.close();
      src.close();
    }
  }, 60_000);
});

/** An empty HOME on the "other machine": same env keys, another root. */
function emptyHome(root: string) {
  return loadConfig({
    SWITCHBOARD_HOME: join(root, "sb"),
    SWITCHBOARD_CLAUDE_PROJECTS: join(root, "claude", "projects"),
    SWITCHBOARD_CODEX_HOME: join(root, "codex"),
    SWITCHBOARD_KNOWLEDGE: join(root, "Knowledge"),
    SWITCHBOARD_PORT: "0",
  });
}

/**
 * Every file under `root` with its bytes' sha256 — to see that a failed import wrote nothing. SQLite's -wal / -shm
 * sidecars are left out: any read of a WAL database may create or touch them (an empty -wal appears on Linux).
 */
function snapshot(root: string): Record<string, string> {
  return Object.fromEntries(walk(root).filter((f) => !f.endsWith("-shm") && !f.endsWith("-wal")).map((f) => [f, new Bun.CryptoHasher("sha256").update(readFileSync(join(root, f))).digest("hex")]));
}

describe("import", () => {
  test("import round-trips an export into an empty HOME", async () => {
    const { cfg } = fakeHistory(join(tmp, "ra"));
    const out = join(tmp, "ra.tar.zst");
    await exportHistory(cfg, out);
    const b = emptyHome(join(tmp, "rb"));
    const m = await importHistory(b, out);
    expect(m.counts.tasks).toBe(2);
    for (const [from, to] of [[cfg.claudeProjectsDir, b.claudeProjectsDir], [join(cfg.codexHome, "sessions"), join(b.codexHome, "sessions")], [cfg.attachmentsDir, b.attachmentsDir], [cfg.knowledgeDir, b.knowledgeDir]] as const) {
      expect(snapshot(to)).toEqual(snapshot(from));
    }
    const db = new Db(b.dbPath);
    expect(db.listTasks().map((t) => t.id).sort()).toEqual(["t1", "t2"]);
    db.close();
    expect(readdirSync(b.home).some((f) => f.startsWith("import-"))).toBe(false);
  });

  test("import of a version 1 package stops on the manifest and writes nothing", async () => {
    const { cfg } = fakeHistory(join(tmp, "v1a"));
    const out = join(tmp, "v1a.tar.zst");
    await exportHistory(cfg, out);
    const dir = join(tmp, "v1a-unpacked", "x");
    unpack(out, dir);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    manifest.version = 1;
    const old = join(tmp, "v1.tar.zst");
    await writeTarZst(old, [{ name: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest)) }, ...walk(dir).filter((f) => f !== "manifest.json").map((name) => ({ name, path: join(dir, name) }))]);
    const b = emptyHome(join(tmp, "v1b"));
    await expect(importHistory(b, old)).rejects.toThrow("manifest mismatch: version 1");
    expect(existsSync(b.dbPath)).toBe(false);
  });

  test("import leaves the repositories of a package where they are: they stay in the stage, which is removed, and the manifest names them", async () => {
    const { cfg } = fakeHistory(join(tmp, "rep-a"));
    const repo = join(tmp, "rep-a", "repo");
    mkdirSync(repo, { recursive: true });
    for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]]) expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    const sql = new Database(cfg.dbPath);
    sql.run("INSERT INTO workspaces (id, name, path, kind, created_at) VALUES ('w1', 'repo', ?, 'repo', 1)", [repo]);
    sql.close();
    const out = join(tmp, "rep-a.tar.zst");
    const exported = await exportHistory(cfg, out, { home: join(tmp, "rep-a", "home") });
    expect(exported.counts.repos).toBe(1);
    expect(exported.repos.map((r) => r.kind)).toEqual(["git"]);
    const b = emptyHome(join(tmp, "rep-b"));
    const m = await importHistory(b, out);
    expect(m.repos.map((r) => r.entry)).toEqual(["repos/0"]);
    expect(existsSync(join(b.home, "repos"))).toBe(false);
    expect(readdirSync(b.home).some((f) => f.startsWith("import-"))).toBe(false);
  });

  test("export --without-repos (the daily archive) carries the history and no workspace folder", async () => {
    const { cfg } = fakeHistory(join(tmp, "wr-a"));
    const repo = join(tmp, "wr-a", "repo");
    mkdirSync(repo, { recursive: true });
    for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]]) expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    const sql = new Database(cfg.dbPath);
    sql.run("INSERT INTO workspaces (id, name, path, kind, created_at) VALUES ('w1', 'repo', ?, 'repo', 1)", [repo]);
    sql.close();
    const m = await exportHistory(cfg, join(tmp, "wr-a.tar.zst"), { home: join(tmp, "wr-a", "home"), withoutRepos: true });
    expect(m.counts.repos).toBe(0);
    expect(m.repos).toEqual([]);
    expect(m.notCarried).toEqual([]);
    expect(m.counts.tasks).not.toBeNull();
    expect(Object.keys(m.files).some((f) => f.startsWith("repos/"))).toBe(false);
  });

  test("import of a damaged package throws and writes nothing", async () => {
    const { cfg } = fakeHistory(join(tmp, "da"));
    const out = join(tmp, "da.tar.zst");
    await exportHistory(cfg, out);
    const bytes = readFileSync(out);
    const at = bytes.length - 20;
    bytes[at] = (bytes[at] ?? 0) ^ 0xff;
    const broken = join(tmp, "da-broken.tar.zst");
    writeFileSync(broken, bytes);
    const b = emptyHome(join(tmp, "db"));
    const before = snapshot(join(tmp, "db"));
    await expect(importHistory(b, broken)).rejects.toThrow(/manifest mismatch/);
    expect(snapshot(join(tmp, "db"))).toEqual(before);
    expect(readdirSync(b.home)).toEqual([]);
  });

  test("import of a package with an entry named outside the package writes nothing outside the stage and stops with a manifest mismatch", async () => {
    for (const name of ["../x", "a/../../x", "/abs-x"]) {
      const root = join(tmp, `tr-${name.replace(/\W/g, "_")}`);
      const b = emptyHome(root);
      const evil = join(tmp, `tr-${name.replace(/\W/g, "_")}.tar.zst`);
      await writeTarZst(evil, [{ name, bytes: Buffer.from("x") }, { name: "manifest.json", bytes: Buffer.from("{}") }]);
      await expect(importHistory(b, evil)).rejects.toThrow(/manifest mismatch.*outside the package/);
      expect(readdirSync(b.home)).toEqual([]); // the stage is gone, and nothing was put beside it
      expect(existsSync(join(root, "x"))).toBe(false);
      expect(existsSync(join(root, "sb", "x"))).toBe(false);
      expect(existsSync("/abs-x")).toBe(false);
    }
  });

  test("import refuses an absolute entry name even when it points inside its own stage", async () => {
    const root = join(tmp, "tr-abs-in");
    const b = emptyHome(root);
    const now = spyOn(Date, "now").mockReturnValue(4242);
    try {
      const evil = join(tmp, "tr-abs-in.tar.zst");
      await writeTarZst(evil, [{ name: join(b.home, "import-4242", "x"), bytes: Buffer.from("x") }, { name: "manifest.json", bytes: Buffer.from("{}") }]);
      await expect(importHistory(b, evil)).rejects.toThrow(/manifest mismatch.*outside the package/);
    } finally {
      now.mockRestore();
    }
    expect(readdirSync(b.home)).toEqual([]);
  });

  test("import of a package of 200 MB does not hold it in memory", async () => {
    const { cfg } = fakeHistory(join(tmp, "bigA"));
    const fd = openSync(join(cfg.knowledgeDir, "big.bin"), "w");
    for (let i = 0; i < 200; i++) writeSync(fd, crypto.getRandomValues(new Uint8Array(1024 * 1024)));
    closeSync(fd);
    const out = join(tmp, "bigA.tar.zst");
    await exportHistory(cfg, out);
    rmSync(join(tmp, "bigA"), { recursive: true, force: true }); // the source is not needed; /tmp may be RAM
    // In a process of its own (its peak is `VmHWM`, which a started process begins afresh; `ru_maxrss` would carry this process's): this process's memory is whatever the other tests left in it. The child's peak is the
    // whole of what the import took, a fresh process (the runtime, the database library) included.
    const root = join(tmp, "bigB");
    const child = Bun.spawn(
      [process.execPath, "-e", `const { loadConfig } = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))}); const { importHistory } = await import(${JSON.stringify(join(import.meta.dir, "transfer.ts"))}); const cfg = loadConfig(JSON.parse(process.env.IMPORT_ENV)); await importHistory(cfg, process.env.IMPORT_FILE); console.log(JSON.stringify({ peakKb: Number(/VmHWM:\\s+(\\d+) kB/.exec(require("node:fs").readFileSync("/proc/self/status", "utf8"))?.[1]) }));`],
      { env: { ...process.env, IMPORT_FILE: out, IMPORT_ENV: JSON.stringify({ SWITCHBOARD_HOME: join(root, "sb"), SWITCHBOARD_CLAUDE_PROJECTS: join(root, "claude", "projects"), SWITCHBOARD_CODEX_HOME: join(root, "codex"), SWITCHBOARD_KNOWLEDGE: join(root, "Knowledge"), SWITCHBOARD_PORT: "0" }) }, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(0);
    expect(statSync(join(root, "Knowledge", "big.bin")).size).toBe(200 * 1024 * 1024);
    const peakMb = (JSON.parse(stdout.trim().split("\n").pop()!) as { peakKb: number }).peakKb / 1024;
    expect(peakMb).toBeLessThan(200); // reading it whole takes the package and its unpacked copy: over 600
    rmSync(out, { force: true });
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  test("import round-trips file names with voiced kana as they are (NFC), which macOS tar would have written as NFD", async () => {
    const { cfg } = fakeHistory(join(tmp, "na"));
    const name = "タスクに添付ができない.md".normalize("NFC");
    mkdirSync(join(cfg.knowledgeDir, "notes"));
    writeFileSync(join(cfg.knowledgeDir, "notes", name), "が\n");
    const out = join(tmp, "na.tar.zst");
    const m = await exportHistory(cfg, out);
    expect(Object.keys(m.files)).toContain(`knowledge/notes/${name}`);
    const b = emptyHome(join(tmp, "nb"));
    await importHistory(b, out);
    const placed = readdirSync(join(b.knowledgeDir, "notes"));
    expect(placed).toEqual([name]);
    expect(placed[0]?.normalize("NFC")).toBe(placed[0]); // not only equal on a normalization-insensitive disk
  });

  test("import fills a folder that already exists and is empty without removing it (a mount point cannot be removed)", async () => {
    const { cfg } = fakeHistory(join(tmp, "fillA"));
    const out = join(tmp, "fillA.tar.zst");
    await exportHistory(cfg, out);
    const b = emptyHome(join(tmp, "fillB"));
    const folders = [b.claudeProjectsDir, join(b.codexHome, "sessions"), b.attachmentsDir, b.knowledgeDir];
    for (const f of folders) mkdirSync(f, { recursive: true });
    const inodes = folders.map((f) => statSync(f).ino);
    await importHistory(b, out);
    expect(folders.map((f) => statSync(f).ino)).toEqual(inodes);
    for (const [from, to] of [[cfg.claudeProjectsDir, b.claudeProjectsDir], [join(cfg.codexHome, "sessions"), join(b.codexHome, "sessions")], [cfg.attachmentsDir, b.attachmentsDir], [cfg.knowledgeDir, b.knowledgeDir]] as const) {
      expect(snapshot(to)).toEqual(snapshot(from));
    }
  });

  test("import replaces a folder that is a link to nothing, as before it filled folders", async () => {
    const { cfg } = fakeHistory(join(tmp, "danglingA"));
    const out = join(tmp, "danglingA.tar.zst");
    await exportHistory(cfg, out);
    const b = emptyHome(join(tmp, "danglingB"));
    mkdirSync(join(b.knowledgeDir, ".."), { recursive: true });
    symlinkSync(join(tmp, "danglingB-not-there"), b.knowledgeDir);
    await importHistory(b, out);
    expect(snapshot(b.knowledgeDir)).toEqual(snapshot(cfg.knowledgeDir));
  });

  test("import restores permission bits and empty folders, so a Knowledge git repository still works", async () => {
    const { cfg } = fakeHistory(join(tmp, "pa"));
    const transcript = join(cfg.claudeProjectsDir, "-Users-dev-repo", "a.jsonl");
    chmodSync(transcript, 0o600);
    writeFileSync(join(cfg.knowledgeDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    chmodSync(join(cfg.knowledgeDir, ".git", "hooks", "pre-commit"), 0o755);
    const out = join(tmp, "pa.tar.zst");
    const m = await exportHistory(cfg, out);
    const b = emptyHome(join(tmp, "pb"));
    await importHistory(b, out);
    expect(statSync(join(b.claudeProjectsDir, "-Users-dev-repo", "a.jsonl")).mode & 0o777).toBe(0o600);
    expect(statSync(join(b.knowledgeDir, ".git", "hooks", "pre-commit")).mode & 0o777).toBe(0o755);
    const knowledgeEmpty = m.emptyDirs.filter((d) => d.startsWith("knowledge/"));
    expect(knowledgeEmpty.length).toBeGreaterThan(0);
    for (const d of knowledgeEmpty) expect(readdirSync(join(b.knowledgeDir, d.slice("knowledge/".length)))).toEqual([]);
    expect(Bun.spawnSync(["git", "-C", b.knowledgeDir, "rev-parse", "--git-dir"]).exitCode).toBe(0);
  });

  test("import checks every file, sha256 and count in the manifest on its own", async () => {
    const { cfg } = fakeHistory(join(tmp, "va"));
    const out = join(tmp, "va.tar.zst");
    await exportHistory(cfg, out);
    /** Unpack, change one thing, pack again (a readable package whose contents disagree with its manifest). */
    const tamper = async (name: string, edit: (dir: string) => void) => {
      const dir = join(tmp, `va-${name}`, "x");
      unpack(out, dir);
      edit(dir);
      const file = join(tmp, `va-${name}.tar.zst`);
      await writeTarZst(file, walk(dir).map((f) => ({ name: f, path: join(dir, f) })));
      return file;
    };
    const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
    const cases: Array<[string, (dir: string) => void, RegExp]> = [
      ["sha", (d) => writeFileSync(join(d, "claude/projects/-Users-dev-repo/a.jsonl"), '{"type":"changed"}\n'), /a\.jsonl sha256 differs/],
      ["extra", (d) => writeFileSync(join(d, "attachments/extra.txt"), "x"), /extra\.txt is not in the manifest/],
      ["missing", (d) => unlinkSync(join(d, "codex/sessions/2026/x.jsonl")), /x\.jsonl is missing/],
      ["emptydir", (d) => writeFileSync(join(d, "manifest.json"), JSON.stringify({ ...manifestOf(d), emptyDirs: ["../outside"] })), /outside the package/],
      ["count", (d) => writeFileSync(join(d, "manifest.json"), JSON.stringify({ ...manifestOf(d), counts: { ...manifestOf(d).counts, tasks: 3 } })), /tasks 2 ≠ 3/],
    ];
    for (const [name, edit, message] of cases) {
      const b = emptyHome(join(tmp, `vb-${name}`));
      await expect(importHistory(b, await tamper(name, edit))).rejects.toThrow(message);
      expect(readdirSync(b.home)).toEqual([]);
      expect(existsSync(b.claudeProjectsDir)).toBe(false);
    }
    // A link (or folder) entry is refused: only plain files are unpacked, so nothing unverified is placed and no link is made.
    const b = emptyHome(join(tmp, "vb-symlink"));
    const dir = join(tmp, "va-symlink", "x");
    unpack(out, dir);
    symlinkSync("/etc/hosts", join(dir, "attachments/link"));
    const tarred = Bun.spawnSync(["tar", "-cf", "-", "-C", dir, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const linked = join(tmp, "va-symlink.tar.zst");
    writeFileSync(linked, Bun.zstdCompressSync(tarred.stdout));
    await expect(importHistory(b, linked)).rejects.toThrow(/manifest mismatch.*not a plain file/);
    expect(readdirSync(b.home)).toEqual([]);
  });

  test("import refuses a HOME that already has history", async () => {
    const { cfg } = fakeHistory(join(tmp, "ea"));
    const out = join(tmp, "ea.tar.zst");
    await exportHistory(cfg, out);
    const { cfg: other } = fakeHistory(join(tmp, "eb"));
    const before = snapshot(join(tmp, "eb"));
    await expect(importHistory(other, out)).rejects.toThrow(/already has tasks/);
    expect(snapshot(join(tmp, "eb"))).toEqual(before);

    const c = emptyHome(join(tmp, "ec"));
    mkdirSync(join(c.codexHome, "sessions"), { recursive: true });
    writeFileSync(join(c.codexHome, "sessions", "mine.jsonl"), "{}\n");
    await expect(importHistory(c, out)).rejects.toThrow(/is not empty/);
    expect(existsSync(c.dbPath)).toBe(false);
  });

  test.skipIf(!Bun.which("age"))("export --encrypt needs the identity to import", async () => {
    const key = join(tmp, "age-key.txt");
    expect(Bun.spawnSync(["age-keygen", "-o", key]).exitCode).toBe(0);
    const recipient = Bun.spawnSync(["age-keygen", "-y", key]).stdout.toString().trim();
    const { cfg } = fakeHistory(join(tmp, "ka"));
    const out = join(tmp, "ka.tar.zst.age");
    await exportHistory(cfg, out, { encryptTo: recipient });
    expect(() => Bun.zstdDecompressSync(readFileSync(out))).toThrow();

    const b = emptyHome(join(tmp, "kb"));
    await expect(importHistory(b, out)).rejects.toThrow(/--identity/);
    const wrong = join(tmp, "age-wrong.txt");
    Bun.spawnSync(["age-keygen", "-o", wrong]);
    await expect(importHistory(b, out, { identity: wrong })).rejects.toThrow(/age failed/);
    expect(existsSync(b.dbPath)).toBe(false);
    const m = await importHistory(b, out, { identity: key });
    expect(m.counts.tasks).toBe(2);
  });

  test("the CLI stops when --encrypt or --identity has no value instead of writing a plaintext package", () => {
    const { env } = fakeHistory(join(tmp, "cli"));
    const main = join(import.meta.dir, "main.ts");
    const out = join(tmp, "cli.tar.zst");
    for (const argv of [["export", out, "--encrypt", "--x"], ["import", out, "--identity"]]) {
      const r = Bun.spawnSync([process.execPath, main, ...argv], { env: { ...process.env, ...env } });
      expect(r.exitCode).toBe(2);
    }
    expect(existsSync(out)).toBe(false);
  }, 30_000); // two `bun main.ts` processes: over the 5 s default on a loaded machine
});

/** A runner that records how it was started and finishes each turn at once. */
function recordingAdapter(starts: StartOptions[], extra: (opts: StartOptions) => AgentEvent[] = () => []): RunnerAdapter {
  return {
    id: "claude",
    async detect() {
      return { available: true, version: "fake" };
    },
    start(opts, emit) {
      starts.push(opts);
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? "new-session", cwd: opts.cwd });
        for (const ev of extra(opts)) emit(ev);
        emit({ t: "session.end", status: "ok", summary: "ok" });
      });
      return { send() {}, respondPermission() {}, abort: async () => {}, close: async () => {}, exited: Promise.resolve(0) };
    },
  };
}

describe("after a migration", () => {
  test("a migrated task resumes the runner session; a task whose cwd is gone lists but fails to send", async () => {
    const { cfg } = fakeHistory(join(tmp, "ma"));
    const repo = join(tmp, "ma-repo"); // stands in for the same absolute path cloned on the new machine
    mkdirSync(repo);
    const db = new Db(cfg.dbPath);
    db.insertTask({ ...task("ok", repo), runnerSessionId: "sess-1" });
    db.insertTask(task("gone", "/nonexistent/repo"));
    db.appendEvent("ok", { t: "message.delta", role: "assistant", text: "earlier answer" });
    db.appendEvent("gone", { t: "message.delta", role: "assistant", text: "answer from a worktree" });
    db.close();
    const out = join(tmp, "ma.tar.zst");
    await exportHistory(cfg, out);
    const b = emptyHome(join(tmp, "mb"));
    await importHistory(b, out);

    const starts: StartOptions[] = [];
    const core = await startServer({ ...b, historyPollMs: 0 }, [recordingAdapter(starts)], { port: 0, selfdevChecks: false });
    const base = `http://127.0.0.1:${core.server.port}`;
    const send = (id: string) => fetch(`${base}/api/tasks/${id}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "続けて" }) });
    try {
      const listed = (await fetch(`${base}/api/tasks`).then((r) => r.json())) as Task[];
      expect(listed.map((t) => t.id).sort()).toEqual(["gone", "ok", "t1", "t2"]);
      type Detail = { task: Task; events: Array<{ ev: { t: string; text?: string } }> };
      const texts = async (id: string) => ((await fetch(`${base}/api/tasks/${id}`).then((r) => r.json())) as Detail).events.map((e) => e.ev.text);
      expect(await texts("gone")).toContain("answer from a worktree");
      expect(await texts("ok")).toContain("earlier answer");
      const diff = await fetch(`${base}/api/tasks/gone/diff`);
      expect(diff.status).toBe(200);
      expect(await diff.json()).toEqual([]);

      expect((await send("ok")).status).toBe(200);
      expect(starts.length).toBe(1);
      expect(starts[0]?.resumeSessionId).toBe("sess-1");
      expect(starts[0]?.cwd).toBe(repo);

      const refused = await send("gone");
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toContain("/nonexistent/repo");
      expect(starts.length).toBe(1); // no runner is started in a folder that does not exist
      const gone = (await fetch(`${base}/api/tasks/gone`).then((r) => r.json())) as Detail;
      expect(gone.task.status).toBe("error");
      expect(gone.events.some((e) => e.ev.t === "status" && e.ev.text?.includes("/nonexistent/repo"))).toBe(true);
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
    } finally {
      await core.stop();
    }
  });
  test("diff API returns snapshot rows for a removed worktree", async () => {
    const cfg = emptyHome(join(tmp, "snap"));
    const db = new Db(cfg.dbPath);
    db.insertTask(task("snap", "/nonexistent-snap/repo"));
    // the Task wrote into a worktree that is gone now: a `removed` row, and the copy taken while it existed
    db.appendEvent("snap", { t: "tool.call", id: "w", name: "Write", input: { file_path: "/nonexistent-snap-wt/wt/n.md" }, summary: "" });
    db.putTaskDiffSnapshot("snap", { at: 1234, files: [{ path: "/nonexistent-snap-wt/wt/n.md", rel: "n.md", stat: "new", diff: "+note", source: "worktree", root: "/nonexistent-snap-wt/wt", at: 1234 }] });
    db.close();
    const core = await startServer({ ...cfg, historyPollMs: 0 }, [recordingAdapter([])], { port: 0, selfdevChecks: false });
    try {
      const rows = (await fetch(`http://127.0.0.1:${core.server.port}/api/tasks/snap/diff`).then((r) => r.json())) as Array<{ source: string; rel: string; diff: string; at?: number }>;
      expect(rows.map((r) => r.source)).toEqual(["removed", "snapshot"]);
      expect(rows[1]).toMatchObject({ rel: "n.md", diff: "+note", at: 1234 });
    } finally {
      await core.stop();
    }
  });
  test("snapshot is taken at the end of a turn", async () => {
    const cfg = emptyHome(join(tmp, "snapturn"));
    const repo = join(tmp, "snapturn-repo");
    mkdirSync(repo);
    const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const db = new Db(cfg.dbPath);
    db.insertTask({ ...task("turn", repo), runnerSessionId: "sess-turn" });
    db.close();
    const adapter = recordingAdapter([], (o) => {
      writeFileSync(join(o.cwd, "a.txt"), "two\n");
      return [{ t: "tool.call", id: "w", name: "Write", input: { file_path: join(o.cwd, "a.txt") }, summary: "" }];
    });
    const core = await startServer({ ...cfg, historyPollMs: 0 }, [adapter], { port: 0, selfdevChecks: false });
    try {
      const base = `http://127.0.0.1:${core.server.port}`;
      expect((await fetch(`${base}/api/tasks/turn/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "go" }) })).status).toBe(200);
      const read = new Db(cfg.dbPath);
      try {
        for (let i = 0; i < 100 && !read.getTaskDiffSnapshot("turn"); i++) await Bun.sleep(50);
        const snap = read.getTaskDiffSnapshot("turn");
        expect(snap?.files.map((f) => f.rel)).toEqual(["a.txt"]);
      } finally {
        read.close();
      }
    } finally {
      await core.stop();
    }
  });
});
