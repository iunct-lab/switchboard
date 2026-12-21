# check-models — noticing when the model lists fall behind the CLIs

The model choices in the UI (the list saved on the settings screen's `モデルの選択肢`; a runner never saved there offers the bundled `CLAUDE_MODELS` in `packages/adapters/claude/src/index.ts` / `CODEX_MODELS` in `packages/adapters/codex/src/index.ts`) and the price table (`packages/core/config/pricing.json`, with rows entered on the settings screen's `モデルの価格` on top) are kept by hand (Switchboard holds no API key, so it cannot ask the vendors for a model list). When a new model ships, the lists stay behind until a person notices. `scripts/check-models.ts` notices first, and a daily schedule reports what it finds.

## What it reads

The check reads only what is on the machine — no vendor API, no API key, no network:

- **claude**: the model ids the executable carries (`Bun.which("claude")`, resolved to the real file): every `claude-<family>-<major>[-<minor>]` with any family name, so a new family needs no code change (and the older `claude-<major>-<minor>-<family>`), a dated id read as its base id. The label is made from the id (`Opus 5.5`). The executable stores its strings packed one after another, with no model table as source text, so the ids themselves are read (an older executable's table, `{id:"claude-opus-5-5",family:"opus",display_name:"Opus 5.5",…}`, reads the same way). An id the executable mentions only in its help text (`claude-opus-4`), or a non-model string of the same shape (`claude-desktop-3`), counts too, and is put in `載せない` once. The file (about 350 MB) is scanned chunk by chunk, never read into one string (reading it whole can exhaust memory on a small machine).
- **codex**: `codex debug models --bundled`, the table shipped in the binary. Without `--bundled` codex refreshes the list over the network with the ChatGPT login, so the flag is always given. Only `visibility: "list"` entries count (`"hide"` ones are internal).
- The two table readers live in `packages/core/src/model-catalog.ts`: this script and the settings screen's `CLI の表を読む` (GET `/api/settings/model-candidates`, read only when pressed — never at boot or on a timer) call the same functions.
- **the model choices** as the daemon offers them: the list saved on the settings screen, from `switchboard.db`'s settings row (read-only; the same `Settings` schema the daemon parses), else the bundled list of that runner; and from the same row the `載せない` list (`hiddenModels`), else `SHIPPED_HIDDEN_MODELS`.
- **the price table** as the daemon layers it: the rows saved on the settings screen's `モデルの価格` (the settings row's `prices`) over `pricing.json` — `~/.switchboard/pricing.json` (or `$SWITCHBOARD_HOME/pricing.json`) first, then the bundled one.
- **the ledger** in `switchboard.db`, read-only: the claude / codex model names recorded as `source = 'unpriced'` that the price table still does not price.

## What it reports

```
<runner> stale: <ids>          offered in the UI (saved list, else bundled), not in the CLI's table (an old or mistyped id)
<runner> unseen: <ids>         in the CLI's table, neither listed nor hidden (nobody has looked at it yet)
<runner> 価格表未整備: <ids>    offered in the UI (saved list, else bundled), priced by no row of the settings' prices or pricing.json
unpriced (ledger) new / unknown  past unpriced names: in the CLI's table (the price table lags) / not in it (a wrong name?)
```

"New in the CLI" is measured against the ids a person has looked at and decided to list or leave out — the model choices as above, plus the settings row's `hiddenModels` (the `載せない` list of `モデルの選択肢`), else `SHIPPED_HIDDEN_MODELS` in `packages/core/src/model-catalog.ts` (the ids the bundled list leaves out) — not against "the newest of each family": some models are left out on purpose (`gpt-5.6-terra`), and they would otherwise be reported every day. The ledger line is report only: past rows cannot be fixed.

Exit 0 = no drift / 1 = drift / 2 = cannot tell (a CLI is not installed, or its table read as empty — the CLI's format changed and the script needs fixing). The same meaning as `scripts/merge-gate.ts`.

## The schedule

The schedule runs `bun scripts/check-models.ts` once a day from the existing scheduler, as an ordinary prompt schedule (no new schedule action). Drift is not filed as a request Issue: every kind of drift is fixed on the settings screen, not in code (the model list and prices are settings, so taking a new model in is not a feature to ship), so the schedule's Task reports the drift and the person who reads it fixes it there (below). A request is for what needs a code change:

- the prompt runs the script once and reports its exit code and output
- on an exit code other than 0 or 1, or output the script's header comment does not explain, the agent does not stop at the output: it reads the script and what it reads (the CLI's version and executable, the settings, the database) to find what changed, reports the cause and the fix (which function in which file, changed how), and files one request through `scripts/setup/request_issue.sh` unless an open request has the same cause
- it changes no files

The schedule's time, runner, budget and exact prompt live in the app (the Schedules screen, `GET /api/schedules`), not here.

Registering it is a call to the running daemon, so it is done with the user's OK (decided 2026-10-01), not by the PR.

### Why not `bun test` / CI

The CLIs are not installed in GitHub Actions, so CI cannot run the check; on the machine, a failing test would stop every unrelated PR's local CI and merge whenever a CLI auto-updates. So the check runs on a schedule (decided 2026-10-01): late by at most one firing, and nothing else stops.

## Fixing drift

- `stale`: remove or fix the old / mistyped id in `モデルの選択肢` (the runner's block in the `ランナー` group) on the `設定` tab (no PR: the next run reads the saved list).
- `unseen`: press `CLI の表を読む` in `モデルの選択肢` (the runner's block in the `ランナー` group) on the `設定` tab and choose `足す` or `載せない` for each candidate (no PR: the next run reads the saved list and `載せない` list).
- `価格表未整備`: enter the official price in `モデルの価格` on the `設定` tab (no PR: the next run reads the saved prices).
- The next run confirms (exit 0).

An old CLI carries an old table, so a new model shows as "no drift" until the CLI is updated. The script does not compare versions: the daemon keeps the CLIs current and records each decision, including why a version waits or was refused ([cli-update.md](cli-update.md), `GET /api/runners/updates`).

The model list is a setting since 2026-10-27; offering a model the installed CLI carries as a candidate on the settings screen, and the `載せない` list, since 2026-11-04.
