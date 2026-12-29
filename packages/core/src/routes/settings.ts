import { AutoStartKind, choiceFor, type AutoStartChoice, type RunnerId, Settings, SettingsPatch } from "@switchboard/protocol";
import { applyChoices, type ChoiceOp } from "../settings-choice.ts";
import { claudeCatalog, codexCatalog, hostReaders, modelCandidates, SHIPPED_HIDDEN_MODELS, type CatalogRunner } from "../model-catalog.ts";
import { parseCron } from "../cron.ts";
import type { Routes, ServerContext } from "../server/context.ts";
import { SETTINGS_KEY } from "../server/helpers.ts";

/** The routes under /api/settings. */
export function settingsRoutes(sc: Pick<ServerContext, "readModel" | "opts" | "adapterMap" | "savedModels" | "settings" | "json" | "runnerInfo" | "settingsDefaults" | "strong" | "bad" | "tasks" | "db" | "logOp" | "armPromotionCheck" | "armCliUpdateCheck">): Routes {
  return {
    // 「CLI の表を読む」: read only when asked (the claude executable is about 240 MB), never at boot or on a timer
    "/api/settings/model-candidates": {
      GET: async () => {
        const read = sc.opts.modelCatalog ?? ((r: CatalogRunner) => hostReaders()[r]());
        const parsers: [CatalogRunner, typeof claudeCatalog][] = [["claude", claudeCatalog], ["codex", codexCatalog]];
        const out = await Promise.all(
          parsers.map(async ([runner, parse]) => {
            try {
              // a runner without its adapter cannot take a 足す or 載せない (the PATCH refuses it), so its table is not offered
              if (!sc.adapterMap.has(runner)) return { runner, error: "ランナーが検出されていない" };
              const text = await read(runner);
              if (text === null) return { runner, error: "CLI が PATH に無い" };
              const catalog = parse(text);
              if (!catalog.length) return { runner, error: "モデル表が 0 件（CLI の形式が変わった）" };
              const listed = (sc.savedModels(runner) ?? sc.adapterMap.get(runner)?.models ?? []).map((m) => m.value);
              return { runner, candidates: modelCandidates(catalog, listed, sc.settings().hiddenModels[runner] ?? SHIPPED_HIDDEN_MODELS[runner]) };
            } catch (e) {
              return { runner, error: String((e as Error).message ?? e) };
            }
          }),
        );
        return sc.json(out);
      },
    },
    "/api/settings": {
      GET: () => sc.json({ ...sc.settings(), runners: sc.runnerInfo(), defaults: sc.settingsDefaults() }),
      PATCH: sc.strong(async (req, srv) => {
        const parsed = SettingsPatch.safeParse(await req.json().catch(() => ({})));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const next = sc.settings();
        // A key sent as null goes back whole to its default: the one way every card's 既定に戻す works. What is left
        // (`data`) holds no null key, so each key's own rules below read only what was sent as a value.
        const fresh = Settings.parse({});
        const data = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== null)) as { [K in keyof SettingsPatch]: NonNullable<SettingsPatch[K]> };
        for (const key of Object.keys(parsed.data) as (keyof SettingsPatch)[]) if (parsed.data[key] === null) Object.assign(next, { [key]: fresh[key] });
        // Every runner / model / effort a patch sends is in `choices` and goes through one function (settings-choice.ts); an empty patch changes nothing
        const ops = Object.entries(data.choices ?? {}).filter(([, p]) => p === null || Object.keys(p!).length > 0) as ChoiceOp[];
        const choiceDeps = { detected: (r: RunnerId) => sc.adapterMap.has(r), checkEffort: (r: RunnerId, e: string) => sc.tasks.checkEffort(r, e), subagents: (r: RunnerId) => sc.runnerInfo().find((i) => i.id === r)?.subagents === true, hasModels: (r: RunnerId) => !!sc.adapterMap.get(r)?.models };
        const applied = applyChoices(next, ops, choiceDeps);
        if ("error" in applied) return sc.bad(applied.error);
        const { kindRunnerChanged } = applied;
        for (const [runner, mode] of Object.entries(data.defaultPermissionMode ?? {})) {
          if (mode === null) {
            delete next.defaultPermissionMode[runner];
            continue;
          }
          const adapter = sc.adapterMap.get(runner as RunnerId);
          if (!adapter) return sc.bad(`runner "${runner}" is not installed`);
          const why = sc.tasks.checkPermissionMode(runner as RunnerId, mode);
          if (why) return sc.bad(why);
          if (adapter.permissionModes?.find((m) => m.value === mode)?.danger) return sc.bad(`"${mode}" skips approvals and cannot be a default; choose it per task`);
          next.defaultPermissionMode[runner] = mode;
        }
        for (const [runner, on] of Object.entries(data.autoResume ?? {})) {
          if (on === null || on === false) {
            delete next.autoResume[runner];
            continue;
          }
          if (!sc.adapterMap.has(runner as RunnerId)) return sc.bad(`runner "${runner}" is not installed`);
          next.autoResume[runner] = true;
        }
        // Remedies: each key takes one fixed operation (the zod enum refuses anything else); null removes that key
        for (const [key, op] of Object.entries(data.remedies ?? {})) {
          if (op === null) delete next.remedies[key];
          else next.remedies[key] = op;
        }
        // Amazon Bedrock: only a runner whose adapter has `bedrockModel` can be switched; null goes back to its own login
        for (const [runner, v] of Object.entries(data.bedrock ?? {})) {
          if (v === null) {
            delete next.bedrock[runner];
            continue;
          }
          if (!sc.adapterMap.get(runner as RunnerId)?.bedrockModel) return sc.bad(`runner "${runner}" cannot run on Amazon Bedrock`);
          next.bedrock[runner] = { region: v.region };
        }
        // The AWS login command of a Bedrock runner: one line, kept as the person wrote it (trimmed); null or blank removes it.
        // Only a runner with `bedrockModel` can have one, the same as its region above. Never a default command.
        for (const [runner, line] of Object.entries(data.bedrockLogin ?? {})) {
          if (line === null || line.trim() === "") {
            delete next.bedrockLogin[runner];
            continue;
          }
          if (!sc.adapterMap.get(runner as RunnerId)?.bedrockModel) return sc.bad(`runner "${runner}" cannot run on Amazon Bedrock`);
          next.bedrockLogin[runner] = line.trim();
        }
        // The model choices: the whole list per runner, null = back to the bundled list. A runner that has no
        // list of its own (an ADK app: its model is set on its side) or is not detected cannot have one. The id is not checked
        // against the CLI (`--model` takes any id); a blank or repeated one, or an empty list, is refused.
        for (const [runner, list] of Object.entries(data.models ?? {})) {
          if (list === null) {
            delete next.models[runner];
            continue;
          }
          const adapter = sc.adapterMap.get(runner as RunnerId);
          if (!adapter) return sc.bad(`runner "${runner}" is not installed`);
          if (!adapter.models?.length) return sc.bad(`runner "${runner}" has no model list`);
          // an empty list would read as a runner with no list (the screens show it like an ADK app); null is the way back
          if (!list.length) return sc.bad("model list is empty; send null to go back to the bundled list");
          const rows = list.map((m) => ({ value: m.value.trim(), label: m.label.trim() || m.value.trim() }));
          if (rows.some((m) => !m.value)) return sc.bad("model id is empty");
          const dup = rows.find((m, i) => rows.findIndex((o) => o.value === m.value) !== i);
          if (dup) return sc.bad(`model "${dup.value}" is listed twice`);
          next.models[runner] = rows;
        }
        // The 載せない list: the whole list per runner, null = back to the bundled list's. Only a runner with a
        // model list of its own; blank ids are dropped, an empty list hides nothing.
        for (const [runner, ids] of Object.entries(data.hiddenModels ?? {})) {
          if (ids === null) {
            delete next.hiddenModels[runner];
            continue;
          }
          const adapter = sc.adapterMap.get(runner as RunnerId);
          if (!adapter) return sc.bad(`runner "${runner}" is not installed`);
          if (!adapter.models?.length) return sc.bad(`runner "${runner}" has no model list`);
          next.hiddenModels[runner] = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
        }
        // LLM routing suggestions: a partial patch (its runner is `choices.routing`); the runner must be detected because the suggestion is
        // produced by that runner's own adapter. Enabling it spends that subscription's quota per task creation.
        if (data.routing?.llm) {
          next.routing = { ...next.routing, llm: { ...next.routing.llm, ...data.routing.llm } };
          const routingRunner = choiceFor(next, "routing").runner!;
          if (next.routing.llm.enabled && !sc.adapterMap.has(routingRunner)) return sc.bad(`runner "${routingRunner}" is not installed`);
        }
        if (data.conductor) next.conductor = { ...next.conductor, ...data.conductor };
        if (data.outbound) next.outbound = { ...next.outbound, ...data.outbound };
        // Shadow run: the default shadow runner must be detected; null switches the default off.
        if (data.shadowRunner !== undefined) {
          if (data.shadowRunner !== null && !sc.adapterMap.has(data.shadowRunner)) return sc.bad(`runner "${data.shadowRunner}" is not installed`);
          next.shadowRunner = data.shadowRunner;
        }
        if (data.judge) next.judge = { ...next.judge, ...data.judge };
        // The rubric judge: on / off only; the runner and model are the judge's
        // The main reviewer of a PR: it takes effect through the skills rendered at a Task's next start or resume, and at once where a review job picks its runner
        if (data.reviewRunner !== undefined) next.reviewRunner = data.reviewRunner;
        // Who reads a recheck and an audit: null (handled above) unsets it, back to following the review setting
        if (data.recheckRunner !== undefined) next.recheckRunner = data.recheckRunner;
        if (data.maxRunners !== undefined) next.maxRunners = data.maxRunners;
        if (data.eventsArchiveDays !== undefined) next.eventsArchiveDays = data.eventsArchiveDays;
        if (data.developSelf !== undefined) next.developSelf = data.developSelf;
        if (data.stalledResume !== undefined) next.stalledResume = data.stalledResume;
        // Switched on from off: only errors from now on count (`since`), and the place the daemon has read to starts over. A PATCH
        // that keeps it on leaves `since` as it was.
        if (data.autoInvestigate !== undefined) {
          const turningOn = data.autoInvestigate.enabled && !next.autoInvestigate.enabled;
          next.autoInvestigate = turningOn
            ? { enabled: true, since: Date.now(), seenAt: null }
            : { ...next.autoInvestigate, enabled: data.autoInvestigate.enabled };
        }
        if (data.alternateDrive !== undefined) next.alternateDrive = data.alternateDrive;
        if (data.titles) next.titles = { ...next.titles, ...data.titles };
        if (data.overview) next.overview = { ...next.overview, ...data.overview };
        if (data.evals?.judge?.enabled !== undefined) next.evals = { ...next.evals, judge: { ...next.evals.judge, enabled: data.evals.judge.enabled } };
        // The Tasks that start by themselves. Their runner / model / effort (the common row's, each kind's own, the 実装 model) are
        // changed above with every other job's. What is left of a kind's patch is its permission mode, budget and 並走, which depend on the runner it ends on.
        {
          const { byKind, ...patch } = data.autoStart ?? {};
          // the fallback order is replaced whole; a runner it adds must be detected. One already in the saved
          // order may stay while it is not detected (fallbackRunner skips it), so the order can still be edited around it.
          const missing = patch.fallback?.find((r) => !sc.adapterMap.has(r) && !next.autoStart.fallback.includes(r));
          if (missing) return sc.bad(`runner "${missing}" is not installed`);
          next.autoStart = { ...next.autoStart, ...patch };
          for (const kind of AutoStartKind.options) {
            if (byKind?.[kind] === null) delete next.autoStart.byKind[kind];
            // a kind whose runner this changed is read even with no patch of its own: its mode and 並走 belong to the runner it left
            const kindPatch = byKind?.[kind] ?? (kindRunnerChanged.has(kind) ? {} : undefined);
            if (!kindPatch) continue;
            const changed = kindRunnerChanged.has(kind);
            const { permissionMode: modePatch, budgetUsd: budgetPatch, shadow: shadowPatch } = kindPatch;
            const choice: AutoStartChoice = { ...next.autoStart.byKind[kind], ...(changed ? { permissionMode: undefined } : {}) };
            const choiceRunner = (choiceFor(next, `kind:${kind}`).runner ?? choiceFor(next, "autoStart").runner)!;
            if (modePatch === null) delete choice.permissionMode;
            else if (modePatch !== undefined) {
              const modeWhy = sc.tasks.checkPermissionMode(choiceRunner, modePatch);
              if (modeWhy) return sc.bad(modeWhy);
              if (sc.adapterMap.get(choiceRunner)?.permissionModes?.find((m) => m.value === modePatch)?.danger) return sc.bad(`"${modePatch}" skips approvals and cannot be a default; choose it per task`);
              choice.permissionMode = modePatch;
            }
            if (budgetPatch === null) delete choice.budgetUsd;
            else if (budgetPatch !== undefined) choice.budgetUsd = budgetPatch;
            if (shadowPatch === null) delete choice.shadow;
            else if (shadowPatch !== undefined) choice.shadow = shadowPatch;
            // a runner change onto the kind's saved 並走 drops it, as it drops the mode; one sent with the change is checked below
            if (changed && shadowPatch === undefined && choice.shadow === choiceRunner) delete choice.shadow;
            // a shadow is another runner than the one the kind starts on, and one that is detected
            if (choice.shadow && choice.shadow !== "off") {
              if (choice.shadow === choiceRunner) return sc.bad("shadowRunner must differ from runner");
              if (!sc.adapterMap.has(choice.shadow)) return sc.bad(`runner "${choice.shadow}" is not installed`);
            }
            if (!choice.permissionMode && !choice.budgetUsd && !choice.shadow) delete next.autoStart.byKind[kind];
            else next.autoStart.byKind[kind] = choice;
          }
        }
        // The tunables: a partial patch over the saved group. Read on every use, so the next use takes the new value without a restart.
        const { quotaAndResume: qr, kernel: kn, judgeAndChoice: jc, newDefaults: nd, release: rel, cliUpdate: cu } = data;
        if (rel !== undefined) next.release = { ...next.release, ...rel };
        if (cu !== undefined) next.cliUpdate = { ...next.cliUpdate, ...cu };
        if (qr !== undefined) next.quotaAndResume = { ...next.quotaAndResume, ...qr };
        if (kn !== undefined) next.kernel = { ...next.kernel, ...kn };
        if (jc !== undefined) next.judgeAndChoice = { ...next.judgeAndChoice, ...jc };
        if (nd !== undefined) next.newDefaults = { ...next.newDefaults, ...nd };
        if (next.quotaAndResume.retryMaxDelayMs < next.quotaAndResume.retryDelayMs) return sc.bad("retryMaxDelayMs must not be shorter than retryDelayMs");
        if (nd?.scheduleCron !== undefined) {
          try {
            parseCron(nd.scheduleCron);
          } catch (e) {
            return sc.bad(String((e as Error).message ?? e));
          }
        }
        // Model prices: a blank model name is refused; null drops the row (back to pricing.json's row)
        for (const [model, row] of Object.entries(data.prices ?? {})) {
          const name = model.trim();
          if (!name) return sc.bad("model name is empty");
          if (row === null) delete next.prices[name];
          else next.prices[name] = row;
        }
        sc.db.setSetting(SETTINGS_KEY, next);
        sc.logOp(req, srv, "settings.update", { detail: { keys: Object.keys(parsed.data) } });
        // a raised limit starts the Tasks that waited for it
        if (parsed.data.maxRunners !== undefined) sc.tasks.drain();
        // the next check of the newest tag comes after the saved interval, counted from now
        if (parsed.data.release !== undefined) sc.armPromotionCheck();
        // … and the next read of the CLI distributors, as saved
        if (parsed.data.cliUpdate !== undefined) sc.armCliUpdateCheck();
        return sc.json({ ...next, runners: sc.runnerInfo(), defaults: sc.settingsDefaults() });
      }),
    },
  };
}
