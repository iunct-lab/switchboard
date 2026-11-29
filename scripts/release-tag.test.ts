// test-reads: none
import { currentRepo } from "./repo.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bumpType, latestSemver, mergedCommitOf, nextVersion, parseTarget, releaseNotes, repairReleases, run, checkOrigin, checkPush, targetRepo, targetSha, withReleaseLock, type Sh } from "./release-tag";

describe("release-tag bumpType", () => {
  test("feat only → minor", () => expect(bumpType(["feat(web): a"])).toBe("minor"));
  test("fix! anywhere → major", () => expect(bumpType(["docs: x", "fix(core)!: drop y"])).toBe("major"));
  test("feat! without scope → major", () => expect(bumpType(["feat!: z"])).toBe("major"));
  test("fix, test, docs only → patch", () => expect(bumpType(["fix(core): a", "test: b", "docs(skills): c"])).toBe("patch"));
  test("fix and feat → minor", () => expect(bumpType(["fix: a", "feat(core): b"])).toBe("minor"));
  test("feat and breaking → major", () => expect(bumpType(["feat: a", "refactor(db)!: b"])).toBe("major"));
  test("a subject that only mentions feat is not a feat", () => expect(bumpType(["docs: explain feat(x): usage"])).toBe("patch"));
  test("a ! in the description is not breaking", () => expect(bumpType(["fix: stop! now"])).toBe("patch"));
});

describe("release-tag nextVersion", () => {
  test("no tag yet → v0.1.0", () => expect(nextVersion(null, "major")).toBe("v0.1.0"));
  test("patch", () => expect(nextVersion("v1.2.3", "patch")).toBe("v1.2.4"));
  test("minor resets patch", () => expect(nextVersion("v1.2.3", "minor")).toBe("v1.3.0"));
  test("major resets minor and patch", () => expect(nextVersion("v1.2.3", "major")).toBe("v2.0.0"));
  test("a non-semver tag throws", () => expect(() => nextVersion("r20260924.1", "patch")).toThrow());
});

describe("release-tag releaseNotes", () => {
  const commits = [
    { sha: "a1", subject: "feat(web): backlog screen (#273)" },
    { sha: "b2", subject: "test(core): the CLI flag test gets 30 s" },
  ];
  test("the trailing (#n) becomes the reference; subjects without one stay as they are; compare URL from the previous tag", () => {
    expect(releaseNotes(commits, "v0.1.0", "v0.2.0")).toBe(
      `- #273 feat(web): backlog screen\n- test(core): the CLI flag test gets 30 s\n\nhttps://github.com/${currentRepo()}/compare/v0.1.0...v0.2.0\n`,
    );
  });
  test("no previous tag → no compare URL", () => {
    expect(releaseNotes(commits.slice(0, 1), null, "v0.1.0")).toBe("- #273 feat(web): backlog screen\n");
  });
});

/** c1 is on origin/main. */
const onMain = { "git merge-base --is-ancestor c1 origin/main": { ok: true } };

