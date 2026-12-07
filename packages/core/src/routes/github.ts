import { GITHUB_LOGIN_ARGS, GITHUB_LOGIN_HOSTS, GITHUB_LOGOUT_ARGS, githubStatus } from "../github-login.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The routes under /api/github. */
export function githubRoutes(sc: Pick<ServerContext, "json" | "opts" | "githubGate" | "cfg" | "githubLogins" | "bad" | "ghBin" | "runnerCliEnv">): Routes {
  return {
    "/api/github/status": {
      GET: async () => sc.json(await githubStatus(sc.opts.gh, sc.cfg.repoRoot)),
    },
    // The daemon's GitHub wait: the front of `gh` and ops-kit read it before a read, and tell what a Task's `gh` was answered
    // with (the kind and the time GitHub gave; never a body, arguments or text). A report only adds to the wait or extends it.
    "/api/github/wait": {
      GET: () => {
        const w = sc.githubGate.waiting();
        return sc.json(w ? { until: w.until, reason: w.reason ?? "primary" } : { until: null });
      },
      POST: async (req) => {
        const b = (await req.json().catch(() => null)) as { kind?: unknown; until?: unknown } | null;
        if (b?.kind !== "primary" && b?.kind !== "secondary" && b?.kind !== "transient") return sc.bad("kind must be primary, secondary or transient");
        if (b.until !== null && b.until !== undefined && !(typeof b.until === "number" && Number.isFinite(b.until))) return sc.bad("until must be a number or null");
        const w = sc.githubGate.reported(b.kind, typeof b.until === "number" ? b.until : null);
        return sc.json({ until: w.until, reason: w.reason });
      },
    },
    "/api/github/login": {
      GET: () => {
        const v = sc.githubLogins.get("gh");
        return v ? sc.json(v) : sc.bad("no login in progress", 404);
      },
      POST: async () => {
        const bin = sc.ghBin();
        if (!bin) return sc.bad("gh is not installed here", 404);
        return sc.json(await sc.githubLogins.start("gh", [bin, ...GITHUB_LOGIN_ARGS], GITHUB_LOGIN_HOSTS));
      },
      DELETE: () => {
        const v = sc.githubLogins.cancel("gh");
        return v ? sc.json(v) : sc.bad("no login in progress", 404);
      },
    },
    "/api/github/logout": {
      POST: async () => {
        const bin = sc.ghBin();
        if (!bin) return sc.bad("gh is not installed here", 404);
        let code = -1;
        try {
          const proc = Bun.spawn([bin, ...GITHUB_LOGOUT_ARGS], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: sc.runnerCliEnv() });
          const timer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
          code = await proc.exited;
          clearTimeout(timer);
        } catch {
          // gh is gone or cannot run: the same answer as a command that failed
        }
        if (code !== 0) return sc.bad("github logout failed", 502);
        return sc.json({ ok: true });
      },
    },
  };
}
