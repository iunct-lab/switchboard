// test-reads: none
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogChange, BacklogCommentData } from "@switchboard/protocol";
import { changeDiff, FOLD_LINES, pairParts, rawStatuses } from "./change-diff.ts";
import { localMergeMark } from "./change-tasks.ts";

// A throwaway repository: main with a.txt, a branch sb/2-x that adds b.txt (and a long file when asked).
let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function repo(lines: number) {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "switchboard.change-diff."));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  const base = git("rev-parse", "main");
  git("checkout", "-q", "-b", "sb/2-x");
  writeFileSync(join(dir, "b.txt"), "b\n");
  writeFileSync(join(dir, "long.txt"), Array.from({ length: lines }, (_, i) => `line ${i}\n`).join(""));
  git("add", "-A");
  git("commit", "-q", "-m", "b");
  const head = git("rev-parse", "sb/2-x");
  git("checkout", "-q", "main");
  return { dir, base, head, git };
}

const open = (head: string, base = "main"): BacklogChange => ({ head, base, mergeCommit: null, mergedAt: null, reviewedHead: null, pr: null, reportedAt: null });
const comment = (body: string): BacklogCommentData => ({ issue: 2, body, createdAt: "2026-01-01T00:00:00Z" });

test("an open change: the files its branch changes against the base, with the changed lines and the patch", async () => {
  const { dir } = repo(3);
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.error).toBeNull();
  expect(d.files.map((f) => [f.path, f.additions, f.deletions, f.oldPath, f.folded])).toEqual([["b.txt", 1, 0, null, false], ["long.txt", 3, 0, null, false]]);
  expect(d.files[0]!.patch).toContain("+b");
});

test("a merged change: the diff is what its merge record names (base..tip), even with the branch gone", async () => {
  const { dir, base, head, git } = repo(1);
  git("branch", "-D", "sb/2-x");
  const merged: BacklogChange = { ...open("sb/2-x"), mergeCommit: head, mergedAt: "2026-01-02T00:00:00Z" };
  const d = await changeDiff(dir, merged, [comment(localMergeMark(head, base))]);
  expect(d.error).toBeNull();
  expect(d.files.map((f) => f.path)).toEqual(["b.txt", "long.txt"]);
});

test("a branch that is gone says so; a merged change with no mark says so", async () => {
  const { dir, base, head } = repo(1);
  expect(await changeDiff(dir, open("sb/9-gone"), [])).toEqual({ files: [], error: "枝 sb/9-gone がありません" });
  expect(await changeDiff(dir, { ...open("sb/2-x"), mergeCommit: head }, [])).toEqual({ files: [], error: "マージの記録がありません" });
  expect((await changeDiff(dir, { ...open("sb/2-x"), mergeCommit: head }, [comment("the mark is not here")])).error).toBe("マージの記録がありません");
  void base;
});

test("a file over the fold line is sent folded; the one at the line is not", async () => {
  const { dir } = repo(FOLD_LINES + 1);
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.files.find((f) => f.path === "long.txt")).toMatchObject({ additions: FOLD_LINES + 1, folded: true });
  expect(d.files.find((f) => f.path === "b.txt")?.folded).toBe(false);
});

test("a file whose name is not ASCII or holds a space keeps its path", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, "メモ.md"), "x\n");
  writeFileSync(join(dir, "my file.txt"), "y\n");
  writeFileSync(join(dir, 'q"uote.txt'), "z\n");
  git("add", "-A");
  git("commit", "-q", "-m", "names");
  git("checkout", "-q", "main");
  expect((await changeDiff(dir, open("sb/2-x"), [])).files.map((f) => f.path).sort()).toEqual(["b.txt", "long.txt", "my file.txt", 'q"uote.txt', "メモ.md"]);
});

test("a merged change's diff is the mark that names its merge commit, not a later comment naming other commits", async () => {
  const { dir, git } = repo(1);
  const base = git("rev-parse", "main");
  const head = git("rev-parse", "sb/2-x");
  const merged: BacklogChange = { ...open("sb/2-x"), mergeCommit: head, mergedAt: "2026-01-02T00:00:00Z" };
  // a comment in the shape of the mark that names another range (main..main has nothing) does not replace it
  expect((await changeDiff(dir, merged, [comment(localMergeMark(head, base)), comment(localMergeMark(base, base))])).files.map((f) => f.path)).toEqual(["b.txt", "long.txt"]);
  expect((await changeDiff(dir, merged, [comment(localMergeMark(base, base))])).error).toBe("マージの記録がありません");
});

