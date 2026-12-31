// test-reads: ops-kit/skills/ ops-kit/skill-samples/
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter, RunnerSession, StartOptions } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { jobCommand } from "./jobs.ts";
import { type Conditions, renderConditions } from "../../../ops-kit/src/conditions.ts";
import { SKILL_INCOMPLETE, SKILL_MARKER, SKILL_SOURCE, SKILL_TARGET_OF, SKILL_TARGETS, setupScripts, skillCopiesCurrent, skillHeader, skillPathsFor, syncSkills } from "./skillsync.ts";
import { stopArmedQueues } from "./tasks/state.ts";
import { TaskManager } from "./tasks/manager.ts";
import { chosenSkills, SKILL_SAMPLE_SOURCE, writeSkillFiles } from "./workspace-skills.ts";

let root: string;
let meta: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "dev@example.com");
  git(dir, "config", "user.name", "dev");
}

function writeSkill(name: string, body = `# ${name}\n`) {
  mkdirSync(join(meta, SKILL_SOURCE, name), { recursive: true });
  writeFileSync(join(meta, SKILL_SOURCE, name, "SKILL.md"), body);
}

/** What a placed SKILL.md holds for a source without a frontmatter: the line that names the source, then the body. */
const placed = (name: string, body = `# ${name}\n`) => `${skillHeader(join(meta, SKILL_SOURCE, name, "SKILL.md"))}\n\n${body}`;

const exclude = () => readFileSync(join(repo, ".git/info/exclude"), "utf8");

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sb-skillsync-")));
  meta = join(root, "meta");
  repo = join(root, "repo");
  initRepo(meta);
  initRepo(repo);
  writeSkill("issue-workflow");
  writeSkill("task-to-pr");
  writeFileSync(join(repo, "README.md"), "repo\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
});
afterEach(() => {
  // a manager a test made and did not shut down would tick on this test's closed database
  stopArmedQueues();
  rmSync(root, { recursive: true, force: true });
});