describe("release-tag run", () => {
  /** A fake git / gh: answers by command prefix, records every call. */
  function fake(answers: Record<string, { ok?: boolean; out?: string }>) {
    const calls: string[] = [];
    const sh: Sh = (cmd) => {
      const c = cmd.join(" ");
      calls.push(c);
      const key = Object.keys(answers).find((k) => c.startsWith(k));
      const a = key ? answers[key]! : {};
      return { ok: a.ok ?? true, out: a.out ?? "" };
    };
    return { sh, calls };
  }

  test("a hand-made tag that is not strict semver is skipped when picking the latest", () => {
    expect(latestSemver(["v1.0", "v1.0.0-rc1", "v0.3.0", "v0.2.0"])).toBe("v0.3.0");
    expect(latestSemver(["v1.0"])).toBeNull();
  });

  test("a new commit gets the next tag, a push and a release", () => {
    const f = fake({ "git tag -l": { out: "v1.0\nv0.3.0" }, "git tag --points-at": { out: "" }, ...onMain, "git merge-base": { ok: false }, "git log": { out: "c1\tfeat(web): x (#9)" } });
    expect(run("c1", f.sh)).toBe("tagged c1 as v0.4.0");
    expect(f.calls).toContain("git tag v0.4.0 c1");
    expect(f.calls).toContain("git push origin v0.4.0");
    expect(f.calls.some((c) => c.startsWith("gh release create v0.4.0"))).toBe(true);
  });

  test("a tag already on the commit whose release is missing gets its release, not a second tag", () => {
    const f = fake({ "git tag -l": { out: "v0.4.0\nv0.3.0" }, "git tag --points-at": { out: "v0.4.0" }, "gh release view": { ok: false }, "git merge-base": { ok: false }, "git log": { out: "c1\tfix: y" } });
    expect(run("c1", f.sh)).toBe("created the missing release for v0.4.0");
    expect(f.calls).toContain("git log --format=%H%x09%s v0.3.0..c1");
    expect(f.calls.some((c) => c.startsWith("git tag v") || c.startsWith("git push"))).toBe(false);
    expect(f.calls.some((c) => c.startsWith("gh release create v0.4.0"))).toBe(true);
  });

  test("a tag with its release already there: nothing to do", () => {
    const f = fake({ "git tag -l": { out: "v0.4.0" }, "git tag --points-at": { out: "v0.4.0" } });
    expect(run("c1", f.sh)).toBe("c1 already has v0.4.0 and its release");
    expect(f.calls.some((c) => c.startsWith("gh release create"))).toBe(false);
  });
});

describe("release-tag repo", () => {
  function fake(answers: Record<string, { ok?: boolean; out?: string }>) {
    const calls: string[] = [];
    const inputs: (string | undefined)[] = [];
    const sh: Sh = (cmd, input) => {
      const c = cmd.join(" ");
      calls.push(c);
      inputs.push(input);
      const key = Object.keys(answers).find((k) => c.startsWith(k));
      const a = key ? answers[key]! : {};
      return { ok: a.ok ?? true, out: a.out ?? "" };
    };
    return { sh, calls, inputs };
  }
  const newCommit = { "git tag -l": { out: "v0.2.0" }, "git tag --points-at": { out: "" }, ...onMain, "git merge-base": { ok: false }, "git log": { out: "c1\tfix: y (#4)" } };

  test("the compare URL points at the given repository", () => {
    expect(releaseNotes([{ sha: "a1", subject: "fix: y" }], "v0.1.0", "v0.1.1", "x/y")).toBe("- fix: y\n\nhttps://github.com/x/y/compare/v0.1.0...v0.1.1\n");
  });

  test("--repo fetches the tags first and creates the release in that repository", () => {
    const f = fake({ "git remote get-url": { out: "git@github.com:x/y.git" }, ...newCommit });
    expect(run("c1", f.sh, "x/y")).toBe("tagged c1 as v0.2.1");
    expect(f.calls.indexOf("git fetch origin --tags --force +refs/heads/main:refs/remotes/origin/main")).toBeLessThan(f.calls.findIndex((c) => c.startsWith("git tag -l")));
    expect(f.calls).toContain("git push origin v0.2.1");
    const create = f.calls.findIndex((c) => c.startsWith("gh release create v0.2.1"));
    expect(f.calls[create]).toEndWith("-R github.com/x/y");
    expect(f.inputs[create]).toContain("https://github.com/x/y/compare/v0.2.0...v0.2.1");
  });

  test("--repo: an existing release is looked up in that repository", () => {
    const f = fake({ "git remote get-url": { out: "https://github.com/x/y" }, "git tag -l": { out: "v0.4.0" }, "git tag --points-at": { out: "v0.4.0" } });
    expect(run("c1", f.sh, "x/y")).toBe("c1 already has v0.4.0 and its release");
    expect(f.calls).toContain("gh release view v0.4.0 -R github.com/x/y");
  });

  test("--repo: a tag already on the commit gets its missing release in that repository", () => {
    const f = fake({ "git remote get-url": { out: "https://github.com/x/y.git" }, "git tag -l": { out: "v0.4.0\nv0.3.0" }, "git tag --points-at": { out: "v0.4.0" }, "gh release view": { ok: false }, "git merge-base": { ok: false }, "git log": { out: "c1\tfix: y" } });
    expect(run("c1", f.sh, "x/y")).toBe("created the missing release for v0.4.0");
    const create = f.calls.findIndex((c) => c.startsWith("gh release create v0.4.0"));
    expect(f.calls[create]).toEndWith("-R github.com/x/y");
    expect(f.inputs[create]).toContain("https://github.com/x/y/compare/v0.3.0...v0.4.0");
  });

  test("--repo naming another repository than the clone's origin throws before tagging", () => {
    for (const url of ["https://github.com/example/development.git", "https://github.com/x/yz", "/tmp/x/y"]) {
      const f = fake({ "git remote get-url": { out: url }, ...newCommit });
      expect(() => run("c1", f.sh, "x/y")).toThrow("x/y");
      expect(f.calls.some((c) => c.startsWith("git tag") || c.startsWith("git push") || c.startsWith("gh release"))).toBe(false);
    }
  });

  test("a push rejected 3 times deletes the local tag each time and makes no release", () => {
    const f = fake({ "git remote get-url": { out: "git@github.com:x/y.git" }, ...newCommit, "git push": { ok: false } });
    expect(() => run("c1", f.sh, "x/y")).toThrow("rejected 3 times");
    expect(f.calls.filter((c) => c === "git tag -d v0.2.1")).toHaveLength(3);
    expect(f.calls.some((c) => c.startsWith("gh release create"))).toBe(false);
  });

  test("without --repo: no origin check and no -R, the tags are still fetched first, the compare URL of the current repository", () => {
    const f = fake(newCommit);
    run("c1", f.sh);
    expect(f.calls.some((c) => c.startsWith("git remote") || c.includes("-R"))).toBe(false);
    expect(f.calls[0]).toStartWith("git fetch origin --tags");
    expect(f.inputs[f.calls.findIndex((c) => c.startsWith("gh release create"))]).toContain(`https://github.com/${currentRepo()}/compare/`);
  });
});

