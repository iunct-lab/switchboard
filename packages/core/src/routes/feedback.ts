import { FeedbackInput, type RunnerId } from "@switchboard/protocol";
import { buildFixPrompt, buildInvestigatePrompt, fixTitle, investigateTitle } from "../feedback.ts";
import { workspaceBrief } from "../brief.ts";
import { changesInApp, localForgeOf } from "../backlog-local.ts";
import { savedConfigFile } from "../workspace-config.ts";
import { DEV_FLOW_OFF, otherRepo } from "../server/helpers.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The routes under /api/feedback. */
export function feedbackRoutes(sc: Pick<ServerContext, "deviceAuths" | "screenLook" | "bad" | "db" | "backlogReads" | "startRequestTask" | "json" | "settings" | "DEVELOP_SELF_OFF" | "metaWorkspace" | "startMetaTask" | "adapterMap" | "upstreamFor">): Routes {
  return {
    "/api/feedback": {
      POST: async (req, srv) => {
        const parsed = FeedbackInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        if (parsed.data.mode === "request") {
          const r = await sc.startRequestTask(parsed.data);
          if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
          if ("upstream" in r) return sc.json({ upstream: r.upstream }, 200);
          return "task" in r ? sc.json(r.task, 201) : sc.bad(r.error, r.status);
        }
        const meta = sc.metaWorkspace();
        // no meta workspace: startMetaTask answers 409; the brief only needs one to exist
        if (!meta) return sc.bad("meta workspace がありません", 409);
        // an error is Switchboard's own: always the meta workspace, and not gated by developSelf (the Task makes no PR).
        // Its permanent fix follows startRequestTask's rule: without developSelf the request is the person's to file upstream.
        if (parsed.data.mode === "investigate") {
          const when = new Date();
          // the form is left empty: the request the Task writes goes in it, not the raw error (which stays inside the prompt's fence)
          const upstream = sc.backlogReads(meta) ? undefined : sc.upstreamFor(meta, "");
          const r = await sc.startMetaTask({
            kind: "investigate",
            ws: meta,
            title: investigateTitle(parsed.data.text),
            prompt: (runner: RunnerId) => buildInvestigatePrompt({ text: parsed.data.text, when, screen: parsed.data.screen, upstream, runner }),
            attachmentIds: parsed.data.attachmentIds,
          });
          if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
          return "task" in r ? sc.json(r.task, 201) : sc.bad(r.error, r.status);
        }
        const ws = parsed.data.workspaceId ? sc.db.getWorkspace(parsed.data.workspaceId) : meta;
        if (!ws) return sc.bad("workspace not found", 404);
        if (!sc.backlogReads(ws)) return sc.bad(ws.devFlow === false ? DEV_FLOW_OFF : sc.DEVELOP_SELF_OFF, 409);
        const changes = changesInApp(ws, savedConfigFile(ws.id));
        // another repository reads its changes as kept in the app only with a backlog kept in Switchboard, as a stage Task there does (startStage)
        const r = await sc.startMetaTask({
          kind: "fix",
          ws,
          title: fixTitle(parsed.data.text),
          prompt: ((when) => (runner: RunnerId) => buildFixPrompt({ brief: workspaceBrief(ws, [...sc.adapterMap.keys()]), text: parsed.data.text, when, screen: parsed.data.screen, review: sc.settings().reviewRunner, other: otherRepo(meta, ws), localForge: changes.local || (ws.id === meta.id && localForgeOf(ws.path, savedConfigFile(ws.id))), push: changes.push, localBacklog: ws.backlog === "switchboard", runner }))(new Date()),
          attachmentIds: parsed.data.attachmentIds,
        });
        // started from the screen: its login may show its code
        if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
        return "task" in r ? sc.json(r.task, 201) : sc.bad(r.error, r.status);
      },
    },
  };
}
