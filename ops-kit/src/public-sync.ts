/**
 * Sends the tree of a (private) repository's main to its public repository as one new commit, without its history.
 * The public repository, what goes, the files left out and the files rewritten come from the repository's `ops.config.json`
 * (`publicSync`); the checks and the `Private-Main:` trailer are the kit's. The commit is made with `git commit-tree <tree> -p <public main>`, so no
 * private commit becomes an ancestor and a push carries only the tree and the public repository's own history.
 * The first sync pushes a root commit to the empty public `main`; every later one opens a PR from `sync/<tag>` and merges it
 * (Rebase and merge) itself: a public PR is public once opened, so a human merge would check nothing. The version then gets
 * its public tag and Release in the same run.
 * Nothing private goes into the public commit, branch, PR or Release: the title is the version, and a major version's body is
 * one line pointing at its section of the public UPGRADING.md (none when that section is absent). The private commit subjects
 * are internal notes (their list once carried private sha, issue numbers and host details). Which private commit
 * a public tree came from is kept in the private repository, as `refs/public-sync/trees/<public tree>` on `origin`.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, posix } from "node:path";
import { ownerName } from "./config.ts";
import { PUBLIC_SYNC_MARK } from "./gh-guard.ts";
import { independentSync, isVersion, type Publication } from "./public-version.ts";
import { findSecrets, NO_HOST, type HostAws } from "./secrets.ts";

/** The user names fixtures and docs write in home paths: placeholders, not a person's. */
const PLACEHOLDER_USERS = ["dev", "example", "me", "x", "<you>"];
/** The same rule as ci.yml's `no personal home paths`: the placeholders fixtures and docs use pass. `\/` so that this line is not a match itself. */
export const HOME_PATH = String.raw`\/Users\/(?!(${PLACEHOLDER_USERS.join("|")})(?![A-Za-z0-9._-])|")`;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
/** Domains whose addresses are placeholders or public service addresses, not a person's. */
const EMAIL_OK = /@((.+\.)?example\.(com|org|invalid)|github\.com|users\.noreply\.github\.com|anthropic\.com|claude\.ai)$/i;
/** Private refs, one per public tree sent: the tree survives any merge method on the public side, the commit sha does not. */
export const TREES = "refs/public-sync/trees";
/** git's empty tree: what the first sync is compared with. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The public-side set every public tree gets (`ops-kit/public/`, public-kit.test.ts): its one placeholder is the public repository's `owner/name`. */
const KIT_PUBLIC = join(import.meta.dir, "..", "public");
export const PUBLIC_REPO = "__PUBLIC_REPO__";
export const README_SECTION = "## How this repository works";
const TEMPLATES = ".github/ISSUE_TEMPLATE";
const KIT_TEMPLATES = ["config.yml", "request.yml"];
const WORKFLOW = ".github/workflows/close-pull-requests.yml";
const SECURITY = "SECURITY.md";

/** `s` as literal text in a pattern, for `git grep -P` and JavaScript alike. */
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `repo` (`owner/name`) as a whole name: not inside a longer owner or name (`o/app` is not in `xo/app` or `o/app-public`),
 * while `.git` or a full stop may follow. One source for `git grep -P` and JavaScript, used with the case ignored.
 */
export function repoPattern(repo: string): string {
  return String.raw`(?<![A-Za-z0-9._-])${literal(repo)}(?![A-Za-z0-9_-]|\.(?!git(?![A-Za-z0-9._-]))[A-Za-z0-9._-])`;
}

/**
 * `user` in the path forms a home or a per-user temporary directory takes: `/home/<you>`, `/Users/<you>`,
 * `pytest-of-<you>`, `C:\Users\<you>` (also with the backslashes doubled, as JSON and JavaScript strings write them), not
 * inside a longer name. None for no name, one of the placeholders HOME_PATH lets pass, or one of `serviceUsers`: users
 * that are no one's (a host template's service user), whose homes the docs describe on purpose, compared ignoring case. `\/` as in HOME_PATH.
 */
function userPathPattern(user: string, serviceUsers: string[]): string | undefined {
  const same = (name: string) => name.toLowerCase() === user.toLowerCase(); // as the search, which ignores case
  if (!user || PLACEHOLDER_USERS.some(same) || serviceUsers.some(same)) return undefined;
  return String.raw`(\/home\/|\/Users\/|pytest-of-|C:\\\\?Users\\\\?)${literal(user)}(?![A-Za-z0-9._-])`;
}

/** The OS user running the sync; none when the system has no entry for it (a container's bare uid). */
function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** `err`: the first line of stderr: a failed command's error carries it (`ok`, `stderrLine`), the rate-limit retry reads it. */
export type Run = (cmd: string[], opts?: { input?: string; env?: Record<string, string> }) => { code: number; out: string; err?: string };

/**
 * `privateRepo`: this repository (`owner/name`); `target`: the public one. `include`: what goes public (paths, `dir/`
 * for a directory; omitted = the whole tree): a top-level entry added later stays private until it is named, a file
 * added under a named directory goes. `exclude`: the
 * exceptions inside it, files that only make sense in the private repository. `rewrite`: public-facing files in which
 * `privateRepo` is replaced by `target`.
 * `adopted`: the changes merged only on the public main are already in the private main, so the sync may replace them.
 * `user`: the name of the OS user running the sync, looked for in paths (default `os.userInfo().username`);
 * `serviceUsers`: OS users that are no one's, not looked for. `host`: the host's AWS names and accounts (`hostAws()`), looked for in
 * the change. `adoptBaseline`: with `versioning`, give a published target without a version record its baseline (`releaseBaseline`). `major`: the user's declaration that the public version's major goes up by one (read only with `versioning`;
 * without it a development major is a public minor). */
export type Options = { host?: HostAws; privateRepo: string; target: string; include?: string[]; exclude?: string[]; rewrite?: string[]; versioning?: "independent"; prerelease?: boolean; source?: string; targetUrl?: string; dryRun?: boolean; adopted?: boolean; adoptBaseline?: boolean; major?: boolean; user?: string; serviceUsers?: string[]; allowRefs?: string[] };

