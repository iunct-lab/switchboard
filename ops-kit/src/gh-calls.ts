import { appKey } from "./backlog-client.ts";
import type { GithubCallMetric } from "./gh.ts";

/**
 * Sends one measured gh call to the app's record of GitHub calls (`POST /api/ops/github-calls`): the fields of
 * `GithubCallMetric` and the Task's id (`OPS_KIT_TASK_ID`), never the arguments, a body or a credential. It is a
 * measure and nothing depends on it: without `BACKLOG_URL` nothing is sent, it waits 2 seconds at most, and every
 * failure (no app, a refusal, no answer, an unreadable key file) is dropped, so the caller's output and exit code
 * are what they would be without it.
 */
export async function postGithubCall(m: GithubCallMetric, env: Record<string, string | undefined>, f: typeof fetch = fetch): Promise<void> {
  if (!env.BACKLOG_URL) return;
  try {
    const key = appKey(env);
    const res = await f(new URL("/api/ops/github-calls", env.BACKLOG_URL).href, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
      body: JSON.stringify({ ...m, taskId: env.OPS_KIT_TASK_ID || null }),
      signal: AbortSignal.timeout(2_000),
    });
    await res.body?.cancel();
  } catch {}
}