describe("release-tag main only", () => {
  /** A fake whose answers may change per call (a list is used in order, the last one repeats). */
  function seq(answers: Record<string, Array<{ ok?: boolean; out?: string }>>) {
    const calls: string[] = [];
    const used: Record<string, number> = {};
    const sh: Sh = (cmd) => {
      const c = cmd.join(" ");
      calls.push(c);
      const key = Object.keys(answers).find((k) => c.startsWith(k));
      if (!key) return { ok: true, out: "" };
      const list = answers[key]!;
      const a = list[Math.min(used[key] ?? 0, list.length - 1)]!;
      used[key] = (used[key] ?? 0) + 1;
      return { ok: a.ok ?? true, out: a.out ?? "" };
    };
    return { sh, calls };
  }
  test("a commit with no CI result still gets the next tag", () => {
    const f = seq({ "git tag -l": [{ out: "v0.2.0" }], "git tag --points-at": [{ out: "" }], "git merge-base --is-ancestor c1 origin/main": [{ ok: true }], "git merge-base": [{ ok: false }], "git log": [{ out: "c1\tfix: y" }] });
    expect(run("c1", f.sh)).toBe("tagged c1 as v0.2.1");
    expect(f.calls).toContain("git tag v0.2.1 c1");
    expect(f.calls).toContain("git push origin v0.2.1");
    expect(f.calls.some((c) => c.startsWith("gh release create v0.2.1"))).toBe(true);
    expect(f.calls.some((c) => c.startsWith("gh api") || c.startsWith("gh pr"))).toBe(false);
  });

  test("a commit not on origin/main is refused before any tag", () => {
    const f = seq({ "git tag -l": [{ out: "v0.2.0" }], "git tag --points-at": [{ out: "" }], "git merge-base --is-ancestor c1 origin/main": [{ ok: false }], "git merge-base": [{ ok: false }] });
    expect(() => run("c1", f.sh)).toThrow("not on origin/main");
    expect(f.calls.some((c) => c.startsWith("git tag v") || c.startsWith("git push") || c.startsWith("gh release create"))).toBe(false);
  });

  test("two clones at once: the push that loses reads the tags again and finds the winner's tag on the commit — no second tag", () => {
    const f = seq({
      "git tag -l": [{ out: "v0.2.0" }, { out: "v0.2.1\nv0.2.0" }],
      "git tag --points-at": [{ out: "" }, { out: "v0.2.1" }],
      "gh release view": [{ ok: true }],
      "git merge-base --is-ancestor c1 origin/main": [{ ok: true }],
      "git merge-base": [{ ok: false }],
      "git log": [{ out: "c1\tfix: y" }],
      "git push": [{ ok: false }],
    });
    expect(run("c1", f.sh)).toBe("c1 already has v0.2.1 and its release");
    expect(f.calls.filter((c) => c.startsWith("git fetch origin --tags"))).toHaveLength(2);
    expect(f.calls.filter((c) => c.startsWith("git tag v"))).toEqual(["git tag v0.2.1 c1"]);
    expect(f.calls.some((c) => c.startsWith("gh release create"))).toBe(false);
  });

  test("a descendant tagged under another name before our push landed: ours is taken back, no Release", () => {
    const f = seq({
      "git tag -l": [{ out: "v1.0.0" }, { out: "v1.1.0\nv1.0.1\nv1.0.0" }],
      "git tag --points-at": [{ out: "" }],
      "git merge-base --is-ancestor c1 origin/main": [{ ok: true }],
      "git merge-base --is-ancestor c1 v1.0.0": [{ ok: false }],
      "git merge-base --is-ancestor c1 v1.1.0": [{ ok: true }],
      "git log": [{ out: "c1\tfix: y" }],
    });
    expect(run("c1", f.sh)).toBe("c1 is already contained in v1.1.0 (tagged by another run meanwhile; v1.0.1 taken back)");
    expect(f.calls).toContain("git push origin :refs/tags/v1.0.1");
    expect(f.calls.some((c) => c.startsWith("gh release create"))).toBe(false);
  });

  test("rerun after a run cut off before taking its tag back: the older tag gets its Release (the order is still consistent)", () => {
    const f = seq({
      "git tag -l": [{ out: "v1.1.0\nv1.0.1\nv1.0.0" }],
      "git tag --points-at": [{ out: "v1.0.1" }],
      "gh release view": [{ ok: false }],
      "git merge-base": [{ ok: true }],
      "git log": [{ out: "c1\tfix: y" }],
    });
    expect(run("c1", f.sh)).toBe("created the missing release for v1.0.1");
  });

  test("no other tag on a descendant after the push: ours stays and gets its Release", () => {
    const f = seq({
      "git tag -l": [{ out: "v1.0.0" }, { out: "v1.0.1\nv1.0.0" }],
      "git tag --points-at": [{ out: "" }],
      "git merge-base --is-ancestor c1 origin/main": [{ ok: true }],
      "git merge-base": [{ ok: false }],
      "git log": [{ out: "c1\tfix: y" }],
    });
    expect(run("c1", f.sh)).toBe("tagged c1 as v1.0.1");
    expect(f.calls.some((c) => c.startsWith("git push origin :refs/tags"))).toBe(false);
    expect(f.calls.some((c) => c.startsWith("gh release create v1.0.1"))).toBe(true);
  });

  test("a newer commit tagged by the other clone meanwhile: ours is contained in it, not tagged backwards", () => {
    const f = seq({
      "git tag -l": [{ out: "v0.2.0" }, { out: "v0.3.0\nv0.2.0" }],
      "git tag --points-at": [{ out: "" }],
      "git merge-base --is-ancestor c1 origin/main": [{ ok: true }],
      "git merge-base --is-ancestor c1 v0.2.0": [{ ok: false }],
      "git merge-base --is-ancestor c1 v0.3.0": [{ ok: true }],
      "git log": [{ out: "c1\tfix: y" }],
      "git push": [{ ok: false }],
    });
    expect(run("c1", f.sh)).toBe("c1 is already contained in v0.3.0");
  });
});