describe("syncSkills", () => {
  test("devFlow: false places nothing and removes the copies Switchboard placed, keeping the repository's own skills and the meta checkout's copies", () => {
    mkdirSync(join(repo, ".claude/skills/own"), { recursive: true });
    writeFileSync(join(repo, ".claude/skills/own/SKILL.md"), "# own\n");
    const opts = { metaPath: meta, cwd: repo, runner: "claude" };
    expect(syncSkills(opts).linked.sort()).toEqual(["issue-workflow", "task-to-pr"]); // devFlow omitted = true
    expect(existsSync(join(repo, ".claude/skills/task-to-pr", SKILL_MARKER))).toBe(true);
    const metaCopy = readFileSync(join(meta, ".claude/skills/task-to-pr/SKILL.md"), "utf8");
    expect(skillCopiesCurrent({ ...opts, devFlow: false })).toBe(false); // copies are there: not the state a "no flow" workspace wants

    const r = syncSkills({ ...opts, devFlow: false });
    expect(r.linked).toEqual([]);
    expect(r.removed.sort()).toEqual(["issue-workflow", "task-to-pr"]);
    expect(readdirSync(join(repo, ".claude/skills"))).toEqual(["own"]);
    expect(readFileSync(join(meta, ".claude/skills/task-to-pr/SKILL.md"), "utf8")).toBe(metaCopy);
    expect(skillCopiesCurrent({ ...opts, devFlow: false })).toBe(true);
    expect(exclude()).not.toContain("skills");
  });

  test("syncSkills: コピー — copies the standard skills into both targets as real folders and excludes them", () => {
    const r = syncSkills({ metaPath: meta, cwd: repo });
    expect(r.linked.sort()).toEqual(["issue-workflow", "task-to-pr"]);
    for (const target of SKILL_TARGETS) {
      for (const name of ["issue-workflow", "task-to-pr"]) {
        const p = join(repo, target, name);
        expect(lstatSync(p).isDirectory()).toBe(true);
        expect(readFileSync(join(p, "SKILL.md"), "utf8")).toBe(placed(name));
        expect(readdirSync(p).sort()).toEqual([SKILL_MARKER, "SKILL.md"].sort());
      }
    }
    expect(git(repo, "status", "--short")).toBe("");
    expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe("node_modules\n");
    expect(exclude()).toContain("/.claude/skills/issue-workflow\n");
    expect(exclude()).toContain("/.agents/skills/task-to-pr\n");
    // A second run with nothing changed touches nothing.
    const before = statSync(join(repo, ".claude/skills/issue-workflow/SKILL.md")).mtimeMs;
    const again = syncSkills({ metaPath: meta, cwd: repo });
    expect(statSync(join(repo, ".claude/skills/issue-workflow/SKILL.md")).mtimeMs).toBe(before);
    expect(again.linked).toEqual([]);
    expect(again.unchanged.sort()).toEqual(["issue-workflow", "task-to-pr"]);
  });

  test("syncSkills: a source skill with a link to a folder is copied as real files", () => {
    mkdirSync(join(meta, "shared-refs"));
    writeFileSync(join(meta, "shared-refs/ref.md"), "ref\n");
    symlinkSync(join(meta, "shared-refs"), join(meta, SKILL_SOURCE, "task-to-pr/refs"), "dir");
    syncSkills({ metaPath: meta, cwd: repo });
    expect(lstatSync(join(repo, ".claude/skills/task-to-pr/refs")).isDirectory()).toBe(true);
    expect(readFileSync(join(repo, ".claude/skills/task-to-pr/refs/ref.md"), "utf8")).toBe("ref\n");
    expect(syncSkills({ metaPath: meta, cwd: repo }).unchanged.sort()).toEqual(["issue-workflow", "task-to-pr"]);
  });

  test("syncSkills: a changed or removed source skill is reflected on the next run", () => {
    syncSkills({ metaPath: meta, cwd: repo });
    writeSkill("issue-workflow", "# changed\n");
    writeFileSync(join(meta, SKILL_SOURCE, "issue-workflow/extra.md"), "x\n");
    rmSync(join(meta, SKILL_SOURCE, "task-to-pr"), { recursive: true });
    const r = syncSkills({ metaPath: meta, cwd: repo });
    expect(r.linked).toEqual(["issue-workflow"]);
    expect(readFileSync(join(repo, ".claude/skills/issue-workflow/SKILL.md"), "utf8")).toBe(placed("issue-workflow", "# changed\n"));
    expect(existsSync(join(repo, ".agents/skills/issue-workflow/extra.md"))).toBe(true);
    // A file that left the source leaves the copy too.
    rmSync(join(meta, SKILL_SOURCE, "issue-workflow/extra.md"));
    syncSkills({ metaPath: meta, cwd: repo });
    expect(existsSync(join(repo, ".claude/skills/issue-workflow/extra.md"))).toBe(false);
    expect(r.removed).toEqual(["task-to-pr"]);
    for (const target of SKILL_TARGETS) expect(existsSync(join(repo, target, "task-to-pr"))).toBe(false);
    expect(exclude()).not.toContain("task-to-pr");
    expect(exclude()).toContain("/.claude/skills/issue-workflow\n");
    expect(git(repo, "status", "--short")).toBe("");
  });

  test("syncSkills: a repository's own skill of the same name is left alone", () => {
    // Tracked in the repository.
    mkdirSync(join(repo, ".claude/skills/issue-workflow"), { recursive: true });
    writeFileSync(join(repo, ".claude/skills/issue-workflow/SKILL.md"), "# own\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "own skill");
    // Untracked real directory.
    mkdirSync(join(repo, ".agents/skills/task-to-pr"), { recursive: true });
    writeFileSync(join(repo, ".agents/skills/task-to-pr/SKILL.md"), "# mine\n");
    const r = syncSkills({ metaPath: meta, cwd: repo });
    expect(r.skipped).toEqual([
      { name: "issue-workflow", path: join(repo, ".claude/skills/issue-workflow") },
      { name: "task-to-pr", path: join(repo, ".agents/skills/task-to-pr") },
    ]);
    expect(readFileSync(join(repo, ".claude/skills/issue-workflow/SKILL.md"), "utf8")).toBe("# own\n");
    expect(readFileSync(join(repo, ".agents/skills/task-to-pr/SKILL.md"), "utf8")).toBe("# mine\n");
    // A real folder without the marker is not Switchboard's: neither rewritten nor removed when the source drops the skill.
    rmSync(join(meta, SKILL_SOURCE, "task-to-pr"), { recursive: true });
    expect(syncSkills({ metaPath: meta, cwd: repo }).removed).toEqual(["task-to-pr"]); // only the .claude copy
    expect(existsSync(join(repo, ".claude/skills/task-to-pr"))).toBe(false);
    expect(readFileSync(join(repo, ".agents/skills/task-to-pr/SKILL.md"), "utf8")).toBe("# mine\n");
    expect(exclude()).not.toContain("/.claude/skills/issue-workflow\n");
    expect(exclude()).toContain("/.agents/skills/issue-workflow\n");
  });

  test("syncSkills: the managed exclude block keeps the user's lines, is written once, and goes away when nothing is placed", () => {
    const file = join(repo, ".git/info/exclude");
    // A block cut short by a hand edit (no end marker) ends at the first line that is not a managed path.
    writeFileSync(file, "user1\n# >>> switchboard skills (managed)\n/.claude/skills/old\nuser2\n");
    syncSkills({ metaPath: meta, cwd: repo });
    syncSkills({ metaPath: meta, cwd: repo });
    const text = exclude();
    expect(text.startsWith("user1\nuser2\n# >>> switchboard skills (managed)\n")).toBe(true);
    expect(text.split("# >>> switchboard skills").length).toBe(2);
    expect(text).not.toContain("/.claude/skills/old");
    rmSync(join(meta, SKILL_SOURCE), { recursive: true });
    syncSkills({ metaPath: meta, cwd: repo });
    expect(exclude()).toBe("user1\nuser2\n");
  });

  test("syncSkills: a skill skipped in one worktree stays excluded for another worktree of the same repository", () => {
    syncSkills({ metaPath: meta, cwd: repo });
    // The branch checked out in the worktree tracks its own issue-workflow; exclude is shared by all worktrees.
    const wt = join(root, "repo-wt");
    git(repo, "worktree", "add", "-q", "-b", "own", wt);
    mkdirSync(join(wt, ".claude/skills/issue-workflow"), { recursive: true });
    writeFileSync(join(wt, ".claude/skills/issue-workflow/SKILL.md"), "# own\n");
    git(wt, "add", "-f", ".claude/skills/issue-workflow"); // -f: the shared exclude already lists that path
    git(wt, "commit", "-qm", "own skill");
    const r = syncSkills({ metaPath: meta, cwd: wt });
    expect(r.skipped.map((s) => s.name)).toEqual(["issue-workflow"]);
    expect(git(repo, "status", "--short")).toBe("");
    expect(git(wt, "status", "--short")).toBe("");
    // The line stays because the main checkout still has the link; once no worktree has it, it goes.
    expect(exclude()).toContain("/.claude/skills/issue-workflow\n");
    rmSync(join(repo, ".claude/skills/issue-workflow"), { recursive: true });
    syncSkills({ metaPath: meta, cwd: wt });
    expect(exclude()).not.toContain("/.claude/skills/issue-workflow\n");
  });

  test("syncSkills: a copy the user replaced with their own folder is no longer excluded", () => {
    syncSkills({ metaPath: meta, cwd: repo });
    rmSync(join(repo, ".claude/skills/issue-workflow"), { recursive: true });
    mkdirSync(join(repo, ".claude/skills/issue-workflow"));
    writeFileSync(join(repo, ".claude/skills/issue-workflow/SKILL.md"), "# mine\n");
    const r = syncSkills({ metaPath: meta, cwd: repo });
    expect(r.skipped.map((s) => s.name)).toEqual(["issue-workflow"]);
    expect(exclude()).not.toContain("/.claude/skills/issue-workflow\n");
    expect(git(repo, "status", "--short", "--untracked-files=all")).toBe("?? .claude/skills/issue-workflow/SKILL.md\n");
  });

  test("syncSkills: a line the user put inside an intact block is kept outside it, and the block stays one", () => {
    const file = join(repo, ".git/info/exclude");
    writeFileSync(file, "# >>> switchboard skills (managed)\n/.claude/skills/old\n# mine\n/build\n# <<< switchboard skills\n");
    syncSkills({ metaPath: meta, cwd: repo });
    const text = exclude();
    expect(text.startsWith("# mine\n/build\n# >>> switchboard skills (managed)\n")).toBe(true);
    expect(text.split("# >>> switchboard skills").length).toBe(2);
    expect(text.split("# <<< switchboard skills").length).toBe(2);
  });

  test("syncSkills: a link another worktree still has to a removed skill stays excluded until that worktree drops it", () => {
    git(repo, "worktree", "add", "-q", "--detach", join(root, "repo-wt2"));
    const wt = join(root, "repo-wt2");
    syncSkills({ metaPath: meta, cwd: repo });
    syncSkills({ metaPath: meta, cwd: wt });
    rmSync(join(meta, SKILL_SOURCE, "task-to-pr"), { recursive: true });
    syncSkills({ metaPath: meta, cwd: repo });
    expect(existsSync(join(repo, ".claude/skills/task-to-pr"))).toBe(false);
    expect(git(wt, "status", "--short")).toBe(""); // wt's dangling link is still listed
    syncSkills({ metaPath: meta, cwd: wt });
    expect(exclude()).not.toContain("task-to-pr");
  });

  test("syncSkills: an old link into the source or through the meta's folder is replaced by a copy; a link elsewhere is the user's", () => {
    mkdirSync(join(repo, ".claude/skills"), { recursive: true });
    mkdirSync(join(repo, ".agents/skills"), { recursive: true });
    symlinkSync(join(meta, SKILL_SOURCE, "task-to-pr"), join(repo, ".claude/skills/task-to-pr")); // direct
    // Placed while the source was the meta's .claude/skills: leads there through the meta's own folder, which this run makes a copy.
    mkdirSync(join(meta, ".claude/skills"), { recursive: true });
    symlinkSync(join(meta, SKILL_SOURCE, "issue-workflow"), join(meta, ".claude/skills/issue-workflow"), "dir");
    symlinkSync(join(meta, ".claude/skills/issue-workflow"), join(repo, ".claude/skills/issue-workflow"));
    // A link to another repository's copy of the same skill is not Switchboard's: left alone, and not removed with the source.
    const other = join(root, "other");
    initRepo(other);
    syncSkills({ metaPath: meta, cwd: other });
    symlinkSync(join(other, ".agents/skills/issue-workflow"), join(repo, ".agents/skills/issue-workflow"));
    // Also a repository nested under the meta checkout.
    const nested = join(meta, "nested");
    initRepo(nested);
    syncSkills({ metaPath: meta, cwd: nested });
    symlinkSync(join(nested, ".agents/skills/task-to-pr"), join(repo, ".agents/skills/task-to-pr"));
    const r = syncSkills({ metaPath: meta, cwd: repo });
    expect(r.skipped).toEqual([
      { name: "issue-workflow", path: join(repo, ".agents/skills/issue-workflow") },
      { name: "task-to-pr", path: join(repo, ".agents/skills/task-to-pr") },
    ]);
    for (const p of [".claude/skills/task-to-pr", ".claude/skills/issue-workflow"]) {
      expect(lstatSync(join(repo, p)).isDirectory()).toBe(true);
      expect(existsSync(join(repo, p, SKILL_MARKER))).toBe(true);
    }
    expect(lstatSync(join(repo, ".agents/skills/issue-workflow")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(meta, SKILL_SOURCE, "task-to-pr/SKILL.md"), "utf8")).toBe("# task-to-pr\n");
    expect(exclude()).toContain("/.claude/skills/task-to-pr\n");
    expect(exclude()).toContain("/.claude/skills/issue-workflow\n");
    expect(exclude()).not.toContain("/.agents/skills/issue-workflow\n");
    rmSync(join(meta, SKILL_SOURCE, "issue-workflow"), { recursive: true });
    expect(syncSkills({ metaPath: meta, cwd: repo }).removed).toEqual(["issue-workflow"]); // the .claude copy only
    expect(lstatSync(join(repo, ".agents/skills/issue-workflow")).isSymbolicLink()).toBe(true);
  });

  test("syncSkills: the meta repository gets copies next to its own tracked skills", () => {
    // The meta repository keeps its own skills tracked in .claude/skills; the shared ones come from SKILL_SOURCE.
    mkdirSync(join(meta, ".claude/skills/own-notes"), { recursive: true });
    writeFileSync(join(meta, ".claude/skills/own-notes/SKILL.md"), "# own\n");
    git(meta, "add", ".");
    git(meta, "commit", "-qm", "skills");
    const r = syncSkills({ metaPath: meta, cwd: meta });
    expect(r.linked.sort()).toEqual(["issue-workflow", "task-to-pr"]);
    for (const target of SKILL_TARGETS) expect(readFileSync(join(meta, target, "task-to-pr/SKILL.md"), "utf8")).toBe(placed("task-to-pr"));
    expect(readFileSync(join(meta, ".claude/skills/own-notes/SKILL.md"), "utf8")).toBe("# own\n");
    expect(git(meta, "status", "--short")).toBe("");
    // A worktree of the meta repository gets the same copies (copied from the meta checkout's source).
    const wt = join(root, "meta-wt");
    git(meta, "worktree", "add", "-q", "--detach", wt);
    expect(syncSkills({ metaPath: meta, cwd: wt }).linked.sort()).toEqual(["issue-workflow", "task-to-pr"]);
    expect(git(wt, "status", "--short")).toBe("");
  });

  test("syncSkills: a target that is the source directory itself is left alone, and a non-git folder is untouched", () => {
    mkdirSync(join(meta, ".agents"));
    symlinkSync(join(meta, SKILL_SOURCE), join(meta, ".agents/skills"), "dir"); // Codex's folder is the source itself
    const r = syncSkills({ metaPath: meta, cwd: meta });
    expect(r.skipped).toEqual([]);
    expect(r.removed).toEqual([]);
    expect(readFileSync(join(meta, SKILL_SOURCE, "task-to-pr/SKILL.md"), "utf8")).toBe("# task-to-pr\n");
    expect(lstatSync(join(meta, SKILL_SOURCE, "task-to-pr")).isDirectory()).toBe(true);
    expect(lstatSync(join(meta, ".claude/skills/task-to-pr")).isDirectory()).toBe(true);
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(syncSkills({ metaPath: meta, cwd: plain })).toEqual({ linked: [], unchanged: [], removed: [], skipped: [], missing: [], broken: [], shadowed: [] });
    expect(existsSync(join(plain, ".claude"))).toBe(false);
  });
});

describe("setupScripts", () => {
  const put = (dir: string, rel: string, body: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  beforeEach(() => {
    for (const f of ["bootstrap_project.sh", "lint_backlog.sh", "request_issue.sh", "scan_issues.sh", "set_project_field.sh", "triage_issue.sh"]) {
      put(meta, `scripts/setup/${f}`, 'exec bun "$R/ops-kit/src/cli.ts"\n');
    }
  });

  test("写し — an entry named like the meta's that does not call the kit is a copy", () => {
    put(repo, "scripts/setup/lint_backlog.sh", "#!/usr/bin/env bash\ngh issue list\n");
    expect(setupScripts({ metaPath: meta, cwd: repo })).toEqual({ config: false, kit: [], copies: ["lint_backlog.sh"] });
  });

  test("写し — an entry that only calls the kit is not a copy", () => {
    put(repo, "scripts/setup/lint_backlog.sh", 'exec bun "$K/src/cli.ts" lint "$@"\n');
    expect(setupScripts({ metaPath: meta, cwd: repo })).toEqual({ config: false, kit: ["lint_backlog.sh"], copies: [] });
  });

  test("写し — a repository without scripts/setup has none, and the meta itself has none", () => {
    expect(setupScripts({ metaPath: meta, cwd: repo })).toEqual({ config: false, kit: [], copies: [] });
    expect(setupScripts({ metaPath: meta, cwd: meta }).copies).toEqual([]);
  });

  test("写し — an entry that calls a bundled copy of the kit is not a copy", () => {
    put(repo, "scripts/setup/lint_backlog.sh", 'exec bun "$R/vendor/ops-kit/src/cli.ts" lint "$@"\n');
    expect(setupScripts({ metaPath: meta, cwd: repo }).copies).toEqual([]);
  });

  test("写し — names the meta does not have are the repository's own; another extension still counts; config is reported", () => {
    put(repo, "scripts/setup/install_hooks.sh", "echo hi\n");
    put(repo, "scripts/setup/request_issue.py", "print('hi')\n");
    put(repo, "ops.config.json", "{}\n");
    expect(setupScripts({ metaPath: meta, cwd: repo })).toEqual({ config: true, kit: [], copies: ["request_issue.py"] });
  });

  test("the settings kept on Switchboard's side count only for a repository with no ops.config.json of its own", () => {
    const saved = join(root, "kept.json");
    writeFileSync(saved, '{"mergeGate":"scripts/gate.ts"}\n');
    expect(setupScripts({ metaPath: meta, cwd: repo, saved })).toEqual({ config: false, kit: [], copies: [], saved: true });
    // a file that is named but gone is none; and none named is none
    expect(setupScripts({ metaPath: meta, cwd: repo, saved: join(root, "gone.json") })).toEqual({ config: false, kit: [], copies: [] });
    expect(setupScripts({ metaPath: meta, cwd: repo })).toEqual({ config: false, kit: [], copies: [] });
    put(repo, "ops.config.json", "{}\n");
    expect(setupScripts({ metaPath: meta, cwd: repo, saved })).toEqual({ config: true, kit: [], copies: [] });
  });
});

function fakeAdapter(seen: string[][]): RunnerAdapter {
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(opts: StartOptions, emit: (ev: AgentEvent) => void) {
      // What the runner would find in its working folder at the moment it starts.
      seen.push(SKILL_TARGETS.flatMap((t) => (existsSync(join(opts.cwd, t, "task-to-pr", "SKILL.md")) ? [t] : [])));
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      queueMicrotask(() => {
        emit({ t: "session.end", status: "ok" });
        resolveExit(0);
      });
      const session: RunnerSession = { send: () => undefined, respondPermission: () => undefined, abort: async () => resolveExit(null), close: async () => resolveExit(0), exited };
      return session;
    },
  };
}

test("startSession: skills are in place before the runner starts, and a skipped one is noted on the task", () => {
  mkdirSync(join(repo, ".claude/skills/issue-workflow"), { recursive: true });
  writeFileSync(join(repo, ".claude/skills/issue-workflow/SKILL.md"), "# own\n");
  const db = new Db(join(root, "db.sqlite"));
  db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" });
  db.upsertWorkspace({ name: "repo", path: repo, kind: "repo" });
  const seen: string[][] = [];
  const tasks = new TaskManager(db, new Map([["claude", fakeAdapter(seen)]]), () => undefined, { idleMs: 0 });
  const t = tasks.create({ cwd: repo, title: "t", prompt: "go", runner: "claude" });
  expect(seen).toEqual([[".claude/skills"]]); // the Task's runner's place only
  const notes = db.listEvents(t.id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : []));
  expect(notes).toContain(`スキル issue-workflow はリポジトリにあるもの（${join(repo, ".claude/skills/issue-workflow")}）を使います。Switchboard の正本は置いていません`);
});

