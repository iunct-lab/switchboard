import { closeSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { currentRepo } from "./repo.ts";
export type Bump = "major" | "minor" | "patch";

const BREAKING = /^[a-z]+(\([^)]*\))?!:/;
const FEAT = /^feat(\([^)]*\))?:/;

export function bumpType(subjects: string[]): Bump {
  if (subjects.some((s) => BREAKING.test(s))) return "major";
  if (subjects.some((s) => FEAT.test(s))) return "minor";
  return "patch";
}

export function nextVersion(latestTag: string | null, bump: Bump): string {
  if (!latestTag) return "v0.1.0";
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(latestTag);
  if (!m) throw new Error(`not a semver tag: ${latestTag}`);
  const [maj, min, pat] = m.slice(1).map(Number) as [number, number, number];
  if (bump === "major") return `v${maj + 1}.0.0`;
  if (bump === "minor") return `v${maj}.${min + 1}.0`;
  return `v${maj}.${min}.${pat + 1}`;
}

export function releaseNotes(commits: { sha: string; subject: string }[], prevTag: string | null, tag: string, repo = currentRepo()): string {
  const lines = commits.map(({ subject }) => {
    const m = /^(.*?)\s*\(#(\d+)\)$/.exec(subject);
    return m ? `- #${m[2]} ${m[1]}` : `- ${subject}`;
  });
  if (prevTag) lines.push("", `https://github.com/${repo}/compare/${prevTag}...${tag}`);
  return lines.join("\n") + "\n";
}

/** The newest strict `vX.Y.Z` tag of a `--sort=-v:refname` list; hand-made `v1.0` or `v1.0.0-rc1` are ignored, never fatal. */
export function latestSemver(tags: string[]): string | null {
  return tags.find((t) => /^v\d+\.\d+\.\d+$/.test(t)) ?? null;
}

export type Sh = (cmd: string[], input?: string) => { ok: boolean; out: string };

const lines = (out: string) => out.split("\n").filter(Boolean);

function commitsIn(sh: Sh, range: string) {
  return lines(must(sh, ["git", "log", "--format=%H%x09%s", range])).map((l) => {
    const [s, ...rest] = l.split("\t");
    return { sha: s!, subject: rest.join("\t") };
  });
}

/**
 * `owner/name` of a github.com remote, else undefined. Two forms only, told apart before the host is read: a URL
 * (`https://`, `ssh://`, `git://`, with an optional user and port) and the scp-like `[user@]github.com:owner/name` (no
 * port: there the part after the colon is the path). A local path (no scheme and no `host:`) is never GitHub. The host is
 * compared case-insensitively; the path is exactly two parts.
 */
const githubRepo = (url: string) => {
  const u = url.trim();
  const m = /^(?:https|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(u) ?? (u.includes("://") ? null : /^(?:[^@/:]+@)?([^/:]+):([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u));
  return m && m[1]!.toLowerCase() === "github.com" && !m[2]!.split("/").some((x) => x === "." || x === "..") ? m[2] : undefined;
};

/** gh's `-R`, with the host: the remote was checked to be github.com, so gh must not follow `GH_HOST` to another host. */
const ghRepo = (repo?: string) => (repo ? ["-R", `github.com/${repo}`] : []);

/** The GitHub repository of the clone's `origin` (its fetch URL), or undefined when origin is not a github.com repository. */
function originOf(sh: Sh): { url: string; repo: string | undefined } {
  const url = must(sh, ["git", "remote", "get-url", "origin"]);
  return { url, repo: githubRepo(url) };
}

/**
 * The tag is pushed with `git push origin`, which goes to origin's push URLs (`remote.origin.pushurl`) when they are set:
 * each must name `repo` on github.com, or the tag would land in another repository than the PR and the Releases. Only the
 * tagging run checks this; the Release repair and the callers of `checkOrigin` push no tag.
 */
export function checkPush(sh: Sh, repo: string) {
  const other = lines(must(sh, ["git", "remote", "get-url", "--push", "--all", "origin"])).find((u) => githubRepo(u)?.toLowerCase() !== repo.toLowerCase());
  if (other !== undefined) throw new Error(`origin of the clone in the cwd pushes to ${other}, not ${repo}`);
}

/** The tag is pushed to `origin`, so it is `origin` (not gh's default repository) that must be `repo`. */
export function checkOrigin(sh: Sh, repo: string) {
  const { url, repo: here } = originOf(sh);
  if (here?.toLowerCase() !== repo.toLowerCase()) throw new Error(`origin of the clone in the cwd is ${url}, not ${repo}`);
}

/**
 * The repository every step reads and writes: the one named with --repo, else the clone's `origin`. Without --repo, gh's
 * default (GH_REPO) is not used: the tag goes to origin, so the PR, the Releases and the tag all name origin's repository.
 */
export function targetRepo(t: Target, sh: Sh): string {
  // a named repository is checked against the clone before anything is read from it (the PR) or written to it
  if (t.repo) {
    checkOrigin(sh, t.repo);
    return t.repo;
  }
  const { url, repo } = originOf(sh);
  if (!repo) throw new Error(`origin of the clone in the cwd is ${url}, not a GitHub repository: pass --repo`);
  return repo;
}

const RETRY = Symbol("retry");

/** Another strict `vX.Y.Z` tag on `sha` or a descendant of it, if any. */
function newerContaining(sh: Sh, sha: string, own: string): string | undefined {
  return lines(must(sh, ["git", "tag", "-l", "v*", "--sort=-v:refname"])).filter((t) => t !== own && /^v\d+\.\d+\.\d+$/.test(t)).find((t) => sh(["git", "merge-base", "--is-ancestor", sha, t]).ok);
}

function once(sha: string, sh: Sh, repo: string | undefined, target: string): string | typeof RETRY {
  const R = ghRepo(repo);
  const all = lines(must(sh, ["git", "tag", "-l", "v*", "--sort=-v:refname"]));
  const own = latestSemver(lines(must(sh, ["git", "tag", "--points-at", sha, "--list", "v*", "--sort=-v:refname"])));
  if (own) {
    if (sh(["gh", "release", "view", own, ...R]).ok) return `${sha} already has ${own} and its release`;
    const prev = latestSemver(all.slice(all.indexOf(own) + 1));
    // an older tag's Release must not take "Latest" from a newer one
    must(sh, ["gh", "release", "create", own, "--title", own, "--notes-file", "-", "--verify-tag", `--latest=${own === latestSemver(all)}`, ...R], releaseNotes(commitsIn(sh, prev ? `${prev}..${sha}` : sha), prev, own, target));
    return `created the missing release for ${own}`;
  }
  const latest = latestSemver(all);
  // A slower run for an older commit must not tag it after a newer one was tagged.
  if (latest && sh(["git", "merge-base", "--is-ancestor", sha, latest]).ok) return `${sha} is already contained in ${latest}`;
  if (!sh(["git", "merge-base", "--is-ancestor", sha, "origin/main"]).ok) throw new Error(`${sha} is not on origin/main`);
  const commits = commitsIn(sh, latest ? `${latest}..${sha}` : sha);
  const tag = nextVersion(latest, bumpType(commits.map((c) => c.subject)));
  must(sh, ["git", "tag", tag, sha]);
  // Another clone may have pushed the same version first: drop ours, read its tags again, decide again.
  if (!sh(["git", "push", "origin", tag]).ok) {
    sh(["git", "tag", "-d", tag]);
    return RETRY;
  }
  // Another clone may have tagged a descendant under another name before our push landed (an older fix → v1.0.1 after
  // its descendant's v1.1.0): ours would come after a newer commit's tag, so it is taken back. A descendant tagged after
  // this check pushed after ours, which keeps the order. A run cut off before this leaves a tag the next run gives its
  // Release: the versions are still the ones one run after the other would have made (the test "same tags as in turn").
  must(sh, ["git", "fetch", "origin", "--tags", "--force"]);
  const newer = newerContaining(sh, sha, tag);
  if (newer) {
    must(sh, ["git", "push", "origin", `:refs/tags/${tag}`]);
    sh(["git", "tag", "-d", tag]);
    return `${sha} is already contained in ${newer} (tagged by another run meanwhile; ${tag} taken back)`;
  }
  must(sh, ["gh", "release", "create", tag, "--title", tag, "--notes-file", "-", "--verify-tag", ...R], releaseNotes(commits, latest, tag, target));
  return `tagged ${sha} as ${tag}`;
}

/**
 * Tags `sha` and creates its GitHub Release when `sha` is on origin/main, without waiting for CI: a tag is not a CI
 * pass, scripts/tag-ci.ts runs CI on the tags and writes the result into their Releases. The tags and main are read from
 * origin first, so a run never builds on a tag GitHub does not have. A merge whose run was coalesced
 * away gets no tag of its own and goes into the next tag's notes. A tag already on `sha` whose Release is missing (the
 * push worked, `gh release create` did not) gets its Release now; the CLI also runs `repairReleases` after every run, so
 * a tag left without a Release by an earlier run (another commit) gets it at the next merge. A push that is rejected (another clone took that
 * version) drops the local tag and starts over from the tags then on origin, at most 3 times.
 * `repo`: another repository's backlog stage Task tags its merge from that repository's clone (the cwd) with --repo.
 */
export function run(sha: string, sh: Sh, repo?: string): string {
  // the CLI always names the repository (targetRepo), so every real run checks both
  if (repo) {
    checkOrigin(sh, repo);
    checkPush(sh, repo);
  }
  const target = repo ?? currentRepo();
  for (let attempt = 1; attempt <= 3; attempt++) {
    must(sh, ["git", "fetch", "origin", "--tags", "--force", "+refs/heads/main:refs/remotes/origin/main"]);
    const r = once(sha, sh, repo, target);
    if (r !== RETRY) return r;
  }
  throw new Error("failed: git push of the tag was rejected 3 times (other clones tagging at the same time)");
}

/** How many of origin's newest tags `repairReleases` looks at: a gap older than this has been reported by tag-ci long since. */
export const REPAIR_DEPTH = 30;

/**
 * Creates the Releases missing from origin's newest `depth` strict tags and returns their names. A tag is pushed before
 * its Release is created, so a `gh release create` that fails (GitHub's HTTP 500/502 on 2026-11-03 and 2026-11-04) leaves
 * a tag without a Release, which `run` repairs only for the same commit and tag-ci stops at. Every release-tag run and
 * every tag-ci run calls this. Only the newest tag may be made "Latest". Tags only in this clone are left alone
 * (`--verify-tag` needs the tag on GitHub).
 */
export function repairReleases(sh: Sh, repo?: string, depth = REPAIR_DEPTH): string[] {
  // checked here too: the CLI calls this after a `run` that may have thrown at the same check
  if (repo) checkOrigin(sh, repo);
  const R = ghRepo(repo);
  const target = repo ?? currentRepo();
  const remote = new Set(lines(must(sh, ["git", "ls-remote", "--tags", "--refs", "origin", "v*"])).map((l) => l.split("\t")[1]?.replace(/^refs\/tags\//, "")));
  const tags = lines(must(sh, ["git", "tag", "-l", "v*", "--sort=-v:refname"])).filter((t) => /^v\d+\.\d+\.\d+$/.test(t) && remote.has(t));
  const have = new Set(lines(must(sh, ["gh", "release", "list", "-L", String(depth * 2), "--json", "tagName", "-q", ".[].tagName", ...R])));
  const made: string[] = [];
  for (const [i, tag] of tags.slice(0, depth).entries()) {
    // the list is ordered by date, so a tag missing from it is looked up once more before creating
    if (have.has(tag) || sh(["gh", "release", "view", tag, ...R]).ok) continue;
    const prev = tags[i + 1] ?? null;
    must(sh, ["gh", "release", "create", tag, "--title", tag, "--notes-file", "-", "--verify-tag", `--latest=${i === 0}`, ...R], releaseNotes(commitsIn(sh, prev ? `${prev}..${tag}` : tag), prev, tag, target));
    made.push(tag);
  }
  return made;
}

const STALE_LOCK_MS = 30 * 60_000;

/**
 * One release-tag at a time on this clone: a lock file in the git directory, made with O_EXCL. Another clone is
 * not seen by it — that race is the rejected push in `run`. A lock older than 30 minutes is a crashed run's and is taken.
 */
export function withReleaseLock<T>(gitDir: string, fn: () => T, now = Date.now()): T {
  const path = join(gitDir, "switchboard-release-tag.lock");
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch {
    if (now - statSync(path).mtimeMs < STALE_LOCK_MS) throw new Error(`another release-tag is running on this clone (${path})`);
    rmSync(path, { force: true });
    fd = openSync(path, "wx");
  }
  closeSync(fd);
  try {
    return fn();
  } finally {
    rmSync(path, { force: true });
  }
}

export const spawnSh: Sh = (cmd, input) => {
  const p = Bun.spawnSync(cmd, { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stderr: "inherit" });
  return { ok: p.exitCode === 0, out: p.stdout.toString().trim() };
};

export function must(sh: Sh, cmd: string[], input?: string): string {
  const r = sh(cmd, input);
  if (!r.ok) throw new Error(`failed: ${cmd.join(" ")}`);
  return r.out;
}

/**
 * The merge commit of PR `pr`, read from GitHub. A PR that is not MERGED throws: the caller tags nothing. This is how a
 * Task names what it merged — a moving ref (`origin/main`) read after a merge that failed is the merge before it.
 */
export function mergedCommitOf(sh: Sh, pr: number, repo?: string): string {
  const r = sh(["gh", "pr", "view", String(pr), "--json", "state,mergeCommit", "-q", '.state + " " + (.mergeCommit.oid // "")', ...ghRepo(repo)]);
  if (!r.ok) throw new Error(`PR ${pr} could not be read: no tag`);
  const [state, oid] = r.out.trim().split(" ");
  if (state !== "MERGED" || !oid) throw new Error(`PR ${pr} is ${state || "unreadable"}, not merged: no tag`);
  return oid;
}

export type Target = { sha: string; pr?: undefined; repo?: string } | { pr: number; sha?: undefined; repo?: string };

/** `<sha>|--pr <n> [--repo <owner/name>]`: exactly one of a sha and a PR. `null` is a usage error. */
export function parseTarget(args: string[]): Target | null {
  let sha: string | undefined, pr: string | undefined, repo: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--repo") {
      if (!/^[\w.-]+\/[\w.-]+$/.test((repo = args[++i]) ?? "")) return null;
    } else if (a === "--pr") {
      if (pr !== undefined || !/^[1-9]\d*$/.test((pr = args[++i]) ?? "")) return null;
    } else if (a.startsWith("-") || sha !== undefined) return null;
    else sha = a;
  }
  if ((sha === undefined) === (pr === undefined)) return null;
  return pr !== undefined ? { pr: Number(pr), repo } : { sha: sha!, repo };
}

/** The commit to tag: the sha as given, or the merge commit of the PR (throws when the PR is not merged). */
export function targetSha(t: Target, sh: Sh): string {
  return t.pr !== undefined ? mergedCommitOf(sh, t.pr, t.repo) : t.sha;
}

if (import.meta.main) {
  const target = parseTarget(process.argv.slice(2));
  if (!target) {
    console.error("usage: bun scripts/release-tag.ts <sha>|--pr <n> [--repo <owner/name>]");
    process.exit(2);
  }
  try {
    const repo = targetRepo(target, spawnSh);
    withReleaseLock(must(spawnSh, ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]), () => {
      // a PR that is not merged stops here: no tag, and no repair of other Releases either
      const sha = targetSha({ ...target, repo }, spawnSh);
      let failed: unknown;
      try {
        console.log(run(sha, spawnSh, repo));
      } catch (e) {
        failed = e;
        // a `gh release create` that failed after the push: wait a little and let the repair below create it
        Bun.sleepSync(5000);
      }
      for (const t of repairReleases(spawnSh, repo)) console.log(`created the missing release for ${t}`);
      if (failed) throw failed;
    });
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
