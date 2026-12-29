import { choiceFor, runnerOfChoice, SHIPPED_CHOICES, type AutoStartKind, type ChoiceId, type RunnerChoice, type RunnerId, type Settings } from "@switchboard/protocol";
import { cleanModel } from "./model-id.ts";

/**
 * How one job's runner / model / effort changes, for every job alike: a runner change puts the model and effort back to the new
 * runner's default, an effort must be one the runner lists, a model is saved as one cleaned id. What differs between jobs is this table.
 */
export type ChoiceRule = {
  /** "choose" = the job picks its runner; "key" = the runner is in the id (`review:<runner>`); "none" = the job has no runner of its own. */
  runner: "choose" | "key" | "none";
  /** Only a detected runner can be chosen. Without it the runner the job ships with can be put back too (a new instance holds it whatever is installed). */
  detectedOnly?: boolean;
  /** Only a runner that reports subagents has a row. */
  subagentsOnly?: boolean;
  /** A model is chosen from the runner's own list: the runner must be detected and have one. */
  needsModels?: boolean;
  /** The job a row without a runner of its own follows. */
  parent?: ChoiceId;
};

export const CHOICE_RULES: Record<string, ChoiceRule> = {
  manual: { runner: "choose" },
  autoStart: { runner: "choose", detectedOnly: true },
  kind: { runner: "choose", detectedOnly: true, parent: "autoStart" },
  judge: { runner: "choose" },
  judgeFallback: { runner: "choose" },
  routing: { runner: "choose" },
  titles: { runner: "choose" },
  overview: { runner: "choose" },
  conductor: { runner: "choose" },
  review: { runner: "key", needsModels: true },
  default: { runner: "key", needsModels: true },
  subagent: { runner: "key", subagentsOnly: true },
  completeTask: { runner: "none" },
};

/**
 * The runners that hand each Task of an 実装 to a model of their own (a subagent with a model the Task's prompt names). Only claude: the
 * one place this condition is written; `completeTaskModelFor` and the rules of `applyChoices` read it.
 */
export const taskModelRunner = (runner: RunnerId): boolean => runner === "claude";

/** What a row holds before anything is chosen: the runner's own model and effort. */
const BLANK = { model: "", effort: "" } as const;

const headOf = (id: ChoiceId) => (id.includes(":") ? id.slice(0, id.indexOf(":")) : id);

/** What the rules ask of the runners installed here. */
export type ChoiceDeps = {
  detected: (runner: RunnerId) => boolean;
  /** Why the runner does not list the effort, else undefined. */
  checkEffort: (runner: RunnerId, effort: string) => string | undefined;
  subagents: (runner: RunnerId) => boolean;
  hasModels: (runner: RunnerId) => boolean;
};

type Applied = { choice: RunnerChoice | null; runnerChanged: boolean } | { error: string };

/**
 * The choice of one job after a change. `saved` is the job's row as saved (undefined = a kind with no row), `parent` the choice of the
 * row it follows. A row without a runner of its own that is sent a model or an effort is pinned to its parent's runner first: a model and an
 * effort belong to one runner. A null patch removes the row.
 */