test("a name git still quotes keeps its non-ASCII characters, and an empty file with such a name keeps its path", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, 'メモ"案".md'), "x\n");
  writeFileSync(join(dir, "設計\\a.md"), "y\n");
  writeFileSync(join(dir, '空"の'), "");
  git("add", "-A");
  git("commit", "-q", "-m", "quoted");
  git("checkout", "-q", "main");
  expect((await changeDiff(dir, open("sb/2-x"), [])).files.map((f) => f.path).sort()).toEqual(["b.txt", "long.txt", 'メモ"案".md', '空"の', "設計\\a.md"].sort());
});

test("marks of the merge commit that disagree on the base give no diff, whichever was written first", async () => {
  const { dir, git } = repo(1);
  const base = git("rev-parse", "main");
  const head = git("rev-parse", "sb/2-x");
  const merged: BacklogChange = { ...open("sb/2-x"), mergeCommit: head, mergedAt: "2026-01-02T00:00:00Z" };
  expect(await changeDiff(dir, merged, [comment(localMergeMark(head, base)), comment(localMergeMark(head, head))])).toEqual({ files: [], error: "マージの記録が食い違います" });
  expect(await changeDiff(dir, merged, [comment(localMergeMark(head, head)), comment(localMergeMark(head, base))])).toEqual({ files: [], error: "マージの記録が食い違います" });
  // the same pair written twice is one record
  expect((await changeDiff(dir, merged, [comment(localMergeMark(head, base)), comment(localMergeMark(head, base))])).files.map((f) => f.path)).toEqual(["b.txt", "long.txt"]);
});

test("names git would quote or cut stay whole: outside the BMP with a quote, ` b/` in a directory, U+2028, and an empty file", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  mkdirSync(join(dir, "plan b"));
  const names = ['𠮷"案".md', "😀\\a.md", "plan b/empty.txt", "a\u2028b.txt", "c\u2029d.txt"];
  for (const n of names) writeFileSync(join(dir, n), n.endsWith("empty.txt") ? "" : "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "names");
  git("checkout", "-q", "main");
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.files.map((f) => f.path).sort()).toEqual(["b.txt", "long.txt", ...names].sort());
  // each file keeps its own patch
  for (const f of d.files) expect(f.patch.startsWith("diff --git ")).toBe(true);
});

test("a changed line that holds a carriage return before `rename to` or `diff --git` is content, not a header", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, "a.txt"), "one\rrename to other.txt\ntwo\u2028diff --git a/x b/ghost.txt\n");
  git("add", "-A");
  git("commit", "-q", "-m", "content");
  git("checkout", "-q", "main");
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.files.map((f) => [f.path, f.oldPath])).toEqual([["a.txt", null], ["b.txt", null], ["long.txt", null]]);
  expect(d.files[0]!.additions).toBe(2);
});

test("a renamed file keeps its old path", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  git("mv", "a.txt", "moved a.txt");
  git("commit", "-q", "-m", "mv");
  git("checkout", "-q", "main");
  expect((await changeDiff(dir, open("sb/2-x"), [])).files.find((f) => f.path === "moved a.txt")).toMatchObject({ oldPath: "a.txt", additions: 0, deletions: 0 });
});

