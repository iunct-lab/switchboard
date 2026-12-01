import { z } from "zod";

/**
 * A Task of the drive process (`p4-drive`) asks the daemon to carry the PR forward (`POST /api/drive`). `from: "start"`
 * (the default) begins at the local CI; `"gate"` begins at the merge verdict, for the answer to a merge consent.
 */
export const DriveInput = z.object({
  taskId: z.string().min(1),
  pr: z.number().int().positive(),
  /** The Task's checkout (an absolute path of the Task's repository), as for a job. */
  cwd: z.string().min(1),
  from: z.enum(["start", "gate"]).optional(),
});
export type DriveInput = z.infer<typeof DriveInput>;

/** The job the drive began with, and the step it is (the kind of that job). */
export const DriveStarted = z.object({ jobId: z.number().int(), step: z.enum(["local-ci", "gate"]) });
export type DriveStarted = z.infer<typeof DriveStarted>;
