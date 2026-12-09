import type { KernelReportView } from "@switchboard/protocol";
import { choiceScores, kernelStrata, tasksHaveProvenance } from "../kernel-report.ts";
import { listProcesses } from "../process-defs.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The windows the kernel report offers; any other `?days=` reads as the default. */
const WINDOWS = [7, 30, 90] as const;

/** The kernel report's tables for a window of the Tasks, optionally of one workspace, each process title read from the meta checkout. */
function readKernelReport(sc: Pick<ServerContext, "db" | "metaWorkspace">, days: KernelReportView["days"], workspaceId: string | null, now: number): KernelReportView {
  const id = workspaceId ?? undefined;
  const { since, tasks, strata } = kernelStrata(sc.db.sqlite, { days, now, workspaceId: id });
  const meta = sc.metaWorkspace();
  const titles = new Map(meta ? listProcesses(meta.path).map((d) => [d.id, d.title] as const) : []);
  const hasProvenance = tasksHaveProvenance(sc.db.sqlite);
  return {
    days,
    workspaceId,
    now,
    since,
    tasks,
    strata: strata.map((s) => (titles.has(s.process) ? { ...s, title: titles.get(s.process) } : s)),
    choices: hasProvenance ? choiceScores(sc.db.sqlite, since, id) : [],
  };
}

/** The routes under /api/kernel-report. */
export function kernelReportRoutes(sc: Pick<ServerContext, "json" | "bad" | "db" | "metaWorkspace" | "kernelReport">): Routes {
  return {
    /**
     * The kernel report of the last ?days= days (7, 30 or 90; default 30) of all workspaces, or of ?workspace=<id> (an unregistered id is a 400).
     * Counted from the stored Tasks (no GitHub call), held for an hour per window and workspace.
     */
    "/api/kernel-report": {
      GET: async (req) => {
        const q = new URL(req.url).searchParams;
        const n = Number(q.get("days") ?? 30);
        const days = (WINDOWS as readonly number[]).includes(n) ? (n as KernelReportView["days"]) : 30;
        const workspace = q.get("workspace") || null;
        if (workspace !== null && !sc.db.getWorkspace(workspace)) return sc.bad("unknown workspace", 400);
        return sc.json(await sc.kernelReport.get(`${days}\0${workspace ?? ""}`, async (now) => readKernelReport(sc, days, workspace, now)));
      },
    },
  };
}
