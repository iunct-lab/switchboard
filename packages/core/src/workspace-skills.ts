// The skills a person adds to a workspace (docs/design/skill-sync.md): a sample in Git, a changed one, or one of their own.
// The database is the source (`workspace_skills`). One that is as the sample is holds no copy, so it follows the sample;
// the others are written to files under the daemon's home, a copy the Task's placing reads and that is rewritten from
// the database at any time.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { SKILL_FILES_MAX, type SkillFiles, type SkillSampleInfo, type WorkspaceSkill } from "@switchboard/protocol";
import { checkConditions, combinations, type ConditionKey } from "../../../ops-kit/src/conditions.ts";
import { findSecrets, hostAws, type HostAws } from "../../../ops-kit/src/secrets.ts";
import type { WorkspaceSkillRow } from "./db/workspaces.ts";
import { SKILL_MARKER, SKILL_SOURCE } from "./skillsync.ts";

/** Under the meta checkout: the sample skills. */
export const SKILL_SAMPLE_SOURCE = "ops-kit/skill-samples";
/** Under the daemon's home: `<workspace>/<name>/` per added skill that holds its own files. */
export const WORKSPACE_SKILLS_DIR = "workspace-skills";

export const SKILL_NAME = /^[a-z0-9-]{1,64}$/;
/** The conditions a placed copy is rendered with (skillsync.ts): a block on any other one would fail the rendering at a Task's start. */
const PLACED_CONDITIONS: ReadonlySet<ConditionKey> = new Set(["runner", "review", "recheck", "reviewer", "task", "backlog", "mergeGate", "extra"]);

/** The skills of a folder that hold a SKILL.md, sorted by name; none where the folder is not there. */
const skillNames = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => existsSync(join(dir, n, "SKILL.md"))).sort() : []);

/** The names of the skills every repository gets: an added one may not take one. */
export const fixedSkillNames = (metaPath: string): ReadonlySet<string> => new Set(skillNames(join(metaPath, SKILL_SOURCE)));

/** The values of the frontmatter's lines that start with `key:`, without quotes. */
function frontmatterValues(text: string, key: string): string[] {
  const lines = text.split("\n");
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  return lines.slice(1, Math.max(end, 1)).filter((l) => l.startsWith(`${key}:`)).map((l) => l.slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, "$2"));
}

function filesIn(dir: string): SkillFiles {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .filter((rel) => rel !== SKILL_MARKER)
    .sort();
  return Object.fromEntries(paths.map((rel) => [rel, readFileSync(join(dir, rel), "utf8")]));
}

/** The samples of the meta checkout with their files. */
export function skillSamples(metaPath: string): SkillSampleInfo[] {
  const dir = join(metaPath, SKILL_SAMPLE_SOURCE);
  return skillNames(dir).map((name) => {
    const files = filesIn(join(dir, name));
    return { name, description: frontmatterValues(files["SKILL.md"]!, "description")[0] ?? "", files };
  });
}

/** Whether a path leaves the skill's folder or cannot be written as a file there. */
function badPath(path: string): boolean {
  // half of a surrogate pair is written to the disk as U+FFFD, so two such paths are one file there
  return /\p{Cs}/u.test(path) || Buffer.byteLength(path) > 1000 || /[\x00-\x1f\\]/.test(path)
    || path.split("/").some((p) => p === "" || p === "." || p === ".." || p === SKILL_MARKER || Buffer.byteLength(p) > 255);
}

/** Why the skill cannot be saved (one sentence), or null. */
export function checkSkill(name: string, files: SkillFiles, fixedNames: ReadonlySet<string>, host: HostAws = hostAws()): string | null {
  if (!SKILL_NAME.test(name)) return "名前は小文字・数字・ハイフンで 64 字までにしてください";
  if (fixedNames.has(name)) return `${name} は全部のリポジトリに配るスキルと同じ名前なので使えません`;
  const entries = Object.entries(files);
  if (entries.reduce((n, [path, text]) => n + path.length + text.length, 0) > SKILL_FILES_MAX) return `ファイルの合計が ${SKILL_FILES_MAX.toLocaleString("en-US")} 字を超えています`;
  const main = files["SKILL.md"];
  if (main === undefined) return "SKILL.md がありません";
  for (const [path, text] of entries) {
    if (badPath(path)) return `ファイルのパスが使えません: ${JSON.stringify(path.slice(0, 100))}`;
    const parts = path.split("/");
    if (parts.some((_, i) => i > 0 && Object.hasOwn(files, parts.slice(0, i).join("/")))) return `ファイルとフォルダが同じ名前です: ${path}`;
    if (findSecrets(`${path}\n${text}`, host).length) return `認証に使える値を含むスキルは保存できません（${path}）`;
    if (!path.endsWith(".md")) continue;
    const broken = checkConditions(text, path, path === "SKILL.md" ? ["name", "description"] : [])[0];
    if (broken) return `条件の印か frontmatter が壊れています: ${broken}`;
    const unplaced = combinations(text, path).flatMap((c) => Object.keys(c) as ConditionKey[]).find((k) => !PLACED_CONDITIONS.has(k));
    if (unplaced) return `条件の印の ${unplaced} は足すスキルでは使えません（${path}）`;
  }
  const names = frontmatterValues(main, "name");
  if (names.length === 0 || names.some((n) => n !== name)) return `SKILL.md の frontmatter の name を ${name} にしてください`;
  const descriptions = frontmatterValues(main, "description");
  if (descriptions.length === 0 || descriptions.some((d) => d === "" || /^[>|]/.test(d))) return "SKILL.md の frontmatter に description を 1 行で書いてください";
  return null;
}

/** An added skill as the screen reads it. */
export function workspaceSkillView(row: WorkspaceSkillRow, samples: SkillSampleInfo[]): WorkspaceSkill {
  const sample = row.sample === null ? undefined : samples.find((s) => s.name === row.sample);
  return { name: row.name, sample: row.sample, follows: row.files === null, missing: row.sample !== null && !sample, files: row.files ?? sample?.files ?? {} };
}

/**
 * Writes the files of every added skill that holds its own, and nothing else is left under the folder: what a removed skill
 * or workspace had goes. Called at the daemon's start and after every save and removal.
 */
export function writeSkillFiles(home: string, db: { listWorkspaceSkills(): WorkspaceSkillRow[] }): void {
  const dir = join(home, WORKSPACE_SKILLS_DIR);
  rmSync(dir, { recursive: true, force: true });
  for (const row of db.listWorkspaceSkills()) {
    for (const [path, text] of Object.entries(row.files ?? {})) {
      const file = join(dir, row.workspaceId, row.name, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
}

/**
 * The skills added to a workspace as name → the folder its files are in: the sample's for one kept as the sample is, else
 * the written one. The folder may not be there (a sample gone from Git): the reader looks for its SKILL.md.
 */
export function chosenSkills(db: { listWorkspaceSkills(workspaceId: string): WorkspaceSkillRow[] }, home: string, metaPath: string, workspaceId: string): Array<{ name: string; dir: string }> {
  return db.listWorkspaceSkills(workspaceId).map((row) => ({
    name: row.name,
    dir: row.files === null ? join(metaPath, SKILL_SAMPLE_SOURCE, row.sample!) : join(home, WORKSPACE_SKILLS_DIR, workspaceId, row.name),
  }));
}