/** The first line of a failed command's stderr for its error, withheld when it has a secret's shape; the exit code when it is empty. */
export function stderrLine(r: { code: number; err?: string }): string {
  const line = r.err?.trim().split("\n")[0] ?? "";
  if (!line) return `(exit ${r.code})`;
  const kinds = [...new Set(findSecrets(line).map((h) => h.kind))];
  return kinds.length ? `(stderr withheld: ${kinds.join(",")})` : line;
}

/** `failed: <cmd>: <the first line of its stderr>`: the reason (an expired login, GitHub's rate limit) is in the error itself. */
export const ok = (r: { code: number; out: string; err?: string }, cmd: string[]) => {
  if (r.code !== 0) throw new Error(`failed: ${cmd.join(" ")}${r.err?.trim() ? ": " : " "}${stderrLine(r)}`);
  return r.out;
};

/**
 * `cmd` once more after 60 seconds when GitHub's rate limit refused it (GitHub asks to wait at least a minute before a retry
 * after a secondary rate limit): `gh pr create` and `gh pr merge` share the user's GraphQL budget with the other work on the host.
 * Any other failure (a login, an input) is returned as it is. The wait goes through `run`, so a test's run takes it without waiting.
 */
function retryOnRateLimit(run: Run, cmd: string[], o?: Parameters<Run>[1]): ReturnType<Run> {
  const r = run(cmd, o);
  if (r.code === 0 || !/rate limit/i.test(r.err ?? "")) return r;
  run(["sleep", "60"]);
  return run(cmd, o);
}

/**
 * Which lines are `## ` headings: not the ones inside a fenced code block (CommonMark: a fence of 3+ backticks or
 * tildes opens it, and only a fence of the same character, at least as long, with nothing after it, closes it).
 */
function headings(lines: string[]): boolean[] {
  let fence: string | null = null;
  return lines.map((l) => {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (m && fence === null) {
      fence = m[1]!;
      return false;
    }
    if (m && fence !== null && m[1]![0] === fence[0] && m[1]!.length >= fence.length && m[2]!.trim() === "") {
      fence = null;
      return false;
    }
    return fence === null && l.startsWith("## ");
  });
}

/** The `## How this repository works` heading of a README, if it has one (outside fenced code). */
export function policySectionAt(readme: string): number {
  const lines = readme.split("\n");
  const heading = headings(lines);
  return lines.findIndex((l, i) => heading[i] && l.trimEnd() === README_SECTION);
}

/**
 * The README with the kit's policy section: in place of its own `## How this repository works` (up to the next `## `
 * heading), else before its first `## ` heading, else at the end. One blank line around the section; the same input
 * gives the same output on the next sync, so an unchanged repository sends nothing.
 */
export function withPolicySection(readme: string, section: string): string {
  const lines = readme.split("\n");
  const heading = headings(lines);
  let start = policySectionAt(readme);
  let end: number;
  if (start >= 0) {
    end = heading.findIndex((h, i) => h && i > start);
    if (end < 0) end = lines.length;
  } else {
    start = heading.indexOf(true);
    if (start < 0) start = lines.length;
    end = start;
  }
  const before = lines.slice(0, start);
  while (before.length && before[before.length - 1]!.trim() === "") before.pop();
  const after = lines.slice(end);
  while (after.length && after[0]!.trim() === "") after.shift();
  return [...before, ...(before.length ? [""] : []), section.trimEnd(), ...(after.length ? ["", ...after] : [""])].join("\n");
}

export function personalEmails(text: string): string[] {
  return [...new Set((text.match(EMAIL) ?? []).filter((e) => !EMAIL_OK.test(e)))];
}

/** Whether tree path `p` is named by an include / exclude entry: a directory (trailing slash) names everything under it, a file only itself. */
export function underEntry(p: string, entry: string): boolean {
  return entry.endsWith("/") ? p.startsWith(entry) : p === entry;
}

/** git at the repository's top: `raw` gives the exit code, `git` the output (or a throw). */
export type Git = { raw: (args: string[], o?: Parameters<Run>[1]) => ReturnType<Run>; git: (args: string[], o?: Parameters<Run>[1]) => string };

export function gitAt(run: Run): Git {
  // Every git command runs at the repository's top: a path given to ls-files / update-index / ls-tree is relative to
  // the directory git runs in, while `<rev>:<path>` is not — and `ops-kit` may be started from a subdirectory.
  const top = ok(run(["git", "rev-parse", "--show-toplevel"]), ["git", "rev-parse", "--show-toplevel"]);
  const raw = (args: string[], o?: Parameters<Run>[1]) => run(["git", "-C", top, ...args], { ...o, env: { GIT_TERMINAL_PROMPT: "0", ...o?.env } }); // exit code wanted (`git grep` on a tree is limited to the directory git runs in, too)
  return { raw, git: (args, o) => ok(raw(args, o), ["git", ...args]) };
}

