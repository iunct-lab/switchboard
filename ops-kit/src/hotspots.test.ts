// test-reads: ops-kit/src/cli.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "./cli.ts";
import type { StoredRecords } from "./backlog-client.ts";
import { formatHotspots, gitHotspots, kindOf, namedBy, newPathOf, sharedCandidates, sharedMarks, storedNamed } from "./hotspots.ts";

let repo: string;
let prev: string;

const sh = (...cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { cwd: repo, stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr}`);
};
const write = (rel: string, body: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), body);
};
const commit = (msg: string) => {
  sh("git", "add", "-A");
  sh("git", "commit", "-qm", msg);
};
const lines = (n: number, tag: string) => Array.from({ length: n }, (_, j) => `${tag}-${j}`).join("\n") + "\n";

/**
 * Commits in a fixed order:
 * - src/grow.ts: 8 commits, one line appended each (a candidate)
 * - src/shared.ts: 4 commits, one line appended each (in sharedFiles, so marked and not a candidate)
 * - src/rewrite.ts: 3 commits, each rewriting 100 lines (not a candidate)
 * - test/grow.test.ts: 2 commits (a test)
 * - docs/notes.md: 1 commit (a doc)
 */
const seed = () => {
  for (let i = 1; i <= 8; i++) {
    write("src/grow.ts", lines(i, "g"));
    if (i <= 4) write("src/shared.ts", lines(i, "s"));
    if (i <= 3) write("src/rewrite.ts", lines(100, `r${i}`));
    if (i <= 2) write("test/grow.test.ts", lines(20, `t${i}`));
    if (i === 1) write("docs/notes.md", lines(5, "d"));
    commit(`c${i}`);
  }
};

const cli = async (...args: string[]) => cliWith({}, ...args);
const cliWith = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const out: string[] = [];
  const code = await main(["hotspots", ...args], undefined, (s) => out.push(s), (s) => out.push(s), undefined, env);
  return { code, text: out.join("\n") };
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "hotspots.test."));
  prev = process.cwd();
  sh("git", "init", "-q", "-b", "main");
  sh("git", "config", "user.email", "dev@example.com");
  sh("git", "config", "user.name", "Dev");
  process.chdir(repo);
});

afterEach(() => {
  process.chdir(prev);
  rmSync(repo, { recursive: true, force: true });
});

test("the rows are sorted by commits, with the kind of each file", () => {
  seed();
  const rows = gitHotspots(repo, { days: 30 });
  expect(rows.map((r) => [r.path, r.kind, r.commits])).toEqual([
    ["src/grow.ts", "code", 8],
    ["src/shared.ts", "code", 4],
    ["src/rewrite.ts", "code", 3],
    ["test/grow.test.ts", "test", 2],
    ["docs/notes.md", "doc", 1],
  ]);
  const grow = rows.find((r) => r.path === "src/grow.ts")!;
  expect(grow.lines).toBe(8);
  expect(grow.medianLines).toBe(1);
  const rewrite = rows.find((r) => r.path === "src/rewrite.ts")!;
  expect(rewrite.medianLines).toBe(200);
});

test("the kinds and the new name of a rename", () => {
  expect(kindOf("src/a.test.ts")).toBe("test");
  expect(kindOf("pkg/tests/x.ts")).toBe("test");
  expect(kindOf("docs/design/x.ts")).toBe("doc");
  expect(kindOf("README.md")).toBe("doc");
  expect(kindOf("src/app.ts")).toBe("code");
  expect(newPathOf("apps/{rail.test.tsx => rail.test.ts}")).toBe("apps/rail.test.ts");
  expect(newPathOf("a/old.ts => b/new.ts")).toBe("b/new.ts");
  expect(newPathOf("dir/{ => sub}/x.ts")).toBe("dir/sub/x.ts");
});

test("only the file that gains a line per commit is a candidate; the shared file is marked, not a candidate", () => {
  seed();
  const rows = gitHotspots(repo, { days: 30 });
  const shared = ["src/shared.ts"];
  const marked = sharedMarks(rows, shared);
  expect(marked.filter((r) => r.shared).map((r) => r.path)).toEqual(["src/shared.ts"]);
  expect(sharedCandidates(rows, shared, 20).map((r) => r.path)).toEqual(["src/grow.ts"]);
});

test("the table shows the sections, the candidates and the condition", () => {
  seed();
  const rows = gitHotspots(repo, { days: 30 });
  const shared = ["src/shared.ts"];
  const candidates = sharedCandidates(rows, shared, 20);
  const text = formatHotspots(sharedMarks(rows, shared), { top: 20, candidates, days: 30, named: { reason: "test" } });
  expect(text).toContain("== コード");
  expect(text).toContain("== テスト");
  expect(text).toContain("== 文書");
  expect(text).toContain("src/shared.ts  [shared]");
  const afterCandidates = text.slice(text.indexOf("== 候補"));
  expect(afterCandidates).toContain("src/grow.ts");
  expect(afterCandidates).not.toContain("src/rewrite.ts");
  expect(text).toContain("候補の条件:");
});

test("the CLI exits 0 in a repository without ops.config.json, and the JSON rows match the table rows", async () => {
  seed();
  const json = join(repo, "out.json");
  const r = await cli("--days", "30", "--json", json);
  expect(r.code).toBe(0);
  const tableCount = r.text.split("== 候補")[0]!.split("\n").filter((l) => /^ *\d+ +\d+ {2}/.test(l)).length;
  const doc = JSON.parse(readFileSync(json, "utf8"));
  expect(doc.rows.length).toBe(tableCount);
  expect(doc.rows.length).toBe(5);
  expect(doc.rows.filter((r: { candidate: boolean }) => r.candidate).map((r: { path: string }) => r.path)).toEqual(["src/grow.ts", "src/shared.ts"]);
});

test("sharedFiles in ops.config.json marks the row in the table and in the JSON", async () => {
  seed();
  write("ops.config.json", JSON.stringify({ sharedFiles: ["src/shared.ts"] }));
  const json = join(repo, "out.json");
  const r = await cli("--json", json);
  expect(r.code).toBe(0);
  expect(r.text).toContain("src/shared.ts  [shared]");
  const doc = JSON.parse(readFileSync(json, "utf8"));
  expect(doc.rows.find((x: { path: string }) => x.path === "src/shared.ts").shared).toBe(true);
  expect(doc.candidates).toEqual(["src/grow.ts"]);
});

test("usage errors and an unreadable git history exit 2", async () => {
  seed();
  expect((await cli("--days", "0")).code).toBe(2);
  expect((await cli("--top", "x")).code).toBe(2);
  expect((await cli("--json")).code).toBe(2);
  const plain = mkdtempSync(join(tmpdir(), "hotspots.plain."));
  try {
    process.chdir(plain);
    expect((await cli()).code).toBe(2);
  } finally {
    process.chdir(repo);
    rmSync(plain, { recursive: true, force: true });
  }
});

// Every other command resolves a relative --config from the current directory; hotspots must too, not from the git toplevel
test("a relative --config given from a subdirectory still marks sharedFiles", async () => {
  const sub = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hotspots.cfg."));
  const run = (...cmd: string[]) => {
    const p = Bun.spawnSync(cmd, { cwd: sub, stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr}`);
  };
  const here = process.cwd();
  try {
    run("git", "init", "-q", "-b", "main");
    run("git", "config", "user.email", "dev@example.com");
    run("git", "config", "user.name", "Dev");
    mkdirSync(join(sub, "src"));
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(sub, "src/shared.ts"), "x\n".repeat(i));
      run("git", "add", "-A");
      run("git", "commit", "-qm", `c${i}`);
    }
    writeFileSync(join(sub, "ops.config.json"), JSON.stringify({ sharedFiles: ["src/shared.ts"] }));
    process.chdir(join(sub, "src"));
    const json = join(sub, "out.json");
    const code = await main(["--config", "../ops.config.json", "hotspots", "--json", json], undefined, () => {}, () => {}, undefined, {});
    expect(code).toBe(0);
    const doc = JSON.parse(readFileSync(json, "utf8"));
    expect(doc.rows.find((r: { path: string }) => r.path === "src/shared.ts").shared).toBe(true);
    expect(doc.candidates).toEqual([]);
  } finally {
    process.chdir(here);
    rmSync(sub, { recursive: true, force: true });
  }
});

