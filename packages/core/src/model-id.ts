import { readClaudeModel } from "@switchboard/adapter-claude";
import { readCodexModel } from "@switchboard/adapter-codex";
import type { ModelReading, RunnerAdapter, RunnerId } from "@switchboard/protocol";

/**
 * How core reads a model id: the one function every place that needs the name behind an id, whether it was in Amazon
 * Bedrock's form, or the Agent tool alias goes through. The reading itself is the runner adapter's (`readModel`).
 */
export type ModelReader = (runner: RunnerId, id: string) => ModelReading;

/** The reader over these adapters; a runner whose adapter has no `readModel` (a custom one) reads an id as it is, not Bedrock's. */
export function modelReaderOf(adapters: Pick<RunnerAdapter, "id" | "readModel">[]): ModelReader {
  const byRunner = new Map(adapters.map((a) => [a.id, a.readModel]));
  return (runner, id) => byRunner.get(runner)?.(id) ?? { name: id, bedrock: false };
}

/** The reader over the built-in adapters' functions, for what runs without a daemon (a migration, `scripts/`). */
export function readBuiltinModel(runner: RunnerId, id: string): ModelReading {
  return runner === "claude" ? readClaudeModel(id) : runner === "codex" ? readCodexModel(id) : { name: id, bedrock: false };
}

/**
 * The one way a model id is saved, whichever place it came from (a setting, a Task, a schedule, a stage start): the id as it was
 * typed, without the blanks around it. Its form and whether a list has it are not looked at (`--model` takes any id); what a
 * blank means (the CLI's own default, or refused) is the place's.
 */
export function cleanModel(raw: string): string {
  return raw.trim();
}
