import { ownerName } from "../../../ops-kit/src/config.ts";
import type { ServerContext } from "./server/context.ts";
import { isPublicCopy } from "./release-review.ts";

/**
 * Where the running version's update comes from, decided in one place. `via` is what the update is made from (a checkout
 * or a Release built by sb-rescue); `check` is what is checked before a newer release is promoted (the tag's CI, or the
 * check of its diff by a public copy's clone, which also covers a Release from an update source).
 */
export type ReleaseOrigin = { repo: string | null; via: "checkout" | "release"; check: "tag-ci" | "diff-review" };

/** Pure: `source` is sb-rescue's update source (`owner/name`, null = built from the checkout), `originUrl` the clone's `origin`. */
export function releaseOriginOf(source: string | null, originUrl: string | null, repoRoot: string): ReleaseOrigin {
  if (source) return { repo: source, via: "release", check: "diff-review" };
  const repo = originUrl ? ownerName(originUrl) || null : null;
  const publicCopy = !!originUrl && isPublicCopy(originUrl, repoRoot);
  return { repo, via: "checkout", check: publicCopy ? "diff-review" : "tag-ci" };
}

/** A version's name: its release tag, or the nearest `v*` tag and how many commits past it (`{ base: "v2.104.1", ahead: 3 }`). */
export type VersionName = { tag: string } | { base: string; ahead: number };

/** `git describe --long` reads `<tag>-<n>-g<hash>`; a tag may contain `-`, so the count is taken from the end. */
const DESCRIBED = /^(.+)-(\d+)-g[0-9a-f]+$/;

/**
 * The names answered for one repository's git, kept while its `v*` tags stay the same: a commit's nearest tag only changes
 * when a new tag comes. The key is git's own tag list (`for-each-ref`), not sb-rescue's `releases[]`: CI tags a merged
 * commit after the merge, before it is a release, and HEAD's name must change then. Keyed by the git runner, so each
 * repository has its own.
 */
const namesByGit = new WeakMap<object, { key: string; names: Map<string, VersionName | null> }>();

/** At most this many commits' names are kept between two tag changes (HEAD moves with each merge). */
const KEPT_NAMES = 200;

/** A commit id as git prints it; anything else is never handed to git. */
const SHA = /^[0-9a-f]{7,40}$/;

/**
 * The names of `shas`: each one's release tag from `tags` (sb-rescue's `releases[]`), else, for a checkout (`via` = "checkout"),
 * the nearest `v*` tag from `git describe`. A commit with no name (no tag, git failed, or an unpacked Release with no tag for
 * it) is left out. git's tag list is read once per call; a failed `describe` is not kept, so the next call asks again.
 */
export async function versionNamesOf(git: (args: string[]) => Promise<string>, shas: string[], tags: Map<string, string>, via: ReleaseOrigin["via"]): Promise<Record<string, VersionName>> {
  const out: Record<string, VersionName> = {};
  const rest: string[] = [];
  for (const sha of new Set(shas)) {
    const tag = tags.get(sha);
    if (tag) out[sha] = { tag };
    else if (via === "checkout" && SHA.test(sha)) rest.push(sha);
  }
  if (!rest.length) return out;
  const key = await git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags/v*"]).catch(() => null);
  if (key === null) return out;
  let memo = namesByGit.get(git);
  if (!memo || memo.key !== key || memo.names.size > KEPT_NAMES) namesByGit.set(git, (memo = { key, names: new Map() }));
  const names = memo.names;
  await Promise.all(rest.map(async (sha) => {
    if (!names.has(sha)) {
      const described = await git(["describe", "--tags", "--match", "v*", "--long", sha]).then((o) => o.trim(), () => undefined);
      if (described === undefined) return; // git failed: not kept
      const m = DESCRIBED.exec(described);
      names.set(sha, !m ? null : Number(m[2]) === 0 ? { tag: m[1]! } : { base: m[1]!, ahead: Number(m[2]) });
    }
    const name = names.get(sha);
    if (name) out[sha] = name;
  }));
  return out;
}

/** The name of one commit (`versionNamesOf` for a single sha); null = no name. */
export const versionNameOf = async (git: (args: string[]) => Promise<string>, sha: string, tags: Map<string, string>, via: ReleaseOrigin["via"]): Promise<VersionName | null> =>
  (await versionNamesOf(git, [sha], tags, via))[sha] ?? null;

/** The `origin` of this clone; `source` is the update source `releaseStatus()` reports (null when none). */
export const releaseOrigin = async (sc: Pick<ServerContext, "git" | "cfg">, source: string | null): Promise<ReleaseOrigin> => {
  // an update source decides alone: the clone's origin is not read
  const originUrl = source ? null : await sc.git(["remote", "get-url", "origin"]).catch(() => null);
  return releaseOriginOf(source, originUrl, sc.cfg.repoRoot);
};
