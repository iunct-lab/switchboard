import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "./db.ts";

test("migration: a schedule that starts no runner loses its model, effort and budget; a prompt schedule and an insights one keep theirs", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-db-runnerless-schedule-"));
  const file = join(dir, "switchboard.db");
  let db = new Db(file);
  const add = (id: string, action: string) => db.sqlite.query("INSERT INTO schedules (id, title, cron, workspace_id, runner, prompt, action, model, effort, budget_usd, enabled, created_at) VALUES (?, 't', '0 3 * * *', 'ws_m', 'codex', 'mine', ?, 'm-sched', 'low', 5, 1, 1)").run(id, action);
  for (const action of ["backlog-next", "secret-scan", "approval-window", "prompt", "insights"]) add(`s_${action}`, action);
  db.close();
  db = new Db(file);
  const row = (id: string) => db.sqlite.query("SELECT runner, model, effort, budget_usd, enabled, cron FROM schedules WHERE id = ?").get(id);
  // the runner column stays (a required column the prompt schedules read); these kinds do not read it
  for (const action of ["backlog-next", "secret-scan", "approval-window"]) expect(row(`s_${action}`)).toEqual({ runner: "codex", model: "", effort: "", budget_usd: null, enabled: 1, cron: "0 3 * * *" });
  for (const action of ["prompt", "insights"]) expect(row(`s_${action}`)).toEqual({ runner: "codex", model: "m-sched", effort: "low", budget_usd: 5, enabled: 1, cron: "0 3 * * *" });
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