/** The tree to publish: the source tree, only what `include` names and without `exclude`, with `rewrite` pointing at the public repository. One builder for the sync and `check`. */
export function publicTree(src: string, opts: Pick<Options, "privateRepo" | "target" | "include" | "exclude" | "rewrite">, { raw, git }: Git): { tree: string; log: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "public-sync."));
  const log: string[] = [];
  const privateName = repoPattern(opts.privateRepo);
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    git(["read-tree", src], { env });
    const all = git(["ls-files", "-z", "--cached"], { env }).split("\0").filter(Boolean); // -z: paths as they are, unquoted
    const under = underEntry;
    const named = (p: string) => !opts.include || opts.include.some((e) => under(p, e));
    // a directory written without its trailing slash would match no file: everything under it would go (include: none)
    for (const e of [...(opts.include ?? []), ...(opts.exclude ?? [])]) {
      if (!e.endsWith("/") && !all.includes(e) && all.some((p) => p.startsWith(`${e}/`))) throw new Error(`publicSync: ${e} is a directory: write it as ${e}/`);
    }
    const leftOut = (p: string) => !named(p) || (opts.exclude ?? []).some((e) => under(p, e));
    const out = all.filter(leftOut);
    // index only: `git rm --cached` refuses an entry that differs from both HEAD and the working tree (a --source tag);
    // the paths go on stdin, so a long list does not hit the limit of a command line
    if (out.length) git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: out.map((p) => `${p}\0`).join("") });
    // checked once more in the index: update-index skips a path it cannot find, and a name that is not UTF-8 comes
    // back from ls-files as other bytes than git holds
    const stray = git(["ls-files", "-z", "--cached"], { env }).split("\0").filter((p) => p && leftOut(p));
    if (stray.length) throw new Error(`left in the tree although include / exclude leave it out:\n${stray.join("\n")}`);
    if (opts.include) {
      const missing = opts.include.filter((e) => !all.some((p) => under(p, e)));
      log.push(`included ${opts.include.join(", ")}: ${all.filter(named).length} of ${all.length} files${missing.length ? ` (not in the tree: ${missing.join(", ")})` : ""}`);
    }
    for (const e of opts.exclude ?? []) {
      const n = all.filter((p) => named(p) && under(p, e)).length;
      if (n) log.push(`excluded ${e}${e.endsWith("/") ? ` (${n} files)` : ""}`);
    }
    const left = new Set(out);
    for (const p of opts.rewrite ?? []) {
      if (left.has(p) || raw(["cat-file", "-e", `${src}:${p}`]).code !== 0) continue; // not sent: nothing to rewrite
      const body = git(["cat-file", "blob", `${src}:${p}`]);
      const rewritten = body.replace(new RegExp(privateName, "gi"), () => opts.target); // whole names only: the public name may start with the private one
      if (rewritten === body) continue;
      const blob = git(["hash-object", "-w", "--stdin"], { input: rewritten + "\n" });
      const mode = git(["ls-tree", src, "--", p]).split(" ")[0];
      git(["update-index", "--cacheinfo", `${mode},${blob},${p}`], { env });
      log.push(`rewrote ${opts.privateRepo} → ${opts.target} in ${p}`);
    }
    // The public-side set, in every tree (no setting): the Issue forms become the one request form, the workflow that
    // closes outside pull requests is added, SECURITY.md only where the repository has none, and README.md gets the
    // policy section. Read from the index, so excluded and rewritten files are seen as they will be sent.
    const kit = (rel: string) => readFileSync(join(KIT_PUBLIC, rel), "utf8").replaceAll(PUBLIC_REPO, opts.target);
    const indexed = (p: string) => git(["ls-files", "--cached", "--", p], { env }).split("\n").filter(Boolean);
    const put = (p: string, body: string) => git(["update-index", "--add", "--cacheinfo", `100644,${git(["hash-object", "-w", "--stdin"], { input: body })},${p}`], { env });
    const forms = indexed(TEMPLATES);
    if (forms.length) git(["update-index", "--force-remove", "--", ...forms], { env });
    for (const f of KIT_TEMPLATES) put(`${TEMPLATES}/${f}`, kit(`${TEMPLATES}/${f}`));
    log.push(`public kit: ${TEMPLATES}/ is ${KIT_TEMPLATES.join(", ")}${forms.length ? ` (removed ${forms.map((p) => p.slice(TEMPLATES.length + 1)).join(", ")})` : ""}`);
    put(WORKFLOW, kit(WORKFLOW));
    log.push(`public kit: added ${WORKFLOW}`);
    const own = [SECURITY, `.github/${SECURITY}`, `docs/${SECURITY}`].find((p) => indexed(p).length); // where GitHub reads it
    if (own) log.push(`public kit: kept the repository's ${own}`);
    else {
      put(SECURITY, kit(SECURITY));
      log.push(`public kit: added ${SECURITY}`);
    }
    const readme = git(["ls-files", "-s", "--", "README.md"], { env });
    if (!readme) throw new Error(`README.md is not in the tree: the public kit's "${README_SECTION}" section has nowhere to go`);
    const current = `${git(["cat-file", "blob", readme.split(/\s+/)[1]!])}\n`;
    const next = withPolicySection(current, kit("README.section.md"));
    put("README.md", next);
    const placed = next.split("\n");
    const placedHeadings = headings(placed);
    const section = policySectionAt(next);
    const after = placed.find((l, i) => i > section && placedHeadings[i]);
    log.push(`public kit: README.md — ${policySectionAt(current) >= 0 ? `replaced ${README_SECTION}` : after ? `inserted ${README_SECTION} before ${after}` : `appended ${README_SECTION} (no ## heading)`}`);
    return { tree: git(["write-tree"], { env }), log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What the tree to publish must not hold, the same for the sync and `check`: the private repository's name (the
 * rewrite already replaced it where readers need the public one) in the files (binary ones too: -a) and their paths, a
 * home path (CI's rule), an address of a person, a secret-shaped value by the rules (with `host`'s AWS names and accounts
 * when given: `check` passes them where the host has them; the sync's first check does not). Throws on the first kind
 * found, with where.
 * git grep: 0 = a match, 1 = none, anything else = it failed, which must stop too.
 */
export function checkTree(tree: string, privateRepo: string, { raw, git }: Git, host: HostAws = NO_HOST): void {
  const privateName = repoPattern(privateRepo);
  const privateNames = raw(["grep", "-ainoP", "-e", privateName, tree]);
  if (privateNames.code !== 0 && privateNames.code !== 1) throw new Error("git grep for private repository failed");
  // -z: the paths as they are (without it git quotes a path with a tab or a non-ASCII letter, and `\t` hides the boundary)
  const paths = git(["ls-tree", "-r", "-z", "--name-only", tree]).split("\0").filter(Boolean);
  const inPaths = paths.filter((p) => new RegExp(privateName, "i").test(p));
  if (privateNames.code === 0 || inPaths.length) {
    throw new Error(`private repository name in public output:\n${privateNames.out}${inPaths.map((p) => `\n(path) ${p}`).join("")}`);
  }
  const home = raw(["grep", "-anP", HOME_PATH, tree, "--", ":!.github/workflows/ci.yml"]);
  if (home.code === 0) throw new Error(`a personal home path in the tree:\n${home.out}`);
  if (home.code !== 1) throw new Error("git grep for home paths failed");
  const mails = raw(["grep", "-ahoE", EMAIL.source, tree]);
  if (mails.code !== 0 && mails.code !== 1) throw new Error("git grep for e-mail addresses failed");
  const found = personalEmails(mails.out);
  if (found.length) throw new Error(`a personal e-mail address in the tree (${found.length})`);
  // every line of every file against the secret rules, as the sync reads a first sync
  const secrets = secretsBetween(EMPTY_TREE, tree, host, git).map((h) => `${h.file}:${h.line} (${h.kind})`);
  if (secrets.length) throw new Error(`${TREE_SECRETS}\n${[...new Set(secrets)].join("\n")}`);
}

/** A character of a path a document names: not whitespace, not a Markdown or sentence delimiter (ASCII or Japanese). */
const PATH_CHAR = String.raw`[^\s\x60'"()<>\[\]{},;:|*#?!、。，．「」『』（）【】]`;

/** An allowRefs name is meant when it is the whole name, or when Japanese text follows it directly (`private/CLAUDE.mdに書く`): that text is outside the name. */
function allowed(name: string, allowRefs: string[]): boolean {
  return allowRefs.some((a) => name === a || (name.startsWith(a) && /^[^\x00-\x7f]/.test(name.slice(a.length)) && /[\x00-\x7f]$/.test(a)));
}

/**
 * The lines of the tree's Markdown documents that name a path the sync leaves out (`exclude`), as `<file>:<line> <path>`:
 * a reader of the public copy cannot open it. A file entry is named by its path, a directory entry (`dir/`) by a path
 * under it (`dir/` alone is not a path). A name inside a longer path (`a/docs/x.md`, `/private/tmp`) is not one, and a
 * full stop that ends the sentence is not part of it. `allowRefs` are the names that are meant.
 */
export function leftOutRefs(tree: string, exclude: string[], allowRefs: string[], { git }: Git): string[] {
  if (!exclude.length) return [];
  // a path character before the name makes it part of a longer path; one after a file entry too (but not a full stop that ends
  // the sentence). A path under a directory entry runs to whitespace or a Markdown / sentence delimiter, so `+` and non-ASCII
  // names stay whole (`private/計画.md`, `private/plan+draft.md`) and are matched against allowRefs in full, except that
  // Japanese text directly after an allowRefs name is outside that name.
  const names = exclude.map((e) => (e.endsWith("/") ? `${literal(e)}${PATH_CHAR}+` : `${literal(e)}(?![A-Za-z0-9_/+~@%-]|\\.[A-Za-z0-9_])`));
  const re = new RegExp(`(?<![A-Za-z0-9_./-])(?:${names.join("|")})`, "g");
  const hits: string[] = [];
  for (const path of git(["ls-tree", "-r", "-z", "--name-only", tree]).split("\0").filter((p) => p.endsWith(".md"))) {
    git(["show", `${tree}:${path}`]).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(re)) {
        const name = m[0].replace(/\.+$/, "");
        if (name.endsWith("/") || allowed(name, allowRefs)) continue;
        hits.push(`${path}:${i + 1} ${name}`);
      }
    });
  }
  return [...new Set(hits)];
}

