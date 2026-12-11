/** Artifacts. */

import type { Artifact, ReportRow } from "@switchboard/protocol";
import { RoutingQueries } from "./routing.ts";

export type ArtifactRefusal = { path: string; why: string };
const MAX_ARTIFACT_REFUSALS = 5;

/** Artifacts. One link of the chain of classes that ends in `Db` (db.ts): the methods are reached as `db.<method>()`. */
export class ArtifactQueries extends RoutingQueries {
  /* ---------- artifacts ---------- */

  insertArtifact(a: Artifact): void {
    this.sqlite.query("INSERT INTO artifacts (id, task_id, title, kind, source, entry, mime, size, removed_at, created_at, updated_at, app_days, app_request_task_id, pinned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(a.id, a.taskId, a.title, a.kind, a.source, a.entry, a.mime, a.size, a.removedAt, a.createdAt, a.updatedAt, a.appDays, a.appRequestTaskId, a.pinnedAt);
  }

  /** What a refused registration told the Task is kept until it is told: at most this many, the newest. */
  addArtifactRefusal(taskId: string, refusal: ArtifactRefusal): void {
    const kept = this.artifactRefusals(taskId);
    if (kept.some((r) => r.path === refusal.path && r.why === refusal.why)) return;
    const next = [...kept, refusal].slice(-MAX_ARTIFACT_REFUSALS);
    this.sqlite.query("UPDATE tasks SET artifact_refusals = ? WHERE id = ?").run(JSON.stringify(next), taskId);
  }

  /** The refusals the Task has not been told yet, oldest first. */
  artifactRefusals(taskId: string): ArtifactRefusal[] {
    const r = this.sqlite.query("SELECT artifact_refusals AS j FROM tasks WHERE id = ?").get(taskId) as { j: string | null } | null;
    if (!r?.j) return [];
    try {
      const list = JSON.parse(r.j) as unknown;
      return Array.isArray(list) ? list.filter((x): x is ArtifactRefusal => typeof x?.path === "string" && typeof x?.why === "string") : [];
    } catch {
      return [];
    }
  }

  /** Drops the refusals the Task was told; one refused while they were being handed over stays for the next turn. */
  clearArtifactRefusals(taskId: string, told: ArtifactRefusal[]): void {
    const left = this.artifactRefusals(taskId).filter((r) => !told.some((t) => t.path === r.path && t.why === r.why));
    this.sqlite.query("UPDATE tasks SET artifact_refusals = ? WHERE id = ?").run(left.length ? JSON.stringify(left) : null, taskId);
  }

  getArtifact(id: string): Artifact | null {
    const r = this.sqlite.query("SELECT * FROM artifacts WHERE id = ?").get(id);
    return r ? rowToArtifact(r) : null;
  }

  /** The task's artifacts that are not in the undo window, in the order they were added. */
  listArtifacts(taskId: string): Artifact[] {
    return this.sqlite.query("SELECT * FROM artifacts WHERE task_id = ? AND removed_at IS NULL ORDER BY created_at, id").all(taskId).map(rowToArtifact);
  }

  listArtifactsRemovedBefore(ts: number): Artifact[] {
    return this.sqlite.query("SELECT * FROM artifacts WHERE removed_at IS NOT NULL AND removed_at < ?").all(ts).map(rowToArtifact);
  }

  /**
   * Artifacts across tasks (for the reports list and the list of every artifact): not removed, newest first by `updated_at` so a
   * refreshed one rises, with the task's title and the schedule's when a schedule started the task. `htmlOnly` keeps
   * the HTML files and folders (the reports). `q` is a literal part of the title, the original path or the task's
   * title. `before` is the id of the previous page's last row. `workspaceId` keeps the Tasks of that workspace, as
   * `listPinnedReports` does, so the list and the band of pinned reports show the same workspace. The task's own state
   * (archived, how old) is not read.
   */
  listArtifactsAcross(o: { htmlOnly: boolean; q?: string; before?: string; workspaceId?: string; limit: number }): ReportRow[] {
    const where = ["a.removed_at IS NULL"];
    const args: Array<string | number> = [];
    if (o.htmlOnly) where.push("a.kind IN ('file', 'dir') AND a.mime IN ('text/html', 'application/xhtml+xml')");
    if (o.q) {
      args.push(`%${o.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const p = `?${args.length}`;
      where.push(`(a.title LIKE ${p} ESCAPE '\\' OR a.source LIKE ${p} ESCAPE '\\' OR t.title LIKE ${p} ESCAPE '\\')`);
    }
    if (o.workspaceId) {
      args.push(o.workspaceId);
      where.push(`t.workspace_id = ?${args.length}`);
    }
    if (o.before) {
      args.push(o.before);
      where.push(`(a.updated_at, a.id) < (SELECT updated_at, id FROM artifacts WHERE id = ?${args.length})`);
    }
    return this.sqlite
      .query(
        `SELECT a.*, t.title AS task_title, s.title AS schedule_title FROM artifacts a
         JOIN tasks t ON t.id = a.task_id LEFT JOIN schedules s ON s.id = t.schedule_id
         WHERE ${where.join(" AND ")}
         ORDER BY a.updated_at DESC, a.id DESC LIMIT ?${args.length + 1}`,
      )
      .all(...args, o.limit)
      .map(rowToReport);
  }

  /**
   * The pinned reports: an HTML artifact not removed, in the order they were pinned (the band's order). `workspaceId` keeps
   * the Tasks of that workspace. No limit: a person pins a few, and a row is read once per Insights open.
   */
  listPinnedReports(workspaceId?: string): ReportRow[] {
    const where = ["a.removed_at IS NULL", "a.pinned_at IS NOT NULL"];
    const args: string[] = [];
    if (workspaceId) {
      args.push(workspaceId);
      where.push("t.workspace_id = ?");
    }
    return this.sqlite
      .query(
        `SELECT a.*, t.title AS task_title, s.title AS schedule_title FROM artifacts a
         JOIN tasks t ON t.id = a.task_id LEFT JOIN schedules s ON s.id = t.schedule_id
         WHERE ${where.join(" AND ")} ORDER BY a.pinned_at, a.id`,
      )
      .all(...args)
      .map(rowToReport);
  }

  /** Pin (`at` = the time) or unpin (null). Only the row's `pinned_at` moves; `updateArtifact` never writes it. */
  setArtifactPinned(id: string, at: number | null): void {
    this.sqlite.query("UPDATE artifacts SET pinned_at = ? WHERE id = ?").run(at, id);
  }

  updateArtifact(a: Artifact): void {
    this.sqlite.query("UPDATE artifacts SET title = ?, kind = ?, entry = ?, mime = ?, size = ?, removed_at = ?, updated_at = ? WHERE id = ?").run(a.title, a.kind, a.entry, a.mime, a.size, a.removedAt, a.updatedAt, a.id);
  }

  /**
   * One read through the screen on the local day `day`: counts a new day once. A removed or unknown artifact
   * is not counted (null). `counted` = this call added the day.
   */
  markArtifactAppUse(id: string, day: string): { appDays: number; appRequestTaskId: string | null; pinned: boolean; counted: boolean } | null {
    const r = this.sqlite.query("UPDATE artifacts SET app_days = app_days + 1, app_last_day = ? WHERE id = ? AND removed_at IS NULL AND (app_last_day IS NULL OR app_last_day != ?) RETURNING app_days, app_request_task_id, pinned_at").get(day, id, day) as { app_days: number; app_request_task_id: string | null; pinned_at: number | null } | null;
    if (r) return { appDays: Number(r.app_days), appRequestTaskId: r.app_request_task_id ?? null, pinned: r.pinned_at !== null, counted: true };
    const a = this.getArtifact(id);
    return a && a.removedAt === null ? { appDays: a.appDays, appRequestTaskId: a.appRequestTaskId, pinned: a.pinnedAt !== null, counted: false } : null;
  }

  setArtifactAppRequest(id: string, taskId: string): void {
    this.sqlite.query("UPDATE artifacts SET app_request_task_id = ? WHERE id = ?").run(taskId, id);
  }

  deleteArtifact(id: string): void {
    this.sqlite.query("DELETE FROM artifacts WHERE id = ?").run(id);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToArtifact(r: any): Artifact {
  return { id: r.id, taskId: r.task_id, title: r.title, kind: r.kind, source: r.source, entry: r.entry ?? null, mime: r.mime, size: Number(r.size), removedAt: r.removed_at ?? null, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), appDays: Number(r.app_days ?? 0), appRequestTaskId: r.app_request_task_id ?? null, pinnedAt: r.pinned_at === null || r.pinned_at === undefined ? null : Number(r.pinned_at) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToReport(r: any): ReportRow {
  return { ...rowToArtifact(r), taskTitle: String(r.task_title), scheduleTitle: r.schedule_title ?? null };
}
