// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseOrigin, releaseOriginOf, versionNameOf } from "./release-origin.ts";

// a clone whose ops.config.json names the public copy as publicSync.target
const repoRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard.release-origin."));
  writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ publicSync: { target: "acme/public-copy" } }));
  return dir;
};

describe("releaseOriginOf: three environments", () => {
  const root = repoRoot();

  test("a development checkout is made from the checkout and checked by the tag's CI", () => {
    for (const url of ["https://github.com/acme/dev.git", "git@github.com:acme/dev.git"]) {
      expect(releaseOriginOf(null, url, root)).toEqual({ repo: "acme/dev", via: "checkout", check: "tag-ci" });
    }
  });

  test("a public copy's clone is made from the checkout and checked by the diff, in any URL form", () => {
    for (const url of ["https://github.com/acme/public-copy", "https://github.com/acme/public-copy.git", "git@github.com:acme/public-copy.git"]) {
      expect(releaseOriginOf(null, url, root)).toEqual({ repo: "acme/public-copy", via: "checkout", check: "diff-review" });
    }
  });

  test("a Release from an update source is made from the release and checked by the diff, whatever origin says", () => {
    expect(releaseOriginOf("acme/public-copy", "https://github.com/acme/dev.git", root)).toEqual({ repo: "acme/public-copy", via: "release", check: "diff-review" });
    expect(releaseOriginOf("acme/public-copy", null, root)).toEqual({ repo: "acme/public-copy", via: "release", check: "diff-review" });
  });

  test("no origin reads as a development checkout with no repository name", () => {
    expect(releaseOriginOf(null, null, root)).toEqual({ repo: null, via: "checkout", check: "tag-ci" });
  });
});

describe("releaseOrigin reads the source and the clone's origin", () => {
  const root = repoRoot();
  const sc = (origin: string | null, failing = false) => ({
    cfg: { repoRoot: root } as never,
    git: async (args: string[]) => {
      if (args.join(" ") !== "remote get-url origin") throw new Error(`unexpected git ${args.join(" ")}`);
      if (failing || origin === null) throw new Error("No such remote 'origin'");
      return origin;
    },
  });

  test("a public copy's origin is checked by the diff", async () => {
    expect(await releaseOrigin(sc("git@github.com:acme/public-copy.git"), null)).toEqual({ repo: "acme/public-copy", via: "checkout", check: "diff-review" });
  });

  test("a development origin, and a git that fails, are checked by the tag's CI", async () => {
    expect(await releaseOrigin(sc("https://github.com/acme/dev.git"), null)).toEqual({ repo: "acme/dev", via: "checkout", check: "tag-ci" });
    expect(await releaseOrigin(sc(null), null)).toEqual({ repo: null, via: "checkout", check: "tag-ci" });
    expect(await releaseOrigin(sc("https://github.com/acme/public-copy.git", true), null)).toEqual({ repo: null, via: "checkout", check: "tag-ci" });
  });

  test("a source makes the origin a release without asking for it to be a public copy", async () => {
    expect(await releaseOrigin(sc("https://github.com/acme/dev.git"), "acme/public-copy")).toEqual({ repo: "acme/public-copy", via: "release", check: "diff-review" });
  });
});

describe("currentName: the version's name from its tag or from git describe", () => {
  // a real repository: v1.0.0 on the first commit, three commits after it; `git(dir)` is the runner a ServerContext gives
  const git = (dir: string) => async (args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "tag.gpgSign=false", ...args]);
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  const repo = async (tagged: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard.release-origin.name."));
    const run = git(dir);
    await run(["init", "-q"]);
    await run(["commit", "-q", "--allow-empty", "-m", "base"]);
    if (tagged) await run(["tag", "v1.0.0"]);
    for (const m of ["a", "b", "c"]) await run(["commit", "-q", "--allow-empty", "-m", m]);
    return { dir, run, head: await run(["rev-parse", "HEAD"]), base: await run(["rev-parse", "HEAD~3"]) };
  };

  test("a commit with a release tag is named by the tag", async () => {
    const r = await repo(true);
    try {
      expect(await versionNameOf(r.run, r.base, new Map([[r.base, "v1.0.0"]]), "release")).toEqual({ tag: "v1.0.0" });
      expect(await versionNameOf(r.run, r.base, new Map([[r.base, "v1.0.0"]]), "checkout")).toEqual({ tag: "v1.0.0" });
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });

  test("a commit three commits past the tag is named by the nearest tag and the count", async () => {
    const r = await repo(true);
    try {
      expect(await versionNameOf(r.run, r.head, new Map(), "checkout")).toEqual({ base: "v1.0.0", ahead: 3 });
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });

  test("a repository with no tag names nothing, and an unpacked Release with no tag for its commit names nothing", async () => {
    const r = await repo(false);
    try {
      expect(await versionNameOf(r.run, r.head, new Map(), "checkout")).toBeNull();
      expect(await versionNameOf(r.run, r.head, new Map(), "release")).toBeNull();
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });

  test("a tag that lands on a commit after its merge renames it, though sb-rescue's releases are the same", async () => {
    const r = await repo(true);
    try {
      expect(await versionNameOf(r.run, r.head, new Map(), "checkout")).toEqual({ base: "v1.0.0", ahead: 3 });
      await r.run(["tag", "v1.0.1", r.head]);
      expect(await versionNameOf(r.run, r.head, new Map(), "checkout")).toEqual({ tag: "v1.0.1" });
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });
});
