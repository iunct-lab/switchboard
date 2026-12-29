import { SendTaskInput } from "@switchboard/protocol";
import { conductorTask, sendToConductor } from "../server/conductor.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The routes under /api/conductor. */
export function conductorRoutes(sc: Pick<ServerContext, "grantSource" | "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "settings" | "attachments" | "bad" | "json">): Routes {
  return {
    // What the screen asks when it opens: reads only, so opening it starts no turn.
    "/api/conductor": {
      GET: () => {
        const t = conductorTask(sc);
        return sc.json({ taskId: t?.id ?? null, status: t?.status ?? "idle" });
      },
    },
    // The person's message from the screen. Anything else — a Task's call, a bare one — starts nothing. The text is no
    // record of a permission: that is the buttons of a question alone.
    "/api/conductor/send": {
      POST: async (req, srv) => {
        const parsed = SendTaskInput.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const { text, attachmentIds, from } = parsed.data;
        if (!text.trim() && !attachmentIds?.length) return sc.bad("text or attachmentIds required");
        if ((await sc.grantSource(req, srv, from)).via !== "screen") return sc.bad("指揮には画面（ブラウザ）からだけ送れます", 403);
        if (attachmentIds?.length) {
          const why = sc.attachments.check(attachmentIds);
          if (why) return sc.bad(why.message, why.status);
        }
        try {
          return sc.json(await sendToConductor(sc, text, attachmentIds));
        } catch (e) {
          return sc.bad(String((e as Error).message ?? e), 409);
        }
      },
    },
  };
}