test("a file that became a symlink is one file with both parts, and a submodule's pointer is one file under diff.submodule=log", async () => {
  const { dir, git } = repo(1);
  git("config", "diff.submodule", "log");
  git("checkout", "-q", "sb/2-x");
  rmSync(join(dir, "a.txt"));
  symlinkSync("b.txt", join(dir, "a.txt"));
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "main")},sub`);
  git("add", "a.txt");
  git("commit", "-q", "-m", "types");
  git("checkout", "-q", "-f", "main");
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.error).toBeNull();
  expect(d.files.map((f) => f.path)).toEqual(["a.txt", "b.txt", "long.txt", "sub"]);
  const a = d.files.find((f) => f.path === "a.txt")!;
  expect(a.patch.split("\n").filter((l) => l.startsWith("diff --git ")).length).toBe(2);
  expect(a.patch).toContain("new file mode 120000");
  expect(d.files.find((f) => f.path === "sub")!.patch).toContain("+Subproject commit");
});

test("the patch shows a non-ASCII name as it is", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, "メモ.md"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "jp");
  git("checkout", "-q", "main");
  expect((await changeDiff(dir, open("sb/2-x"), [])).files.find((f) => f.path === "メモ.md")!.patch).toContain("diff --git a/メモ.md b/メモ.md");
});

test("two renames that print the same header line stay two files, each with its own patch", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, "x"), "first\n".repeat(20));
  mkdirSync(join(dir, "x b"));
  writeFileSync(join(dir, "x b/y"), "second\n".repeat(20));
  git("add", "-A");
  git("commit", "-q", "-m", "two");
  const base = git("rev-parse", "HEAD");
  mkdirSync(join(dir, "y b"));
  renameSync(join(dir, "x"), join(dir, "y b/z"));
  renameSync(join(dir, "x b/y"), join(dir, "z"));
  git("add", "-A");
  git("commit", "-q", "-m", "move");
  git("branch", "-q", "sb/3-x");
  git("checkout", "-q", "main");
  git("branch", "-q", "-f", "base3", base);
  const d = await changeDiff(dir, open("sb/3-x", "base3"), []);
  expect(d.error).toBeNull();
  expect(d.files.map((f) => [f.path, f.oldPath])).toEqual([["y b/z", "x"], ["z", "x b/y"]]);
  expect(d.files[0]!.patch).toContain("rename to y b/z");
  expect(d.files[0]!.patch).not.toContain("rename to z\n");
});

test("a moved submodule pointer is listed though .gitmodules says ignore = all", async () => {
  const { dir, git } = repo(1);
  writeFileSync(join(dir, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n');
  git("add", ".gitmodules");
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  git("commit", "-q", "-m", "sub");
  git("branch", "-q", "-f", "base4");
  git("checkout", "-q", "-b", "sb/4-x");
  git("update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub`);
  git("commit", "-q", "-m", "move sub");
  git("checkout", "-q", "-f", "main");
  expect((await changeDiff(dir, open("sb/4-x", "base4"), [])).files.map((f) => f.path)).toEqual(["sub"]);
});

