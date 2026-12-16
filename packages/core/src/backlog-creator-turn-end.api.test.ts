import { expect, test } from "bun:test";
import type { CoreServer } from "./server.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { boot, closeTried, decisions, fakeGh, getQueue, holdingClaude, metaId, pages, putQueue, refreshed, startedTasks, until, useBacklogDaemon } from "./api-test-harness.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

type Made = { number: number; node_id: string; title: string; body: string };
const madeGh = (made: Made[]): GhRunner => {
  const ok = fakeGh();
  return async (args, cwd) => {
    if (args[0] === "api" && args.includes("POST") && args.some((a) => a.endsWith("/issues"))) {
      const number = 311 + made.length;
      const title = args.find((a) => a.startsWith("title="))!.slice(6);
      const body = args.find((a) => a.startsWith("body="))!.slice(5);
      made.push({ number, node_id: `I_made${number}`, title, body });
      const now = new Date().toISOString();
      return { code: 0, stdout: JSON.stringify({ node_id: `I_made${number}`, number, title, html_url: "u", body, state: "open", created_at: now, updated_at: now, closed_at: null }), stderr: "" };
    }
    if (args[0] !== "api" || args.includes("after=CURSOR1")) return ok.gh(args, cwd);
    const page = structuredClone(pages[0]) as any;
    const comments = structuredClone(decisions) as any;
    const template = (pages as any[]).flatMap((p) => p.data.repository.issues.nodes).find((x: any) => x.number === 303);
    for (const m of made) {
      const now = new Date().toISOString();
      page.data.repository.issues.nodes.push({ ...structuredClone(template), id: m.node_id, number: m.number, title: m.title, body: m.body, createdAt: now, updatedAt: now });
      comments.data.repository[`i${m.number}`] = { comments: { nodes: [] } };
    }
    if (args.some((a) => a.includes("comments(last:"))) return { code: 0, stdout: JSON.stringify(comments), stderr: "" };
    return { code: 0, stdout: JSON.stringify(page), stderr: "" };
  };
};

test("an item held for its non-stage creating Task is started once that Task is over, with no import in between", async () => {
  const made: Made[] = [];
  const base = await boot(madeGh(made), holdingClaude().adapter);
  closeTried();
  const now = Date.now();
  core!.db.insertTask({ id: "task_maker", workspaceId: metaId(), title: "conversation", runner: "claude", cwd: home!, scope: [home!], status: "running", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: now, createdAt: now, updatedAt: now } as any);
  const r = await fetch(`${base}/api/backlog`, { method: "POST", body: JSON.stringify({ workspaceId: metaId(), title: "made by a task", body: "本文", labels: ["type:pbi"] }) });
  expect(r.status).toBe(202);
  const { localId } = (await r.json()) as { localId: string };
  // the create's record names the Task that asked for it, as a Task's proof would
  (core!.db as any).sqlite.query("UPDATE backlog_operations SET task_id = 'task_maker' WHERE id = ?").run(localId);
  await until(() => made.length === 1);
  await refreshed(base);
  await putQueue(base, { items: [{ workspaceId: metaId(), number: 311 }], enabled: true, concurrency: 3 });
  await until(async () => ((await getQueue(base)).lastNote ?? "").includes("起票した Task が動いている: #311（task_maker）"));
  expect(startedTasks().some((t) => t.stage?.issue === 311)).toBe(false);
  // the creating Task is over
  const ended = await fetch(`${base}/api/tasks/task_maker/abort`, { method: "POST" });
  expect(ended.status).toBeLessThan(300);
  expect(["running", "waiting"]).not.toContain(core!.db.getTask("task_maker")!.status);
  await Bun.sleep(3000);
  expect(startedTasks().filter((t) => t.stage?.issue === 311)).toHaveLength(1);
}, 40_000);
