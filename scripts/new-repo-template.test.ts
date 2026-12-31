// test-reads: .claude/skills/ ops-kit/template/ ops-kit/template-actions/ ops-kit/template-local/ scripts/setup/
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { bootstrap } from "../ops-kit/src/bootstrap.ts";
import { parseConfig, resolveProject } from "../ops-kit/src/config.ts";
import { fakeGh, type FakeCall } from "../ops-kit/src/gh.ts";
import { lint } from "../ops-kit/src/lint.ts";
import { findSecrets } from "../ops-kit/src/secrets.ts";
import { localChangeRules } from "../packages/core/src/backlog-prompt.ts";
import { setupScripts } from "../packages/core/src/skillsync.ts";
import { checkoutSteps } from "./local-ci.ts";

/**
 * ops-kit/template/ filled with made-up values is a repository the shared tools work in. The test copies the
 * template to a temp directory, replaces `__NAME__` with `values`, drops `.tmpl`, and runs the kit's checks on it.
 */
const root = join(import.meta.dir, "..");
const template = join(root, "ops-kit/template");
const templateActions = join(root, "ops-kit/template-actions");
const templateLocal = join(root, "ops-kit/template-local");
const values: Record<string, string> = {
  __OWNER__: "example",
  __REPO__: "sample-app",
  __PREFIX__: "SAMPLE",
  __TEST_ALL__: "bun test",
  __TEST_TYPECHECK__: "bun run typecheck",
  __TEST_ONE__: "bun test <file> -t \"<name>\"",
  __KIT_HOME_VAR__: "SAMPLE_KIT_HOME",
  __COMPAT__: "利用者は 1 人で、外部クライアントは無い",
  __LIVE_CHECK__: "ローカルで起動して画面を見る",
  __DEPLOY_OK__: "利用者の OK を取ってから",
  __KIT_REPO__: "example/kit-home",
  __TASK_CHECK__: "環境変数 SAMPLE_TASK が 1",
  __QUOTA_CHECK__: "利用上限は管理アプリの画面で見る",
};

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function filesOf(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === ".git") return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesOf(p) : [p];
  });
}

function fillTemplate(dir: string, vals: Record<string, string>, ...from: string[]): void {
  for (const f of from.length ? from : [template]) cpSync(f, dir, { recursive: true });
  for (const f of filesOf(dir)) {
    const text = readFileSync(f, "utf8").replace(/__[A-Z_]+__/g, (m) => vals[m] ?? m);
    writeFileSync(f, text);
    if (f.endsWith(".tmpl")) renameSync(f, f.slice(0, -".tmpl".length));
  }
  const git = Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  if (git.exitCode !== 0) throw new Error(`git init: ${git.stderr.toString()}`);
}

function filled(): string {
  const dir = mkdtempSync(join(tmpdir(), "switchboard.new-repo-template."));
  made.push(dir);
  fillTemplate(dir, values);
  return dir;
}

/** The template of a repository that chose Actions: the workflows copied over it before the placeholders are filled. */
function filledWithActions(): string {
  const dir = mkdtempSync(join(tmpdir(), "switchboard.new-repo-template-actions."));
  made.push(dir);
  fillTemplate(dir, values, template, templateActions);
  return dir;
}

const placeholdersLeft = (dir: string) => filesOf(dir).flatMap((f) => (readFileSync(f, "utf8").match(/__[A-Z_]+__/g) ?? []).map((m) => `${relative(dir, f)}: ${m}`));
const authValues = (dir: string) => filesOf(dir).flatMap((f) => findSecrets(readFileSync(f, "utf8")).map((h) => `${relative(dir, f)}:${h.line} ${h.kind}`));

