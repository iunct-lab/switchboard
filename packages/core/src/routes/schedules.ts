import { ScheduleInput, type ScheduleSampleInfo } from "@switchboard/protocol";
import { SCHEDULE_LOG_MAX_LIMIT } from "../scheduler.ts";
import { SCHEDULE_SAMPLES } from "../scheduleSamples.ts";
import { stuckSchedule } from "../stops.ts";
import { cleanModel } from "../model-id.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The input with its model as one cleaned id (a schedule's blank model is the runner's CLI default). */
function cleaned<T extends { model?: string }>(input: T): T {
  return input.model === undefined ? input : { ...input, model: cleanModel(input.model) };
}

/** The routes under /api/schedules. */
export function schedulesRoutes(sc: Pick<ServerContext, "json" | "scheduler" | "db" | "bad" | "screenLook" | "deviceAuths">): Routes {
  return {
    "/api/schedules": {
      GET: () =>
        sc.json(
          sc.scheduler.list().map((s) => {
            const st = stuckSchedule(sc.db, s);
            return { ...s, stuck: st && { count: st.count, reason: st.reason, evidence: st.evidence, firstAt: st.firstAt, taskId: st.work.taskId } };
          }),
        ),
      POST: async (req) => {
        const parsed = ScheduleInput.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) return sc.bad(parsed.error.message);
        try {
          return sc.json(sc.scheduler.create(cleaned(parsed.data)), 201);
        } catch (e) {
          return sc.bad(String((e as Error).message ?? e));
        }
      },
    },
    // every sample, whatever `schedules.samples` records or the rows hold: the person picks one in the new-schedule form
    "/api/schedules/samples": {
      GET: () => sc.json(SCHEDULE_SAMPLES.map(({ id, title, cron, runner, prompt }): ScheduleSampleInfo => ({ id, title, cron, runner, prompt }))),
    },
    "/api/schedules/:id": {
      GET: (req) => {
        const s = sc.db.getSchedule(String(req.params.id));
        return s ? sc.json(s) : sc.bad("not found", 404);
      },
      PATCH: async (req) => {
        const parsed = ScheduleInput.partial().safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) return sc.bad(parsed.error.message);
        try {
          return sc.json(sc.scheduler.update(String(req.params.id), cleaned(parsed.data)));
        } catch (e) {
          // only a schedule that is not there is 404: a value the scheduler refuses is the request's own mistake
          const why = String((e as Error).message ?? e);
          return sc.bad(why, why === "schedule not found" ? 404 : 400);
        }
      },
      DELETE: (req) => {
        if (!sc.db.getSchedule(String(req.params.id))) return sc.bad("not found", 404);
        sc.scheduler.remove(String(req.params.id));
        return sc.json({ ok: true });
      },
    },
    "/api/schedules/:id/run": {
      POST: async (req, srv) => {
        const id = String(req.params.id);
        // secret-scan reads every repository (minutes, past the request's idle timeout) and starts no Task: answered at
        // once, its lines go to the schedules log
        // approval-window starts no Task either: answered the same way
        const kind = sc.db.getSchedule(id)?.action;
        if (kind === "secret-scan" || kind === "approval-window") {
          void sc.scheduler.runNow(id, "manual").catch((e) => sc.scheduler.note(`${kind}: 始められない (manual): ${String((e as Error).message ?? e)}`, id));
          return sc.json({ scanning: true }, 202);
        }
        try {
          // 今すぐ実行 pressed on the screen: every Task this firing itself started may show its code (backlog-next can start
          // several and returns the last; a due run, or a firing it waited for, does not come through here)
          const screen = await sc.screenLook(req, srv);
          const task = await sc.scheduler.runNow(id, "manual", screen ? (t) => sc.deviceAuths.arm(t.id) : undefined);
          if (task && "promotion" in task) return sc.json({ promotion: task.promotion }, 202);
          return task ? sc.json(task, 201) : sc.bad("the previous run is still active, or backlog-next started nothing (see the schedules log)", 409);
        } catch (e) {
          return sc.bad(String((e as Error).message ?? e), 404);
        }
      },
    },
    // ?since=<epoch ms>: the lines from that time on (an investigation reads hours back); ?limit=<n>: at most that many
    "/api/schedules/log": (req) => {
      const q = new URL(req.url).searchParams;
      const num = (name: string) => (q.get(name) === null || q.get(name) === "" ? undefined : Number(q.get(name)));
      const [since, limit] = [num("since"), num("limit")];
      if (since !== undefined && !(Number.isFinite(since) && since >= 0)) return sc.bad("since は epoch ミリ秒（0 以上の数）で渡す");
      if (limit !== undefined && !Number.isFinite(limit)) return sc.bad("limit は数で渡す");
      return sc.json(sc.scheduler.recentLog({ since, ...(limit === undefined ? {} : { limit: Math.min(SCHEDULE_LOG_MAX_LIMIT, Math.max(1, Math.floor(limit))) }) }));
    },
  };
}
