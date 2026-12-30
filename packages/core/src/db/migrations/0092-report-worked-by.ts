import type { Database } from "bun:sqlite";
import { workedByOf, type Report } from "../../conductor-report.ts";
import type { Migration } from "../migration.ts";

/** How a report's stored JSON begins: the reads of the reports look for it, so a rewritten one keeps it. */
const PREFIX = '{"t":"conduct.report",';

type Inputs = Parameters<typeof workedByOf>[0];

/**
 * The Tasks that worked on the PBI (`workedBy`) of the reports already in the conductor's conversation, decided from the
 * stored jobs and stage Tasks as a new report decides it (`workedByOf`). It has no version: a daemon gone back to an
 * older release writes reports without the field, and they are filled when the newer one opens the database again.
 */
function run(db: Database) {
  db.transaction(() => {
    const rows = db
      .query("SELECT task_id, seq, json FROM events WHERE task_id IN (SELECT id FROM tasks WHERE origin = 'conductor') AND substr(json, 1, length(?1)) = ?1 AND json_type(json, '$.workedBy') IS NULL")
      .all(PREFIX) as Array<{ task_id: string; seq: number; json: string }>;
    const set = db.query("UPDATE events SET json = ? WHERE task_id = ? AND seq = ?");
    for (const r of rows) {
      const report = JSON.parse(r.json) as Report;
      set.run(JSON.stringify({ ...report, workedBy: workedOn(db, report) }), r.task_id, r.seq);
    }
  })();
}

function workedOn(db: Database, { workspaceId, pbi, changed }: Report): Report["workedBy"] {
  const pulls = changed.flatMap((c) => c.pulls);
  const repo = repositoryOf(db, workspaceId, pbi.url);
  const jobs = repo && pulls.length
    ? (db.query(`SELECT id, kind, pr, task_id AS taskId FROM jobs WHERE repo = ? AND pr IN (${pulls.map(() => "?").join(",")}) AND task_id IN (SELECT id FROM tasks)`).all(repo, ...pulls) as Inputs["jobs"])
    : [];
  const stageTasks = db.query("SELECT id, stage_action AS action FROM tasks WHERE workspace_id = ? AND stage_issue = ? ORDER BY created_at DESC, id DESC").all(workspaceId, pbi.number) as Inputs["stageTasks"];
  return workedByOf({ pulls, jobs, stageTasks });
}

/** The repository as the jobs record it. The PBI's address names it even when the workspace was removed or points elsewhere since; one without an address is its workspace's. */
function repositoryOf(db: Database, workspaceId: string, url: string): string | null {
  const named = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\//.exec(url)?.[1];
  if (named) return named.toLowerCase();
  const row = db.query("SELECT backlog_source FROM workspaces WHERE id = ?").get(workspaceId) as { backlog_source: string | null } | null;
  return row?.backlog_source ? (JSON.parse(row.backlog_source) as { repository: string }).repository.toLowerCase() : null;
}

export const migration: Migration = { number: 92, name: "report-worked-by", run };
