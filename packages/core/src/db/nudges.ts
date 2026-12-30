/** The nudges: what the person was told had moved (conductor-nudges.ts). */

import type { Nudge } from "@switchboard/protocol";
import { UsageLogQueries } from "./usage-log.ts";

/**
 * A nudge as stored. `mark`: the status time of its Task when it was last raised ('' with no Task), which tells whether the
 * Task moved since. `goneAt`: its question is not there since then; whether the person closed it is `doneAt` alone. With
 * `raises` 0 its question was there at the first look and is never told.
 */
export type NudgeRow = Nudge & { mark: string; goneAt: number | null };

interface Raw {
  id: string;
  kind: Nudge["kind"];
  task_id: string | null;
  ask_id: string | null;
  schedule_id: string | null;
  workspace_id: string | null;
  title: string;
  detail: string;
  auto: number;
  at: number;
  raised_at: number;
  raises: number;
  read_at: number | null;
  done_at: number | null;
  mark: string;
  gone_at: number | null;
}
const toRow = (r: Raw): NudgeRow => ({ id: r.id, kind: r.kind, taskId: r.task_id, askId: r.ask_id, scheduleId: r.schedule_id, workspaceId: r.workspace_id, title: r.title, detail: r.detail, auto: !!r.auto, at: r.at, raisedAt: r.raised_at, raises: r.raises, readAt: r.read_at, doneAt: r.done_at, mark: r.mark, goneAt: r.gone_at });

/** One link of the chain of classes that ends in `Db` (db.ts): the methods are reached as `db.<method>()`. */
export class NudgeQueries extends UsageLogQueries {
  /** Takes the place of one of the same id whose question is gone; any other of that id stays as it is. Returns whether this one was added. */
  addNudge(n: NudgeRow): boolean {
    return (
      this.sqlite
        .query("INSERT INTO nudges (id, kind, task_id, ask_id, schedule_id, workspace_id, title, detail, auto, at, raised_at, raises, read_at, done_at, mark, gone_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET (kind, task_id, ask_id, schedule_id, workspace_id, title, detail, auto, at, raised_at, raises, read_at, done_at, mark, gone_at) = (excluded.kind, excluded.task_id, excluded.ask_id, excluded.schedule_id, excluded.workspace_id, excluded.title, excluded.detail, excluded.auto, excluded.at, excluded.raised_at, excluded.raises, excluded.read_at, excluded.done_at, excluded.mark, excluded.gone_at) WHERE nudges.gone_at IS NOT NULL")
        .run(n.id, n.kind, n.taskId, n.askId, n.scheduleId, n.workspaceId, n.title, n.detail, n.auto ? 1 : 0, n.at, n.raisedAt, n.raises, n.readAt, n.doneAt, n.mark, n.goneAt).changes > 0
    );
  }

  /** The open ones, newest raised first. */
  openNudges(): NudgeRow[] {
    return (this.sqlite.query("SELECT * FROM nudges WHERE done_at IS NULL AND gone_at IS NULL ORDER BY raised_at DESC, at DESC, id").all() as Raw[]).map(toRow);
  }

  /** Those raised at or after `ms`, closed ones too, newest raised first. */
  nudgesSince(ms: number): NudgeRow[] {
    return (this.sqlite.query("SELECT * FROM nudges WHERE raised_at >= ? ORDER BY raised_at DESC, at DESC, id").all(ms) as Raw[]).map(toRow);
  }

  /** Not told until now, or not yet, as another one of its Task is: counted from when it is. */
  holdNudge(id: string, now: number): void {
    this.sqlite.query("UPDATE nudges SET raised_at = ? WHERE id = ?").run(now, id);
  }

  /** Raises an open one once more: unread again. */
  raiseNudge(id: string, now: number, mark: string): void {
    this.sqlite.query("UPDATE nudges SET raises = raises + 1, raised_at = ?, read_at = NULL, mark = ? WHERE id = ? AND done_at IS NULL AND gone_at IS NULL").run(now, mark, id);
  }

  /** Returns whether it was unread. */
  readNudge(id: string, now: number): boolean {
    return this.sqlite.query("UPDATE nudges SET read_at = ? WHERE id = ? AND read_at IS NULL").run(now, id).changes > 0;
  }

  /** Returns whether it was not closed yet. */
  closeNudge(id: string, now: number): boolean {
    return this.sqlite.query("UPDATE nudges SET done_at = ? WHERE id = ? AND done_at IS NULL").run(now, id).changes > 0;
  }

  /** Its question is not there (`at` null), or is there as asked at `at`. */
  placeNudge(id: string, at: number | null, now: number): void {
    if (at === null) this.sqlite.query("UPDATE nudges SET gone_at = ? WHERE id = ? AND gone_at IS NULL").run(now, id);
    else this.sqlite.query("UPDATE nudges SET gone_at = NULL, at = ? WHERE id = ?").run(at, id);
  }

  /**
   * Removes those whose question is gone, or whose ended Task was closed, before `ms`: the record of a question still
   * there keeps it from being told again, and one of an end still open keeps that end from being told late.
   */
  pruneNudges(ms: number): void {
    this.sqlite.query("DELETE FROM nudges WHERE (gone_at < ?1 AND NOT EXISTS (SELECT 1 FROM nudges e WHERE e.task_id = nudges.task_id AND e.mark = nudges.mark AND e.ask_id IS NULL AND e.done_at IS NULL)) OR (ask_id IS NULL AND done_at < ?1)").run(ms);
  }

  /** The ends of Tasks told in a conversation (the conductor's): the Task and when the record was put there. */
  conductReturnTimes(taskId: string): Array<{ taskId: string; ts: number }> {
    const prefix = '{"t":"conduct.return",';
    return this.sqlite.query("SELECT json_extract(json, '$.taskId') AS taskId, ts FROM events WHERE task_id = ? AND substr(json, 1, length(?)) = ?").all(taskId, prefix, prefix) as Array<{ taskId: string; ts: number }>;
  }
}
