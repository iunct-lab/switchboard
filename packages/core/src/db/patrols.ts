/** The conductor's patrols: that one looked, and how it ended (server/conductor-patrol.ts). */

import type { RunnerId } from "@switchboard/protocol";
import { NudgeQueries } from "./nudges.ts";

export interface PatrolRow {
  id: number;
  at: number;
  morning: boolean;
  /** It was made after a failed one, so its own failure is not tried again. */
  retry: boolean;
  /** The runner session of its turn; null = no runner was called, or it reported no usage. */
  session: string | null;
  runner: RunnerId | null;
  /** How many nudges it was given. */
  changes: number;
  wrote: boolean;
  error: string | null;
}

type Raw = Omit<PatrolRow, "morning" | "retry" | "wrote"> & { morning: number; retry: number; wrote: number };
const toRow = (r: Raw | null): PatrolRow | null => r && { ...r, morning: !!r.morning, retry: !!r.retry, wrote: !!r.wrote };

/** One link of the chain of classes that ends in `Db` (db.ts): the methods are reached as `db.<method>()`. */
export class PatrolQueries extends NudgeQueries {
  addPatrol(p: Omit<PatrolRow, "id">): number {
    return Number(
      this.sqlite
        .query("INSERT INTO patrols (at, morning, retry, session, runner, changes, wrote, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(p.at, p.morning ? 1 : 0, p.retry ? 1 : 0, p.session, p.runner, p.changes, p.wrote ? 1 : 0, p.error).lastInsertRowid,
    );
  }

  endPatrol(id: number, p: Pick<PatrolRow, "session" | "wrote" | "error">): void {
    this.sqlite.query("UPDATE patrols SET session = ?, wrote = ?, error = ? WHERE id = ?").run(p.session, p.wrote ? 1 : 0, p.error, id);
  }

  /** The newest one; with `ok`, the newest that did not fail. */
  lastPatrol({ ok = false }: { ok?: boolean } = {}): PatrolRow | null {
    return toRow(this.sqlite.query(`SELECT * FROM patrols ${ok ? "WHERE error IS NULL " : ""}ORDER BY id DESC LIMIT 1`).get() as Raw | null);
  }

  /** The newest morning one; with `ok`, the newest that did not fail. */
  lastMorning({ ok = false }: { ok?: boolean } = {}): PatrolRow | null {
    return toRow(this.sqlite.query(`SELECT * FROM patrols WHERE morning = 1 ${ok ? "AND error IS NULL " : ""}ORDER BY id DESC LIMIT 1`).get() as Raw | null);
  }
}
