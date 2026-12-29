import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_FILES_MAX, type SkillFiles } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { checkSkill } from "./workspace-skills.ts";

const NO_HOST = { names: [], accountIds: [] };
const md = (name = "my-skill", body = "本文", description = "説明の 1 行") => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
const check = (files: SkillFiles, name = "my-skill") => checkSkill(name, files, new Set(["task-to-pr"]), NO_HOST);

describe("checkSkill", () => {
  test("a skill with extra files, quoted frontmatter and a condition block is usable", () => {
    const body = "<!-- when runner=codex -->\ncodex\n<!-- end when -->";
    expect(check({ "SKILL.md": md('"my-skill"', body), "template.html": "<p>x</p>", "docs/a.md": "a" })).toBeNull();
  });

  test.each(["My-Skill", "my_skill", "", "a".repeat(65), "..", "a/b"])("refuses the name %p", (name) => {
    expect(check({ "SKILL.md": md(name) }, name)).toContain("名前は小文字・数字・ハイフンで 64 字まで");
  });

  test("refuses the name of a skill every repository gets", () => {
    expect(check({ "SKILL.md": md("task-to-pr") }, "task-to-pr")).toContain("同じ名前");
  });

  test("refuses a missing SKILL.md", () => {
    expect(check({ "a.md": "a" })).toContain("SKILL.md がありません");
  });

  test("refuses a frontmatter whose name is another or whose description is not one line", () => {
    expect(check({ "SKILL.md": md("other") })).toContain("name を my-skill に");
    for (const description of ["", '""', ">", "|"]) expect(check({ "SKILL.md": md("my-skill", "x", description) }), description).toContain("description を 1 行で");
    expect(check({ "SKILL.md": "---\nname: my-skill\n---\n" })).toContain("description");
    expect(check({ "SKILL.md": "本文だけ" })).toContain("name を my-skill に");
  });

  test("refuses a broken condition mark in any .md, and a condition the copies are not rendered with", () => {
    for (const path of ["SKILL.md", "docs/a.md"]) {
      expect(check({ "SKILL.md": md(), [path]: md("my-skill", "<!-- when runner=codex -->\nx") })).toContain("閉じの無い印");
      expect(check({ "SKILL.md": md(), [path]: md("my-skill", "<!-- when changes=pr -->\nx\n<!-- end when -->") })).toContain("changes は足すスキルでは使えません");
    }
  });

  test.each(["../a", "/a", "a//b", "a/./b", "a/..", ".switchboard-skill", "sub/.switchboard-skill", "a\\b", "a\0b", "x".repeat(256), "\ud800", "docs/\ud801"])("refuses the path %p", (path) => {
    expect(check({ "SKILL.md": md(), [path]: "x" })).toContain("パスが使えません");
  });

  test("refuses a file that is also a folder", () => {
    expect(check({ "SKILL.md": md(), a: "x", "a/b": "y" })).toContain("ファイルとフォルダが同じ名前");
  });

  test("refuses a value that can authenticate, in any file", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    for (const path of ["SKILL.md", "scripts/run.sh"]) expect(check({ "SKILL.md": md(), [path]: md("my-skill", `token ${token}`) })).toContain("認証に使える値");
  });

  test("refuses files over the total, counted over all of them", () => {
    const main = md();
    const room = SKILL_FILES_MAX - main.length - "SKILL.md".length - "a".length;
    // in short words: the secret check takes long on one unbroken run of this length
    const text = (n: number) => "x ".repeat(n).slice(0, n);
    expect(check({ "SKILL.md": main, a: text(room) })).toBeNull();
    expect(check({ "SKILL.md": main, a: text(room + 1) })).toContain("200,000 字を超えています");
  });
});

test("the skills of a meta workspace row left at a release folder move to the row at releases/current", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-test-skill-fold-"));
  const db = new Db(join(dir, "switchboard.db"));
  try {
    const old = db.upsertWorkspace({ name: "old", path: join(dir, "releases", "a".repeat(40)), kind: "meta" });
    const current = db.upsertWorkspace({ name: "current", path: join(dir, "releases", "current"), kind: "repo" });
    for (const [workspaceId, name, sample] of [[old.id, "only-old", null], [old.id, "both", "from-old"], [current.id, "both", "from-current"]] as const) db.putWorkspaceSkill({ workspaceId, name, sample, files: null, at: 1 });
    const meta = db.seedMetaWorkspace(current.path, "meta");
    expect(db.listWorkspaceSkills().map((r) => [r.workspaceId, r.name, r.sample])).toEqual([[meta.id, "both", "from-current"], [meta.id, "only-old", null]]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