/** The relative specifiers of a line of code: `from "…"`, `import "…"`, `import("…")`, `require("…")`. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])(\.{1,2}\/[^"'\n]*)\1/g;

/**
 * The lines of the tree's code that import (relative `./` or `../`) a file the sync leaves out, as
 * `<file>:<line> <path>`: the public copy would not build. A specifier is resolved as a module would be (as written, with an
 * extension, or as a directory index; a `.js` one also as `.ts` / `.tsx`); one that names nothing in either the source or
 * the tree was never there and is not looked at. No type check or bundler runs, and package names are not looked at. Lines
 * are matched as text, so a string or comment that holds such an import (a test's fixture code) counts as one too.
 */
export function leftOutImports(tree: string, src: string, { git }: Git): string[] {
  const list = (rev: string) => new Set(git(["ls-tree", "-r", "-z", "--name-only", rev]).split("\0").filter(Boolean));
  const published = list(tree);
  const source = list(src);
  const hits: string[] = [];
  for (const path of published) {
    if (!/\.(?:[mc]?js|tsx?)$/.test(path)) continue;
    git(["show", `${tree}:${path}`]).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(SPECIFIER)) {
        const base = posix.join(posix.dirname(path), m[2]!);
        const candidates = [base, ...[".ts", ".tsx", ".js", ".mjs", ".json"].map((e) => base + e), ...["ts", "tsx", "js"].map((e) => `${base}/index.${e}`)];
        if (/\.js$/.test(base)) candidates.push(base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"));
        if (candidates.some((c) => published.has(c))) continue;
        const gone = candidates.find((c) => source.has(c));
        if (gone) hits.push(`${path}:${i + 1} ${gone}`);
      }
    });
  }
  return [...new Set(hits)];
}

/** A line break a code span does not cross: the next line starts a new block (blank, heading, quote, list item, a fence). */
const BLOCK = String.raw`\n(?:[ \t]*(?:\n|\0|$)|[ \t]{0,3}(?:#{1,6}(?:[ \t]|$)|>|[-*+][ \t]|\d{1,9}[.)][ \t]))`;
/** A code span: a run of backticks, then the shortest text up to the same run, not over a {@link BLOCK} break. */
const SPAN = new RegExp(String.raw`(?<!\x60)(\x60+)(?!\x60)(?:(?!${BLOCK})[^\0])*?(?<!\x60)\1(?!\x60)`, "g");

/**
 * The lines of the tree's Markdown documents whose running text (code fences and inline code left out) holds a value in the
 * shape of a commit hash, as `<file>:<line> <value>`: 7 to 40 hexadecimal digits with both a digit and a letter a-f in them
 * (a decimal number, or a word made of letters only, is not one). A reader of the public copy cannot use a commit of the
 * private history; an example goes in code.
 */
