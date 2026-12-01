// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope, StagedChange, Task, TaskDiffFile } from "@switchboard/protocol";
import { capSnapshot, collectTaskDiff, mergeSnapshot, touchedPaths, withSnapshot } from "./taskdiff.ts";

let root: string;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: gitEnv });
const env = (ev: EventEnvelope["ev"], seq: number): EventEnvelope => ({ taskId: "t", seq, ts: 0, ev });
const task = (cwd: string, scope: string[] = [cwd]): Task => ({ id: "t", workspaceId: null, title: "", runner: "claude", cwd, scope, status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 0, createdAt: 0, updatedAt: 0 });

beforeAll(() => {
  // tmpdir() is a symlink on macOS (/var → /private/var): the collector must canonicalize roots and paths alike
  root = mkdtempSync(join(tmpdir(), "sb-diff-"));
  git(root, ["init", "-q"]);
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "pkg", "sub"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "one\ntwo\n");
  writeFileSync(join(root, "src", "日本 語.ts"), "こんにちは\n");
  writeFileSync(join(root, "pkg", "sub", "x.ts"), "x\n");
  writeFileSync(join(root, "README.md"), "# r\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "init"]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("task diff", () => {
  test("touchedPaths collects write-class tool calls (incl. NotebookEdit) and artifacts, resolving relative paths against the scope root", () => {
    const paths = touchedPaths(
      [
        env({ t: "tool.call", id: "1", name: "Write", input: { file_path: join(root, "x.ts") }, summary: "" }, 1),
        env({ t: "tool.call", id: "2", name: "Read", input: { file_path: join(root, "ignored.ts") }, summary: "" }, 2),
        env({ t: "tool.call", id: "3", name: "fileChange", input: { changes: [{ path: "rel/y.ts" }] }, summary: "" }, 3),
        env({ t: "tool.call", id: "4", name: "NotebookEdit", input: { notebook_path: "nb.ipynb" }, summary: "" }, 4),
        env({ t: "artifact", kind: "diff", path: "src/a.ts" }, 5),
      ],
      [root],
    );
    const real = realpathSync(root);
    expect([...paths].sort()).toEqual([join(real, "nb.ipynb"), join(real, "rel/y.ts"), join(real, "src/a.ts"), join(real, "x.ts")].sort());
  });

  test("collects working-tree changes of touched files (modified, new, non-ASCII names) and pending staged writes, with editor-ready absolute paths", async () => {
    writeFileSync(join(root, "src", "a.ts"), "one\nTWO\nthree\n");
    writeFileSync(join(root, "src", "new.ts"), "fresh\n");
    writeFileSync(join(root, "src", "日本 語.ts"), "さようなら\n");
    writeFileSync(join(root, "README.md"), "# changed but not touched by the task\n");
    const events = [env({ t: "artifact", kind: "diff", path: join(root, "src", "a.ts") }, 1), env({ t: "tool.call", id: "w", name: "Write", input: { file_path: "src/new.ts" }, summary: "" }, 2), env({ t: "artifact", kind: "diff", path: "src/日本 語.ts" }, 3)];
    const staged: StagedChange[] = [{ id: "stg_1", taskId: "t", path: join(root, "src", "b.ts"), rel: "src/b.ts", kind: "write", before: null, after: "b\n", status: "pending", ts: 0, decidedAt: null, diff: "--- staged ---", stat: "+1 −0" }];
    const files = await collectTaskDiff(task(root), events, staged);
    expect(files.map((f) => [f.source, f.rel])).toEqual([
      ["staging", "src/b.ts"],
      ["worktree", "src/a.ts"],
      ["worktree", "src/日本 語.ts"],
      ["worktree", "src/new.ts"],
    ]);
    expect(files[1]!.stat).toBe("+2 −1");
    expect(files[1]!.diff).toContain("-two\n+TWO\n+three");
    expect(files[2]!.diff).toContain("+さようなら");
    expect(files[3]!.stat).toBe("new");
    expect(files[3]!.diff).toContain("+fresh");
    expect(files[1]!.path).toBe(join(realpathSync(root), "src", "a.ts"));
    // nothing named in the transcript → everything changed in the tree, README included
    const all = await collectTaskDiff(task(root), [], []);
    expect(all.map((f) => f.rel).sort()).toEqual(["README.md", "src/a.ts", "src/new.ts", "src/日本 語.ts"].sort());
  });

  test("a scope root that is a subdirectory of the repository sees only its own changes, with paths relative to the root", async () => {
    writeFileSync(join(root, "pkg", "sub", "x.ts"), "x\ny\n");
    const sub = join(root, "pkg");
    const files = await collectTaskDiff(task(sub), [], []);
    expect(files.map((f) => f.rel)).toEqual(["sub/x.ts"]);
    expect(files[0]!.stat).toBe("+1 −0");
    expect(files[0]!.diff).toContain("+y");
  });

  test("a repository without commits diffs against the empty tree; a non-git root contributes nothing", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "sb-fresh-"));
    try {
      git(fresh, ["init", "-q"]);
      writeFileSync(join(fresh, "a.txt"), "hello\n");
      git(fresh, ["add", "a.txt"]);
      const files = await collectTaskDiff(task(fresh), [], []);
      expect(files.map((f) => f.rel)).toEqual(["a.txt"]);
      expect(files[0]!.diff).toContain("+hello");
      const plain = mkdtempSync(join(tmpdir(), "sb-plain-"));
      try {
        expect(await collectTaskDiff(task(plain), [], [])).toEqual([]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  test("files written in a worktree outside the scope are listed relative to its top", async () => {
    const scope = mkdtempSync(join(tmpdir(), "sb-scope-"));
    const wt = join(mkdtempSync(join(tmpdir(), "sb-wt-")), "wt");
    try {
      git(root, ["worktree", "add", "-q", "--detach", wt]);
      mkdirSync(join(wt, "docs"));
      writeFileSync(join(wt, "docs", "n.md"), "note\n");
      const events = [env({ t: "tool.call", id: "w", name: "Write", input: { file_path: join(wt, "docs", "n.md") }, summary: "" }, 1)];
      const files = await collectTaskDiff(task(scope), events, []);
      expect(files.map((f) => [f.source, f.rel, f.stat])).toEqual([["worktree", "docs/n.md", "new"]]);
      expect(files[0]!.path).toBe(join(realpathSync(wt), "docs", "n.md"));
    } finally {
      git(root, ["worktree", "remove", "--force", wt]);
      rmSync(scope, { recursive: true, force: true });
      rmSync(join(wt, ".."), { recursive: true, force: true });
    }
  });

  test("a write elsewhere in the repository that holds a subdirectory scope is listed relative to the repository top", async () => {
    const repo = mkdtempSync(join(tmpdir(), "sb-sub-"));
    try {
      git(repo, ["init", "-q"]);
      mkdirSync(join(repo, "pkg"));
      mkdirSync(join(repo, "docs"));
      writeFileSync(join(repo, "pkg", "p.ts"), "p\n");
      writeFileSync(join(repo, "docs", "a.md"), "a\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-qm", "init"]);
      writeFileSync(join(repo, "pkg", "p.ts"), "p\nq\n");
      writeFileSync(join(repo, "docs", "a.md"), "a\nb\n");
      const events = [
        env({ t: "tool.call", id: "p", name: "Edit", input: { file_path: join(repo, "pkg", "p.ts") }, summary: "" }, 1),
        env({ t: "tool.call", id: "d", name: "Edit", input: { file_path: join(repo, "docs", "a.md") }, summary: "" }, 2),
      ];
      const files = await collectTaskDiff(task(join(repo, "pkg")), events, []);
      expect(files.map((f) => [f.source, f.rel])).toEqual([["worktree", "p.ts"], ["worktree", "docs/a.md"]]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("committed since the fork point from origin/HEAD are listed with the uncommitted ones; without a remote the base stays HEAD", async () => {
    const base = mkdtempSync(join(tmpdir(), "sb-fork-"));
    const scope = mkdtempSync(join(tmpdir(), "sb-scope-"));
    try {
      const bare = join(base, "remote.git");
      const work = join(base, "work");
      git(base, ["init", "-q", "--bare", bare]);
      git(base, ["clone", "-q", bare, work]);
      writeFileSync(join(work, "a.txt"), "a\n");
      writeFileSync(join(work, "b.txt"), "b\n");
      git(work, ["add", "."]);
      git(work, ["commit", "-qm", "init"]);
      git(work, ["push", "-q", "origin", "HEAD"]);
      git(work, ["remote", "set-head", "origin", git(work, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.toString().trim()]);
      git(work, ["checkout", "-qb", "topic"]);
      writeFileSync(join(work, "a.txt"), "a\nA\n");
      git(work, ["commit", "-qam", "committed change"]);
      writeFileSync(join(work, "b.txt"), "b\nB\n");
      const events = ["a.txt", "b.txt"].map((n, i) => env({ t: "tool.call", id: n, name: "Edit", input: { file_path: join(work, n) }, summary: "" }, i + 1));
      const files = await collectTaskDiff(task(scope), events, []);
      expect(files.map((f) => [f.rel, f.stat]).sort()).toEqual([["a.txt", "+1 −0"], ["b.txt", "+1 −0"]]);
      // the scope itself keeps comparing with HEAD, so a Task that wrote nothing sees what it saw before
      expect((await collectTaskDiff(task(work), [], [])).map((f) => f.rel)).toEqual(["b.txt"]);
      git(work, ["remote", "remove", "origin"]);
      expect((await collectTaskDiff(task(scope), events, [])).map((f) => f.rel)).toEqual(["b.txt"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(scope, { recursive: true, force: true });
    }
  });

  test("removed worktree is reported, scratch under tmpdir is not", async () => {
    const scope = mkdtempSync(join(tmpdir(), "sb-scope-"));
    const parent = mkdtempSync(join(tmpdir(), "sb-gone-"));
    const scratchDir = mkdtempSync(join(tmpdir(), "sb-scratch-"));
    const wt = join(parent, "wt");
    try {
      git(root, ["worktree", "add", "-q", "--detach", wt]);
      writeFileSync(join(wt, "n.md"), "note\n");
      const events = [env({ t: "tool.call", id: "w", name: "Write", input: { file_path: join(wt, "n.md") }, summary: "" }, 1), env({ t: "tool.call", id: "s", name: "Write", input: { file_path: join(scratchDir, "gone", "tmp.txt") }, summary: "" }, 2)];
      git(root, ["worktree", "remove", "--force", wt]);
      const real = realpathSync(parent);
      // tmp classification is injected: the test's worktree lives under tmpdir() itself
      const files = await collectTaskDiff(task(scope), events, [], [realpathSync(scratchDir)]);
      expect(files.map((f) => [f.source, f.path, f.rel, f.stat, f.diff])).toEqual([["removed", join(real, "wt"), join(real, "wt"), "", ""]]);
      // with tmpdir() as the scratch place, nothing under it is reported
      expect(await collectTaskDiff(task(scope), events, [], [tmpdir()])).toEqual([]);
    } finally {
      rmSync(scope, { recursive: true, force: true });
      rmSync(parent, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
  const row = (root: string, rel: string, diff = "d"): TaskDiffFile => ({ path: join(root, rel), rel, stat: "+1 −0", diff, source: "worktree", root });

  test("snapshot merges the live diff", () => {
    const live = [row(root, "a.ts"), { path: "/p", rel: "p", stat: "", diff: "x", source: "staging" as const }, { path: "/gone", rel: "/gone", stat: "", diff: "", source: "removed" as const }];
    const s = mergeSnapshot(null, live, 100);
    expect(s.at).toBe(100);
    expect(s.files.map((f) => [f.source, f.rel, f.root, f.at])).toEqual([["worktree", "a.ts", root, 100]]); // staging and removed rows are not copied
    // a second copy replaces the live rows of a place that still exists
    const s2 = mergeSnapshot(s, [row(root, "b.ts")], 200);
    expect(s2.files.map((f) => [f.rel, f.at])).toEqual([["b.ts", 200]]);
  });

  test("snapshot keeps a removed place", () => {
    const gone = join(tmpdir(), "sb-snapshot-never-existed");
    const first = mergeSnapshot(null, [row(root, "a.ts"), row(gone, "w.ts", "old diff")], 100);
    // the place is removed: only the live rows of the other place are seen, the removed one's rows stay as they were
    const second = mergeSnapshot(first, [row(root, "a.ts")], 200);
    expect(second.files.map((f) => [f.rel, f.diff, f.at])).toEqual([["a.ts", "d", 200], ["w.ts", "old diff", 100]]);
    const shown = withSnapshot([{ path: gone, rel: gone, stat: "", diff: "", source: "removed" }, row(root, "a.ts")], second);
    expect(shown.map((f) => [f.source, f.rel, f.at])).toEqual([["removed", gone, undefined], ["snapshot", "w.ts", 100], ["worktree", "a.ts", undefined]]);
    // the copied rows follow their removed row directly, before the next live row
    expect(shown.findIndex((f) => f.source === "snapshot")).toBe(shown.findIndex((f) => f.source === "removed") + 1);
    // a place that is not removed never gets copied rows
    expect(withSnapshot([row(root, "a.ts")], second).map((f) => f.source)).toEqual(["worktree"]);
    expect(withSnapshot([row(root, "a.ts")], null).length).toBe(1);
    // a removed place in a Task's own temp area (`quiet`): shown with the rows saved under it, dropped when nothing was saved (scratch that was cleaned up)
    const removedRow = { path: gone, rel: gone, stat: "", diff: "", source: "removed" as const };
    expect(withSnapshot([removedRow], second, [gone]).map((f) => f.source)).toEqual(["removed", "snapshot"]);
    expect(withSnapshot([removedRow, row(root, "a.ts")], null, [gone]).map((f) => f.source)).toEqual(["worktree"]);
    expect(withSnapshot([removedRow], mergeSnapshot(null, [row(root, "a.ts")], 1), [gone]).length).toBe(0);
    // the area named through a link (a daemon home that is one) is the same area: a removed row's path is a real path
    const base = realpathSync(mkdtempSync(join(tmpdir(), "sb-snapshot-link-")));
    try {
      mkdirSync(join(base, "area"));
      symlinkSync(join(base, "area"), join(base, "link"));
      expect(withSnapshot([{ ...removedRow, path: join(base, "area", "work.X"), rel: "work.X" }], null, [join(base, "link")]).length).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
    // elsewhere a removed place keeps its row, saved rows or not
    expect(withSnapshot([removedRow], null, []).map((f) => f.source)).toEqual(["removed"]);
  });

  test("snapshot cap", () => {
    const big = (rel: string, n: number) => row(root, rel, "x".repeat(n));
    const s = capSnapshot({ at: 1, files: [big("small", 100), big("huge", 5000), big("mid", 1500)] }, 3000);
    expect(Buffer.byteLength(JSON.stringify(s.files))).toBeLessThanOrEqual(3000);
    const by = (rel: string) => s.files.find((f) => f.rel === rel)!;
    expect(by("huge").diff.endsWith("… (snapshot truncated)")).toBe(true);
    expect(by("small").diff).toBe("x".repeat(100));
    // many small rows that are over the limit on their own: the oldest go, one row says how many
    const many = Array.from({ length: 50 }, (_, i) => ({ ...big(`f${i}`, 10), at: i }));
    const m = capSnapshot({ at: 100, files: many }, 3000);
    expect(Buffer.byteLength(JSON.stringify(m.files))).toBeLessThanOrEqual(3000);
    const note = m.files[m.files.length - 1]!;
    expect(note.rel).toMatch(/^… \d+ files dropped \(snapshot truncated\)$/);
    expect(m.files.length).toBeLessThan(50);
    expect(m.files.slice(0, -1).every((f) => (f.at ?? 0) >= 50 - (m.files.length - 1))).toBe(true); // the newest rows stay
    // rows of a place that is gone stay; rows of a place that still exists go first
    const alive = Array.from({ length: 30 }, (_, i) => ({ ...row("/alive", `a${i}`, "x".repeat(10)), at: 100 + i }));
    const lost = Array.from({ length: 10 }, (_, i) => ({ ...row("/lost", `l${i}`, "x".repeat(10)), at: i }));
    const c = capSnapshot({ at: 200, files: [...lost, ...alive] }, 3500, (p) => p === "/alive");
    expect(Buffer.byteLength(JSON.stringify(c.files))).toBeLessThanOrEqual(3500);
    expect(c.files.filter((f) => f.root === "/lost" && f.rel.startsWith("l")).length).toBe(10);
    const aliveNote = c.files.find((f) => f.root === "/alive" && f.rel.includes("files dropped"));
    expect(aliveNote).toBeDefined();
    expect(c.files.some((f) => f.root === "/lost" && f.rel.includes("files dropped"))).toBe(false);
    // the note carries the root, so it is shown under the removed place and survives the next copy
    const gone = join(tmpdir(), "sb-note-gone");
    const noted = capSnapshot({ at: 5, files: Array.from({ length: 40 }, (_, i) => row(gone, `n${i}`, "x")) }, 1500, () => false);
    const gnote = noted.files.find((f) => f.rel.includes("files dropped"))!;
    expect(gnote.root).toBe(gone);
    const shown = withSnapshot([{ path: gone, rel: gone, stat: "", diff: "", source: "removed" }], noted);
    expect(shown.some((f) => f.source === "snapshot" && f.rel.includes("files dropped"))).toBe(true);
    expect(mergeSnapshot(noted, [], 9, () => false).files.some((f) => f.rel.includes("files dropped"))).toBe(true);
    // cutting a copy that already has a note: one note per root, the counts add up, still under the limit
    const countOf = (x: { rel: string }) => Number(/^… (\d+) files dropped/.exec(x.rel)![1]);
    const once = capSnapshot({ at: 300, files: Array.from({ length: 50 }, (_, i) => ({ ...big(`g${i}`, 10), at: i })) }, 3000);
    const first = countOf(once.files.find((f) => f.rel.includes("files dropped"))!);
    const twice = capSnapshot({ at: 301, files: [...once.files, ...Array.from({ length: 30 }, (_, i) => ({ ...big(`h${i}`, 10), at: 200 + i }))] }, 3000);
    expect(Buffer.byteLength(JSON.stringify(twice.files))).toBeLessThanOrEqual(3000);
    const notes = twice.files.filter((f) => f.rel.includes("files dropped"));
    expect(notes.length).toBe(1);
    expect(countOf(notes[0]!)).toBeGreaterThan(first);
    expect(countOf(notes[0]!) + twice.files.length - 1).toBe(first + once.files.length - 1 + 30); // nothing is counted twice or lost
    // under the limit with an earlier note: the note stays as one row
    expect(capSnapshot(once, 1_000_000).files.filter((f) => f.rel.includes("files dropped")).map(countOf)).toEqual([first]);
    // under the limit: unchanged
    const same = { at: 1, files: [big("a", 10)] };
    expect(capSnapshot(same, 1_000_000)).toEqual(same);
  });
});