test("startSession: a skill that cannot be placed is noted and the runner still starts", () => {
  writeFileSync(join(repo, ".claude"), "not a folder\n");
  const db = new Db(join(root, "db.sqlite"));
  db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" });
  const seen: string[][] = [];
  const tasks = new TaskManager(db, new Map([["claude", fakeAdapter(seen)]]), () => undefined, { idleMs: 0 });
  const t = tasks.create({ cwd: repo, title: "t", prompt: "go", runner: "claude" });
  expect(seen).toHaveLength(1);
  const notes = db.listEvents(t.id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : []));
  expect(notes.some((n) => n.startsWith("スキルを置けませんでした: "))).toBe(true);
});

test("startSession: when the skills cannot be placed again, the runner is not started on a copy rendered for another review setting — the start is refused with the reason; with the copies verified to be the current setting's it still starts", async () => {
  if (process.getuid?.() === 0) return; // root writes through the modes this test sets
  writeSkill("cross-runner-review", ["# review", "<!-- when review=other -->", "別のランナーに頼む", "<!-- end when -->", "<!-- when review=same -->", "同じランナーに頼む", "<!-- end when -->", ""].join("\n"));
  const db = new Db(join(root, "db.sqlite"));
  db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" });
  db.upsertWorkspace({ name: "repo", path: repo, kind: "repo" });
  let review: "other" | "same" = "other";
  const seen: string[] = [];
  const base = fakeAdapter([]);
  // what the runner would read of the review setting at the moment it starts
  const adapter: RunnerAdapter = { ...base, start: (opts, emit) => (seen.push(readFileSync(join(opts.cwd, ".claude/skills/cross-runner-review/SKILL.md"), "utf8").includes("同じランナーに頼む") ? "same" : "other"), base.start(opts, emit)) };
  const tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 0, reviewRunner: () => review });
  const notesOf = (id: string) => db.listEvents(id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : []));
  const skills = join(repo, ".claude/skills");
  const lock = (mode: number) => { for (const d of [skills, ...readdirSync(skills).map((n) => join(skills, n))]) chmodSync(d, mode); };
  try {
    tasks.create({ cwd: repo, title: "first", prompt: "go", runner: "claude" });
    expect(seen).toEqual(["other"]);
    // the setting changes, and the copies cannot be written again
    review = "same";
    lock(0o555);
    let refused: unknown;
    let second: string | undefined;
    try {
      second = tasks.create({ cwd: repo, title: "second", prompt: "go", runner: "claude" }).id;
    } catch (e) {
      refused = e;
    }
    // the runner was not started with the copy of the other setting
    expect(seen).toEqual(["other"]);
    const stopped = db.listTasks().find((t) => t.title === "second")!;
    expect(second === undefined || second === stopped.id).toBe(true);
    expect(stopped.status).toBe("error");
    expect(notesOf(stopped.id).some((n) => n.startsWith("スキルを今の設定（レビューするランナーなど）で置き直せず、置いてある写しが今の設定のものと確かめられないため、Task を始めません: "))).toBe(true);
    expect(refused === undefined || String((refused as Error).message).includes("Task を始めません")).toBe(true);
    // writable again: the copies are placed for the setting now, and the runner reads that
    lock(0o755);
    tasks.create({ cwd: repo, title: "third", prompt: "go", runner: "claude" });
    expect(seen).toEqual(["other", "same"]);
    // a failure that leaves the copies as they should be (the exclude file cannot be written): verified, noted, started
    const exclude = join(repo, ".git/info/exclude");
    writeFileSync(exclude, "");
    chmodSync(exclude, 0o444);
    const fourth = tasks.create({ cwd: repo, title: "fourth", prompt: "go", runner: "claude" });
    expect(seen).toEqual(["other", "same", "same"]);
    expect(notesOf(fourth.id).some((n) => n.startsWith("スキルを置けませんでした: "))).toBe(true);
    expect(db.getTask(fourth.id)!.status).not.toBe("error");
    chmodSync(exclude, 0o644);
  } finally {
    lock(0o755);
    await tasks.shutdown();
    db.close();
  }
});

