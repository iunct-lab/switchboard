import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/**
 * Moving a git repository (its main work tree and every linked worktree) to another place without writing to the
 * original. What is carried is git objects: every ref and object in one bundle, and for each worktree two commits, one
 * holding what its index holds and one (a child of it) holding its work tree with every file that is not ignored.
 * A symlink, an executable bit and an untracked file travel as objects, and no absolute path is written into the pack.
 *
 * Export never writes to the original: new objects go to the stage (`GIT_OBJECT_DIRECTORY`), the original's objects
 * are only read (`GIT_ALTERNATE_OBJECT_DIRECTORIES`), the index is a copy (`GIT_INDEX_FILE`), and the bundle is made
 * from a bare repository in the stage. Restore does every git operation before it places the carried config, hooks,
 * exclude and `config.worktree`, so a command named in a carried setting (a hook, `core.fsmonitor`) never runs
 * while the repository is being rebuilt.
 */
export interface RepoPack {
  /** The main work tree's path where the repository was. */
  from: string;
  /** The main work tree first, then the linked ones. `index` / `work` are commit shas inside the bundle. */
  worktrees: Array<{ from: string; head: { branch: string } | { detached: string }; index: string; work: string }>;
  /** The stash entries' commits, newest first (the order of `git stash list`). */
  stash: string[];
  /** Symbolic refs other than HEAD (for example refs/remotes/origin/HEAD); a bundle lists them as plain refs. */
  symrefs: Array<{ ref: string; target: string }>;
  /** Files carried next to the bundle, relative to the folder `restoreRepo` is given as `stageFiles`. */
  files: string[];
}

/** Something the move leaves out, by absolute path in the original, and why. Nothing is dropped without one. */
export interface NotCarried {
  path: string;
  why: string;
}

const IDENT = { name: "switchboard move", email: "move@example.invalid", date: "2000-01-01T00:00:00Z" };
const REFS = "refs/sb-move";
const SAFE_C = ["-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.quotePath=false"];
// each is "in the middle of an operation" in its worktree's git directory
const MID_OPERATION = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];

