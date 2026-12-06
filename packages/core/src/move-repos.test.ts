// test-reads: none
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packRepo, restoreRepo, type NotCarried } from "./move-repos.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "switchboard.move-repos."));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// the test's own git: nothing of the machine's config, a fixed identity
const ENV = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
function g(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, env: ENV, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const put = (dir: string, rel: string, body: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), body);
};

/** A repository with no remote, two stash entries, a linked worktree and a detached one, all with work in progress. */
function fixture() {
  const main = join(root, "src", "main-repo");
  mkdirSync(main, { recursive: true });
  g(main, "init", "-q", "-b", "main");
  put(main, "a.txt", "a\n");
  put(main, "b.txt", "b\n");
  put(main, "gone.txt", "gone\n");
  put(main, "run.sh", "#!/bin/sh\n");
  g(main, "add", "-A");
  g(main, "commit", "-q", "-m", "one");
  g(main, "tag", "v1");
  g(main, "branch", "feature");
  // two stash entries
  put(main, "a.txt", "stash one\n");
  put(main, "untracked-in-stash.txt", "u\n");
  g(main, "stash", "push", "-q", "-u", "-m", "first stash");
  put(main, "b.txt", "stash two\n");
  g(main, "stash", "push", "-q", "-m", "second stash");
  // a symbolic ref beside HEAD
  g(main, "update-ref", "refs/remotes/origin/main", "HEAD");
  g(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  // the main work tree: staged, unstaged, untracked, deleted, symlink, exec bit
  put(main, "staged.txt", "staged\n");
  g(main, "add", "staged.txt");
  put(main, "a.txt", "a staged\n");
  g(main, "add", "a.txt");
  put(main, "a.txt", "a staged then unstaged\n");
  put(main, "dir/untracked.txt", "untracked\n");
  rmSync(join(main, "gone.txt"));
  symlinkSync("a.txt", join(main, "link-to-a"));
  put(main, "tool.sh", "#!/bin/sh\n");
  chmodSync(join(main, "tool.sh"), 0o755);
  chmodSync(join(main, "run.sh"), 0o755); // a mode change not staged
  put(main, ".git/info/exclude", "ignored.log\n");
  put(main, "ignored.log", "not carried\n");
  put(main, ".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
  chmodSync(join(main, ".git/hooks/pre-commit"), 0o755);
  g(main, "config", "extensions.worktreeConfig", "true");
  g(main, "config", "--worktree", "user.name", "main worktree");
  g(main, "config", "custom.setting", "kept");

  // a linked worktree on a branch with a commit nobody pushed, and work on top
  const wt = join(root, "src", "wt-topic");
  g(main, "worktree", "add", "-q", "-b", "topic", wt, "main");
  put(wt, "topic.txt", "topic commit\n");
  g(wt, "add", "topic.txt");
  g(wt, "commit", "-q", "-m", "topic only");
  put(wt, "topic.txt", "topic edited\n");
  put(wt, "topic-new.txt", "new\n");
  put(wt, "b.txt", "b staged in wt\n");
  g(wt, "add", "b.txt");
  g(wt, "config", "--worktree", "user.email", "wt@example.invalid");

  // a detached one with nothing changed
  const det = join(root, "src", "wt-detached");
  g(main, "worktree", "add", "-q", "--detach", det, "v1");
  return { main, wt, det };
}

/** What git says about one worktree: the answers the move must keep. */
function observe(dir: string) {
  return {
    head: g(dir, "rev-parse", "HEAD").trim(),
    symbolic: spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: dir, env: ENV, encoding: "utf8" }).stdout,
    status: g(dir, "status", "--porcelain=v1", "-z"),
    log: g(dir, "log", "--all", "--format=%H"),
    stash: g(dir, "stash", "list"),
    refs: g(dir, "for-each-ref", "--format=%(refname) %(objectname) %(symref)"),
  };
}

function moveOf(src: string): { dest: (p: string) => string; notCarried: NotCarried[]; restored: NotCarried[]; pack: ReturnType<typeof packRepo>["pack"] } {
  const stage = mkdtempSync(join(root, "stage."));
  const packed = packRepo(src, stage);
  const dest = (p: string) => p.replace(join(root, "src"), join(root, "dest"));
  const restored = restoreRepo(packed.pack, packed.bundle, join(stage, "files"), dest);
  return { dest, notCarried: packed.notCarried, restored, pack: packed.pack };
}