export function commitHashes(tree: string, { git }: Git): string[] {
  const re = /(?<![0-9A-Za-z_])[0-9a-f]{7,40}(?![0-9A-Za-z_])/g;
  const hits: string[] = [];
  for (const path of git(["ls-tree", "-r", "-z", "--name-only", tree]).split("\0").filter((p) => p.endsWith(".md"))) {
    // Fenced lines become empty (a closing fence is the marker alone, as lint's `unfenced` reads it). A code span may hold
    // backticks of a shorter run and go on over a line break, but not into a new block (a blank line, a heading, a quote, a
    // list item, a fence): an unclosed backtick does not hide the next heading. Spans become blanks with the line breaks kept.
    let fence = "";
    const prose = git(["show", `${tree}:${path}`]).split("\n").map((line) => {
      const open = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (open && open[0] === fence[0] && open.length >= fence.length && line.trim() === open) fence = "";
        return "\0";
      }
      if (open) fence = open;
      return open ? "\0" : line;
    });
    prose
      .join("\n")
      .replace(SPAN, (span) => span.replace(/[^\n]/g, " "))
      .split("\n")
      .forEach((text, i) => {
        for (const m of text.matchAll(re)) if (/[0-9]/.test(m[0]) && /[a-f]/.test(m[0])) hits.push(`${path}:${i + 1} ${m[0]}`);
      });
  }
  return [...new Set(hits)];
}

function checkHashes(tree: string, g: Git): void {
  const hashes = commitHashes(tree, g);
  if (hashes.length) throw new Error(`a document names a commit hash in its text (a reader of the public copy cannot use it: write what it means, or put an example in code):\n${hashes.join("\n")}`);
}

const DAY = String.raw`20\d\d-\d\d-\d\d`;
const SAID_JA = "利用者(?:の(?:指摘|決定|指示|回答|指定|判断|発言|言葉|要望|方針|返事|承認|依頼|希望|意見)|[はが][^。\\n]{0,60}?(?:言っ|答え|頼ん|決め|指摘し|指示し|認め|選ん|確かめ|確認し|報告し|伝え|求め|承認し|了承し|依頼し))";
const SAID_EN = String.raw`\b(?:user|owner)(?:['’]s)?\s(?:(?!\.\s)[^\n]){0,30}?\b(?:decisions?|decided|instructions?|remarks?|said|asked|told|pointed|request(?:ed|s)?|answer(?:ed|s)?|words|rules?|direction|chose|wanted|replied|confirmed|approved)\b`;
/** Text of one sentence between the two: up to 80 characters with no full stop (Japanese) or full stop and space (English). */
const GAP_JA = String.raw`[^。\n]{0,80}?`;
const GAP_EN = String.raw`(?:(?!\.\s)[^\n]){0,80}?`;
/** A day and who said something, close together in one sentence, in either order; Japanese and English. */
const SAYINGS = [
  new RegExp(`${DAY}${GAP_JA}${SAID_JA}`),
  new RegExp(`${SAID_JA}${GAP_JA}${DAY}`),
  new RegExp(`${SAID_EN}${GAP_EN}${DAY}`, "i"),
  new RegExp(`${DAY}${GAP_EN}${SAID_EN}`, "i"),
];

/**
 * The lines of the tree's text files that say when the user (or the owner) said something, as `<file>:<line>`: a date next
 * to "the user's decision", "the owner said" or the Japanese for the user's remark, decision, instruction or answer. The
 * public copy keeps the rule and not who said it and when; where a rule came from stays in the private backlog. Only the
 * lines that hold a date are read (one `git grep` over the tree; binary files are left out).
 */
export function userSayings(tree: string, { raw }: Git): string[] {
  const r = raw(["grep", "-n", "-I", "-E", "20[0-9]{2}-[0-9]{2}-[0-9]{2}", tree]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`git grep failed: ${stderrLine(r)}`);
  const hits: string[] = [];
  for (const row of r.out.split("\n")) {
    const m = /^[^:]*:(.*?):(\d+):(.*)$/.exec(row);
    if (m && SAYINGS.some((re) => re.test(m[3]!))) hits.push(`${m[1]}:${m[2]}`);
  }
  return hits;
}

function checkSayings(tree: string, g: Git): void {
  const sayings = userSayings(tree, g);
  if (sayings.length) throw new Error(`a file says when the user said something (the public copy must not carry who said what and when: keep the rule, drop the date and the speaker):\n${sayings.join("\n")}`);
}

function checkImports(tree: string, src: string, g: Git): void {
  const imports = leftOutImports(tree, src, g);
  if (imports.length) throw new Error(`a file the sync publishes imports a file the sync leaves out (publish the imported file, or leave out the importer too):\n${imports.join("\n")}`);
}

function checkRefs(tree: string, opts: Pick<Options, "exclude" | "allowRefs">, g: Git): void {
  const refs = leftOutRefs(tree, opts.exclude ?? [], opts.allowRefs ?? [], g);
  if (refs.length) throw new Error(`a document names a path the sync leaves out (fix the line, or name the path in publicSync.allowRefs):\n${refs.join("\n")}`);
}

const TREE_SECRETS = "a secret-shaped value in the tree:";

/**
 * A stop on a secret-shaped value in the tree, with one more line when origin/main's tree, built by origin/main's own
 * publicSync, passes `check`: the source is a tag from before the fix, checked by this kit's newer rules (the scheduled
 * sync sends the running release's tag, which lags main until the next promotion). The stop reads as waiting for a newer
 * tag rather than as a value to remove; the sync still stops. `main` loads origin/main's options (it may throw).
 */
export function withStaleNote(message: string, main: () => Pick<Options, "privateRepo" | "target" | "include" | "exclude" | "rewrite" | "allowRefs">, run: Run): string {
  if (!message.startsWith(TREE_SECRETS)) return message;
  try {
    check({ ...main(), source: "origin/main" }, run);
  } catch {
    return message;
  }
  return `${message}\norigin/main's tree has none: the source is older than the fix. Send a tag that has it once that tag runs (promote it), with no edit`;
}

