import { DriveInput } from "@switchboard/protocol";
import { JobError } from "../jobs.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The routes under /api/drive. */
export function driveRoutes(sc: Pick<ServerContext, "json" | "bad" | "startDrive">): Routes {
  return {
    /** A Task of the drive process asks the daemon to carry its PR forward (server/pr-drive.ts). 202 with the job it began with. */
    "/api/drive": {
      POST: async (req) => {
        const parsed = DriveInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        try {
          return sc.json(sc.startDrive(parsed.data), 202);
        } catch (e) {
          if (e instanceof JobError) return sc.bad(e.message, e.status);
          throw e;
        }
      },
    },
  };
}
