// test-reads: ops.config.json .github/workflows/ ops-kit/template/ ops-kit/public/.github/workflows/
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A copy of the public repository under an organization that does not allow Actions gets no failure mail: every job
 * runs only where a repository variable says `on`, and a copy without the variable runs none. Each set has its own name.
 */
const root = join(import.meta.dir, "../..");
const read = (f: string) => Bun.YAML.parse(readFileSync(join(root, f), "utf8")) as { on: unknown; jobs: Record<string, { if?: string }> };
const conditions = (f: string) => Object.values(read(f).jobs).map((j) => j.if ?? "");
// A folder that does not exist (the template's, once the new repository's template has no workflows) has no files to check
const workflows = (dir: string) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : []).map((f) => `${dir}/${f}`);
// A workflow whose only trigger is workflow_dispatch runs by hand, so it has no Actions condition (host.yml)
const manualOnly = (f: string) => {
  const on = read(f).on;
  const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  return events.length > 0 && events.every((e) => e === "workflow_dispatch");
};
// The public kit's workflow: the sync adds it to the public tree's workflows, and the test below checks its condition on
// the copy under ops-kit/public/. Left out only while it is that copy, so a file of the same name with other jobs is checked.
const KIT_COPY = "ops-kit/public/.github/workflows/close-pull-requests.yml";
const kitCopy = (f: string) => f.endsWith("/close-pull-requests.yml") && readFileSync(join(root, f), "utf8") === readFileSync(join(root, KIT_COPY), "utf8");

const prefix = (JSON.parse(readFileSync(join(root, "ops.config.json"), "utf8")) as { envPrefix: string }).envPrefix;
// The template's form, with its placeholder filled, is the same comparison: docs/development.md tells a fork to copy the
// template's project-autoadd.yml into .github/workflows and replace __PREFIX__
const formatForm = (p: string) => `vars[format('{0}_ACTIONS', '${p}')] == 'on'`;
// The comparison must gate the whole condition: one of the conjuncts of an && chain, with no || and no ! other than !=
const gated = (c: string, accepted: string[]) => {
  const e = c.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  return !/\|\||!(?!=)/.test(e) && e.split(" && ").some((t) => accepted.includes(t));
};

test.each([
  [".github/workflows", [`vars.${prefix}_ACTIONS == 'on'`, formatForm(prefix)]],
  // format(): the template's placeholder is replaced as a whole word, so `__PREFIX___ACTIONS` would stay unfilled
  ["ops-kit/template/.github/workflows", [formatForm("__PREFIX__")]],
])("every job under %s has the Actions variable's == 'on' as a conjunct, so it runs only where Actions is on", (dir, accepted) => {
  const files = workflows(dir).filter((f) => !manualOnly(f) && !kitCopy(f));
  if (dir === ".github/workflows") expect(files.length).toBeGreaterThan(0);
  for (const f of files) for (const c of conditions(f)) expect({ f, c, gated: gated(c, accepted) }).toEqual({ f, c, gated: true });
});

test("a template workflow copied into .github/workflows with its prefix filled counts as gated; || and a negation do not", () => {
  const accepted = [`vars.${prefix}_ACTIONS == 'on'`, formatForm(prefix)];
  expect(gated(`\${{ ${formatForm(prefix)} && vars[format('{0}_PROJECT_URL', '${prefix}')] != '' }}`, accepted)).toBe(true);
  expect(gated(`vars.${prefix}_ACTIONS == 'on' || github.event_name == 'push'`, accepted)).toBe(false);
  expect(gated(`! (vars.${prefix}_ACTIONS == 'on') && vars.${prefix}_ACTIONS == 'on'`, accepted)).toBe(false);
});

test("the release tag workflow runs only where Actions is on, and only with its own variable on", () => {
  expect(conditions(".github/workflows/release-tag.yml")).toEqual([`vars.${prefix}_RELEASE_TAGS == 'on' && vars.${prefix}_ACTIONS == 'on'`]);
});

test("the public kit's workflow runs only with vars.PUBLIC_ACTIONS on, on top of its exclusions", () => {
  for (const c of conditions(KIT_COPY)) expect(c).toMatch(/^\$\{\{ vars\.PUBLIC_ACTIONS == 'on'\s+&& /);
});

test("the weekly credential scan outside the machine is there: it reads with the workflow's own token, so it does not need the daemon machine's gh login", () => {
  const f = ".github/workflows/secret-scan.yml";
  const w = Bun.YAML.parse(readFileSync(join(root, f), "utf8")) as { on: { schedule: { cron: string }[] }; permissions: Record<string, string>; jobs: { scan: { steps: { run?: string; env?: Record<string, string> }[] } } };
  expect(w.on.schedule).toHaveLength(1);
  // read-only, on what the scan reads
  expect(w.permissions).toEqual({ contents: "read", issues: "read", "pull-requests": "read" });
  const scan = w.jobs.scan.steps.find((s) => s.run?.includes("scan_issues.sh"))!;
  expect(scan.run).toBe('bash scripts/setup/scan_issues.sh "$GITHUB_REPOSITORY"');
  expect(scan.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  expect(readFileSync(join(root, "scripts/setup/scan_issues.sh"), "utf8")).toContain("scan-issues");
});