test("startSession: a copy that stopped part-way is not the repository's own skill — the start is refused until it can be placed whole, and a later start does not run on what was left", async () => {
  if (process.getuid?.() === 0) return; // root writes through the modes this test sets
  writeSkill("cross-runner-review", ["# review", "<!-- when review=other -->", "別のランナーに頼む", "<!-- end when -->", "<!-- when review=same -->", "同じランナーに頼む", "<!-- end when -->", ""].join("\n"));
  // the source file cannot be written, and the copy takes its mode: the files arrive, then writing the rendered text fails
  const source = join(meta, SKILL_SOURCE, "cross-runner-review/SKILL.md");
  chmodSync(source, 0o444);
  const db = new Db(join(root, "db.sqlite"));
  db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" });
  // the Task works in the meta checkout: its own place is the only one this start writes
  const copy = join(meta, ".claude/skills/cross-runner-review");
  const seen: string[] = [];
  const base = fakeAdapter([]);
  const adapter: RunnerAdapter = { ...base, start: (opts, emit) => (seen.push(readFileSync(join(opts.cwd, ".claude/skills/cross-runner-review/SKILL.md"), "utf8")), base.start(opts, emit)) };
  const tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 0 });
  const refusedStart = (title: string) => {
    try {
      tasks.create({ cwd: meta, title, prompt: "go", runner: "claude" });
    } catch {
      // the refusal may reach the caller as an error too
    }
    const t = db.listTasks().find((x) => x.title === title)!;
    return { status: t.status, refused: db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text.startsWith("スキルを今の設定（レビューするランナーなど）で置き直せず、置いてある写しが今の設定のものと確かめられないため、Task を始めません: ")) };
  };
  try {
    expect(refusedStart("first")).toEqual({ status: "error", refused: true });
    // what the failed placing left: the text of every condition at once, in a folder marked as Switchboard's and not complete
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("同じランナーに頼む");
    expect(readFileSync(join(copy, SKILL_MARKER), "utf8").trim()).toBe(SKILL_INCOMPLETE);
    // the next start (a resumed Task takes the same path) tries again and is refused again: nothing ran on the part-way copy
    expect(refusedStart("second")).toEqual({ status: "error", refused: true });
    expect(seen).toEqual([]);
    // a marker lost on the way is not needed to tell: an empty folder left before the first write is placed like a missing one
    chmodSync(source, 0o644);
    rmSync(copy, { recursive: true, force: true });
    mkdirSync(copy);
    const third = tasks.create({ cwd: meta, title: "third", prompt: "go", runner: "claude" });
    expect(db.getTask(third.id)!.status).not.toBe("error");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("別のランナーに頼む");
    expect(seen[0]).not.toContain("同じランナーに頼む");
    expect(readFileSync(join(copy, SKILL_MARKER), "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
    expect(db.listEvents(third.id).some((e) => e.ev.t === "status" && e.ev.text.includes("リポジトリにあるもの"))).toBe(false);
  } finally {
    chmodSync(source, 0o644);
    await tasks.shutdown();
    db.close();
  }
});

test("startSession: 写し — a copy of a tool is noted once and the runner still starts", () => {
  mkdirSync(join(meta, "scripts/setup"), { recursive: true });
  writeFileSync(join(meta, "scripts/setup/lint_backlog.sh"), 'exec bun "$R/ops-kit/src/cli.ts"\n');
  mkdirSync(join(repo, "scripts/setup"), { recursive: true });
  writeFileSync(join(repo, "scripts/setup/lint_backlog.sh"), "gh issue list\n");
  const db = new Db(join(root, "db.sqlite"));
  db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" });
  const seen: string[][] = [];
  const tasks = new TaskManager(db, new Map([["claude", fakeAdapter(seen)]]), () => undefined, { idleMs: 0 });
  const t = tasks.create({ cwd: repo, title: "t", prompt: "go", runner: "claude" });
  expect(seen).toHaveLength(1);
  const notes = db.listEvents(t.id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : []));
  expect(notes.filter((n) => n.startsWith("scripts/setup/lint_backlog.sh は共通キットを呼ばない写しです。"))).toHaveLength(1);
});

test("startSession: 写し — scripts/setup that cannot be read is noted and the runner still starts", () => {
  mkdirSync(join(meta, "scripts/setup"), { recursive: true });
  writeFileSync(join(meta, "scripts/setup/lint_backlog.sh"), 'exec bun "$R/ops-kit/src/cli.ts"\n');
  mkdirSync(join(repo, "scripts/setup/lint_backlog.sh"), { recursive: true }); // a folder: reading it throws EISDIR
  const db = new Db(join(root, "db.sqlite"));
  db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" });
  const seen: string[][] = [];
  const tasks = new TaskManager(db, new Map([["claude", fakeAdapter(seen)]]), () => undefined, { idleMs: 0 });
  const t = tasks.create({ cwd: repo, title: "t", prompt: "go", runner: "claude" });
  expect(seen).toHaveLength(1);
  const notes = db.listEvents(t.id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : []));
  expect(notes.some((n) => n.startsWith("scripts/setup を調べられませんでした: "))).toBe(true);
});

describe("skills by runner and review setting", () => {
  const MARKED = ["---", "name: demo", "<!-- when review=other -->", "description: 別のランナーに頼む", "<!-- end when -->", "<!-- when review=same -->", "description: 同じランナーに頼む", "<!-- end when -->", "---", "", "<!-- when runner=claude -->", "claude の Task", "<!-- end when -->", "<!-- when runner=codex -->", "codex の Task", "<!-- end when -->", ""].join("\n");
  const read = (target: string) => readFileSync(join(repo, target, "demo/SKILL.md"), "utf8");

  test("a runner's Task writes only that runner's place; a runner that reads neither place writes nothing", () => {
    writeSkill("demo", MARKED);
    syncSkills({ metaPath: meta, cwd: repo, runner: "adk" });
    for (const dir of [repo, meta]) for (const target of SKILL_TARGETS) expect(existsSync(join(dir, target))).toBe(false);
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude" });
    expect(read(".claude/skills")).toContain("claude の Task");
    expect(read(".claude/skills")).not.toContain("codex の Task");
    expect(read(".claude/skills")).not.toContain("<!-- when");
    expect(existsSync(join(repo, ".agents/skills"))).toBe(false);
    syncSkills({ metaPath: meta, cwd: repo, runner: "codex" });
    expect(read(".agents/skills")).toContain("codex の Task");
  });

  test("a changed setting renders the copy again; the same setting leaves it", () => {
    writeSkill("demo", MARKED);
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", review: "other" }).linked).toContain("demo");
    expect(read(".claude/skills")).toContain("description: 別のランナーに頼む");
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", review: "other" }).unchanged).toContain("demo");
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", review: "same" }).linked).toContain("demo");
    expect(read(".claude/skills")).toContain("description: 同じランナーに頼む");
    expect(read(".claude/skills")).not.toContain("別のランナー");
    // the copy of the other runner's place is not this Task's to rewrite
    syncSkills({ metaPath: meta, cwd: repo, runner: "codex", review: "other" });
    expect(read(".claude/skills")).toContain("description: 同じランナーに頼む");
  });

  test("recheck: each side of a recheck block stays alone, and a changed recheck setting renders the copy again", () => {
    writeSkill("demo", ["# demo", "<!-- when recheck=same -->", "同じランナーで再チェック", "<!-- end when -->", "<!-- when recheck=other -->", "別のランナーで再チェック", "<!-- end when -->", ""].join("\n"));
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", recheck: "same" }).linked).toContain("demo");
    expect(read(".claude/skills")).toContain("同じランナーで再チェック");
    expect(read(".claude/skills")).not.toContain("別のランナーで再チェック");
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", recheck: "same" }).unchanged).toContain("demo");
    expect(skillCopiesCurrent({ metaPath: meta, cwd: repo, runner: "claude", recheck: "same" })).toBe(true);
    expect(skillCopiesCurrent({ metaPath: meta, cwd: repo, runner: "claude", recheck: "other" })).toBe(false);
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", recheck: "other" }).linked).toContain("demo");
    expect(read(".claude/skills")).toContain("別のランナーで再チェック");
    expect(read(".claude/skills")).not.toContain("同じランナーで再チェック");
    // no setting at all = other (the review setting's default)
    expect(skillCopiesCurrent({ metaPath: meta, cwd: repo, runner: "claude" })).toBe(true);
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude" }).unchanged).toContain("demo");
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude", recheck: "same" });
    expect(skillCopiesCurrent({ metaPath: meta, cwd: repo, runner: "claude" })).toBe(false);
    // no recheck setting follows the review setting
    expect(skillCopiesCurrent({ metaPath: meta, cwd: repo, runner: "claude", review: "same" })).toBe(true);
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", review: "same" }).unchanged).toContain("demo");
  });

  test("the line that names the source comes right after the frontmatter", () => {
    writeSkill("demo", MARKED);
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude" });
    const lines = read(".claude/skills").split("\n");
    expect(lines.slice(0, 6)).toEqual(["---", "name: demo", "description: 別のランナーに頼む", "---", "", skillHeader(join(meta, SKILL_SOURCE, "demo/SKILL.md"))]);
  });
});