/** A stored Issue as `readRecords` gives it; only the fields `namedBy` reads matter. */
const task = (number: number, body: string, createdAt: string, closedAt: string | null, labels = ["type:task"]) =>
  ({ number, body, labels, createdAt, closedAt }) as unknown as StoredRecords["issues"][number];
const DAY = 86_400_000;
const at = (day: number, hour: number) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString();

test("namedBy counts the Tasks per path in the window, and marks only paths with two Tasks open at once", () => {
  const top = [{ name: "src", dir: true }];
  const records = {
    top,
    issues: [
      task(1, "## 手順\n1. `src/a.ts`: 直す", iso(at(1, 10)), iso(at(1, 20))),
      task(2, "## 手順\n1. `src/a.ts`: 直す", iso(at(1, 15)), null),
      task(3, "## 手順\n1. `src/b.ts`: 直す", iso(at(3, 10)), iso(at(3, 12))),
      task(4, "## 手順\n1. `src/b.ts`: 直す", iso(at(4, 10)), iso(at(4, 12))),
      task(5, "## 検証\n- `src/c.ts` が通る", iso(at(2, 10)), null),
      task(6, "## 手順\n1. `src/a.ts`: 直す", iso(at(1, 10) - DAY), null), // before the window
      task(7, "## 手順\n1. `src/a.ts`: 直す", iso(at(2, 10)), null, ["bug"]), // not a Task
    ],
  };
  const named = namedBy(records, at(1, 0), at(10, 0));
  expect(named.get("src/a.ts")).toEqual({ tasks: 2, concurrent: true });
  expect(named.get("src/b.ts")).toEqual({ tasks: 2, concurrent: false });
  expect(named.has("src/c.ts")).toBe(false);
});

