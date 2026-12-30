import { homedir } from "node:os";
import { type HeavyLimits, HeavyLimitsPatch } from "@switchboard/protocol";
import { z } from "zod";
import { HEAVY_DEFAULTS, type HeavyConfig, heavyConfig, writeHeavyLimits } from "../../../../ops-kit/src/heavy.ts";
import { githubCallsSummary } from "../github-calls.ts";
import { opsLatency } from "../ops-latency.ts";
import { opsLoad, readCgroup } from "../ops-load.ts";
import { opsResources } from "../ops-resources.ts";
import { opsStops } from "../ops-stops.ts";
import { promotionCounts } from "../promotion-log.ts";
import type { Routes, ServerContext } from "../server/context.ts";
import { clampDays } from "./shared.ts";

/** How far ahead of the daemon's clock a sent call's time may be. A later time is refused: such a row would never age out and would count in every window. */
const AT_AHEAD_MS = 5 * 60_000;
const count = z.number().finite().nonnegative().nullable();
/** What a Task's `gh` tells the app: the fields of one measured call and the Task's id. Fields not named here are dropped, so the arguments of a call cannot be saved even if they are sent. */
const GithubCallPost = z.object({
  op: z.string().max(200), kind: z.enum(["call", "shared", "waited"]), host: z.string().max(200), repo: z.string().max(200).nullable(),
  at: z.number().finite().nonnegative().refine((at) => at <= Date.now() + AT_AHEAD_MS, "at is ahead of now"), ok: z.boolean(),
  failure: z.enum(["primary", "secondary", "transient", "auth"]).nullable(), cost: count, remaining: count, resource: z.string().max(100).nullable(), resetAt: count,
  // the trigger names the daemon's own work; a Task's call is always `other`, so a sender cannot file its calls under the daemon's
  trigger: z.null(), taskId: z.string().max(100).nullable(),
});

const heavyLimits = ({ max, minFreeMb }: HeavyConfig): HeavyLimits => ({ max, minFreeMb, defaults: { max: HEAVY_DEFAULTS.max, minFreeMb: HEAVY_DEFAULTS.minFreeMb } });

/** The routes under /api/ops. */
export function opsRoutes(sc: Pick<ServerContext, "json" | "db" | "bad" | "tasks" | "cfg" | "githubCalls" | "strong" | "logOp">): Routes {
  // a `heavy.json` that does not read is said, with its path, not replaced by the defaults
  const heavy = (read: () => HeavyConfig) => {
    try {
      return sc.json(heavyLimits(read()));
    } catch (e) {
      return sc.bad((e as Error).message, 500);
    }
  };
  return {
    "/api/ops/latency": (req) => sc.json(opsLatency(sc.db, clampDays(new URL(req.url).searchParams.get("days")))),
    "/api/ops/github-calls": {
      GET: (req) => {
        const raw = new URL(req.url).searchParams.get("hours");
        const hours = raw === null ? 24 : /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(hours) || hours < 1 || hours > 168) return sc.bad("hours must be an integer 1..168");
        return sc.json(githubCallsSummary(sc.db, hours));
      },
      // a Task's `gh` (the front, ops-kit/bin/gh) tells one finished call; it goes to the same buffer as the daemon's own calls
      POST: async (req) => {
        const parsed = GithubCallPost.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        sc.githubCalls.sink(parsed.data);
        return sc.json({ ok: true }, 202);
      },
    },
    "/api/ops/stops": (req) => {
      const raw = new URL(req.url).searchParams.get("days");
      const days = raw === null ? 7 : /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(days) || days < 1 || days > 90) return sc.bad("days must be an integer 1..90");
      return sc.json({ ...opsStops(sc.db, days), promotions: promotionCounts(sc.db, sc.cfg.home, days) });
    },
    "/api/ops/load": (req) => {
      const sp = new URL(req.url).searchParams;
      const raw = sp.get("days");
      const days = raw === null ? 7 : /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(days) || days < 1 || days > 90) return sc.bad("days must be an integer 1..90");
      return sc.json(opsLoad(sc.db, days, { taskId: sp.get("task") ?? undefined, available: readCgroup() !== null }));
    },
    // the heavy-process slots' limits of this machine; the file is the one source, the database keeps no copy
    "/api/ops/heavy": {
      GET: () => heavy(() => heavyConfig(homedir(), "error")),
      PATCH: sc.strong(async (req, srv) => {
        const parsed = HeavyLimitsPatch.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        return heavy(() => {
          const config = writeHeavyLimits(homedir(), parsed.data);
          sc.logOp(req, srv, "heavy.update", { detail: parsed.data });
          return config;
        });
      }),
    },
    // now, for the resources screen: read when asked; the screen asks every 5 s only while it is shown
    "/api/ops/resources": () => sc.json(opsResources(sc.db, { home: homedir(), queueWait: () => sc.tasks.queueWait() })),
  };
}
