/**
 * The judgement of a duplicate: two or more outputs that give the same fact, or settings that decide the same thing. A runner
 * reads the code of one group (the instructions are `outline/prompts/dup-group.md`, `dup-output.md` and `dup-setting.md`) and
 * answers one JSON object; this file reads that answer and picks the groups worth raising. An answer that cannot be read, or
 * does not have the shape, is a failure to count, never a group to raise. The picking reads the structured fields (the kind of
 * each difference, where its intention is written, how settings combine), not the runner's `verdict` alone.
 */
import { z } from "zod";
import { jsonObjectOf } from "./outline.ts";

const PathLine = z.string().regex(/^\S+:[1-9]\d*$/, "path:line の形でない");
const Evidence = z.array(PathLine).min(1);

/** What one difference between two outputs comes from. Only `logic` can make a group worth raising. */
const Difference = z.object({
  kind: z.enum(["logic", "timing", "filter", "period", "count", "view"]),
  text: z.string().min(1),
  /** Where the difference is said to be meant (a comment, a name, screen text, a design document); null when nothing says so. */
  intended: PathLine.nullable(),
});

export const DupOutputVerdict = z.object({
  verdict: z.enum(["shared", "same-source-different-view", "record-copy", "different-processing", "not-same", "unknown"]),
  sources: z.array(z.object({ id: z.string().min(1), builtBy: z.array(z.string()), reads: z.array(z.string()).default([]), conditions: z.string().default("") })),
  differences: z.array(Difference),
  example: z.string().nullable().default(null),
  evidence: Evidence,
});
export type DupOutputVerdict = z.infer<typeof DupOutputVerdict>;

export const DupSettingVerdict = z.object({
  verdict: z.enum(["layered", "different-targets", "independent-overlap", "unused", "unknown"]),
  /** How the settings come together. Only `separate` (nothing weighs one against the other) makes an overlap worth raising. */
  combine: z.enum(["one-place", "strictest-wins", "different-stage", "same-record", "separate"]),
  /** `usedBy` is empty when nothing reads the setting (the answer says null). */
  uses: z.array(z.object({ key: z.string().min(1), usedBy: z.string().nullable().transform((s) => s ?? ""), effect: z.string().default("") })),
  howCombined: z.string(),
  surprise: z.string().nullable().default(null),
  evidence: Evidence,
});
export type DupSettingVerdict = z.infer<typeof DupSettingVerdict>;

/** One judged group. `members` are the ids of the outputs or the settings (`membersOf` in outline-dups-run.ts). */
export type DupResult = { topic: string; members: string[] } & ({ kind: "output"; verdict: DupOutputVerdict } | { kind: "setting"; verdict: DupSettingVerdict });

const VERDICTS = { output: DupOutputVerdict, setting: DupSettingVerdict };
type Kind = keyof typeof VERDICTS;

/** Reads a runner's answer as the judgement of one group. */
export function parseVerdict<K extends Kind>(kind: K, text: string): { ok: true; verdict: z.infer<(typeof VERDICTS)[K]> } | { ok: false; reason: string } {
  let json: unknown;
  try {
    json = jsonObjectOf(text);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  const parsed = VERDICTS[kind].safeParse(json);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  return { ok: true, verdict: parsed.data as z.infer<(typeof VERDICTS)[K]> };
}

/**
 * The groups worth raising: outputs built by different processing with a difference in the logic that nothing says is
 * meant; settings that act apart on the same thing with nothing weighing them together; and a setting nothing reads.
 */
export function raisedPairs(results: DupResult[]): DupResult[] {
  return results.filter((r) =>
    r.kind === "output"
      ? r.verdict.verdict === "different-processing" && r.verdict.differences.some((d) => d.kind === "logic" && d.intended === null)
      : r.verdict.verdict === "unused" || (r.verdict.verdict === "independent-overlap" && r.verdict.combine === "separate"),
  );
}