describe("new-repo template", () => {
  test("new-repo template: every placeholder is filled", () => {
    expect(placeholdersLeft(filled())).toEqual([]);
  });

  test("new-repo template: no workflow is placed by default; labels.yml is", () => {
    const dir = filled();
    expect(existsSync(join(dir, ".github/workflows"))).toBe(false);
    expect(existsSync(join(dir, ".github/labels.yml"))).toBe(true);
  });

  test("new-repo template: with the Actions workflows, every placeholder is filled and no file carries a value usable for auth", () => {
    const dir = filledWithActions();
    expect(readdirSync(join(dir, ".github/workflows")).sort()).toEqual(["ci.yml", "labels.yml", "project-autoadd.yml"]);
    expect(placeholdersLeft(dir)).toEqual([]);
    expect(authValues(dir)).toEqual([]);
  });

  test("new-repo template: lint passes on the filled config", async () => {
    const dir = filled();
    const cfg = parseConfig(JSON.parse(readFileSync(join(dir, "ops.config.json"), "utf8")));
    expect(cfg.projectUrl).toBeUndefined(); // the Project URL is the repository variable, not a tracked value
    const page = () => ({ repositoryOwner: { projectV2: { id: "P1" } }, repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } });
    const prev = process.env.GH_REPO;
    process.env.GH_REPO = "example/sample-app";
    try {
      const gh = fakeGh([() => "https://github.com/orgs/example/projects/7\n", page]);
      const r = await lint(gh, await resolveProject(cfg, gh, {}), { sleep: async () => undefined });
      expect(gh.calls[0]).toEqual({ kind: "run", args: ["variable", "get", "SAMPLE_PROJECT_URL"] });
      expect(r.violations).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = prev;
    }
  });

  test("new-repo template: no file carries a value usable for auth", () => {
    expect(authValues(filled())).toEqual([]);
  });

  test("new-repo template: without ci.steps, local-ci still reads at least one step from ci.yml (another repository has no scripts/ci.ts)", async () => {
    const dir = filledWithActions();
    const cfgPath = join(dir, "ops.config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { ci?: unknown };
    delete cfg.ci;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const steps = await checkoutSteps(dir, {});
    expect(steps.length).toBeGreaterThanOrEqual(1);
    expect(steps.map((s) => s.run)).toContain("bun test");
  });

  test("new-repo template: the CI steps are in ops.config.json with the filled test command (local CI runs them; Actions is not on by default)", async () => {
    const dir = filled();
    const cfg = JSON.parse(readFileSync(join(dir, "ops.config.json"), "utf8")) as { ci?: { steps?: { name: string; run: string }[] } };
    const runs = (cfg.ci?.steps ?? []).map((s) => s.run);
    expect(runs).toEqual(["bun install --frozen-lockfile", values.__TEST_ALL__!]);
    expect((await checkoutSteps(dir, {})).map((s) => s.run)).toEqual(runs);
  });

  test("new-repo template: the entries call the kit", () => {
    const dir = filled();
    const r = setupScripts({ metaPath: root, cwd: dir });
    expect(r.config).toBe(true);
    expect(r.copies).toEqual([]);
    expect(r.kit.length).toBe(4);
  });

  test("new-repo template: CLAUDE.md and AGENTS.md lose the .tmpl name", () => {
    const dir = filled();
    const names = readdirSync(dir);
    expect(names).toContain("CLAUDE.md");
    expect(names).toContain("AGENTS.md");
    expect(names.filter((n) => n.endsWith(".tmpl"))).toEqual([]);
  });

  /** The command lines of the bash blocks under `## <n>.` of the new-repo skill, in order (continuations joined). */
  function skillCommands(n: number): string[] {
    const skill = readFileSync(join(root, ".claude/skills/new-repo/SKILL.md"), "utf8");
    const section = skill.split(/^## /m).find((s) => s.startsWith(`${n}. `)) ?? "";
    const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
    return blocks.flatMap((b) => b.replace(/\\\n\s*/g, " ").split("\n")).map((l) => l.replace(/\s+#.*$/, "").trim()).filter(Boolean);
  }

  test("new-repo skill: step 2 links the Project bootstrap created to the repository before the variable", async () => {
    const lines = skillCommands(2);
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    expect(at(/ops-kit\/src\/cli\.ts" bootstrap/)).toBeGreaterThanOrEqual(0);
    expect(at(/^gh project link /)).toBeGreaterThan(at(/ops-kit\/src\/cli\.ts" bootstrap/));
    expect(at(/^gh variable set /)).toBeGreaterThan(at(/^gh project link /));
    expect(lines[at(/^gh project link /) + 1]).toMatch(/^gh repo view <owner>\/<name> --json projectsV2 /);

    // Play the steps on one fake gh: bootstrap (the kit's code) makes the Project, then the skill's gh lines run as written
    const fill = (l: string) => l.replaceAll("<owner>/<name>", "example/sample-app").replaceAll("<owner>", "example").replaceAll("<n>", "7").replaceAll("<PREFIX>", "SAMPLE").replaceAll("<URL>", "https://github.com/orgs/example/projects/7");
    const project = { id: "P7", number: 7, title: "sample-app", url: "https://github.com/orgs/example/projects/7", fields: { nodes: [{ id: "F1", name: "Status", dataType: "SINGLE_SELECT", options: [] }] } };
    const answer = (c: FakeCall) => {
      if (c.kind !== "graphql") return "";
      if (c.query.includes("repositoryOwner")) return { repositoryOwner: { id: "O1", projectsV2: { nodes: [] } } };
      if (c.query.includes("createProjectV2(")) return { createProjectV2: { projectV2: project } };
      return {};
    };
    const gh = fakeGh(Array.from({ length: 50 }, () => answer));
    const cfg = parseConfig({ ...JSON.parse(readFileSync(join(filled(), "ops.config.json"), "utf8")), projectUrl: "https://github.com/orgs/example/projects/0" });
    const log: string[] = [];
    for (const l of lines) {
      if (l.includes('cli.ts" bootstrap')) await bootstrap(gh, cfg, { title: "sample-app" }, (s) => log.push(s), {});
      else if (l.startsWith("gh ")) {
        const args = fill(l).split(" ").slice(1);
        await gh.run(args.includes("-q") ? args.slice(0, args.indexOf("-q")) : args); // the jq filter has spaces; not needed here
      }
    }
    expect(log.join("\n")).toContain("Project の URL: https://github.com/orgs/example/projects/7");
    const order = gh.calls.flatMap((c) => (c.kind === "graphql" && c.query.includes("createProjectV2(") ? ["create"] : c.kind === "run" ? [c.args.slice(0, 2).join(" ")] : []));
    // the Actions variable is not set here: it is set only when the repository chooses Actions (the prose after the block)
    expect(order).toEqual(["repo create", "repo view", "create", "project link", "repo view", "variable set", "variable get"]);
    expect(gh.calls.find((c) => c.kind === "run" && c.args[1] === "link")).toEqual({ kind: "run", args: ["project", "link", "7", "--owner", "example", "-R", "example/sample-app"] });
  });

  test("new-repo skill: step 4 sends the daemon's key and no skill says the API needs no token", () => {
    const lines = skillCommands(4);
    expect(lines).toContain('K=$(cat "$BACKLOG_TOKEN_FILE")');
    const curls = lines.filter((l) => /\bcurl\b/.test(l));
    expect(curls.length).toBeGreaterThanOrEqual(2);
    for (const l of curls) expect(l).toContain('-H "authorization: Bearer $K"');
    const said = Bun.spawnSync(["git", "grep", "-l", "トークンが要らない", "--", ".claude/skills"], { cwd: root });
    expect(said.stdout.toString()).toBe("");
  });
});

/** the template for a repository that does not use GitHub, checked against the Task prompt's `localChangeRules`. */
describe("new-repo template-local", () => {
  function filledLocal(): string {
    const dir = mkdtempSync(join(tmpdir(), "switchboard.new-repo-template-local."));
    made.push(dir);
    fillTemplate(dir, values, templateLocal);
    return dir;
  }
  const scriptsOf = (text: string) => [...new Set([...text.matchAll(/scripts\/([a-z-]+)\.ts/g)].map((m) => m[1]!))].sort();

  test("new-repo template-local: placeholders are filled, nothing usable for auth, no .tmpl left", () => {
    const dir = filledLocal();
    const left = filesOf(dir).flatMap((f) => (readFileSync(f, "utf8").match(/__[A-Z_]+__/g) ?? []).map((m) => `${relative(dir, f)}: ${m}`));
    expect(left).toEqual([]);
    const hits = filesOf(dir).flatMap((f) => findSecrets(readFileSync(f, "utf8")).map((h) => `${relative(dir, f)}:${h.line} ${h.kind}`));
    expect(hits).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmpl"))).toEqual([]);
  });

  test("new-repo template-local: no .github/ and no scripts/setup/; README has the two headings; the change body starts with Backlog-Task", () => {
    const dir = filledLocal();
    const names = readdirSync(dir);
    expect(names).not.toContain(".github");
    expect(names).not.toContain("scripts");
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    expect(readme).toContain("## Design rules");
    expect(readme).toContain("## License");
    const body = readFileSync(join(dir, "docs/change-template.md"), "utf8");
    expect(body.split("\n")[0]).toBe("Backlog-Task: <Task>");
    expect(body).not.toMatch(/Closes #/);
  });

  test("new-repo template-local: CLAUDE.md names the same scripts as localChangeRules and does not contradict it", () => {
    const claude = readFileSync(join(filledLocal(), "CLAUDE.md"), "utf8");
    expect(scriptsOf(claude)).toEqual(scriptsOf(localChangeRules("")));
    expect(scriptsOf(claude)).toEqual(["local-merge", "merge-gate"]);
    // local CI is the app's job in both (the gate counts only the job's record)
    for (const text of [claude, localChangeRules("")]) expect(text).toContain("`ops-kit job request local-ci <変更> --change`");
    expect(claude).not.toContain("request_issue.sh");
    expect(claude).not.toContain("scripts/setup/");
    expect(claude).toContain("ops-kit backlog create");
    expect(claude).toContain("`ops-kit pull-main` は使わない");
    expect(claude).toContain("「ローカルの変更では」の手順は、このファイルより優先する");
    // kept from template/: where the deploy approval goes, and how the test section reads while there are no tests
    expect(claude).toContain(`- 動いている実物への反映: ${values.__DEPLOY_OK__}`);
    expect(claude).toContain("テストが無い間は");
  });
});