/** git with an environment that carries nothing of the caller's (no GIT_DIR, no user or system config). */
function git(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string; allowFail?: boolean } = {}): string {
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C",
    GIT_AUTHOR_NAME: IDENT.name, GIT_AUTHOR_EMAIL: IDENT.email, GIT_AUTHOR_DATE: IDENT.date,
    GIT_COMMITTER_NAME: IDENT.name, GIT_COMMITTER_EMAIL: IDENT.email, GIT_COMMITTER_DATE: IDENT.date,
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...opts.env,
  };
  const r = spawnSync("git", [...SAFE_C, ...args], { cwd, env, input: opts.input, encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${(r.stderr || r.error?.message || "").trim()}`);
  }
  return r.stdout ?? "";
}
const line = (s: string) => s.replace(/\n$/, "");

interface Listed { from: string; head: string; ref?: string; bare: boolean; prunable: boolean }

function listWorktrees(repo: string): Listed[] {
  const out: Listed[] = [];
  for (const rec of git(repo, ["worktree", "list", "--porcelain", "-z"]).split("\0\0")) {
    const fields = rec.split("\0").filter((f) => f !== "");
    const first = fields.find((f) => f.startsWith("worktree "));
    if (!first) continue;
    out.push({
      from: first.slice("worktree ".length),
      head: fields.find((f) => f.startsWith("HEAD "))?.slice(5) ?? "",
      ref: fields.find((f) => f.startsWith("branch "))?.slice(7),
      bare: fields.includes("bare"),
      prunable: fields.some((f) => f === "prunable" || f.startsWith("prunable ")),
    });
  }
  return out;
}

const isZero = (sha: string) => /^0+$/.test(sha);

export function packRepo(repo: string, stage: string): { pack: RepoPack; bundle: string; notCarried: NotCarried[] } {
  mkdirSync(stage, { recursive: true });
  const notCarried: NotCarried[] = [];
  const pack: RepoPack = { from: repo, worktrees: [], stash: [], symrefs: [], files: [] };
  const common = line(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const listed = listWorktrees(repo);

  // a repository that cannot be rebuilt from its objects alone is named whole, not half carried
  const shallow = existsSync(join(common, "shallow"));
  const partial = git(repo, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], { allowFail: true }).trim() !== "";
  if (shallow || partial || listed[0]?.bare || listed.length === 0) {
    const why = shallow ? "a shallow clone has objects the move cannot rebuild"
      : partial ? "a partial clone has objects only its remote has"
      : "a bare repository has no work tree to move";
    return { pack, bundle: "", notCarried: [{ path: repo, why: `${why}; the whole repository was left out` }] };
  }
  if (existsSync(join(common, "lfs"))) {
    notCarried.push({ path: join(common, "lfs"), why: "Git LFS objects are not carried; the pointer files are" });
  }

  const tmp = mkdtempSync(join(stage, ".pack-"));
  try {
    const bare = join(tmp, "bare");
    git(tmp, ["init", "-q", "--bare", bare]);
    writeFileSync(join(bare, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
    const objEnv = { GIT_OBJECT_DIRECTORY: join(bare, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, "objects") };
    const emptyTree = line(git(bare, ["mktree"], { input: "" }));
    const refLines: string[] = [];

    const same = (a: string, b: string) => a === b || git(a, ["rev-parse", "--show-toplevel"], { allowFail: true }).trim() === b;
    listed.forEach((wt, i) => {
      if (wt.prunable || !existsSync(wt.from)) {
        notCarried.push({ path: wt.from, why: "the worktree's folder is gone (prunable); its branch and commits are carried, the worktree is not" });
        return;
      }
      const from = i === 0 && same(repo, wt.from) ? repo : wt.from;
      const gitdir = line(git(wt.from, ["rev-parse", "--absolute-git-dir"]));
      const copy = join(tmp, `index-${i}`);
      const orig = line(git(wt.from, ["rev-parse", "--path-format=absolute", "--git-path", "index"]));
      if (existsSync(orig)) copyFileSync(orig, copy);
      const env = { ...objEnv, GIT_INDEX_FILE: copy };

      const mid = MID_OPERATION.filter((n) => existsSync(join(gitdir, n)));
      for (const n of mid) {
        notCarried.push({ path: join(gitdir, n), why: "an operation was in progress; its state is not carried, and this worktree's index is at HEAD with the work tree as it was" });
      }
      const conflicts = [...new Set(git(wt.from, ["ls-files", "-u", "-z"], { env }).split("\0").filter(Boolean).map((l) => l.split("\t")[1] ?? ""))];
      for (const c of conflicts) {
        notCarried.push({ path: join(wt.from, c), why: "an unresolved conflict in the index is not carried; this worktree's index is at HEAD with the work tree as it was" });
      }

      const headSha = isZero(wt.head) ? undefined : wt.head;
      const parent = headSha ? ["-p", headSha] : [];
      let workIndex = copy;
      let indexTree: string;
      if (mid.length > 0 || conflicts.length > 0) {
        indexTree = headSha ? line(git(wt.from, ["rev-parse", `${headSha}^{tree}`], { env })) : emptyTree;
        workIndex = join(tmp, `index-${i}-head`);
        git(wt.from, ["read-tree", indexTree], { env: { ...objEnv, GIT_INDEX_FILE: workIndex } });
      } else {
        indexTree = line(git(wt.from, ["write-tree"], { env }));
      }
      const index = line(git(wt.from, ["commit-tree", indexTree, ...parent, "-m", "sb-move index"], { env }));
      const wenv = { ...objEnv, GIT_INDEX_FILE: workIndex };
      git(wt.from, ["add", "-A"], { env: wenv });
      const workTree = line(git(wt.from, ["write-tree"], { env: wenv }));
      const work = line(git(wt.from, ["commit-tree", workTree, "-p", index, "-m", "sb-move work"], { env: wenv }));

      for (const l of git(wt.from, ["ls-tree", "-r", "-z", workTree], { env: wenv }).split("\0").filter(Boolean)) {
        if (!l.startsWith("160000 ")) continue;
        const at = join(wt.from, l.split("\t")[1] ?? "");
        if (listed.some((o) => o.from === at)) continue; // another worktree of this repository, carried as itself
        notCarried.push({ path: at, why: "a submodule's contents are not carried; the commit it points to is" });
      }

      const n = pack.worktrees.length;
      refLines.push(`create ${REFS}/${n}/index ${index}`, `create ${REFS}/${n}/work ${work}`);
      pack.worktrees.push({ from, head: wt.ref ? { branch: wt.ref } : { detached: wt.head }, index, work });
      const wcfg = join(gitdir, "config.worktree");
      if (existsSync(wcfg)) carry(stage, pack, wcfg, `worktree-${n}/config.worktree`);
    });

    const stashes = git(repo, ["stash", "list", "--format=%H"]).split("\n").filter(Boolean);
    stashes.forEach((sha, i) => refLines.push(`create ${REFS}/stash/${i} ${sha}`));
    pack.stash = stashes;

    // every original ref; the stash's own ref is rebuilt from the entries above
    for (const l of git(repo, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"]).split("\n").filter(Boolean)) {
      const [sha = "", ref = "", target] = l.split(" ");
      if (ref === "refs/stash" || ref.startsWith(`${REFS}/`)) continue;
      if (target) pack.symrefs.push({ ref, target });
      else refLines.push(`create ${ref} ${sha}`);
    }
    git(bare, ["update-ref", "--stdin"], { input: `${refLines.join("\n")}\n` });

    // config, exclude and hooks (the examples git writes are not the owner's)
    carry(stage, pack, join(common, "config"), "config");
    if (existsSync(join(common, "info", "exclude"))) carry(stage, pack, join(common, "info", "exclude"), "info/exclude");
    const hooks = join(common, "hooks");
    for (const name of existsSync(hooks) ? readdirSync(hooks).sort() : []) {
      if (!name.endsWith(".sample") && statSync(join(hooks, name)).isFile()) carry(stage, pack, join(hooks, name), `hooks/${name}`);
    }
    pack.files.sort();

    const bundle = join(stage, "repo.bundle");
    git(bare, ["bundle", "create", "-q", bundle, "--all"]);
    return { pack, bundle, notCarried };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const CARRIED = /^(config|info\/exclude|hooks\/(?!\.\.?$)[^/]+|worktree-\d+\/config\.worktree)$/;

/**
 * The pack comes from a package's manifest: before git or a file is touched, each value must be one packRepo writes —
 * a carried file's name (never a path out of the git folder), a ref under refs/, a full sha.
 */
function checkPack(pack: RepoPack): void {
  const bad = (what: string, v: unknown) => new Error(`the package's repository ${pack.from}: ${what} ${JSON.stringify(v)} is not one an export writes`);
  const ref = (r: unknown) => typeof r === "string" && r.startsWith("refs/") && spawnSync("git", ["check-ref-format", r], { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).status === 0;
  for (const rel of pack.files) if (typeof rel !== "string" || !CARRIED.test(rel)) throw bad("carried file", rel);
  for (const wt of pack.worktrees) {
    for (const v of [wt.index, wt.work]) if (typeof v !== "string" || !SHA.test(v)) throw bad("commit", v);
    if ("branch" in wt.head ? !ref(wt.head.branch) : typeof wt.head.detached !== "string" || !SHA.test(wt.head.detached)) throw bad("HEAD", wt.head);
  }
  for (const v of pack.stash) if (typeof v !== "string" || !SHA.test(v)) throw bad("stash", v);
  for (const r of pack.symrefs) if (!ref(r.ref) || !ref(r.target)) throw bad("symbolic ref", r);
}

function carry(stage: string, pack: RepoPack, src: string, rel: string): void {
  const dest = join(stage, "files", rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  chmodSync(dest, statSync(src).mode & 0o777);
  pack.files.push(rel);
}

/**
 * Rebuild the repository where `mapPath` says each of its worktrees goes. Git first (refs, objects, HEAD, index,
 * work tree, stash), then the carried files; a failure throws, with the repository partly made.
 */
export function restoreRepo(pack: RepoPack, bundle: string, stageFiles: string, mapPath: (p: string) => string): NotCarried[] {
  const notCarried: NotCarried[] = [];
  const first = pack.worktrees[0];
  if (!first) return notCarried; // packRepo left the whole repository out and said so
  checkPack(pack);
  const gitdirs: string[] = [];
  const main = mapPath(first.from);
  if (existsSync(main) && readdirSync(main).length > 0) throw new Error(`${main} exists and is not empty`);
  mkdirSync(main, { recursive: true });
  git(main, ["init", "-q"]);
  git(main, ["fetch", "-q", "--update-head-ok", bundle, "+refs/*:refs/*"]);

  pack.worktrees.forEach((wt, i) => {
    const dir = mapPath(wt.from);
    if (i > 0) git(main, ["worktree", "add", "-q", "--no-checkout", "--detach", dir, wt.work]);
    if ("branch" in wt.head) git(dir, ["symbolic-ref", "HEAD", wt.head.branch]);
    else git(dir, ["update-ref", "--no-deref", "HEAD", wt.head.detached]);
    git(dir, ["read-tree", "--reset", "-u", wt.work]);
    git(dir, ["read-tree", wt.index]);
    git(dir, ["update-index", "-q", "--refresh"], { allowFail: true });
    gitdirs.push(line(git(dir, ["rev-parse", "--absolute-git-dir"])));
  });

  for (const s of pack.symrefs) git(main, ["symbolic-ref", s.ref, s.target]);
  // oldest first, so the newest ends up on top as it was
  git(main, ["update-ref", "-d", "refs/stash"], { allowFail: true });
  for (const sha of [...pack.stash].reverse()) {
    git(main, ["stash", "store", "-m", line(git(main, ["log", "-1", "--format=%s", sha])), sha]);
  }
  for (const l of git(main, ["for-each-ref", "--format=%(refname)", REFS]).split("\n").filter(Boolean)) {
    git(main, ["update-ref", "-d", l]);
  }

  // only now the carried settings, which can name commands
  const common = line(git(main, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  for (const rel of pack.files) {
    const src = join(stageFiles, rel);
    const m = /^worktree-(\d+)\/config\.worktree$/.exec(rel);
    const dest = m ? join(gitdirs[Number(m[1])] ?? "", "config.worktree") : join(common, rel);
    if (!existsSync(src) || (m && !gitdirs[Number(m[1])])) {
      notCarried.push({ path: join(pack.from, ".git", rel), why: "the file was not in the package" });
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    chmodSync(dest, statSync(src).mode & 0o777);
  }
  return notCarried;
}
