// test-reads: CLAUDE.md docs/merge-gate.md private/CLAUDE.md private/owner-environment/CLAUDE.md .claude/skills/ .github/ISSUE_TEMPLATE/
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The kit's half of this check is in ops-kit/src/skills.test.ts; it stays there because the kit goes to other repositories
 * and cannot read this one's CLAUDE.md. The pattern is the same one. Only the skills and Issue templates Git holds: the
 * kit's copies under .claude/skills are outside Git. A tree without Git (a ZIP) cannot tell them apart, so the check skips there.
 */
const root = join(import.meta.dir, "..");
const BACKLOG_BY_GH = /gh issue (create|edit|comment|close|reopen|view|list|delete|transfer)|gh api [^\n]*\/issues|addSubIssue|removeSubIssue|updateProjectV2|gh project (item-|field-)|scripts\/setup\/(triage_issue|set_project_field|lint_backlog)/;
/**
 * new-repo checks the entry of a repository that has no workspace yet, so it is not the backlog of a synced repository.
 * adopt-repo reads, without writing, the Issues and the Project of a repository before it is adopted: the app may not import
 * it yet (no Project it can read), and the original Project is the one being diagnosed, not Switchboard's.
 */
const ALLOWED = [
  { file: ".claude/skills/new-repo/SKILL.md", has: "scripts/setup/lint_backlog.sh" },
  { file: ".claude/skills/adopt-repo/SKILL.md", has: "gh project field-list <n> --owner <owner> --format json" },
  { file: ".claude/skills/adopt-repo/SKILL.md", has: "gh issue list -R <repo> --state open --limit 1000 --json labels" },
];
const read = (file: string) => readFileSync(join(root, file), "utf8");
const privateRules = "private/CLAUDE.md"; // the public copy has no private/
const ownerRecord = "private/owner-environment/CLAUDE.md"; // read only when its list in privateRules says so
const ls = spawnSync("git", ["ls-files", ".claude/skills", ".github/ISSUE_TEMPLATE"], { cwd: root, encoding: "utf8" });

test.skipIf(ls.status !== 0)("docs: this repository's instructions and Issue templates use ops-kit backlog for the backlog", () => {
  const listed = ls.stdout.split("\n");
  const skills = listed.filter((file) => file.endsWith("/SKILL.md") || (file.startsWith(".claude/skills/repo-rules/") && file.endsWith(".md")));
  expect(skills).toContain(".claude/skills/repo-rules/backlog.md");
  expect(skills).toContain(".claude/skills/flow-loop/SKILL.md");
  const templates = listed.filter((file) => file.startsWith(".github/ISSUE_TEMPLATE/") && file.endsWith(".yml"));
  // The public copy replaces the templates with the kit's own set (config.yml, request.yml), so task.yml is required only
  // where the private rules file is (the same tell as privateRules above); every template that exists is checked either way.
  expect(templates.length).toBeGreaterThan(0);
  if (existsSync(join(root, privateRules))) expect(templates).toContain(".github/ISSUE_TEMPLATE/task.yml");
  const files = ["CLAUDE.md", "docs/merge-gate.md", ...[privateRules, ownerRecord].filter((file) => existsSync(join(root, file))), ...skills, ...templates];
  const hits = files.flatMap((file) =>
    read(file)
      .split("\n")
      .flatMap((line, i) => (BACKLOG_BY_GH.test(line) && !ALLOWED.some((allowed) => allowed.file === file && line.includes(allowed.has)) ? [`${file}:${i + 1}: ${line.trim().slice(0, 100)}`] : [])),
  );
  expect(hits).toEqual([]);
});

test("docs: the parallel guard needs no --repo in the repository's rules", () => {
  const guard = read(".claude/skills/repo-rules/backlog.md")
    .split("\n")
    .filter((line) => line.startsWith("- 並列ガード:"));
  expect(guard).toHaveLength(1);
  expect(guard[0]).not.toContain("--repo <owner/name>");
  expect(guard[0]).toContain("`--repo` を付けなくてよい");
});

test.skipIf(!existsSync(join(root, ownerRecord)))("docs: the owner record adds Issues to the Project by the current route", () => {
  const text = read(ownerRecord);
  expect(text).not.toContain("project-autoadd");
  expect(text).toContain("ops-kit backlog create");
});
