import { z } from "zod";

/** The `settings` key the holds are kept under: a list of `BundleHold`, one per workspace (an empty list when none stands). */
export const BUNDLE_HOLDS_KEY = "bundle.holds";

/**
 * The hold a bundle of work puts on the running daemon, one per workspace and kept side by side (`settings` key
 * `bundle.holds`; `workspaceId` is the workspace the bundle's Task runs in): the recurring schedules it
 * stopped (`schedules`, by id, to be turned back on by name and nothing else) and the version that ran when it began
 * (`base`, null when none was managed). While `promotion` is true no promotion is asked for from anywhere; a hold
 * for another workspace than Switchboard's own stops only that workspace's schedules and leaves promotion alone (false).
 */
export const BundleHold = z.object({
  taskId: z.string(),
  workspaceId: z.string(),
  since: z.number(),
  schedules: z.array(z.string()),
  base: z.string().nullable(),
  promotion: z.boolean(),
});
export type BundleHold = z.infer<typeof BundleHold>;

/** What starts a bundle: the workspace whose backlog the numbers are matched in, and the PBIs to put in together, at least two, each once. */
export const BundleInput = z.object({
  workspaceId: z.string().min(1),
  pbis: z.array(z.number().int().positive()).min(2).refine((a) => new Set(a).size === a.length, "pbis に同じ番号が 2 回ある"),
});
export type BundleInput = z.infer<typeof BundleInput>;