/**
 * The lines `to` adds over `from`, by file, against the kit's secret rules (the same as the gh guard's) with `host`'s AWS
 * names and accounts. A hit says the kind and the place, never the value; `line` counts the file's added lines, which
 * from the empty tree are its lines.
 */
function secretsBetween(from: string, to: string, host: HostAws, git: Git["git"]): Array<{ file: string; line: number; kind: string }> {
  // --text: a file git calls binary is read too. The added lines of a file are read as one text (in order), so a rule that
  // looks at the label above a value sees an added label; an unchanged label line is not in the diff.
  const diff = git(["diff", "--text", "--no-textconv", "--unified=0", "--no-color", "--no-ext-diff", from, to]);
  const added = new Map<string, string[]>();
  let file = "";
  let header = false; // between `diff --git` and the first hunk: an added line can begin with "++ " too
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) header = true;
    else if (header && line.startsWith("+++ ")) file = line.slice(6);
    else if (line.startsWith("@@")) header = false;
    else if (!header && line.startsWith("+")) {
      const lines = added.get(file) ?? [];
      lines.push(line.slice(1));
      added.set(file, lines);
    }
  }
  return [...added].flatMap(([file, lines]) => findSecrets(lines.join("\n"), host).map((h) => ({ file, ...h })));
}

/**
 * The checks of the tree to publish, without sending or reading the public side (no network): the tree of `source`
 * (default HEAD) built as the sync builds it, then `checkTree`. For CI, so that a change stops before it is merged
 * rather than at the sync after its tag.
 */
export function check(opts: Pick<Options, "host" | "privateRepo" | "target" | "include" | "exclude" | "rewrite" | "allowRefs" | "source">, run: Run): string {
  const g = gitAt(run);
  const src = g.git(["rev-parse", "--verify", `${opts.source ?? "HEAD"}^{commit}`]);
  const { tree } = publicTree(src, opts, g);
  checkTree(tree, opts.privateRepo, g, opts.host);
  checkRefs(tree, opts, g);
  checkImports(tree, src, g);
  checkHashes(tree, g);
  checkSayings(tree, g);
  return `public check: ok (${g.git(["ls-tree", "-r", "--name-only", tree]).split("\n").filter(Boolean).length} files)`;
}

/**
 * With `versioning: "independent"` the public version comes from the version record on private origin, which only a
 * `vX.Y.Z` tag can move. A dry run of anything else (HEAD, a branch, a sha) does not go near that record or its lock: it
 * builds and checks the tree as a sync without versions does, and says that the version is provisional. So nobody makes
 * a throwaway tag to see what would go public.
 */
export function sync(opts: Options, run: Run): string {
  if (!opts.versioning) return send(opts, run);
  if (opts.dryRun && !opts.adoptBaseline && !isVersion(opts.source))
    return `version: 仮 (provisional: --source ${opts.source ?? "origin/main"} is not a vX.Y.Z tag; the public version is decided by the tag of the real sync)\n${send(opts, run)}`;
  return independentSync(opts, run, (p, dryRun) => send({ ...opts, dryRun: dryRun ?? opts.dryRun }, run, p));
}