describe("skills by repository conditions", () => {
  const MARKED = ["# demo", "<!-- when backlog=github -->", "Issue に書く", "<!-- end when -->", "<!-- when backlog=app -->", "アプリのバックログに書く", "<!-- end when -->", "<!-- when mergeGate=on -->", "判定を回す", "<!-- end when -->", "<!-- when extra=on -->", "追加のレビュアーを呼ぶ", "<!-- end when -->", "<!-- when task=out -->", "直接走らせる", "<!-- end when -->", ""].join("\n");
  const read = () => readFileSync(join(repo, ".claude/skills/demo/SKILL.md"), "utf8");

  test("the backlog, the merge gate and the extra reviewer of the repository choose the side; a session outside a Task is never the reader", () => {
    writeSkill("demo", MARKED);
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude", backlog: () => "switchboard" });
    expect(read()).toContain("アプリのバックログに書く");
    expect(read()).not.toContain("Issue に書く");
    expect(read()).not.toContain("判定を回す");
    expect(read()).not.toContain("追加のレビュアー");
    expect(read()).not.toContain("直接走らせる");
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude", backlog: () => "github" }).linked).toContain("demo");
    expect(read()).toContain("Issue に書く");
    // the repository's ops.config.json: naming a merge gate and an extra reviewer renders the copy again
    writeFileSync(join(repo, "ops.config.json"), JSON.stringify({ mergeGate: "scripts/merge-gate.ts", extraReviewer: "local" }));
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude" }).linked).toContain("demo");
    expect(read()).toContain("判定を回す");
    expect(read()).toContain("追加のレビュアーを呼ぶ");
    expect(syncSkills({ metaPath: meta, cwd: repo, runner: "claude" }).unchanged).toContain("demo");
  });

  test("a repository with no ops.config.json takes the merge gate and the extra reviewer from the settings kept on Switchboard's side; its own file, once there, is read alone", () => {
    writeSkill("demo", MARKED);
    const saved = join(root, "kept-conditions.json");
    writeFileSync(saved, JSON.stringify({ mergeGate: "scripts/merge-gate.ts", extraReviewer: "local" }));
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude", savedConfig: (r) => (r === realpathSync(repo) ? saved : "") });
    expect(read()).toContain("判定を回す");
    expect(read()).toContain("追加のレビュアーを呼ぶ");
    // none handed over: neither
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude" });
    expect(read()).not.toContain("判定を回す");
    // the repository's own file wins as a whole: it names no merge gate, so there is none
    writeFileSync(join(repo, "ops.config.json"), "{}");
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude", savedConfig: () => saved });
    expect(read()).not.toContain("判定を回す");
    expect(read()).not.toContain("追加のレビュアー");
  });

  test("the meta checkout is rendered with its own backlog, not the Task's repository's", () => {
    writeSkill("demo", MARKED);
    syncSkills({ metaPath: meta, cwd: repo, runner: "claude", backlog: (r) => (r === repo ? "switchboard" : "github") });
    expect(read()).toContain("アプリのバックログに書く");
    expect(readFileSync(join(meta, ".claude/skills/demo/SKILL.md"), "utf8")).toContain("Issue に書く");
  });
});