test("same tags as in turn: two clones from one latest tag that pick different names make the versions one after the other would", () => {
  for (const a of [["fix: a"], ["feat: a"], ["fix: a", "feat: b"]]) {
    for (const rest of [["fix: c"], ["feat: c"], ["feat!: c"]]) {
      const ancestor = nextVersion("v1.0.0", bumpType(a));
      const raced = nextVersion("v1.0.0", bumpType([...a, ...rest]));
      if (raced === ancestor) continue; // the same name: the push decides (the test above)
      expect(raced).toBe(nextVersion(ancestor, bumpType(rest)));
    }
  }
});

test("a descendant never gets a smaller version than its ancestor from the same latest tag (two clones, different names)", () => {
  const ancestor = ["fix: a", "feat: b"];
  for (const extra of [[], ["fix: c"], ["feat!: d"]]) {
    for (const own of [ancestor.slice(0, 1), ancestor]) {
      const mine = nextVersion("v1.0.0", bumpType(own));
      const theirs = nextVersion("v1.0.0", bumpType([...own, ...extra]));
      expect(Bun.semver.order(theirs.slice(1), mine.slice(1))).toBeGreaterThanOrEqual(0);
    }
  }
});

describe("release-tag lock", () => {
  test("one run at a time on a clone; a crashed run's old lock is taken; the lock goes after the run, also on a throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard.release-lock."));
    expect(() => withReleaseLock(dir, () => withReleaseLock(dir, () => "inner"))).toThrow("another release-tag is running");
    expect(existsSync(join(dir, "switchboard-release-tag.lock"))).toBe(false);
    writeFileSync(join(dir, "switchboard-release-tag.lock"), "");
    const old = (Date.now() - 31 * 60_000) / 1000;
    utimesSync(join(dir, "switchboard-release-tag.lock"), old, old);
    expect(withReleaseLock(dir, () => "taken")).toBe("taken");
    expect(() => withReleaseLock(dir, () => { throw new Error("boom"); })).toThrow("boom");
    expect(existsSync(join(dir, "switchboard-release-tag.lock"))).toBe(false);
    rmSync(dir, { recursive: true });
  });
});

