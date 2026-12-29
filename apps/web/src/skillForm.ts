import type { SkillFiles, SkillSampleInfo, WorkspaceSkill, WorkspaceSkillInput } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { settings } from "./i18n/settings.ts";

/** A skill being written in Settings. `sample` = the sample it came from (null = from nothing). */
export interface SkillDraft {
  sample: string | null;
  name: string;
  files: SkillFiles;
}

const BLANK = "---\nname: \ndescription: \n---\n\n";

/** The draft a new skill starts from: the sample as it is, or an empty SKILL.md. */
export function skillDraft(sample: SkillSampleInfo | null): SkillDraft {
  return sample ? { sample: sample.name, name: sample.name, files: { ...sample.files } } : { sample: null, name: "", files: { "SKILL.md": BLANK } };
}

/** The frontmatter's lines of a SKILL.md as [every line of the text, the index of the closing `---` (-1 = no frontmatter)]. */
function frontmatter(text: string): [string[], number] {
  const lines = text.split("\n");
  return [lines, lines[0] === "---" ? lines.indexOf("---", 1) : -1];
}

/** The draft under another name; the `name:` of SKILL.md's frontmatter follows (the daemon refuses the two apart). */
export function renameSkill(draft: SkillDraft, name: string): SkillDraft {
  const main = draft.files["SKILL.md"];
  if (main === undefined) return { ...draft, name };
  const [lines, end] = frontmatter(main);
  const renamed = lines.map((l, i) => (i < end && l.startsWith("name:") ? `name: ${name}` : l)).join("\n");
  return { ...draft, name, files: { ...draft.files, "SKILL.md": renamed } };
}

const sameFiles = (a: SkillFiles, b: SkillFiles) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([path, text]) => b[path] === text);

/** What a save sends: `files` null (it follows the sample) when neither the name nor a file differs from `sample`. */
export function skillInput(draft: SkillDraft, sample: SkillSampleInfo | undefined): WorkspaceSkillInput {
  if (sample && draft.name === sample.name && sameFiles(draft.files, sample.files)) return { sample: sample.name, files: null };
  return { sample: draft.sample, files: draft.files };
}

/**
 * Why the draft cannot be sent yet, or null. `taken` = the names a new skill may not have (a save replaces the skill of
 * the same name). Anything else the daemon refuses with its own reason.
 */
export function skillBlocker(draft: SkillDraft, taken: readonly string[]): string | null {
  if (!draft.name.trim()) return t(settings.skillNeedsName);
  if (taken.includes(draft.name)) return t(settings.skillTaken);
  const [lines, end] = frontmatter(draft.files["SKILL.md"] ?? "");
  const descriptions = lines.slice(1, Math.max(end, 1)).filter((l) => l.startsWith("description:"));
  if (descriptions.some((l) => /^description:\s*(""|'')?\s*$/.test(l))) return t(settings.skillNeedsDescription);
  return null;
}

/** Where an added skill's text comes from, as the list says it. */
export function skillOrigin(skill: Pick<WorkspaceSkill, "sample" | "follows" | "missing">): string {
  if (skill.sample === null) return t(settings.skillOwn);
  if (skill.follows) return skill.missing ? t(settings.skillSampleGone, { sample: skill.sample }) : t(settings.skillAsSample);
  return t(skill.missing ? settings.skillChangedGone : settings.skillChanged, { sample: skill.sample });
}