export function applyChoice(id: ChoiceId, saved: RunnerChoice | undefined, parent: RunnerChoice | undefined, patch: Partial<RunnerChoice> | null, deps: ChoiceDeps): Applied {
  const rule = CHOICE_RULES[headOf(id)]!;
  if (patch === null) return { choice: null, runnerChanged: false };
  const p = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<RunnerChoice>;
  if (p.model !== undefined) p.model = cleanModel(p.model);
  const kept = saved ?? BLANK;
  if (rule.runner === "none") {
    if (p.runner !== undefined || p.effort) return { error: `${id} has only a model` };
    return { choice: { model: p.model ?? kept.model, effort: "" }, runnerChanged: false };
  }
  if (rule.runner === "key") {
    const runner = runnerOfChoice(id);
    if (p.runner !== undefined && p.runner !== runner) return { error: `${id} cannot change its runner` };
    if (rule.subagentsOnly && (p.model || p.effort) && (!deps.subagents(runner) || !deps.detected(runner))) return { error: `runner "${runner}" has no subagent ${p.model ? "model" : "effort"} (only claude)` };
    if (rule.needsModels && p.model) {
      if (!deps.detected(runner)) return { error: `runner "${runner}" is not installed` };
      if (!deps.hasModels(runner)) return { error: `runner "${runner}" has no model to choose` };
    }
    const why = p.effort ? deps.checkEffort(runner, p.effort) : undefined; // also refuses a runner that is not installed
    if (why) return { error: why };
    return { choice: { runner, model: p.model ?? kept.model, effort: p.effort ?? kept.effort }, runnerChanged: false };
  }
  if (p.runner !== undefined) {
    const shipped = SHIPPED_CHOICES[id]?.runner;
    if (!deps.detected(p.runner) && !(!rule.detectedOnly && p.runner === shipped)) return { error: `runner "${p.runner}" is not installed` };
  }
  const pins = parent !== undefined && (p.runner !== undefined || p.model !== undefined || p.effort !== undefined);
  const base: RunnerChoice = saved ? (saved.runner || !pins ? saved : { ...saved, runner: parent!.runner }) : pins ? { runner: parent!.runner, model: parent!.model, effort: parent!.effort } : kept;
  // a change is against the runner the job runs on now: its own, else the one it follows
  const runnerChanged = p.runner !== undefined && p.runner !== (saved?.runner ?? parent?.runner);
  const choice: RunnerChoice = { ...base, ...(runnerChanged ? BLANK : {}), ...p };
  const why = p.effort ? deps.checkEffort((choice.runner ?? parent?.runner)!, p.effort) : undefined;
  if (why) return { error: why };
  return { choice, runnerChanged };
}

/** The job's row as saved: a kind has none until it has its own. */
function savedChoice(s: Settings, id: ChoiceId): RunnerChoice | undefined {
  return headOf(id) === "kind" ? s.choices[id] : choiceFor(s, id);
}

export type ChoiceOp = [ChoiceId, Partial<RunnerChoice> | null];

/**
 * Applies the changes in order, each over the settings as the ones before left them (a kind follows `autoStart` as just changed), and
 * writes them to `next.choices` (a null removes the row; a kind's row removed takes its permission mode, budget and 並走 with it; a runner's
 * row with no model and no effort holds nothing (a runner is in its id), so it is removed). `kindRunnerChanged` = the kinds whose runner this changed.
 */
export function applyChoices(next: Settings, ops: ChoiceOp[], deps: ChoiceDeps): { error: string } | { kindRunnerChanged: Set<AutoStartKind> } {
  const kindRunnerChanged = new Set<AutoStartKind>();
  for (const [id, patch] of ops) {
    const head = headOf(id);
    const parent = CHOICE_RULES[head]!.parent;
    // the 実装 row's runner, as the job runs now: its own, else the common row's (the row is not written yet)
    const completeRunner = () => next.choices["kind:complete"]?.runner ?? choiceFor(next, "autoStart").runner!;
    if (id === "completeTask" && patch) {
      const model = patch.model === undefined ? undefined : cleanModel(patch.model);
      if (model) {
        // a model for the 実装 Task's subagent needs a 実装 row on a runner that takes one: the row is made from the common row when it has none
        if (!taskModelRunner(completeRunner())) return { error: "completeTask needs an 実装 row on a runner that hands each Task to a model" };
        next.choices["kind:complete"] ??= { ...choiceFor(next, "autoStart"), runner: completeRunner() };
      }
    }
    const r = applyChoice(id, savedChoice(next, id), parent ? choiceFor(next, parent) : undefined, patch, deps);
    if ("error" in r) return r;
    const empty = r.choice === null || (CHOICE_RULES[head]!.runner !== "choose" && r.choice.model === "" && r.choice.effort === "");
    if (empty) delete next.choices[id];
    else next.choices[id] = r.choice!;
    if (r.choice === null && head === "kind") delete next.autoStart.byKind[id.slice(5) as AutoStartKind];
    if (r.runnerChanged && head === "kind") kindRunnerChanged.add(id.slice(5) as AutoStartKind);
    // the 実装 row removed, or its runner changed to one that does not hand Tasks to a model: its Task model goes with it (no value stays hidden)
    if (id === "kind:complete" && (r.choice === null || !taskModelRunner(r.choice.runner ?? choiceFor(next, "autoStart").runner!))) delete next.choices.completeTask;
  }
  return { kindRunnerChanged };
}

/** A job's own settings with the runner / model / effort it runs on (`choiceOf`), which a turn of that job is given together. */
export type WithChoice<T> = T & { runner: RunnerId; model: string; effort: string };