describe("the kit's skills as a Task reads them", () => {
  const kit = join(import.meta.dir, "../../../ops-kit/skills");
  const fixed = readdirSync(kit);
  const sampleKit = join(import.meta.dir, "../../../ops-kit/skill-samples");
  /** The fixed skills and the samples: a sample is rendered the same way once a workspace adds it. */
  const names = [...fixed, ...readdirSync(sampleKit)];
  const sourceOf = (name: string) => join(fixed.includes(name) ? kit : sampleKit, name, "SKILL.md");
  const BASE: Conditions = { runner: "claude", review: "other", recheck: "other", reviewer: "codex", task: "in", backlog: "github", mergeGate: "on", extra: "off" };
  const render = (name: string, conds: Conditions = {}) => renderConditions(readFileSync(sourceOf(name), "utf8"), { ...BASE, ...conds }, name);
  const PAIRS = [
    { review: "same", recheck: "same", runner: "claude", reviewer: "claude" },
    { review: "same", recheck: "same", runner: "codex", reviewer: "codex" },
    { review: "other", recheck: "other", runner: "claude", reviewer: "codex" },
    { review: "other", recheck: "other", runner: "codex", reviewer: "claude" },
  ] as const;
  /** The lines that name `--runner <r>` without being the usage-limit fallback. */
  const asksFor = (text: string, r: string) => text.split("\n").filter((l) => l.includes(`--runner ${r}`) && !l.includes("--as fallback"));

  describe("cross-runner-review and pbi-complete by condition", () => {
    test("same: the steps for a new session of the same runner, and the other runner only as the usage-limit fallback, description included", () => {
      const text = render("cross-runner-review", PAIRS[0]);
      for (const gone of ["codex exec", "exec --sandbox", "Claude Code が実装したら Codex", "OPS_KIT_REVIEW_RUNNER", "上限の代替は無い", "<!-- when"]) expect({ gone, has: text.includes(gone) }).toEqual({ gone, has: false });
      expect(text.split("\n").find((l) => l.startsWith("description: "))).toContain("実装したのと同じランナーの新しいセッション");
      expect(asksFor(text, "claude").length).toBeGreaterThan(0);
      expect(asksFor(text, "codex")).toEqual([]);
      expect(text).toContain("--runner codex --as fallback");
      expect(text).toContain("（同じランナーの別セッション。設定による選択）");
      expect(text).toContain("（別のランナー。<上限のランナー> が利用上限のため代替）");
      const codex = render("cross-runner-review", PAIRS[1]);
      expect(asksFor(codex, "codex").length).toBeGreaterThan(0);
      expect(asksFor(codex, "claude")).toEqual([]);
      expect(codex).toContain("--runner claude --as fallback");
      expect(codex).not.toContain("--runner codex --as fallback");
      for (const copy of [text, codex]) expect(copy).toContain("代替も利用上限なら、未レビューのままマージせず");
    });

    test("other: only the steps for the other runner; the Task's own runner is named only as the usage-limit fallback", () => {
      const claude = render("cross-runner-review", PAIRS[2]);
      for (const gone of ["OPS_KIT_REVIEW_RUNNER", "設定で同じランナーを選ぶ", "設定による選択"]) expect({ gone, has: claude.includes(gone) }).toEqual({ gone, has: false });
      expect(claude.split("\n").find((l) => l.startsWith("description: "))).toContain("Claude Code が実装したので Codex");
      expect(asksFor(claude, "codex").length).toBeGreaterThan(0);
      expect(asksFor(claude, "claude")).toEqual([]);
      expect(claude).toContain("--runner claude --as fallback");
      const codex = render("cross-runner-review", PAIRS[3]);
      expect(asksFor(codex, "claude").length).toBeGreaterThan(0);
      expect(asksFor(codex, "codex")).toEqual([]);
      expect(codex).toContain("--runner codex --as fallback");
    });

    test("every combination keeps the section on usage limits", () => {
      for (const pair of PAIRS) {
        const text = render("cross-runner-review", pair);
        const section = text.slice(text.indexOf("## 0. 枠を見る"), text.indexOf("## 1. 材料を用意する"));
        expect({ pair, says: section.includes("代替") && section.includes("未レビューのままマージせず") }).toEqual({ pair, says: true });
      }
    });

    test("pbi-complete names the main reviewer of the Task's own setting", () => {
      const same = render("pbi-complete", PAIRS[0]);
      expect(same).not.toContain("Codex の 5 時間枠");
      expect(same).not.toContain("別のランナー");
      const other = render("pbi-complete", PAIRS[2]);
      expect(other).toContain("Codex の 5 時間枠");
    });
  });

  test("skills for a Task (task=in): nothing a session outside the app does", () => {
    for (const pair of PAIRS) {
      for (const name of names) {
        const text = render(name, pair);
        for (const gone of ["アプリの Task の外では", "Task の外では Bash の background", "バックグラウンドで始めてよい", "<!-- when", "<!-- end when"]) expect({ name, gone, has: text.includes(gone) }).toEqual({ name, gone, has: false });
      }
      // the reviewer is started by the app, not by the Task's shell
      const review = render("cross-runner-review", pair);
      for (const gone of ["exec --sandbox", 'claude -p "${MAY[@]}"', "MAY=(", "ops-kit review-note codex;", "CODEX=$(command -v codex)"]) expect({ gone, has: review.includes(gone) }).toEqual({ gone, has: false });
      expect(review).toContain("ops-kit job request review");
    }
    expect(render("task-to-pr")).toContain("ops-kit job request local-ci");
    expect(render("task-to-pr")).not.toContain("CLAUDE.md のコマンドを直接回す");
    // the source keeps the outside side for whoever reads it there
    expect(render("cross-runner-review", { task: "out" })).toContain("exec --sandbox workspace-write");
    expect(render("task-to-pr", { task: "out" })).toContain("CLAUDE.md のコマンドを直接回す");
  });

  test("task=out: the direct review commands start the reviewer with the review job's arguments", () => {
    const out = render("cross-runner-review", { task: "out" });
    const dir = mkdtempSync(join(tmpdir(), "skill-direct-review-"));
    try {
      const home = join(dir, "home");
      const R = join(dir, "clone");
      const M = join(R, "_review");
      mkdirSync(home);
      mkdirSync(M, { recursive: true });
      // a PATH with only what the lines call, so whether bubblewrap and socat are there is the test's to say
      const bin = join(dir, "bin");
      mkdirSync(bin);
      for (const tool of ["bash", "jq", "realpath", "mkdir", "mktemp"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
      const line = (start: string) => out.split("\n").find((l) => l.startsWith(start)) ?? "";
      const from = out.indexOf("if command -v bwrap");
      const shell = (script: string) => Bun.spawnSync(["bash", "-c", `${line('H="$HOME/')}\n${out.slice(from, out.indexOf("\nfi\n", from) + 3)}\n${script}`], { env: { HOME: home, PATH: bin, R, M, NAME: "repo", TMPDIR: dir }, stdout: "pipe", stderr: "pipe" }).stdout.toString();
      const may = () => shell(`printf '%s\\0' "\${MAY[@]}"`).split("\0").slice(0, -1);
      // the reviewer's $TMPDIR: a short folder of its own, as the job's is (Claude Code makes its sockets under it)
      const T = shell(`printf %s "$T"`);
      expect(T.startsWith(join(dir, "repo.rv."))).toBe(true);
      const req = { kind: "review", taskId: "t", pr: 1, cwd: R, promptFile: join(M, "prompt.md"), outFile: join(M, "out.md"), tmpDir: T } as const;
      const claude = (readOnly?: true) => {
        const argv = jobCommand({ ...req, runner: "claude", ...(readOnly ? { readOnly } : {}) }, 900, {}, home).argv;
        return argv.slice(argv.indexOf("-p") + 1, argv.indexOf("--strict-mcp-config"));
      };
      // without bubblewrap or socat the reviewer only reads, as the job is then started
      expect(may()).toEqual(claude(true));
      for (const tool of ["bwrap", "socat"]) writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
      expect(may()).toEqual(claude());
      // Codex: the job's sandbox, whose slots' folder is the `$H` of the same home
      const H = shell(`printf %s "$H"`);
      const codex = jobCommand({ ...req, runner: "codex" }, 900, {}, home).argv;
      const sandbox = codex.slice(codex.indexOf("exec") + 1, codex.indexOf("--skip-git-repo-check")).map((a) => (a === H ? '"$H"' : a === T ? '"$T"' : a));
      expect(sandbox).toContain('"$H"');
      expect(sandbox).toContain('"$T"');
      // one copy of each command (step 4 and 2b say which file names to swap)
      const run = line('( cd "$R" && { cat "$M/prompt.md"');
      expect(run).toContain(`TMPDIR="$T" ops-kit heavy`);
      expect(run).toContain(` exec ${sandbox.join(" ")} --skip-git-repo-check`);
      expect(line('( set -o pipefail; cd "$R" && TMPDIR="$T" ops-kit heavy')).toContain('claude -p "${MAY[@]}" --strict-mcp-config');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skills by backlog: issues on GitHub or only in the app", () => {
    const github = (name: string) => render(name, { backlog: "github" });
    const local = (name: string) => render(name, { backlog: "app" });
    expect(github("request-to-backlog")).toContain("GitHub Project に載せるまでの型");
    expect(github("request-to-backlog")).not.toContain("アプリのバックログに載せる");
    expect(local("request-to-backlog")).toContain("アプリのバックログに載せるまでの型");
    expect(local("request-to-backlog")).not.toContain("GitHub Project に載せる");
    expect(local("request-to-backlog")).not.toContain("番号が付くまで `localId` で読む");
    for (const name of ["task-to-pr", "stacked-pr-delivery", "request-to-backlog"]) expect({ name, has: github(name).includes("GitHub 連携の無い workspace") }).toEqual({ name, has: false });
    expect(github("task-to-pr")).toContain("本文の `## 概要` に `Closes #<Task>`");
    expect(github("task-to-pr")).not.toContain("ローカルのバックログ");
    expect(local("task-to-pr")).not.toContain("本文の `## 概要` に `Closes #<Task>`");
    expect(local("task-to-pr")).toContain("本文の `## 概要` の先頭に `Backlog-Task: <Task>` を、それだけで置く");
    expect(local("issue-workflow")).toContain("アプリの保存値だけを読み書きし");
    expect(github("issue-workflow")).not.toContain("アプリの保存値だけを読み書きし");
  });

  test("skills by merge gate and extra reviewer", () => {
    for (const name of ["pbi-complete", "review-triage-and-merge"]) {
      const off = render(name, { mergeGate: "off" });
      const on = render(name, { mergeGate: "on" });
      expect({ name, off: off.includes("`mergeGate`") || off.includes("`gh` の前段"), on: on.includes("`gh` の前段") }).toEqual({ name, off: false, on: true });
    }
    for (const name of names) expect({ name, has: render(name, { extra: "off" }).includes("<extra>") }).toEqual({ name, has: false });
    for (const name of ["cross-runner-review", "pbi-complete", "review-triage-and-merge", "task-to-pr"]) expect({ name, has: render(name, { extra: "off" }).includes("追加のレビュアー") }).toEqual({ name, has: false });
    const withExtra = render("cross-runner-review", { extra: "on" });
    expect(withExtra).toContain('post_review $N <extra> "$M/<extra>.md"');
    expect(withExtra).toContain("`ops.config.json` の `extraReviewer`");
  });

  test("a Task's copy of pbi-to-tasks keeps the app under development off the agent app's environment", () => {
    const text = render("pbi-to-tasks");
    expect(text).toContain("エージェント管理アプリ自身のリポジトリは除く");
    const line = text.split("\n").find((l) => l.includes("エージェント管理アプリ自身のリポジトリは除く")) ?? "";
    expect(line).not.toContain("Switchboard");
  });

  test("a Task's copies of the 8 fixed skills stay under the measured ceiling, and are smaller than their sources", () => {
    const bytes = fixed.reduce((n, name) => n + Buffer.byteLength(render(name)), 0);
    const sources = fixed.reduce((n, name) => n + Buffer.byteLength(readFileSync(sourceOf(name))), 0);
    expect(fixed.length).toBe(8);
    // A ratchet: the bytes a Task is handed, as measured when the ceiling was last set. The texts were 264,343 before
    // they were split by condition and 257,417 after; rules added since took the copy to 279,325, and stating each of
    // them once (in the skill that owns it, or behind its condition) brought it to this number. A text that makes it
    // grow fails here: shorten it (or move it behind a condition), and raise the number only with the reason.
    // Raised to 257,354 (+439 bytes, the copy measured 256,913 before and 257,352 after): what a claim stopped by another
    // machine's lease means and what its exit codes ask for, in pbi-complete (the only skill that owns the claim).
    // Raised to 262,601 (+5,247 bytes over 257,354): the comparison with main when review findings do not converge, once in
    // cross-runner-review (how to run and post it) and once in review-triage-and-merge (when to run it and how to sort its output).
    // Raised to 263,961 (+1,360 bytes over 262,601): a PBI that raises or lowers a review rule carries the row of the repository's rounds table,
    // said in request-to-backlog (how to write it), pbi-to-tasks (the design check that stops it) and issue-workflow (what the repository holds).
    // Raised to 265,807 (+1,846 bytes over 263,961): the after-merge mark on an acceptance line and the checking state it
    // gives a PBI, said once in issue-workflow (how to write the mark and what checking means) and pointed to from
    // pbi-to-tasks, pbi-complete and request-to-backlog.
    // Raised to 266,009 (+202 bytes over 265,807): in pbi-complete, which In progress Tasks the parallel guard counts as a counterpart (none of a PBI no session works on) and why.
    // Raised to 266,462 (+453 bytes over 266,009): the places in a Task body whose paths the overlap check reads as references
    // (the check and done-criteria sections, the design-check line, the old-assumption list, a "same as" parenthesis), said once
    // in issue-workflow's Task granularity check, next to the rule they narrow.
    // Raised to 266,688 (+226 bytes over 266,462): in pbi-complete, how a sync PR of the return from a GitHub outage goes in
    // (a Merge commit by the return script, also after the person's yes; never the gate's rebase merge, which would change the shas).
    // Raised to 267,056 (+368 bytes over 266,688): in pbi-complete, the `ゲートの変更` heading of a question about a change to the merge gate's own files
    // (which judgement gets stricter, looser or stays), written once in the branch that asks the person.
    // Raised to 267,780 (+724 bytes over 267,056): the form of the mark on a rule line that came from the person's words (and not
    // putting it on a line the agent added), said once in issue-workflow, and the split of a Task that changes the instruction files, in
    // pbi-to-tasks and task-to-pr (the gate stops a PR that mixes them with other code).
    // Raised to 269,300 (+1,520 bytes over 267,780): who checks the after-merge lines of a PBI that is being checked (a scheduled Task,
    // not the Task of each stage) and how a PBI goes back when a line is not met, said once in issue-workflow, with a pointer and the
    // one report line in pbi-complete; where the procedure lives and who checks when the scheduled Task is not turned on.
    // Raised to 273,000 (+3,700 bytes over 269,300): when and how the attacking review is asked (a section in cross-runner-review, the
    // moment in stacked-pr-delivery and pbi-complete, the checklist line in review-triage-and-merge); the instruction itself is made by
    // a command, not copied into the skill; no mark is posted for a run without an instruction or without findings.
    // Raised to 274,400 (+1,400 bytes over 273,000; the copy measured 272,673 before and 274,359 after): the merge is asked for with one
    // sentence and a recheck is asked of the app as a job, instead of marks posted on the PR (how to ask in pbi-complete, what the
    // verdict counts in cross-runner-review); the marks' text it replaced is gone.
    // Raised to 275,500 (+1,100 bytes over 274,400; the copy measured 274,393 before and 275,409 after): a stack's merge grants are asked
    // in one question and the stack merges once from its top PR (pbi-complete 5, pointed to from review-triage-and-merge and
    // stacked-pr-delivery); the one-by-one merge example it replaced is gone, and the first draft (+4,030) was cut to this.
    // Raised to 277,300 (+1,800 bytes over 275,500; the copy measured 275,498 before and 277,276 after): the recheck's runner is
    // the recheck setting's, said once on its side in cross-runner-review 2 with the request that names no runner and how its
    // summary is posted, and post_review prints the model and effort of the job from the app's record under the first line; the
    // attacking review's two sides became one line and the sentence that swapped a limited recheck runner is gone.
    // Raised to 279,100 (+1,800 bytes over 277,300; the copy measured 277,296 before and 279,007 after): with a merge gate, the
    // main review's material (not a recheck's) gets the viewpoints the PR asks for and the original request they read
    // (cross-runner-review 1), its instructions say to finish each viewpoint and list it, a blocking finding's line carries its
    // evidence, and a non-blocking finding is the implementer's to take or leave with one line in the summary table
    // (review-triage-and-merge 2, with its reply rules and summary template saying nit・question to match).
    // Raised to 279,600 (+500 bytes over 279,100; the copy measured 279,007 before and 279,571 after): the review's clone gets the
    // repository's dependencies (cross-runner-review 1, the command named in CLAUDE.md), a finding's line names the test the reviewer
    // left, and the implementer runs that test before fixing (review-triage-and-merge 2); the first draft (+843) was cut to this.
    // Raised to 279,800 (+200 bytes; the copy measured 279,743): the follow-up review installs the dependencies again after it
    // checks out the fixed head, and a failed install is said instead of passed over (cross-runner-review 1 and 4).
    // Raised to 280,140 (+340 bytes; the copy measured 279,799 before and 280,135 after): the attacking review stands in with the
    // other runner at a usage limit instead of waiting, whatever the review setting, with its request and its summary's mark
    // (cross-runner-review 2b); the first draft (+622) was cut to this.
    // Raised to 280,500 (+360 bytes; the copy measured 280,135 before and 280,496 after): a stack's PRs allowed past the gate go in
    // one at a time from the bottom without --delete-branch and gh stack merge does not pass on that grant (pbi-complete 5), and the
    // upper PR's retargeting is checked after each (stacked-pr-delivery 6); the first draft (+656) was cut to this.
    // Raised to 281,900 (+1,400 bytes over 280,500; the copy measured 280,496 before and 281,850 after): a gate PBI writes the
    // gate's keys and, when it changes them, waits for an answer on the screen before it is Ready (pbi-to-tasks 3 and 4.5), and a
    // request that complains about a mechanism always offers removing it (request-to-backlog).
    // Raised to 282,700 (+800 bytes over 281,900; the copy measured 281,850 before and 282,668 after): every body save in the skills
    // passes the version it read (--rev), and a refused child creation says to read the other side's list and stop (pbi-to-tasks 4,
    // request-to-backlog); the duplicate review after a decomposition went out.
    // Raised to 283,200 (+500 bytes over 282,700; the copy measured 282,668 before and 283,148 after): the app checks the reason a
    // review for a runner other than the main reviewer names (fallback, recheck, audit) against its records, and the skill says
    // which record each needs (cross-runner-review, the `--as` paragraph); the first draft (+524) was cut to this.
    // Raised to 285_600 (+2,400 bytes over 283,200; the copy measured 285,411 after, with the review follow-ups that refresh the clone before the arbiter and say a later split stays with the implementer): the supervisor replaces the comparison with main and the
    // model-read rechecks (cross-runner-review 6 with how to ask, read and post it and its follow-up, pbi-complete 5 and
    // review-triage-and-merge 2, 3 and 5 pointing to it); the comparison's section and its sorting of leftovers are gone, and the first draft (+3,990) was cut to this.
    // Raised to 285_700 (+100 bytes over 285,600; the copy measured 285,659 after): the chained edit example in issue-workflow reads the body and its version once (and not again when run again), so a re-run cannot replace the original.
    // Raised to 286_100 (+400 bytes over 285,700; the copy measured 286,047 after): the stacked PR merged outside the gate goes through merge-async from the bottom up, and the PR above is granted again on its head after GitHub's rebase (pbi-complete 5, pointed to from stacked-pr-delivery); the line replaces the one that named the form GitHub refuses.
    // Raised to 286_400 (+300 bytes; the copy measured 286,299 after): the merge-async step waits for the PR below to be MERGED before the head above is read (the request returns on acceptance; the check, in `sh -c`, reads the state again on each poll), and the consent line names merge-async too.
    // Raised to 286_900 (+500 bytes; the copy measured 286,825 after): the wait rule in issue-workflow names `--key` for a wait with a PR, Issue or job on the other side (and when the app resumes it), and says which reason a timed-out wait stops with.
    // Raised to 287_400 (+500 bytes; the copy measured 287,299 after): Ready's lint is the one scoped to the PBI and its Tasks (`ops-kit lint --fresh --issue <PBI>`), named in pbi-to-tasks 1 and 5 and issue-workflow's Ready check, and the whole lint's violations do not stop Ready; the first draft (+560 over the old ceiling) was cut to this.
    // Raised to 288_400 (+1,000 bytes over 287,400; the copy measured 288,321 after): with a merge gate, what the gate reads instead of threads (the last rounds' blockers and
    // should-fixes, a split one lifted only by a later arbiter's pass; cross-runner-review 2), the same-head recheck of a finding closed without a commit
    // (cross-runner-review 4, pointed to from review-triage-and-merge 4) and the arbiter asked again for a new split (cross-runner-review 6 and
    // review-triage-and-merge 4); the first draft (+2,445) was cut to this.
    // Lowered to 287_800 (the copy measured 287,795 after, 287,911 before): the rules that decide whether a new rule is added
    // (pbi-to-tasks 3, request-to-backlog 2.5, review-triage-and-merge 2, cross-runner-review 2, issue-workflow 5) were paid for
    // by removing text said elsewhere: the mktemp work folder (the hook enforces it), the shell-variable notes, and the
    // ops-kit wait details (its --help and the stop-report instructions the app gives every Task).
    // Lowered to 201_400 (the copy measured 201,314 after, 282,092 before; 287,795 when the cut was asked for: 30.0% less):
    // the skills lost the copies of the tools' own specifications (arguments, exit codes, how records are counted), the
    // restatements of a rule in more than one skill, the forms a PR body had to follow, and the history of why a rule exists.
    // The sentences that carry the owner's own rules, what a tool parses and the stops of the procedures were kept as they were.
    // Raised to 205_000 (the copy measures about 201,400): the 30% was reached with 86 bytes to spare, and one guidance line
    // (where a Task's Priority is read) had been cut only to reach it. The number itself is
    // not the goal; the line is back, and the ceiling leaves room for a sentence without paying for it elsewhere. It still
    // stops the copy from growing back towards what it was.
    // Raised to 205_300 (+300 bytes; the copy measures 205,138): the review prompt says that a change an earlier round asked for is not a mix-in, and has a line for a problem the change did not make under `### Read outside the diff`.
    // Raised to 205_900 (+600 bytes; the copy measures 205,739): the design check of pbi-to-tasks has a row for a change that moves or folds an operation's place, which names what would fall out of reach with the real amount of data and asks before it is built.
    // Raised to 207_600 (+1,700 bytes; the copy measures 207,509): pbi-complete's step 6 starts with the confirmation of the acceptance lines before a PBI closes (lines, the session for what is left, apply, and where each exit code goes); the rule it replaces (the implementer writes each line's evidence) was shorter.
    // Raised to 208_100 (+500 bytes; the copy measures 207,947 after, 207,509 before): the CI sentences in pbi-complete and
    // review-triage-and-merge are swapped so that a repository that does not use Actions (its Actions setting is off) is named first,
    // with local CI as its CI; the same rules, with the condition written in each sentence.
    // Raised to 209_500 (+1,400 bytes; the copy measures 209,462): one definition of what a design document holds and what it leaves to the code (issue-workflow), with pointers to it from task-to-pr, pbi-to-tasks and cross-runner-review and the Task's done-criteria rule; the rule that it narrows (fixing design-document paragraphs that restate the code) was not made shorter.
    // Raised to 209_800 (+300 bytes; the copy measures 209,755): the follow-up round of cross-runner-review 4 makes the PR's whole diff and the viewpoints again at the new head, so the viewpoints are finished against the whole PR (not only the fix).
    // Raised to 210_400 (+600 bytes; the copy measures 210,349): a question that recommends an answer it could fix writes the 進め方 line and goes on
    // (issue-workflow, its template line), the others stop with needs-decision; p1-direct writes the question on the request before it returns the Task;
    // pbi-complete's close also looks for such a question not yet confirmed (it carries no label).
    // Raised to 210_500 (+100 bytes; the copy measures 210,494): the on-hold label comes off when the PBI's work starts or when the answer
    // to the question that set it arrives (issue-workflow, its on-hold section).
    // Raised to 210_600 (+100 bytes over 210_500; the copy measures 210,598): the on-hold rule names the request-to-backlog hold it
    // covers and the command that takes the label off (issue-workflow, the same section).
    // Raised to 210_950 (+350 bytes over 210_600; the copy measures 210,933): request-to-backlog's scope of what it tidies has the rule that a request
    // to catch failures of any shape is not narrowed to the one shape observed.
    // Lowered to 177_950 (the copy measures 177,906): two skills the flow does not go through became samples, placed only where added.
    // Raised to 180_500 (+2,550 bytes over 177_950; the copy measured 177,906 before and 180,488 after): issue-workflow has one paragraph on
    // a line that counts records (read its rows before filing) and, in the checking paragraph, what an obvious counting error is and that
    // it is corrected without asking; neither can sit behind a condition, and both were already written as short as they read.
    // Raised to 180_850 (+350 bytes over 180_500; the copy measures 180,810): issue-workflow says how a question that needs no answer any more
    // is taken back (the heading, the mark that names it, the label); a line that repeated another rule of the same skill came out for it.
    // Raised to 180_950 (+100 bytes over 180_850; the copy measures 180,927): issue-workflow says that a choice that changes what is public
    // always carries a permission sentence, which is what keeps words in a conversation from answering it.
    expect(bytes).toBeLessThanOrEqual(180_950);
    // the other sides of the conditions are not carried: a rule written on both sides without marks would not shrink the copy
    expect(bytes).toBeLessThan(sources);
  });
});

describe("skillPathsFor", () => {
  const text = "スキル（`.claude/skills/…`）を使う。.claude/skills/pbi-complete/SKILL.md に従い、.claude/skills/new-repo/SKILL.md も読む。";
  test("a Codex Task's text names the kit's skills in its own place; a skill the repository tracks stays where Git has it", () => {
    expect(skillPathsFor(text, "codex")).toBe("スキル（`.agents/skills/…`）を使う。.agents/skills/pbi-complete/SKILL.md に従い、.claude/skills/new-repo/SKILL.md も読む。");
    // by the kit's own list when none is given: pbi-complete is the kit's, new-repo is this repository's
    expect(skillPathsFor(text, "codex", new Set(["new-repo"]))).toContain(".agents/skills/new-repo/SKILL.md");
  });
  test("Claude Code's text, and a runner that reads neither place, are left as written", () => {
    expect(skillPathsFor(text, "claude")).toBe(text);
    expect(skillPathsFor(text, "custom:adk")).toBe(text);
  });
});

describe("skills added to a workspace", () => {
  let db: Db;
  let tasks: TaskManager;
  let home: string;
  let other: string;
  let ids: { meta: string; repo: string; other: string };
  /** What the runner found in its place at the moment it started: folder name → SKILL.md. */
  let seen: Array<Record<string, string>>;

  const sampleDir = (name: string) => join(meta, SKILL_SAMPLE_SOURCE, name);
  const writeSample = (name: string, body: string) => {
    mkdirSync(sampleDir(name), { recursive: true });
    writeFileSync(join(sampleDir(name), "SKILL.md"), body);
  };
  /** Adds a skill to a workspace as the API does: kept as the sample is (`files` null), or with files of its own. */
  const add = (workspaceId: string, name: string, over: { sample?: string | null; files?: Record<string, string> | null } = {}) => {
    db.putWorkspaceSkill({ workspaceId, name, sample: over.sample === undefined ? (over.files ? null : name) : over.sample, files: over.files ?? null, at: 1 });
    writeSkillFiles(home, db);
  };
  const remove = (workspaceId: string, name: string) => {
    db.deleteWorkspaceSkill(workspaceId, name);
    writeSkillFiles(home, db);
  };
  const runner = (id: "claude" | "codex"): RunnerAdapter => {
    const base = fakeAdapter([]);
    return {
      ...base,
      id,
      start: (opts, emit) => {
        const dir = join(opts.cwd, SKILL_TARGET_OF[id]);
        seen.push(Object.fromEntries((existsSync(dir) ? readdirSync(dir) : []).map((n) => [n, readFileSync(join(dir, n, "SKILL.md"), "utf8")])));
        return base.start(opts, emit);
      },
    };
  };
  const start = (cwd: string, id: "claude" | "codex" = "claude") => {
    const workspaceId = cwd === meta ? ids.meta : cwd === repo ? ids.repo : ids.other;
    const t = tasks.create({ cwd, workspaceId, title: "t", prompt: "go", runner: id });
    return { found: seen.at(-1)!, status: db.getTask(t.id)!.status, notes: db.listEvents(t.id).flatMap((e) => (e.ev.t === "status" ? [e.ev.text] : [])) };
  };
  const names = (found: Record<string, string>) => Object.keys(found).sort();
  const FIXED = ["issue-workflow", "task-to-pr"];

  beforeEach(() => {
    home = join(root, "home");
    other = join(root, "other");
    initRepo(other);
    db = new Db(join(root, "db.sqlite"));
    ids = {
      meta: db.upsertWorkspace({ name: "switchboard", path: meta, kind: "meta" }).id,
      repo: db.upsertWorkspace({ name: "repo", path: repo, kind: "repo" }).id,
      other: db.upsertWorkspace({ name: "other", path: other, kind: "repo" }).id,
    };
    seen = [];
    tasks = new TaskManager(db, new Map([["claude", runner("claude")], ["codex", runner("codex")]]), () => undefined, { idleMs: 0, home });
    writeSample("doc-to-slides", "# slides\n");
  });
  afterEach(async () => {
    await tasks.shutdown();
    db.close();
  });

  test("a Task of the workspace gets them in its runner's place, out of git's sight; no other workspace and not the meta checkout; removed ones go at the next start", () => {
    add(ids.repo, "doc-to-slides");
    add(ids.repo, "mine", { files: { "SKILL.md": "# mine\n" } });
    add(ids.meta, "for-meta", { files: { "SKILL.md": "# for-meta\n" } });
    for (const id of ["claude", "codex"] as const) {
      const r = start(repo, id);
      expect(names(r.found)).toEqual(["doc-to-slides", ...FIXED, "mine"].sort());
      expect(r.found["doc-to-slides"]).toContain("# slides");
      expect(r.found["mine"]).toContain("# mine");
      // the meta checkout, placed first by the same start, has its own added one only
      expect(readdirSync(join(meta, SKILL_TARGET_OF[id])).sort()).toEqual(["for-meta", ...FIXED].sort());
    }
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(names(start(other).found)).toEqual(FIXED);
    // a second start reads them as they are, and the copies count as current
    expect(skillCopiesCurrent(optsOf(ids.repo))).toBe(true);

    remove(ids.repo, "doc-to-slides");
    remove(ids.repo, "mine");
    expect(skillCopiesCurrent(optsOf(ids.repo))).toBe(false);
    expect(names(start(repo).found)).toEqual(FIXED);
  });

  const optsOf = (workspaceId: string, devFlow = true) => ({ metaPath: meta, cwd: repo, runner: "claude", devFlow, chosen: (at: string) => (at === repo ? chosenSkills(db, home, meta, workspaceId) : []) });

  test("a workspace that does not use the development flow gets the added ones only", () => {
    add(ids.repo, "doc-to-slides");
    start(repo);
    db.setWorkspaceDevFlow(ids.repo, false);
    expect(names(start(repo).found)).toEqual(["doc-to-slides"]);
    expect(skillCopiesCurrent(optsOf(ids.repo, false))).toBe(true);
  });

  test("the repository's own folder of the same name is left as it is and noted", () => {
    mkdirSync(join(repo, ".claude/skills/doc-to-slides"), { recursive: true });
    writeFileSync(join(repo, ".claude/skills/doc-to-slides/SKILL.md"), "# the repository's\n");
    add(ids.repo, "doc-to-slides");
    const r = start(repo);
    expect(r.found["doc-to-slides"]).toBe("# the repository's\n");
    expect(r.notes).toContain(`スキル doc-to-slides はリポジトリにあるもの（${join(repo, ".claude/skills/doc-to-slides")}）を使います。Switchboard の正本は置いていません`);
    remove(ids.repo, "doc-to-slides");
    expect(start(repo).found["doc-to-slides"]).toBe("# the repository's\n");
  });

  test("a sample that is gone, or that cannot be rendered, does not stop the Task: the reason is noted, and an earlier copy of it goes", () => {
    add(ids.repo, "doc-to-slides");
    expect(names(start(repo).found)).toContain("doc-to-slides");
    rmSync(sampleDir("doc-to-slides"), { recursive: true });
    const gone = start(repo);
    expect(gone.status).not.toBe("error");
    expect(names(gone.found)).toEqual(FIXED);
    expect(gone.notes).toContain("足したスキル doc-to-slides は置けませんでした: 元の SKILL.md がありません（サンプルが無くなった、など）");

    writeSample("doc-to-slides", "# slides\n");
    start(repo);
    // a condition a placed copy is given no value for, and a mark that is not closed
    for (const body of ["<!-- when changes=app -->\nx\n<!-- end when -->\n", "<!-- when runner=claude -->\nx\n"]) {
      writeSample("doc-to-slides", body);
      const broken = start(repo);
      expect(broken.status).not.toBe("error");
      expect(names(broken.found)).toEqual(FIXED);
      expect(broken.notes.filter((n) => n.startsWith(`足したスキル doc-to-slides は置けませんでした: ${join(sampleDir("doc-to-slides"), "SKILL.md")}:1:`))).toHaveLength(1);
    }
  });

  test("a changed sample reaches only the ones kept as the sample is", () => {
    add(ids.repo, "doc-to-slides");
    add(ids.repo, "my-slides", { sample: "doc-to-slides", files: { "SKILL.md": "# changed by me\n" } });
    const before = start(repo).found;
    writeSample("doc-to-slides", "# slides, newer\n");
    const after = start(repo).found;
    expect(after["doc-to-slides"]).toContain("# slides, newer");
    expect(after["my-slides"]).toBe(before["my-slides"]!);
    expect(after["my-slides"]).toContain("# changed by me");
  });

  test("a name the fixed skills have since taken: the fixed one is placed and the clash is noted", () => {
    add(ids.repo, "later", { files: { "SKILL.md": "# added\n" } });
    expect(start(repo).found["later"]).toContain("# added");
    writeSkill("later", "# fixed\n");
    const r = start(repo);
    expect(r.found["later"]).toContain("# fixed");
    expect(r.notes).toContain("足したスキル later は全部のリポジトリに配るスキルと同じ名前なので置いていません。配るほうを使います");
  });
});
