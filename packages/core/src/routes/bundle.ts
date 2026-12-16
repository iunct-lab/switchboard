import { BundleInput, type RunnerId } from "@switchboard/protocol";
import { buildBundlePrompt } from "../backlog-prompt.ts";
import { readStoredIssue } from "../backlog-stored.ts";
import { changesInApp } from "../backlog-local.ts";
import { loadProcess, type ProcessDef } from "../process-defs.ts";
import { bundleHolds, holdForBundle, releaseBundle } from "../server/bundle.ts";
import type { Routes, ServerContext } from "../server/context.ts";
import { otherRepo } from "../server/helpers.ts";
import { savedConfigFile } from "../workspace-config.ts";

/** The routes under /api/bundle: see the holds (GET), start a bundle of PBIs (POST), end the hold of a Task (DELETE). */
export function bundleRoutes(sc: Pick<ServerContext, "deviceAuths" | "screenLook" | "json" | "bad" | "db" | "scheduler" | "startMetaTask" | "metaWorkspace" | "settings" | "releaseStatus">): Routes {
  // the workspaces whose start has not yet put its hold: a second POST for the same one in this time is refused as if the hold stood
  const starting = new Set<string>();
  return {
    "/api/bundle": {
      GET: () => sc.json(bundleHolds(sc)),
      /**
       * 束: one Task in the chosen workspace under the p3-bundle candidate, then the hold under that Task's id. The numbers are
       * matched in that workspace's backlog only; the definition is read from the meta checkout. A Task that does not start leaves no hold.
       */
      POST: async (req, srv) => {
        const parsed = BundleInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const ws = sc.db.getWorkspace(parsed.data.workspaceId);
        if (!ws) return sc.bad("workspace not found", 404);
        const meta = sc.metaWorkspace();
        if (!meta) return sc.bad("meta workspace がありません", 409);
        for (const n of parsed.data.pbis) {
          const issue = readStoredIssue(sc.db, ws, n)?.issue;
          if (!issue || issue.state !== "OPEN" || !issue.labels.includes("type:pbi")) return sc.bad(`#${n} は ${ws.name} の開いている PBI ではありません`);
        }
        const held = bundleHolds(sc).find((h) => h.workspaceId === ws.id || h.workspaceId === "不明");
        if (held || starting.has(ws.id)) return sc.bad(held ? `${ws.name} の束の作業中です（Task ${held.taskId}）。止めを解いてから始める` : "束を始めている途中です", 409);
        // a definition that cannot be read or rendered starts nothing, like a stage's
        const changes = changesInApp(ws, savedConfigFile(ws.id));
        let def: ProcessDef;
        let prompt: (runner: RunnerId) => string;
        try {
          const read = loadProcess("p3-bundle", meta.path);
          def = read;
          prompt = (runner) => buildBundlePrompt(parsed.data.pbis, { review: sc.settings().reviewRunner, runner, other: otherRepo(meta, ws), local: ws.backlog === "switchboard", localForge: changes.local, push: changes.push }, read);
          prompt("claude");
        } catch (e) {
          return sc.bad(`候補の定義を読めません: ${(e as Error).message ?? e}`, 409);
        }
        starting.add(ws.id);
        try {
          // the version to go back to is read first: between the Task's start and its hold nothing is waited on; only Switchboard's own bundle holds promotion
          const status = ws.kind === "meta" ? await sc.releaseStatus() : null;
          const base = status && "current" in status ? status.current ?? null : null;
          const r = await sc.startMetaTask({ kind: "bundle", ws, title: `まとめて入れる: ${parsed.data.pbis.map((n) => "#" + n).join(", ")}`, prompt, process: def.id, processReason: "bundle button", issues: [...new Set(parsed.data.pbis)].sort((a, b) => a - b) });
          if ("error" in r) return sc.bad(r.error, r.status);
          if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
          holdForBundle(sc, r.task.id, base, ws);
          return sc.json(r.task, 201);
        } finally {
          starting.delete(ws.id);
        }
      },
      /** End the hold of the Task named by `?taskId=`: only the schedules it stopped, and no other hold still holds, are turned back on. */
      DELETE: (req) => {
        const taskId = new URL(req.url).searchParams.get("taskId");
        if (!taskId) return sc.bad("taskId が要ります");
        return sc.json(releaseBundle(sc, taskId));
      },
    },
  };
}
