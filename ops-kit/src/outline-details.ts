/**
 * What a repository's own command (`outline.details` of `ops.config.json`) may print for `ops-kit outline build`: the wording of
 * its screens with the code that makes what each one shows, the work that runs on a timer, and the settings. The page shows them
 * inside the outputs. They are details only: every file of the version is placed without them (outline-place.ts), so a form the
 * command does not know is missing from the details and not from the page.
 */
import { z } from "zod";

const Line = z.number().int().positive();
const At = { file: z.string().min(1), line: Line };

/**
 * One wording of a screen. `by`: the code that makes what it shows. `own`: a count or a filter written in the screen file itself.
 * `when`: the condition it is shown under, as the code writes it.
 */
const Head = z.object({ line: Line, text: z.string().min(1), by: z.array(z.object({ name: z.string().min(1), ...At })).default([]), own: z.array(z.string()).default([]), when: z.string().optional() });

/** A part of a screen: `name` is in its file from `line` to `end`, and at `line` of a `uses` entry it places the part `name` of `file`. */
const Part = z.object({ name: z.string().min(1), line: Line, end: Line, uses: z.array(z.object({ file: z.string().min(1), name: z.string().min(1), line: Line })).default([]) });

/** One file of a screen. `parts` and `actions` (the words of its buttons) are what the figures of the outputs are drawn from. */
const Screen = z.object({ file: z.string().min(1), doc: z.string().default(""), heads: z.array(Head), parts: z.array(Part).default([]), actions: z.array(z.object({ line: Line, text: z.string().min(1) })).default([]) });

export const OutlineDetails = z.object({
  title: z.string().min(1).optional(),
  screens: z.array(Screen).default([]),
  timers: z.array(z.object({ ...At, name: z.string().min(1) })).default([]),
  settings: z.array(z.object({ key: z.string().min(1), ...At, doc: z.string().default("") })).default([]),
});
export type OutlineDetails = z.infer<typeof OutlineDetails>;
