// test-reads: none
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migration } from "./db/migrations/0097-midturn-summary-ask.ts";

test("migration: a stored summary that read past the end of the last turn loses its null `ask`; one that read the reply keeps it", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE events (task_id TEXT, seq INTEGER, json TEXT); CREATE TABLE task_summaries (task_id TEXT PRIMARY KEY, seq INTEGER, json TEXT)");
  const end = '{"t":"session.end","status":"ok"}';
  const put = (id: string, seq: number, ask: unknown, events: string[]) => {
    events.forEach((json, i) => db.query("INSERT INTO events VALUES (?, ?, ?)").run(id, i + 1, json));
    db.query("INSERT INTO task_summaries VALUES (?, ?, ?)").run(id, seq, JSON.stringify({ now: "n", ...(ask === undefined ? {} : { ask }) }));
  };
  const tool = '{"t":"tool.call","id":"a"}';
  const asked = { question: "q", choices: [] };
  put("mid", 3, null, [end, '{"t":"background","count":1}', tool]);
  put("read", 3, null, [end, '{"t":"status","text":"idle"}', '{"t":"background","count":0}']);
  put("later", 1, null, [end, tool]); // the work came after what the summary read
  put("nextTurn", 2, null, [tool, tool, end]); // behind the last end: not read as the last reply's already
  put("asked", 2, asked, [end, tool]);
  put("older", 2, undefined, [end, tool]);
  const all = () => Object.fromEntries((db.query("SELECT task_id, json FROM task_summaries").all() as Array<{ task_id: string; json: string }>).map((r) => [r.task_id, JSON.parse(r.json)]));
  const n = { now: "n" };
  const want = { mid: n, read: { ...n, ask: null }, later: { ...n, ask: null }, nextTurn: { ...n, ask: null }, asked: { ...n, ask: asked }, older: n };
  migration.run(db, () => new Set());
  expect(all()).toEqual(want);
  migration.run(db, () => new Set());
  expect(all()).toEqual(want);
});
