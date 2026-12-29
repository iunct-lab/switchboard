import { z } from "zod";

/** The most one skill holds: the characters of its files' paths and contents together. */
export const SKILL_FILES_MAX = 200_000;
/** A skill's files: the path from the skill's folder → the text. */
export const SkillFiles = z.record(z.string(), z.string());
export type SkillFiles = z.infer<typeof SkillFiles>;
/** A sample skill in Git, offered to be added to a workspace; `description` is SKILL.md's. */
export const SkillSampleInfo = z.object({ name: z.string(), description: z.string(), files: SkillFiles });
export type SkillSampleInfo = z.infer<typeof SkillSampleInfo>;
/**
 * A skill added to a workspace. `sample` = the sample it came from (null = the person's own); `follows` = kept as the sample
 * is (its files are the sample's of now); `missing` = its sample is no longer in Git (a following one then has no files).
 */
export const WorkspaceSkill = z.object({ name: z.string(), sample: z.string().nullable(), follows: z.boolean(), missing: z.boolean(), files: SkillFiles });
export type WorkspaceSkill = z.infer<typeof WorkspaceSkill>;
/** PUT /api/skills/:workspace/:name: `files` null = as the sample is. */
export const WorkspaceSkillInput = z.object({ sample: z.string().nullable(), files: SkillFiles.nullable() }).strict();
export type WorkspaceSkillInput = z.infer<typeof WorkspaceSkillInput>;
