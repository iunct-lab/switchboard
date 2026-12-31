import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // a summary made mid-turn was stored with `ask` null, the same as "the reply was read and asks nothing": it had not read the
  // reply, so its `ask` goes. Mid-turn = work was recorded between the last end of a turn and what the summary read up to.
  db.exec(`UPDATE task_summaries SET json = json_remove(json, '$.ask') WHERE json_valid(json) AND json_type(json, '$.ask') = 'null' AND EXISTS (
    SELECT 1 FROM events e WHERE e.task_id = task_summaries.task_id AND e.seq <= task_summaries.seq
      AND e.seq > (SELECT MAX(x.seq) FROM events x WHERE x.task_id = task_summaries.task_id AND substr(x.json, 1, 16) IN ('{"t":"session.st', '{"t":"session.en') AND substr(x.json, 1, 16) = '{"t":"session.en')
      AND json_extract(e.json, '$.t') NOT IN ('status', 'stop.record', 'usage', 'quota', 'background', 'artifact.saved', 'hook.progress', 'classifier.decision'))`);
}

export const migration: Migration = { number: 97, name: "midturn-summary-ask", run };
