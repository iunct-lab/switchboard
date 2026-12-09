/**
 * Compare candidate models for the Task summary on past Tasks, once, with the real runners (docs/design/task-overview.md,
 * "Choosing the summary model"): `bun scripts/overview-eval.ts --db <copy of the database> --tasks <id,…>
 * --candidates <runner:model,…> --out <dir> [--max-steps 3] [--effort <e>]`.
 *
 * Each Task is replayed in a few steps that read the record since the previous one together with the previous summary
 * (`summaryLines` → `summarizeTask`), as the daemon does. The steps are cut at tool calls, not at the ends of turns as the
 * daemon also does: every `everyToolCalls` calls (the setting's value), raised so that a Task takes at most `--max-steps`
 * steps, and at the end of the record. Every candidate gets the same steps. Per Task one JSON file holds, per candidate, the
 * steps (seconds, API-equivalent cost, the summary or the error) and the Task's `notable` lines (`overviewOf`);
 * `<id>.record.txt` holds the whole record as lines for the person or a reader who counts the mistakes and misses.
 * Not part of the product and not scheduled. The database is opened read-only and should be a copy: nothing is written to it.
 * The Backlog's aim and child Tasks are not given (every candidate reads the same input without them).
 */
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { OverviewSettings, type AgentEvent, type EventEnvelope, type OverviewNotable, type OverviewSummary, type RunnerAdapter, type RunnerId, type Task } from "../packages/protocol/src/index.ts";
import { createClaudeAdapter } from "../packages/adapters/claude/src/index.ts";
import { createCodexAdapter } from "../packages/adapters/codex/src/index.ts";
import { loadPricing, priceUsage } from "../packages/core/src/pricing.ts";
import { readBuiltinModel } from "../packages/core/src/model-id.ts";
import { overviewOf } from "../packages/core/src/task-overview.ts";
import { summarizeTask, summaryLines } from "../packages/core/src/task-summary.ts";

export interface Candidate { runner: RunnerId; model: string }
export interface EvalArgs { db: string; tasks: string[]; candidates: Candidate[]; out: string; maxSteps: number; effort: string }