describe("release-tag repairReleases", () => {
  /** origin has v1.3.0 / v1.2.0 / v1.1.0, this clone also a local-only v9.9.9; `released`: the tags with a Release. */
  function fake(released: string[]) {
    const calls: string[] = [];
    const inputs: (string | undefined)[] = [];
    const sh: Sh = (cmd, input) => {
      const c = cmd.join(" ");
      calls.push(c);
      inputs.push(input);
      if (c.startsWith("git remote get-url")) return { ok: true, out: "git@github.com:x/y.git" };
      if (c.startsWith("git ls-remote")) return { ok: true, out: ["v1.3.0", "v1.2.0", "v1.1.0"].map((t) => `s\trefs/tags/${t}`).join("\n") };
      if (c.startsWith("git tag -l")) return { ok: true, out: "v9.9.9\nv1.3.0\nv1.2.0\nv1.1.0" };
      if (c.startsWith("gh release list")) return { ok: true, out: released.join("\n") };
      if (c.startsWith("gh release view")) return { ok: released.includes(cmd[3]!), out: "" };
      if (c.startsWith("git log")) return { ok: true, out: "c\tfix: y (#7)" };
      return { ok: true, out: "" };
    };
    return { sh, calls, inputs };
  }

  test("an older tag left without a Release (its create failed after the push) gets it, not as Latest", () => {
    const f = fake(["v1.3.0", "v1.1.0"]);
    expect(repairReleases(f.sh, "x/y")).toEqual(["v1.2.0"]);
    const at = f.calls.findIndex((c) => c.startsWith("gh release create"));
    expect(f.calls[at]).toBe("gh release create v1.2.0 --title v1.2.0 --notes-file - --verify-tag --latest=false -R github.com/x/y");
    expect(f.calls).toContain("git log --format=%H%x09%s v1.1.0..v1.2.0");
    expect(f.inputs[at]).toContain("https://github.com/x/y/compare/v1.1.0...v1.2.0");
    // the tag only in this clone is not on GitHub: never given a Release
    expect(f.calls.some((c) => c.includes("v9.9.9"))).toBe(false);
  });

  test("the newest tag without a Release gets it as Latest", () => {
    const f = fake(["v1.2.0", "v1.1.0"]);
    expect(repairReleases(f.sh)).toEqual(["v1.3.0"]);
    expect(f.calls).toContain("gh release create v1.3.0 --title v1.3.0 --notes-file - --verify-tag --latest=true");
  });

  test("every tag with its Release: nothing is created", () => {
    const f = fake(["v1.3.0", "v1.2.0", "v1.1.0"]);
    expect(repairReleases(f.sh)).toEqual([]);
    expect(f.calls.some((c) => c.startsWith("gh release create") || c.startsWith("gh release view"))).toBe(false);
  });

  test("--repo naming another repository than the clone's origin throws before any read or write of Releases", () => {
    const f = fake([]);
    expect(() => repairReleases(f.sh, "other/repo")).toThrow("not other/repo");
    expect(f.calls.some((c) => c.startsWith("gh "))).toBe(false);
  });

  test("the same commit's missing Release (run's own repair) is not made Latest when a newer tag exists", () => {
    const calls: string[] = [];
    const sh: Sh = (cmd) => {
      const c = cmd.join(" ");
      calls.push(c);
      if (c.startsWith("git tag -l")) return { ok: true, out: "v1.1.0\nv1.0.1\nv1.0.0" };
      if (c.startsWith("git tag --points-at")) return { ok: true, out: "v1.0.1" };
      if (c.startsWith("gh release view")) return { ok: false, out: "" };
      return { ok: true, out: "" };
    };
    expect(run("c1", sh)).toBe("created the missing release for v1.0.1");
    expect(calls).toContain("gh release create v1.0.1 --title v1.0.1 --notes-file - --verify-tag --latest=false");
  });

  test("a create that fails throws (the run reports it; the next run tries again)", () => {
    const f = fake([]);
    const sh: Sh = (cmd, input) => (cmd.join(" ").startsWith("gh release create") ? { ok: false, out: "" } : f.sh(cmd, input));
    expect(() => repairReleases(sh)).toThrow("failed: gh release create v1.3.0");
  });
});

