import { z } from "zod";
import type { Routes, ServerContext } from "../server/context.ts";
import { runReportQuery } from "../report-query.ts";
import { acrossQuery } from "./shared.ts";

// One SELECT, and the values its `?` marks take. The tables and columns it may read are in report-query.ts (REPORT_READABLE).
const ReportQueryInput = z.object({
  sql: z.string().min(1).max(10_000),
  params: z.array(z.union([z.string(), z.number(), z.null()])).max(50).optional(),
});

/** The routes under /api/reports. */
export function reportsRoutes(sc: Pick<ServerContext, "db" | "bad" | "json" | "cfg">): Routes {
  return {
    // Across Tasks, newest first: the HTML artifacts of every task and every artifact. Both read
    // the same q / before / workspaceId / limit (acrossQuery) and the same query, so the two lists filter and page alike.
    "/api/reports": (req) => {
      const o = acrossQuery(new URL(req.url), sc.db);
      return typeof o === "string" ? sc.bad(o) : sc.json(sc.db.listArtifactsAcross({ ...o, htmlOnly: true }));
    },
    // The pinned reports, in the order they were pinned. `workspaceId` keeps one workspace's Tasks; absent, every one.
    "/api/reports/pinned": (req) => {
      const workspaceId = new URL(req.url).searchParams.get("workspaceId") || undefined;
      return sc.json(sc.db.listPinnedReports(workspaceId));
    },
    // A read-only query of the tables and columns a report may read. The body is `{ sql, params? }`. The answer is
    // `{ columns, rows }` (each row an array in the order of `columns`), or `{ error }` with 400, 403 or 500, with 422 and `limit` (time, rows, bytes or memory) when the query is over a limit,
    // or with 429 when too many queries already wait.
    "/api/reports/query": {
      POST: async (req) => {
        const parsed = ReportQueryInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const r = await runReportQuery(sc.cfg, { sql: parsed.data.sql, params: parsed.data.params ?? [] });
        return sc.json(r.body, r.status);
      },
    },
  };
}