/** `--db --tasks --candidates --out` (and `--max-steps`, `--effort`); null = something is missing or malformed. */
export function parseArgs(args: string[]): EvalArgs | null {
  const get = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const db = get("--db"), out = get("--out");
  const tasks = (get("--tasks") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const candidates: Candidate[] = [];
  for (const c of (get("--candidates") ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const at = c.indexOf(":");
    const runner = c.slice(0, at);
    if (at <= 0 || (runner !== "claude" && runner !== "codex") || at === c.length - 1) return null;
    candidates.push({ runner, model: c.slice(at + 1) });
  }
  const maxSteps = Number(get("--max-steps") ?? 3);
  if (!db || !out || tasks.length === 0 || candidates.length === 0 || !Number.isInteger(maxSteps) || maxSteps < 1) return null;
  return { db, tasks, candidates, out, maxSteps, effort: get("--effort") ?? "" };
}

/**
 * The seqs after which a summary is made: every `every` tool calls, and the end of the record. `every` is the setting's,
 * raised to `ceil(tools / maxSteps)` so that a Task takes `maxSteps` steps at most.
 */
export function checkpoints(events: EventEnvelope[], everyToolCalls: number, maxSteps: number): number[] {
  const calls = events.filter((e) => e.ev.t === "tool.call");
  const last = events[events.length - 1]?.seq ?? 0;
  const every = Math.max(everyToolCalls, Math.ceil(calls.length / maxSteps), 1);
  const cuts: number[] = [];
  // the interval's own cuts stop short of the last call: the end of the record is the last step, so a Task is `maxSteps` steps at most
  for (let i = every; i < calls.length; i += every) cuts.push(calls[i - 1]!.seq);
  if (last > 0) cuts.push(last);
  return cuts;
}

interface Step { upToSeq: number; toolCalls: number; seconds: number; costUsd: number; inputTokens: number; outputTokens: number; summary?: OverviewSummary; error?: string }
interface CandidateResult { candidate: string; steps: Step[]; seconds: number; costUsd: number }

function loadEvents(db: Database, id: string): EventEnvelope[] {
  return (db.query("SELECT seq, ts, json FROM events WHERE task_id = ? ORDER BY seq").all(id) as Array<{ seq: number; ts: number; json: string }>).map((r) => ({ taskId: id, seq: r.seq, ts: r.ts, ev: JSON.parse(r.json) as AgentEvent }));
}

const firstUserText = (events: EventEnvelope[]): string => {
  for (const e of events) if (e.ev.t === "message.delta" && e.ev.role === "user") return e.ev.text;
  return "";
};

/** Replays one Task with one candidate. A failed step is recorded and the next step continues from the last summary that was made. */
async function replay(events: EventEnvelope[], title: string, c: Candidate, o: { adapters: Map<RunnerId, RunnerAdapter>; cwd: string; every: number; maxSteps: number; effort: string; inputChars: number; table: ReturnType<typeof loadPricing>["table"] }): Promise<CandidateResult> {
  const settings = { ...OverviewSettings.parse({ inputChars: o.inputChars, timeoutMs: 300_000 }), runner: c.runner, model: c.model, effort: o.effort };
  const steps: Step[] = [];
  let previous: OverviewSummary | null = null;
  let afterSeq = 0;
  for (const cut of checkpoints(events, o.every, o.maxSteps)) {
    const upTo = events.filter((e) => e.seq <= cut);
    const lines = summaryLines(upTo, afterSeq, o.inputChars);
    const step: Step = { upToSeq: cut, toolCalls: upTo.filter((e) => e.ev.t === "tool.call").length, seconds: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };
    steps.push(step);
    if (lines === "") continue;
    const started = Date.now();
    try {
      const made = await summarizeTask(
        { title, firstRequest: firstUserText(events), backlog: null, previous, lines, turnEnded: upTo[upTo.length - 1]?.ev.t === "session.end" },
        {
          adapters: o.adapters,
          settings,
          cwd: o.cwd,
          onUsage: (runner, ev) => {
            step.inputTokens += ev.inputTokens + ev.cacheReadTokens + ev.cacheWriteTokens;
            step.outputTokens += ev.outputTokens;
            // the table's API-equivalent price for every runner, so the candidates are priced alike
            const p = priceUsage(o.table, readBuiltinModel, ev.model ?? c.model, runner, ev);
            step.costUsd += p.priced ? p.costUsd : (ev.costUsd ?? 0);
          },
          log: (m) => console.error(m),
        },
      );
      const { runner: _r, model: _m, ...summary } = made;
      step.summary = summary;
      previous = summary;
      afterSeq = cut;
    } catch (e) {
      step.error = String((e as Error).message ?? e).slice(0, 300);
    }
    step.seconds = Math.round((Date.now() - started) / 100) / 10;
  }
  return { candidate: `${c.runner}:${c.model}`, steps, seconds: Math.round(steps.reduce((s, x) => s + x.seconds, 0) * 10) / 10, costUsd: Math.round(steps.reduce((s, x) => s + x.costUsd, 0) * 1e5) / 1e5 };
}

export interface EvalFile { task: string; title: string; toolCalls: number; turns: number; notable: OverviewNotable[]; results: CandidateResult[] }

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error("usage: bun scripts/overview-eval.ts --db <copy of the database> --tasks <id,…> --candidates <runner:model,…> --out <dir> [--max-steps 3] [--effort <e>]");
    process.exit(2);
  }
  const adapters = new Map<RunnerId, RunnerAdapter>();
  for (const a of [createClaudeAdapter(), createCodexAdapter()]) if ((await a.detect()).available) adapters.set(a.id, a);
  for (const c of args.candidates) if (!adapters.has(c.runner)) throw new Error(`${c.runner} is not installed`);
  const defaults = OverviewSettings.parse(undefined);
  const table = loadPricing([join(import.meta.dir, "..", "packages", "core", "config", "pricing.json")]).table;
  const cwd = mkdtempSync(join(tmpdir(), "switchboard.overview-eval."));
  mkdirSync(args.out, { recursive: true });
  const db = new Database(args.db, { readonly: true });
  try {
    for (const id of args.tasks) {
      const row = db.query("SELECT title, status, runner, model, stage_issue, stage_action FROM tasks WHERE id = ?").get(id) as { title: string; status: string; runner: RunnerId; model: string | null; stage_issue: number | null; stage_action: string | null } | null;
      if (!row) {
        console.error(`${id}: no such task`);
        continue;
      }
      const events = loadEvents(db, id);
      const task = { id, status: row.status, runner: row.runner, model: row.model, stage: row.stage_issue ? { issue: row.stage_issue, action: row.stage_action } : null } as unknown as Task;
      const file = join(args.out, `${id}.json`);
      const prior: EvalFile | null = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as EvalFile) : null;
      const results: CandidateResult[] = [...(prior?.results ?? [])];
      // candidates already in the file are kept: a second run adds what is missing
      const todo = args.candidates.filter((c) => !results.some((r) => r.candidate === `${c.runner}:${c.model}`));
      const run = await Promise.all(todo.map((c) => replay(events, row.title, c, { adapters, cwd, every: defaults.everyToolCalls, maxSteps: args.maxSteps, effort: args.effort, inputChars: defaults.inputChars, table })));
      results.push(...run);
      const overview = overviewOf(task, events, null);
      const out: EvalFile = { task: id, title: row.title, toolCalls: events.filter((e) => e.ev.t === "tool.call").length, turns: overview.turns.length, notable: overview.notable, results };
      writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
      writeFileSync(join(args.out, `${id}.record.txt`), `${summaryLines(events, 0, 10_000_000)}\n`);
      console.error(`${id}: ${run.map((r) => `${r.candidate} ${r.seconds}s $${r.costUsd}`).join(", ") || "nothing to add"}`);
    }
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}