describe("packRepo and restoreRepo", () => {
  test("every worktree comes back as it was, and the original is not written to", () => {
    const { main, wt, det } = fixture();
    const worktrees = [main, wt, det];
    const before = {
      refs: g(main, "for-each-ref"),
      count: g(main, "count-objects", "-v"),
      config: sha256(join(main, ".git/config")),
      index: worktrees.map((d) => sha256(g(d, "rev-parse", "--path-format=absolute", "--git-path", "index").trim())),
      reflog: existsSync(join(main, ".git/logs")) ? sha256(join(main, ".git/logs/HEAD")) : "",
    };
    const stage = mkdtempSync(join(root, "stage."));
    const packed = packRepo(main, stage);
    expect(packed.notCarried).toEqual([]);
    expect(g(main, "for-each-ref")).toBe(before.refs);
    expect(g(main, "count-objects", "-v")).toBe(before.count);
    expect(sha256(join(main, ".git/config"))).toBe(before.config);
    expect(worktrees.map((d) => sha256(g(d, "rev-parse", "--path-format=absolute", "--git-path", "index").trim()))).toEqual(before.index);
    expect(existsSync(join(main, ".git/logs")) ? sha256(join(main, ".git/logs/HEAD")) : "").toBe(before.reflog);
    expect(readdirSync(stage).sort()).toEqual(["files", "repo.bundle"]); // nothing else left in the stage

    const dest = (p: string) => p.replace(join(root, "src"), join(root, "dest"));
    expect(restoreRepo(packed.pack, packed.bundle, join(stage, "files"), dest)).toEqual([]);
    for (const d of worktrees) {
      const was = observe(d);
      const now = observe(dest(d));
      expect(now).toEqual(was);
    }
    expect(packed.pack.stash).toHaveLength(2);
    expect(g(dest(main), "stash", "list")).toContain("second stash");
    expect(g(dest(main), "for-each-ref", "refs/sb-move")).toBe("");
    expect(g(dest(main), "symbolic-ref", "refs/remotes/origin/HEAD").trim()).toBe("refs/remotes/origin/main");
    // the worktrees are the same set, at the new places
    const listed = g(dest(main), "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).sort();
    expect(listed).toEqual(worktrees.map(dest).sort());
  });

  test("untracked, unstaged, symlink and executable files keep their content and mode", () => {
    const { main, wt } = fixture();
    const { dest } = moveOf(main);
    const d = dest(main);
    expect(readFileSync(join(d, "dir/untracked.txt"), "utf8")).toBe("untracked\n");
    expect(readFileSync(join(d, "a.txt"), "utf8")).toBe("a staged then unstaged\n");
    expect(g(d, "show", ":a.txt")).toBe("a staged\n");
    expect(existsSync(join(d, "gone.txt"))).toBe(false);
    expect(lstatSync(join(d, "link-to-a")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(d, "link-to-a"))).toBe("a.txt");
    expect(statSync(join(d, "tool.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(join(d, "run.sh")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(d, "ignored.log"))).toBe(false); // ignored files are not carried
    expect(readFileSync(join(dest(wt), "topic-new.txt"), "utf8")).toBe("new\n");
    expect(g(dest(wt), "log", "-1", "--format=%s", "topic")).toBe("topic only\n");
  });

  test("carried config, hooks, exclude and config.worktree are placed, and nothing they name ran", () => {
    const { main, wt } = fixture();
    // settings that name commands: a hook and an fsmonitor, each leaving a marker if it runs
    const marker = join(root, "ran");
    put(main, ".git/hooks/post-checkout", `#!/bin/sh\necho hook >> ${marker}\n`);
    chmodSync(join(main, ".git/hooks/post-checkout"), 0o755);
    put(main, "monitor.sh", `#!/bin/sh\necho monitor >> ${marker}\n`);
    chmodSync(join(main, "monitor.sh"), 0o755);
    g(main, "config", "core.fsmonitor", join(main, "monitor.sh"));
    const { dest } = moveOf(main);
    expect(existsSync(marker)).toBe(false); // neither the export nor the restore ran them
    const d = dest(main);
    expect(g(d, "config", "--get", "custom.setting").trim()).toBe("kept");
    expect(g(d, "config", "--get", "core.fsmonitor").trim()).toBe(join(main, "monitor.sh"));
    expect(readFileSync(join(d, ".git/info/exclude"), "utf8")).toContain("ignored.log");
    expect(statSync(join(d, ".git/hooks/pre-commit")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(d, ".git/hooks/post-checkout"))).toBe(true);
    expect(readdirSync(join(d, ".git/hooks")).filter((n) => n.endsWith(".sample")).length).toBeGreaterThan(0); // git's own, not carried
    expect(readFileSync(join(d, ".git/config.worktree"), "utf8")).toContain("main worktree");
    expect(readFileSync(join(g(dest(wt), "rev-parse", "--absolute-git-dir").trim(), "config.worktree"), "utf8")).toContain("wt@example.invalid");
  });

  test("an operation in progress and an unresolved conflict are named; the index is HEAD and the files are carried", () => {
    const main = join(root, "src", "merge");
    mkdirSync(main, { recursive: true });
    g(main, "init", "-q", "-b", "main");
    put(main, "f.txt", "base\n");
    g(main, "add", "-A");
    g(main, "commit", "-q", "-m", "base");
    g(main, "checkout", "-q", "-b", "other");
    put(main, "f.txt", "other\n");
    g(main, "commit", "-q", "-am", "other");
    g(main, "checkout", "-q", "main");
    put(main, "f.txt", "main\n");
    g(main, "commit", "-q", "-am", "main");
    spawnSync("git", ["merge", "other"], { cwd: main, env: ENV });
    expect(existsSync(join(main, ".git/MERGE_HEAD"))).toBe(true);
    const { dest, notCarried } = moveOf(main);
    const paths = notCarried.map((n) => n.path).sort();
    expect(paths).toEqual([join(main, ".git/MERGE_HEAD"), join(main, "f.txt")].sort());
    expect(notCarried.every((n) => n.why.length > 0)).toBe(true);
    const d = dest(main);
    expect(g(d, "rev-parse", "HEAD")).toBe(g(main, "rev-parse", "HEAD"));
    expect(g(d, "status", "--porcelain=v1")).toBe(" M f.txt\n");
    expect(readFileSync(join(d, "f.txt"), "utf8")).toContain("<<<<<<<");
  });

  test("each unfinished operation's state is named, in the main worktree and in a linked one", () => {
    const main = join(root, "src", "ops");
    mkdirSync(main, { recursive: true });
    g(main, "init", "-q", "-b", "main");
    put(main, "f.txt", "x\n");
    g(main, "add", "-A");
    g(main, "commit", "-q", "-m", "x");
    const wt = join(root, "src", "ops-wt");
    g(main, "worktree", "add", "-q", "-b", "side", wt);
    const gd = (d: string) => g(d, "rev-parse", "--absolute-git-dir").trim();
    const names = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];
    for (const dir of [main, wt]) {
      for (const n of names) {
        if (n.startsWith("rebase")) mkdirSync(join(gd(dir), n));
        else writeFileSync(join(gd(dir), n), "x\n");
      }
    }
    const stage = mkdtempSync(join(root, "stage."));
    const { pack, notCarried } = packRepo(main, stage);
    for (const dir of [main, wt]) {
      for (const n of names) {
        const hit = notCarried.find((c) => c.path === join(gd(dir), n));
        expect(hit?.why).toContain("operation");
      }
    }
    expect(pack.worktrees.map((w) => w.from)).toEqual([main, wt]);
  });

  test("submodule contents, LFS objects, a vanished worktree and shallow and partial clones are named", () => {
    const lib = join(root, "src", "lib");
    mkdirSync(lib, { recursive: true });
    g(lib, "init", "-q", "-b", "main");
    put(lib, "l.txt", "l\n");
    g(lib, "add", "-A");
    g(lib, "commit", "-q", "-m", "lib");

    const main = join(root, "src", "outer");
    mkdirSync(main, { recursive: true });
    g(main, "init", "-q", "-b", "main");
    put(main, "o.txt", "o\n");
    g(main, "add", "-A");
    g(main, "commit", "-q", "-m", "outer");
    g(main, "submodule", "add", "-q", lib, "vendor/lib");
    g(main, "commit", "-q", "-m", "with submodule");
    mkdirSync(join(main, ".git/lfs/objects"), { recursive: true });
    const gone = join(root, "src", "outer-gone");
    g(main, "worktree", "add", "-q", "-b", "gone", gone);
    rmSync(gone, { recursive: true });

    const { notCarried, dest, pack } = moveOf(main);
    const why = (p: string) => notCarried.find((n) => n.path === p)?.why ?? "";
    expect(why(join(main, "vendor/lib"))).toContain("submodule");
    expect(why(join(main, ".git/lfs"))).toContain("LFS");
    expect(why(gone)).toContain("prunable");
    expect(pack.worktrees.map((w) => w.from)).toEqual([main]);
    expect(g(dest(main), "ls-tree", "HEAD", "vendor/lib")).toContain("160000");
    expect(g(dest(main), "rev-parse", "gone")).toBe(g(main, "rev-parse", "gone")); // the branch is carried, the worktree is not

    // shallow and partial clones are left out whole
    const shallow = join(root, "src", "shallow");
    g(root, "clone", "-q", "--depth", "1", `file://${lib}`, shallow);
    const partial = join(root, "src", "partial");
    g(root, "clone", "-q", `file://${lib}`, partial);
    g(partial, "config", "extensions.partialclone", "origin");
    for (const repo of [shallow, partial]) {
      const stage = mkdtempSync(join(root, "stage."));
      const r = packRepo(repo, stage);
      expect(r.notCarried).toHaveLength(1);
      expect(r.notCarried[0]?.path).toBe(repo);
      expect(r.pack.worktrees).toEqual([]);
      expect(r.bundle).toBe("");
      expect(restoreRepo(r.pack, r.bundle, join(stage, "files"), (p) => p + ".moved")).toEqual([]);
      expect(existsSync(`${repo}.moved`)).toBe(false);
    }
  });

  test("a folder that is not empty is not written into, and a file missing from the package is named", () => {
    const { main } = fixture();
    const stage = mkdtempSync(join(root, "stage."));
    const packed = packRepo(main, stage);
    const dest = (p: string) => p.replace(join(root, "src"), join(root, "dest"));
    put(dest(main), "keep.txt", "mine\n");
    expect(() => restoreRepo(packed.pack, packed.bundle, join(stage, "files"), dest)).toThrow("not empty");
    rmSync(dest(main), { recursive: true });
    rmSync(join(stage, "files", "info/exclude"));
    const left = restoreRepo(packed.pack, packed.bundle, join(stage, "files"), dest);
    expect(left.map((n) => n.why)).toEqual(["the file was not in the package"]);
  });
  test("a pack whose values no export writes is refused before anything is made: a path out of the git folder, a ref outside refs/, a short sha", () => {
    const { main } = fixture();
    const stage = mkdtempSync(join(root, "stage."));
    const packed = packRepo(main, stage);
    const dest = (p: string) => p.replace(join(root, "src"), join(root, "dest"));
    writeFileSync(join(root, "outside"), "x");
    const wt0 = packed.pack.worktrees[0]!;
    const bad: Array<Partial<typeof packed.pack>> = [
      { files: ["../../../outside"] },
      { files: ["hooks/.."] },
      { worktrees: [{ ...wt0, head: { branch: "--upload-pack=x" } }] },
      { worktrees: [{ ...wt0, work: "HEAD" }] },
      { stash: ["abc"] },
      { symrefs: [{ ref: "refs/x", target: "../x" }] },
    ];
    for (const b of bad) {
      expect(() => restoreRepo({ ...packed.pack, ...b }, packed.bundle, join(stage, "files"), dest)).toThrow("is not one an export writes");
      expect(existsSync(dest(main))).toBe(false);
    }
    expect(restoreRepo(packed.pack, packed.bundle, join(stage, "files"), dest)).toEqual([]);
  });

  test("a linked worktree inside the main work tree is carried as itself, not named as a submodule", () => {
    const main = join(root, "src", "nest");
    mkdirSync(main, { recursive: true });
    g(main, "init", "-q", "-b", "main");
    put(main, "a.txt", "a\n");
    g(main, "add", "-A");
    g(main, "commit", "-q", "-m", "one");
    g(main, "worktree", "add", "-q", join(main, ".wt", "x"), "-b", "x");
    put(join(main, ".wt", "x"), "b.txt", "b\n");
    const { dest, notCarried, restored } = moveOf(main);
    expect(notCarried).toEqual([]);
    expect(restored).toEqual([]);
    expect(readFileSync(join(dest(main), ".wt", "x", "b.txt"), "utf8")).toBe("b\n");
    expect(g(join(dest(main), ".wt", "x"), "symbolic-ref", "HEAD").trim()).toBe("refs/heads/x");
  });
});