test("names that are not valid UTF-8 stay two files and keep their patches", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  for (const b of [0xe8, 0xe9]) writeFileSync(Buffer.concat([Buffer.from(join(dir, "caf")), Buffer.from([b])]), `${b}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "latin1");
  git("checkout", "-q", "main");
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.error).toBeNull();
  expect(d.files.length).toBe(4);
  expect(d.files.find((f) => f.path === "b.txt")!.patch).toContain("+b");
  expect(d.files.filter((f) => f.path.startsWith("caf")).map((f) => f.patch.split("\n").at(-1))).toEqual(["+232", "+233"]);
});

test("a blank last context line stays in the patch, whatever diff.suppressBlankEmpty says", async () => {
  const { dir, git } = repo(1);
  git("config", "diff.suppressBlankEmpty", "true");
  writeFileSync(join(dir, "c.txt"), "old\nkeep\n\n");
  git("add", "-A");
  git("commit", "-q", "-m", "c");
  git("branch", "-q", "-f", "base5");
  git("checkout", "-q", "-b", "sb/5-x");
  writeFileSync(join(dir, "c.txt"), "new\nkeep\n\n");
  git("commit", "-q", "-am", "c2");
  git("checkout", "-q", "main");
  const patch = (await changeDiff(dir, open("sb/5-x", "base5"), [])).files[0]!.patch;
  expect(patch.split("\n").slice(-2)).toEqual([" keep", " "]);
});

test("a name that reads as a glob names only itself", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, "[ab].txt"), "glob\n");
  git("add", "-A");
  git("commit", "-q", "-m", "glob");
  git("checkout", "-q", "main");
  const patch = (await changeDiff(dir, open("sb/2-x"), [])).files.find((f) => f.path === "[ab].txt")!.patch;
  expect(patch.split("\n").filter((l) => l.startsWith("diff --git "))).toEqual(["diff --git a/[ab].txt b/[ab].txt"]);
});

test("a file that became a directory keeps only its own patch; the files under the directory keep theirs", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  symlinkSync("a.txt", join(dir, "docs"));
  git("add", "-A");
  git("commit", "-q", "-m", "link");
  git("branch", "-q", "-f", "base6");
  git("checkout", "-q", "-b", "sb/6-x");
  rmSync(join(dir, "docs"));
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs/one.md"), "1\n");
  writeFileSync(join(dir, "docs/two.md"), "2\n");
  git("add", "-A");
  git("commit", "-q", "-m", "dir");
  git("checkout", "-q", "-f", "main");
  const d = await changeDiff(dir, open("sb/6-x", "base6"), []);
  const heads = (path: string) => d.files.find((f) => f.path === path)!.patch.split("\n").filter((l) => l.startsWith("diff --git "));
  expect(d.files.map((f) => f.path)).toEqual(["docs", "docs/one.md", "docs/two.md"]);
  expect(heads("docs")).toEqual(["diff --git a/docs b/docs"]);
  expect(heads("docs/one.md")).toEqual(["diff --git a/docs/one.md b/docs/one.md"]);
});

test("pairParts: a type change takes two parts, every other file one; parts that do not add up give null", () => {
  const text = "diff --git a/x b/x\n-a\ndiff --git a/x b/x\n+b\ndiff --git a/y b/y\n+c\n";
  expect(pairParts(text, ["T", "M"])).toEqual(["diff --git a/x b/x\n-a\ndiff --git a/x b/x\n+b", "diff --git a/y b/y\n+c"]);
  expect(pairParts(text, ["M", "M"])).toBeNull();
  expect(pairParts(text, ["T", "M", "A"])).toBeNull();
  expect(rawStatuses(":100644 120000 aaa bbb T\0x\0:000000 100644 000 ccc A\0y\0:100644 100644 ddd eee R100\0o\0n\0")).toEqual(["T", "A", "R"]);
  // a path that starts with `:` is a path
  expect(rawStatuses(":000000 100644 000 aaa A\0:notes\0:100644 100644 bbb ccc R100\0:old\0:new\0")).toEqual(["A", "R"]);
});

test("files that became a directory or came from one, with renames, each keep only their own patch", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs/a.md"), "a\n");
  writeFileSync(join(dir, "docs/b.md"), "b\n");
  writeFileSync(join(dir, "guide"), "guide\n".repeat(10));
  git("add", "-A");
  git("commit", "-q", "-m", "dirs");
  git("branch", "-q", "-f", "base7");
  git("checkout", "-q", "-b", "sb/7-x");
  rmSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs"), "file\n");
  git("mv", "guide", "guide.tmp");
  mkdirSync(join(dir, "guide"));
  git("mv", "guide.tmp", "guide/index.md");
  writeFileSync(join(dir, "guide/other.md"), "other\n");
  git("add", "-A");
  git("commit", "-q", "-m", "swap");
  git("checkout", "-q", "-f", "main");
  const d = await changeDiff(dir, open("sb/7-x", "base7"), []);
  expect(d.error).toBeNull();
  for (const f of d.files) expect(f.patch.split("\n").filter((l) => l.startsWith("diff --git ")).length).toBe(1);
  expect(d.files.find((f) => f.path === "guide/index.md")!.oldPath).toBe("guide");
});

test("a workspace that is a folder of its repository reads the change's files with their patches", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, "app/a.txt"), "in app\n");
  git("add", "-A");
  git("commit", "-q", "-m", "app");
  git("checkout", "-q", "main");
  mkdirSync(join(dir, "app"), { recursive: true });
  const d = await changeDiff(join(dir, "app"), open("sb/2-x"), []);
  expect(d.files.find((f) => f.path === "app/a.txt")!.patch).toContain("+in app");
});

test("a file whose name starts with a colon is listed with its patch", async () => {
  const { dir, git } = repo(1);
  git("checkout", "-q", "sb/2-x");
  writeFileSync(join(dir, ":notes"), "colon\n");
  git("add", "-A");
  git("commit", "-q", "-m", "colon");
  git("checkout", "-q", "main");
  const d = await changeDiff(dir, open("sb/2-x"), []);
  expect(d.error).toBeNull();
  expect(d.files.find((f) => f.path === ":notes")!.patch).toContain("+colon");
});
