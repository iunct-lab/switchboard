import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { readPrivateWords, wordHits } from "./export-copy.ts";
import { gitAt, publicTree, type Options, type Run } from "./public-sync.ts";

export type WordCheckResult = { code: 0 | 1; lines: string[] };

/** The tree of the working files (tracked and new, not ignored) as a tree object, without touching the repository's own index. */
function workingTree(top: string): string {
  const dir = mkdtempSync(join(tmpdir(), "word-check."));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    for (const args of [["read-tree", "HEAD"], ["add", "-A"]]) {
      const p = Bun.spawnSync(["git", "-C", top, ...args], { env, stdout: "pipe", stderr: "pipe" });
      if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString().trim()}`);
    }
    const w = Bun.spawnSync(["git", "-C", top, "write-tree"], { env, stdout: "pipe", stderr: "pipe" });
    if (w.exitCode !== 0) throw new Error(`git write-tree: ${w.stderr.toString().trim()}`);
    return w.stdout.toString().trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Every file of a tree object with its text, read from git's objects: nothing is written out, so no attribute
 * (`export-ignore`) leaves a file out and no link is followed. A symbolic link's text is where it points; a submodule
 * has no text here.
 */
function treeFiles(top: string, tree: string): Array<{ path: string; text: string }> {
  const ls = Bun.spawnSync(["git", "-C", top, "ls-tree", "-r", "-z", tree], { stdout: "pipe", stderr: "pipe", maxBuffer: 1 << 30 });
  if (ls.exitCode !== 0) throw new Error(`git ls-tree: ${ls.stderr.toString().trim()}`);
  const entries = ls.stdout.toString().split("\0").filter(Boolean).map((e) => {
    const [meta, path] = [e.slice(0, e.indexOf("\t")), e.slice(e.indexOf("\t") + 1)];
    const [, type, sha] = meta.split(" ");
    return { type: type!, sha: sha!, path };
  });
  const blobs = entries.filter((e) => e.type === "blob");
  const cat = Bun.spawnSync(["git", "-C", top, "cat-file", "--batch"], { stdin: Buffer.from(blobs.map((b) => `${b.sha}\n`).join("")), stdout: "pipe", stderr: "pipe", maxBuffer: 1 << 30 });
  if (cat.exitCode !== 0) throw new Error(`git cat-file: ${cat.stderr.toString().trim()}`);
  const out = cat.stdout;
  // each text stays with its own tree entry (two paths can read as the same string once decoded): the path is for display
  const out2: Array<{ path: string; text: string }> = entries.filter((e) => e.type !== "blob").map((e) => ({ path: e.path, text: "" }));
  let at = 0;
  for (const b of blobs) {
    const nl = out.indexOf(10, at);
    const [, kind, size] = out.subarray(at, nl).toString().split(" ");
    if (kind !== "blob") throw new Error(`git cat-file: ${b.path} is not a file's content`);
    const body = out.subarray(nl + 1, nl + 1 + Number(size));
    out2.push({ path: b.path, text: textOf(body) });
    at = nl + 1 + Number(size) + 1;
  }
  return out2;
}

/** A file's text: UTF-8, or UTF-16 when it starts with that mark. Any other file with a NUL byte is not text (an image, an archive): its bytes are not read for words, its path is. */
function textOf(body: Buffer): string {
  if (body[0] === 0xff && body[1] === 0xfe) return body.toString("utf16le");
  if (body[0] === 0xfe && body[1] === 0xff && body.length % 2 === 0) return Buffer.from(body).swap16().toString("utf16le");
  return body.includes(0) ? "" : body.toString("utf8");
}

/** A whole integrity value of a lockfile (`sha512-` and its 88 characters): random letters, where a short word turns up by chance. Nothing shorter is taken for one. */
const DIGEST = /sha512-[A-Za-z0-9+/]{86}==/g;

/** `file` when it is a plain file inside `root` once links are followed; throws otherwise (the list is this repository's own file). */
function ownFile(file: string, root: string): string {
  const real = realpathSync(file);
  if (!statSync(real).isFile() || !(real === realpathSync(root) || real.startsWith(realpathSync(root) + sep))) throw new Error(`${file} is not a file inside ${root}`);
  return real;
}

/**
 * Counts the words of `wordsFile` in the tree that goes public (built by `publicTree`, as `public-sync` builds it; the
 * matching is `export-copy`'s function, in text files, with whole integrity values left out). More hits than `baseline` fails and lists every hit; fewer exits 0 and says how to lower it.
 * No words file = nothing to check (a repository without the private list, such as the public copy). `tree` is given the
 * commit the tree is built from (undefined = the working files), so the publication rules are that commit's own.
 */
export function wordCheck(o: { wordsFile: string; root: string; baseline: number; source?: string; worktree?: boolean; tree: (at: string | undefined) => Pick<Options, "target" | "include" | "exclude" | "rewrite">; privateRepo: () => string }, run: Run): WordCheckResult {
  // no entry at all = no list; a link whose target is missing is an entry, and fails in ownFile
  if (!lstatSync(o.wordsFile, { throwIfNoEntry: false })) return { code: 0, lines: [`word-check: skipped (${o.wordsFile} does not exist: no words to look for)`] };
  const words = readPrivateWords(ownFile(o.wordsFile, o.root));
  if (!words.length) return { code: 0, lines: [`word-check: skipped (${o.wordsFile} holds no words)`] };
  const g = gitAt(run);
  const top = g.git(["rev-parse", "--show-toplevel"]).trim();
  const commit = o.worktree ? undefined : g.git(["rev-parse", "--verify", `${o.source ?? "HEAD"}^{commit}`]).trim();
  const rules = o.tree(commit);
  // the repository's own name is read only to rewrite it: a tree with nothing to rewrite needs no name
  const { tree } = publicTree(commit ?? workingTree(top), { ...rules, privateRepo: (rules.rewrite ?? []).length ? o.privateRepo() : "-/-" }, g);
  // any occurrence counts (`wordListed`, `withWord` name the product too); a lockfile's integrity values are blanked first, so a baseline of 0 does not fail by chance
  const hits = treeFiles(top, tree).flatMap((f) => wordHits(f.path, f.text.replace(DIGEST, " "), words));
  const found = hits.length;
  if (found > o.baseline) return { code: 1, lines: [...hits, `word-check: found ${found}, baseline ${o.baseline}: ${found - o.baseline} more than the baseline in the tree that goes public. Remove the new ones (listed above with the old ones)`] };
  if (found < o.baseline) return { code: 0, lines: [`word-check: found ${found}, baseline ${o.baseline}. Lower it: set "wordCheck.baseline" to ${found} in ops.config.json`] };
  return { code: 0, lines: [`word-check: ok (found ${found} = baseline)`] };
}