describe("release-tag --pr", () => {
  function fake(answers: Record<string, { ok?: boolean; out?: string }>) {
    const calls: string[] = [];
    const sh: Sh = (cmd) => {
      const c = cmd.join(" ");
      calls.push(c);
      const key = Object.keys(answers).find((k) => c.startsWith(k));
      const a = key ? answers[key]! : {};
      return { ok: a.ok ?? true, out: a.out ?? "" };
    };
    return { sh, calls };
  }
  const writes = (calls: string[]) => calls.filter((c) => c.startsWith("git tag v") || c.startsWith("git push") || c.startsWith("gh release create"));

  test("--pr tags the merge commit of a merged PR", () => {
    // origin/main has moved on to c2; the PR's merge commit is c1
    const f = fake({
      "gh pr view 7": { out: "MERGED c1" },
      "git rev-parse origin/main": { out: "c2" },
      "git tag -l": { out: "v0.3.0" },
      "git tag --points-at": { out: "" },
      "git merge-base --is-ancestor c1 origin/main": { ok: true },
      "git merge-base": { ok: false },
      "git log": { out: "c1\tfix: y" },
    });
    const t = parseTarget(["--pr", "7", "--repo", "o/r"])!;
    expect(t).toEqual({ pr: 7, repo: "o/r" });
    const sha = targetSha(t, f.sh);
    expect(sha).toBe("c1");
    expect(f.calls[0]).toBe('gh pr view 7 --json state,mergeCommit -q .state + " " + (.mergeCommit.oid // "") -R github.com/o/r');
    expect(run(sha, f.sh)).toBe("tagged c1 as v0.3.1");
    expect(writes(f.calls)).toEqual(["git tag v0.3.1 c1", "git push origin v0.3.1", expect.stringMatching(/^gh release create v0\.3\.1 /)]);
    expect(f.calls.some((c) => / c2\b/.test(c))).toBe(false);
  });

  test("--pr does nothing for a PR that is not merged", () => {
    for (const out of ["OPEN ", "CLOSED ", "MERGED ", ""]) {
      const f = fake({ "gh pr view": { out } });
      expect(() => targetSha({ pr: 7 }, f.sh)).toThrow("not merged: no tag");
      expect(f.calls).toHaveLength(1);
      expect(writes(f.calls)).toEqual([]);
    }
    const f = fake({ "gh pr view": { ok: false } });
    expect(() => mergedCommitOf(f.sh, 7)).toThrow("could not be read");
    expect(writes(f.calls)).toEqual([]);
  });

  test("without --repo every step names origin's repository, not gh's default: the PR is read with -R <origin>", () => {
    const f = fake({ "git remote get-url origin": { out: "git@github.com:own/here.git" }, "gh pr view 7": { out: "MERGED c1" } });
    const repo = targetRepo({ pr: 7 }, f.sh);
    expect(repo).toBe("own/here");
    expect(targetSha({ pr: 7, repo }, f.sh)).toBe("c1");
    expect(f.calls.at(-1)).toEndWith("-R github.com/own/here");
    // a named repository is checked against origin before the PR is read
    expect(targetRepo({ pr: 7, repo: "o/r" }, fake({ "git remote get-url origin": { out: "https://github.com/o/r.git" } }).sh)).toBe("o/r");
    const named = fake({ "git remote get-url origin": { out: "https://github.com/own/here.git" } });
    expect(() => targetRepo({ pr: 7, repo: "o/r" }, named.sh)).toThrow("not o/r");
    expect(named.calls.some((c) => c.startsWith("gh "))).toBe(false);
    // local paths and an scp-like path are not read as a github.com URL with a port
    for (const out of ["github.com/own/here", "./github.com/own/here", "/srv/github.com/own/here.git", "git@github.com:22/own/here", "file:///github.com/own/here", "http://github.com/own/here"])
      expect(() => targetRepo({ pr: 7 }, fake({ "git remote get-url origin": { out } }).sh)).toThrow("pass --repo");
    expect(() => targetRepo({ sha: "c1" }, fake({ "git remote get-url origin": { out: "https://gitlab.example/a/b.git" } }).sh)).toThrow("pass --repo");
    // origin's host is read, not searched for: another host whose name ends in github.com is not GitHub
    expect(() => targetRepo({ pr: 7 }, fake({ "git remote get-url origin": { out: "https://notgithub.com/own/here.git" } }).sh)).toThrow("pass --repo");
    for (const out of ["ssh://git@github.com:22/own/here.git", "https://GITHUB.COM/own/here", "https://github.com/own/here.git"]) expect(targetRepo({ pr: 7 }, fake({ "git remote get-url origin": { out } }).sh)).toBe("own/here");
  });

  test("the tagging run refuses an origin whose push URL names another repository or host, before any tag; the same repository in another spelling passes", () => {
    const push = (out: string) => fake({ "git remote get-url origin": { out: "git@github.com:own/here.git" }, "git remote get-url --push --all origin": { out } });
    for (const out of ["git@github.com:own/here.git\ngit@github.com:else/where.git\n", "https://notgithub.com/own/here.git\n"]) {
      const f = push(out);
      expect(() => run("c1", f.sh, "own/here")).toThrow("pushes to");
      expect(writes(f.calls)).toEqual([]);
    }
    expect(() => checkPush(push("https://GITHUB.COM/own/here.git\nssh://git@github.com:22/own/here\n").sh, "own/here")).not.toThrow();
    // the Release repair pushes no tag: a split push URL does not stop it
    expect(() => checkOrigin(push("git@github.com:else/where.git\n").sh, "own/here")).not.toThrow();
  });

  test("the command takes exactly one of a sha and --pr", () => {
    expect(parseTarget(["abc"])).toEqual({ sha: "abc", repo: undefined });
    expect(parseTarget(["abc", "--repo", "o/r"])).toEqual({ sha: "abc", repo: "o/r" });
    expect(parseTarget(["--repo", "o/r", "--pr", "12"])).toEqual({ pr: 12, repo: "o/r" });
    for (const bad of [[], ["--repo", "o/r"], ["abc", "--pr", "1"], ["--pr"], ["--pr", "0"], ["--pr", "x"], ["--pr", "1", "--pr", "2"], ["abc", "def"], ["abc", "--repo", "nope"], ["--other"]]) expect(parseTarget(bad)).toBeNull();
  });
});
