import { ConductorRead, ConductProposalRef, NudgeIds, SendTaskInput, type ConductorWatchReply, type NotifyRuleList } from "@switchboard/protocol";
import { rulesOf } from "../conductor-rules.ts";
import { conductorRead, conductorTask, cutConductor, markConductorRead, sendToConductor } from "../server/conductor.ts";
import { runProposal } from "../server/conductor-ops.ts";
import { doneNudges, keepRules, nudgeList, readNudges } from "../server/conductor-nudges.ts";
import { patrolState } from "../server/conductor-patrol.ts";
import { watchNow } from "../server/conductor-watch.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The routes under /api/conductor. */
export function conductorRoutes(sc: Parameters<typeof runProposal>[0] & Pick<ServerContext, "grantSource" | "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "settings" | "attachments" | "broadcast" | "bad" | "json" | "watch" | "opts" | "afterTimer">): Routes {
  // the person opened nudges, or is done with them: nothing else of theirs changes
  const marking = (mark: typeof readNudges) => ({
    POST: async (req: Request, srv: Parameters<ServerContext["grantSource"]>[1]) => {
      if ((await sc.grantSource(req, srv)).via !== "screen") return sc.bad("促しの既読と済みは画面（ブラウザ）からだけ付けられます", 403);
      const parsed = NudgeIds.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return sc.bad(parsed.error.message);
      return sc.json(mark(sc, parsed.data.ids));
    },
  });
  return {
    "/api/conductor/watch": { GET: () => sc.json({ ...watchNow(sc), patrol: patrolState(sc) } satisfies ConductorWatchReply) },
    "/api/conductor/nudges": { GET: () => sc.json(nudgeList(sc)) },
    "/api/conductor/nudges/read": marking(readNudges),
    "/api/conductor/nudges/done": marking(doneNudges),
    "/api/conductor/rules": { GET: () => sc.json({ rules: rulesOf(sc.db) } satisfies NotifyRuleList) },
    // the person's button alone: the conductor has no operation that removes one
    "/api/conductor/rules/:id": {
      DELETE: async (req, srv) => {
        if ((await sc.grantSource(req, srv)).via !== "screen") return sc.bad("知らせ方は画面（ブラウザ）からだけ消せます", 403);
        const rules = rulesOf(sc.db);
        const left = rules.filter((r) => r.id !== String(req.params.id));
        if (left.length === rules.length) return sc.bad("その知らせ方はありません", 404);
        keepRules(sc, left, sc.opts.patrolNow?.() ?? Date.now());
        return sc.json({ rules: left } satisfies NotifyRuleList);
      },
    },
    // What the screen asks when it opens: reads only, so opening it starts no turn.
    "/api/conductor": {
      GET: () => {
        const t = conductorTask(sc);
        return sc.json({ ...conductorRead(sc), status: t?.status ?? "idle", ...(t ? sc.db.conversationSpan(t.id) : { since: null, exchanges: 0 }) });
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
    // The person's press on a proposal of a patrol. It names the record alone: nothing else of the request is used, so
    // what runs is what was recorded.
    "/api/conductor/proposals": {
      POST: async (req, srv) => {
        const body = (await req.json().catch(() => null)) as { from?: unknown } | null;
        if ((await sc.grantSource(req, srv, typeof body?.from === "string" ? body.from : undefined)).via !== "screen") return sc.bad("指揮の案は画面（ブラウザ）のボタンからだけ実行できます", 403);
        const parsed = ConductProposalRef.safeParse(body);
        if (!parsed.success) return sc.bad(parsed.error.message);
        const r = await runProposal(sc, parsed.data);
        return "error" in r ? sc.bad(r.error, r.status) : sc.json(r);
      },
    },
    // The person saw the conversation up to an event of it. It starts no turn.
    "/api/conductor/read": {
      POST: async (req, srv) => {
        if ((await sc.grantSource(req, srv)).via !== "screen") return sc.bad("指揮の会話の既読は画面（ブラウザ）からだけ付けられます", 403);
        const body = (await req.json().catch(() => null)) as { seq?: unknown } | null;
        const seq = ConductorRead.shape.readSeq.safeParse(body?.seq);
        if (!seq.success) return sc.bad("seq required");
        return sc.json(markConductorRead(sc, seq.data));
      },
    },
    // The person's "start a new topic" on the screen. It starts no turn.
    "/api/conductor/cut": {
      POST: async (req, srv) => {
        if ((await sc.grantSource(req, srv)).via !== "screen") return sc.bad("指揮の会話は画面（ブラウザ）からだけ区切れます", 403);
        try {
          await cutConductor(sc);
        } catch (e) {
          return sc.bad(String((e as Error).message ?? e), 409);
        }
        return sc.json({ ok: true });
      },
    },
  };
}