function send(opts: Options, run: Run, publication?: Publication): string {
  if (opts.target.toLowerCase() === opts.privateRepo.toLowerCase()) throw new Error(`the public repository is the private one (${opts.target}): set publicSync.target to another repository`);
  const source = opts.source ?? "origin/main";
  const url = opts.targetUrl ?? `https://github.com/${opts.target}.git`;
  const privateName = repoPattern(opts.privateRepo);
  const g = gitAt(run);
  const { raw, git } = g;
  const log: string[] = [];

  const src = git(["rev-parse", "--verify", `${source}^{commit}`]);
  // A --source that names a tag is a version: its name goes into the title, and later onto the public side as a release.
  const tag = publication?.version ?? (opts.source && raw(["rev-parse", "--verify", "-q", `refs/tags/${opts.source}`]).code === 0 ? opts.source : undefined);
  const remote = raw(["ls-remote", url, "refs/heads/main"], { env: { GIT_TERMINAL_PROMPT: "0" } });
  if (remote.code !== 0 && !opts.dryRun) throw new Error(`cannot read ${url} (does ${opts.target} exist?)`);
  if (remote.code !== 0) log.push(`${opts.target}: not reachable — dry-run as the first sync`);
  const initial = remote.code !== 0 || remote.out === "";

  // The public main must be exactly what the last sync left; anything merged only there would be overwritten.
  let parent: string | undefined;
  let lastPrivate: string | undefined;
  const publicMain = () => {
    git(["fetch", "-q", url, "+refs/heads/main:refs/public-sync/main"], { env: { GIT_TERMINAL_PROMPT: "0" } });
    return git(["rev-parse", "refs/public-sync/main"]);
  };
  const recorded = (commit: string) => raw(["rev-parse", "--verify", "-q", `${TREES}/${git(["rev-parse", `${commit}^{tree}`])}`]).out || undefined;
  if (!initial) {
    parent = publicMain();
    git(["fetch", "-q", "origin", `+${TREES}/*:${TREES}/*`], { env: { GIT_TERMINAL_PROMPT: "0" } });
    lastPrivate = recorded(parent);
    if (!lastPrivate) {
      if (!opts.adopted)
        throw new Error(`${opts.target} main changed after the last sync (its tree is not one this script sent): bring those changes into ${opts.privateRepo}, then sync with --adopted`);
      log.push(`${opts.target} main changed after the last sync: replaced (--adopted)`);
    }
    // a sync PR a failed run left open is merged now (only on a public main this script left, so nothing there is lost)
    // only a PR of this script: from a branch of the public repository itself (a fork's `sync/…` is someone else's), whose
    // tree has a record here (the record is pushed before the PR is opened)
    const [open, openBranch] = openSyncPr(opts, run);
    if (open && openBranch) {
      git(["fetch", "-q", url, `+refs/heads/${openBranch}:refs/public-sync/pr`], { env: { GIT_TERMINAL_PROMPT: "0" } });
      if (!recorded("refs/public-sync/pr")) throw new Error(`sync PR #${open} on ${opts.target} has a tree this script did not send: close it`);
    }
    if (open && (opts.dryRun || !lastPrivate)) {
      if (!lastPrivate) throw new Error(`sync PR #${open} is still open on ${opts.target}: close it first (the public main changed after the last sync)`);
      log.push(`dry-run: would merge sync PR #${open} on ${opts.target}`);
    } else if (open) {
      merge(open, opts, run, log);
      parent = publicMain();
      lastPrivate = recorded(parent);
      if (!lastPrivate) throw new Error(`${opts.target} main after merging sync PR #${open} has no record of its tree in ${opts.privateRepo}`);
    }
    // Independent versions: the record names the version of the commit it completed; the commit's title may be another
    // (an adopted baseline, a version corrected in the record). Any other head is a plan's merge, titled with its version.
    releaseLast(parent, opts, run, git, log, publication?.completed?.commit === parent ? publication.completed.version : undefined);
  }

  const built = publicTree(src, opts, g);
  const tree = built.tree;
  log.push(...built.log);

  if (parent && tree === git(["rev-parse", `${parent}^{tree}`])) return [...log, `nothing to sync: ${opts.target} main already has this tree`].join("\n");

  // never backwards: a source older than the last sync would put an old tree on the public side (a hand run with a newer
  // commit, then the daily run with the latest tag)
  if (lastPrivate && src !== lastPrivate && raw(["merge-base", "--is-ancestor", src, lastPrivate]).code === 0)
    throw new Error(`${source} is older than what ${opts.target} has: nothing is sent backwards (send a newer tag)`);
  const title = tag ?? "sync";
  const branch = `sync/${tag ?? tree.slice(0, 7)}`;
  const message = `${title}\n`;

  checkTree(tree, opts.privateRepo, g);
  checkRefs(tree, opts, g);
  checkImports(tree, src, g);
  checkHashes(tree, g);
  checkSayings(tree, g);
  // The same in the message, and no address of a person in the author / committer the commit will carry (env and
  // config, as git itself resolves them).
  if (new RegExp(privateName, "i").test(message)) throw new Error("private repository name in public output:\n(commit message)");
  // -z: the paths as they are (without it git quotes a path with a tab or a non-ASCII letter, and `\t` hides the boundary)
  const paths = git(["ls-tree", "-r", "-z", "--name-only", tree]).split("\0").filter(Boolean);
  // The name of the OS user running the sync in a path: in the files (-a), their paths (from the tree's root, so a
  // top-level home/<you>/ counts) and the message. A placeholder name, a service user, or none, is not looked for.
  const userPath = userPathPattern(opts.user ?? osUser(), opts.serviceUsers ?? []);
  if (userPath) {
    const userFiles = raw(["grep", "-ainP", userPath, tree]); // -i: a Windows path ignores case
    if (userFiles.code !== 0 && userFiles.code !== 1) throw new Error("git grep for the OS user's name failed");
    const re = new RegExp(userPath, "i");
    const userPaths = paths.filter((p) => re.test(`/${p}`));
    const userMessage = re.test(message);
    if (userFiles.code === 0 || userPaths.length || userMessage) {
      throw new Error(`the OS user's name in a path in public output (a user that is no one's goes in publicSync.serviceUsers):\n${userFiles.out}${userPaths.map((p) => `\n(path) ${p}`).join("")}${userMessage ? "\n(commit message)" : ""}`);
    }
  }
  const ident = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map((v) => git(["var", v])).join("\n");
  const found = personalEmails(`${message}\n${ident}`);
  if (found.length) throw new Error(`a personal e-mail address in the commit message or the author / committer (${found.length}); commit as your users.noreply.github.com address`);
  if (new RegExp(HOME_PATH).test(message)) throw new Error("a personal home path in the commit message");
  // what changes on the public side (every file the first time), with the host's AWS names and accounts too (the shapes
  // alone, the tree check above already judged in every file)
  const secrets = secretsBetween(parent ? `${parent}^{tree}` : EMPTY_TREE, tree, opts.host ?? NO_HOST, git).map((h) => `${h.file} (${h.kind})`);
  if (secrets.length) throw new Error(`a secret-shaped value in what would go public:\n${[...new Set(secrets)].join("\n")}`);
  log.push(`checks: no private repository name, no personal home path${userPath ? ", no path with the OS user's name" : ""}, no personal e-mail address, no secret-shaped value in the change`);

  publication?.prepare(tree);
  if (opts.dryRun) {
    log.push(`dry-run: would ${initial ? "push a root commit to main" : `open a PR from ${branch}`} on ${opts.target} with tree ${tree}`, "", message);
    return log.join("\n");
  }
  // the record of where this tree came from stays private, and goes first: a sync on the public side without its record
  // would stop the next run as "changed after the last sync". A record whose sync never lands (a failed push, a PR closed
  // unmerged) is one nothing looks up.
  git(["push", "-q", "origin", `${src}:${TREES}/${tree}`]);
  const commit = git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-F", "-"], { input: message });
  if (initial) {
    git(["push", "-q", url, `${commit}:refs/heads/main`]);
    log.push(`pushed the first sync ${commit.slice(0, 7)} to ${opts.target} main`);
  } else {
    // Forced: a closed sync PR of the same tag leaves its branch behind, and no open sync PR uses it (checked above).
    git(["push", "-q", url, `+${commit}:refs/heads/${branch}`]);
    const pr = ok(retryOnRateLimit(run, ["gh", "pr", "create", "-R", opts.target, "--base", "main", "--head", branch, "--title", title, "--body-file", "-"], { input: "" }), ["gh", "pr", "create"]);
    log.push(`opened ${pr}`);
    // a failed merge leaves the PR open with the reason; the next run merges it. By number: the gh front lets this merge
    // through only with the PR named (PUBLIC_SYNC_MARK)
    const opened = /\/pull\/(\d+)\s*$/.exec(pr)?.[1];
    if (opened === undefined) throw new Error(`could not read the number of the sync PR on ${opts.target} from gh pr create (it stays open; the next run merges it): ${pr}`);
    merge(opened, opts, run, log);
  }
  releaseLast(publicMain(), opts, run, git, log);
  return log.join("\n");
}