test("an open Task's interval runs to now, so it overlaps a later one", () => {
  const records = {
    top: [{ name: "src", dir: true }],
    issues: [task(1, "1. `src/a.ts`: x", iso(at(1, 10)), null), task(2, "1. `src/a.ts`: x", iso(at(5, 10)), iso(at(5, 11)))],
  };
  expect(namedBy(records, 0, at(6, 0)).get("src/a.ts")).toEqual({ tasks: 2, concurrent: true });
  expect(namedBy(records, 0, at(1, 11)).get("src/a.ts")).toEqual({ tasks: 2, concurrent: false });
});

test("the table adds the Tasks column and a * only on the concurrent row", () => {
  seed();
  const rows = gitHotspots(repo, { days: 30 });
  const named = new Map([["src/grow.ts", { tasks: 2, concurrent: true }], ["src/shared.ts", { tasks: 2, concurrent: false }]]);
  const text = formatHotspots(sharedMarks(rows, []), { top: 20, candidates: [], days: 30, named });
  expect(text).toContain("commits   lines Tasks 並列  path");
  const growLine = text.split("\n").find((l) => l.endsWith("src/grow.ts"))!;
  expect(growLine).toMatch(/ +2 +\* +src\/grow\.ts$/);
  const sharedLine = text.split("\n").find((l) => l.endsWith("src/shared.ts"))!;
  expect(sharedLine).not.toContain("*");
  expect(text).not.toContain("保存が無い");
});

test("without the stored records the table has no Task columns and says why", () => {
  seed();
  const rows = gitHotspots(repo, { days: 30 });
  const text = formatHotspots(sharedMarks(rows, []), { top: 20, candidates: [], days: 30, named: { reason: "アプリに届かない" } });
  expect(text).toContain("Task の名指し: 保存が無い（アプリに届かない）");
  expect(text).toContain("commits   lines  path");
  expect(text).not.toContain("Tasks");
});

test("storedNamed gives the reason when it cannot read the app's records", async () => {
  const named = await storedNamed({ BACKLOG_URL: "http://127.0.0.1:9" }, { root: repo, since: 0, now: 1 });
  expect(named).toHaveProperty("reason");
  const none = await storedNamed({}, { root: repo, since: 0, now: 1 });
  expect(none).toEqual({ reason: expect.stringContaining("BACKLOG_URL") });
});

test("the CLI with no stored records prints the git table and the reason, exits 0, and the JSON has null Task columns", async () => {
  seed();
  const json = join(repo, "named.json");
  const r = await cliWith({ BACKLOG_URL: "http://127.0.0.1:9" }, "--days", "30", "--json", json);
  expect(r.code).toBe(0);
  expect(r.text).toContain("Task の名指し: 保存が無い（");
  expect(r.text).toContain("== コード");
  const doc = JSON.parse(readFileSync(json, "utf8"));
  expect(typeof doc.namedReason).toBe("string");
  expect(doc.rows.every((x: { tasks: unknown; concurrent: unknown }) => x.tasks === null && x.concurrent === null)).toBe(true);
});

test("--workspace needs a value", async () => {
  expect((await cli("--workspace")).code).toBe(2);
});

test("storedNamed reads the records of the workspace --workspace names, even with GH_REPO set", async () => {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      asked.push(`${u.pathname}${u.search}`);
      if (u.pathname === "/syncs") return Response.json({ syncs: [{ workspaceId: "ws_other", repository: "o/other", syncedAt: 1, sync: { state: "ok" } }, { workspaceId: "ws_named", repository: "o/named", syncedAt: 1, sync: { state: "ok" } }] });
      if (u.pathname === "/records" && u.searchParams.get("workspaceId") === "ws_named")
        return Response.json({ top: [{ name: "src", dir: true }], issues: [task(1, "1. `src/a.ts`: x", iso(at(1, 10)), null)] });
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const named = await storedNamed({ BACKLOG_URL: `http://127.0.0.1:${server.port}`, GH_REPO: "o/other" }, { root: repo, workspace: "ws_named", since: 0, now: at(2, 0) });
    expect(named instanceof Map ? named.get("src/a.ts") : named).toEqual({ tasks: 1, concurrent: false });
    expect(asked).toContain("/records?workspaceId=ws_named");
  } finally {
    server.stop(true);
  }
});