/** The first open sync PR of this script (number, branch): from a branch of the public repository itself, not a fork's. */
export function openSyncPr(opts: Options, run: Run): [string | undefined, string | undefined] {
  const [open, branch] = ok(run(["gh", "pr", "list", "-R", opts.target, "--state", "open", "--json", "number,headRefName,isCrossRepository", "-q", '.[] | select((.headRefName | startswith("sync/")) and (.isCrossRepository | not)) | "\\(.number) \\(.headRefName)"']), ["gh", "pr", "list"]).split("\n")[0]!.split(" ");
  return [open || undefined, branch || undefined];
}

/**
 * The baseline of a published target that has no version record: `version` as the public tag and Release of the public
 * main's current commit, which stays as it is (no commit is added: GitHub's Rebase and merge drops a commit without changes).
 * `independentSync` checks the target and the source first.
 */
export function releaseBaseline(opts: Options, run: Run, commit: string, version: string): string {
  const log: string[] = [];
  releaseLast(commit, opts, run, gitAt(run).git, log, version);
  return log.join("\n");
}

/**
 * Rebase and merge (the public main takes PRs only, rebased): the head commit keeps its title, the version. `pr` is the number;
 * PUBLIC_SYNC_MARK names the public copy (as owner/name) and the PR, so the gh front in an app's Task lets this merge through
 * (`gh-guard.ts`). `-R` is the target as configured: the schema takes `owner/name` only, and the front compares both as
 * `owner/name`, so a target that differs only in case still matches.
 */
function merge(pr: string, opts: Options, run: Run, log: string[]): void {
  const r = retryOnRateLimit(run, ["gh", "pr", "merge", pr, "-R", opts.target, "--rebase", "--delete-branch"], { env: { [PUBLIC_SYNC_MARK]: `${ownerName(opts.target)}#${pr}` } });
  if (r.code !== 0) throw new Error(`could not merge sync PR ${pr} on ${opts.target} (it stays open; the next run merges it): ${r.err?.trim() ? stderrLine(r) : `gh pr merge exited ${r.code}`}`);
  log.push(`merged sync PR ${pr} on ${opts.target}`);
}

/** A public major version: `vN.0.0` with N ≥ 1. */
const isMajor = (version: string) => /^v[1-9]\d*\.0\.0$/.test(version);

/**
 * The body of a major version's Release (`vN.0.0`, N ≥ 1; read from the version, not from `opts.major`): one line pointing at
 * the section `## vN.0.0` of the public tree's UPGRADING.md, the anchor being GitHub's slug of that heading. "" for any other
 * version, and when the public commit has no UPGRADING.md with that heading line.
 */
function majorNotes(last: string, version: string, opts: Options, git: (args: string[]) => string): string {
  if (!isMajor(version)) return "";
  // `ls-tree` prints nothing for a missing file (a `git show` would fail)
  if (git(["ls-tree", "--name-only", last, "--", "UPGRADING.md"]).trim() === "") return "";
  const heading = `## ${version}`;
  if (!git(["show", `${last}:UPGRADING.md`]).split("\n").some((l) => l.trimEnd() === heading)) return "";
  const anchor = version.replaceAll(".", "");
  return `What changes in ${version}, what needs your hand and whether you can go back: https://github.com/${opts.target}/blob/${version}/UPGRADING.md#${anchor}`;
}

/**
 * The version of the last sync on the public main (a commit titled `v1.2.3`, or the `version` given) as a public tag and GitHub Release on
 * that commit, once: made through the API (`gh release create --target`), so nothing is pushed and no public workflow is
 * needed. A bare --target-url is not GitHub: its commits are not on the public repository. With `prerelease` the Release
 * is made a prerelease, so it is not Latest: only a check of the public repository (`gh release edit --latest`) promotes it.
 */
function releaseLast(last: string, opts: Options, run: Run, git: (args: string[]) => string, log: string[], version = /^v\d+\.\d+\.\d+$/.exec(git(["log", "-1", "--format=%s", last]))?.[0]): void {
  if (!version) return;
  if (opts.targetUrl) return void log.push("release: skipped (--target-url)");
  if (opts.versioning) {
    const url = `https://github.com/${opts.target}.git`;
    const tags = git(["ls-remote", url, `refs/tags/${version}`, `refs/tags/${version}^{}`]);
    const target = tags.trim().split("\n").at(-1)?.split(/\s/)[0];
    if (target && target !== last) throw new Error(`public tag ${version} points at another commit`);
    const releases = ok(run(["gh", "api", "--paginate", `repos/${opts.target}/releases`, "--jq", ".[].tag_name"]), ["gh", "api", "releases"]);
    if (releases.split("\n").includes(version)) {
      if (!target) throw new Error(`public Release ${version} has no tag`);
      return;
    }
  } else if (run(["gh", "release", "view", version, "-R", opts.target, "--json", "tagName"]).code === 0) return;
  const notes = majorNotes(last, version, opts, git);
  if (!notes && isMajor(version)) log.push(`release: no notes (UPGRADING.md has no ## ${version})`);
  if (opts.dryRun) return void log.push(`dry-run: would release ${version} on ${opts.target} at ${last.slice(0, 7)}${notes ? " with notes" : ""}`);
  ok(run(["gh", "release", "create", version, "-R", opts.target, "--target", last, "--title", version, "--notes", notes, ...(opts.prerelease ? ["--prerelease"] : [])]), ["gh", "release", "create"]);
  log.push(`released ${version} on ${opts.target} at ${last.slice(0, 7)}`);
}

export const spawnRun: Run = (cmd, o) => {
  const p = Bun.spawnSync(cmd, {
    stdin: o?.input === undefined ? "ignore" : new TextEncoder().encode(o.input),
    env: { ...process.env, ...o?.env },
    stderr: "pipe",
  });
  return { code: p.exitCode ?? 1, out: p.stdout.toString().replace(/\n$/, ""), err: p.stderr.toString().trim().split("\n")[0] };
};
