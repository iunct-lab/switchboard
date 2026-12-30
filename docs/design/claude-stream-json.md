# Claude Code stream-json — wire notes

Switchboard starts the user's own, unmodified `claude` and never touches its credentials. As we read Anthropic's terms, using a Claude Pro / Max login this way is allowed only for the user's own, individual use (our reading, not legal advice).

Verified 2026-09-05 against Claude Code **2.1.261** by driving `claude` from Bun (`scripts` in the Phase 0 spike; recorded fixture at `packages/adapters/claude/fixtures/write-with-permission.jsonl`, outside Git; record your own outside Git with the `runner-adapter-recording` skill).

## Invocation

```
claude -p \
  --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages \
  --permission-prompt-tool stdio --permission-prompts host \
  --permission-mode <mode> [--model X] [--resume <session_id>] [--add-dir <dir>]...
```

`--permission-mode` is always passed (2026-09-07, `docs/design/permission-modes.md`). Without it `claude -p` starts in `default`
(Manual: every tool asks) and — unlike the interactive terminal — ignores `permissions.defaultMode`; an interactive
`claude` on Pro / Max / Team starts in `auto`. So the adapter's default is `auto`: Claude Code's own classifier
approves safe actions and only the uncertain ones reach the host as `can_use_tool`. Accepted values (2.1.263):
`auto | acceptEdits | default | plan | dontAsk | bypassPermissions` (`manual` is a CLI alias for `default`).

- `-p` with `--input-format stream-json` keeps the process alive for multiple user turns until stdin closes.
- The child must **not** inherit the parent's `CLAUDECODE` / `CLAUDE_CODE_*` variables when launched from inside another Claude Code session.
- A new session is given its id (`--session-id <uuid>`) by the daemon, which saves it before the process starts: a daemon that dies before the first event still knows whose the session is. A resume and a fork are not given one.
- Do **not** pass `--no-session-persistence` for a Task — its session must persist for `--resume`. The one exception is the daemon's one-off judge and suggestion turns (`runSuggestionTurn` in `packages/core/src/suggest-llm.ts` passes `StartOptions.persistSession: false`): they are never resumed, and saving them would fill `~/.claude/projects` and the recent sessions Claude Code's `/insights` reads.

## Handshake

1. Host writes `{"type":"control_request","request_id":"init-1","request":{"subtype":"initialize","hooks":{}}}`.
   Claude replies with a `control_response` carrying commands, agents, models, account, permission mode.
2. Host writes user turns: `{"type":"user","message":{"role":"user","content":"..."}}`.

Without step 1 (or without `--permission-prompt-tool stdio`) any tool that needs permission is **auto-denied** with `system/permission_denied`.

`system/permission_denied` also comes with the handshake: an Auto classifier `block` is `permission_denied` (`decision_reason_type: "classifier"`) and a failed `tool_result`, and no `can_use_tool` comes (2.1.312 and 2.1.314, recorded). From the third block in a row the call becomes a `can_use_tool` instead, with `decision_reason_type: "classifier"` and a `decision_reason` such as `3 consecutive actions were blocked. …`, the number counting up (2.1.314, recorded; [claude-otel.md](claude-otel.md)).

### Auto mode on 2.1.340: the built-in check, recorded

Recorded on 2026-12-10 with Claude Code 2.1.340, in a scratch repository, with the arguments `buildArgs` gives for `--permission-mode auto`. The recordings are in `packages/adapters/claude/fixtures/` (`auto-check-*.jsonl`), with the account's email and organization replaced. A run that was not saved is marked "one try, not saved". The variables below are set on the child only.

- **Default launch** (`auto-check-default.jsonl` with the four `telemetryEnv` variables, `auto-check-default-no-telemetry.jsonl` without; nothing else set, no gateway): a Bash call that writes a file was allowed, and no warning line came on stdout or stderr in either run. Five more default runs the same day (not saved) had no warning line either.
- **Warning** (`auto-check-warning.jsonl` with the four variables, `auto-check-warning-no-telemetry.jsonl` without): with `CLAUDE_CODE_AUTO_MODE_SERVER=0` and no gateway, one `system` line appears, with `subtype` `informational`, `tag` `auto_mode_check_ends`, `level` `warning` and a `content` that begins "Auto mode's built-in safety check ends by January 15, 2027." The adapter turns this line into no event. Through a gateway (`ANTHROPIC_BASE_URL` pointing at a local proxy, with `CLAUDE_CODE_AUTO_MODE_SERVER=0`) the same line also says "Auto mode will need a Claude model. Otherwise, use another permission mode." (in `auto-check-unchecked.jsonl`). With a gateway and `CLAUDE_CODE_AUTO_MODE_SERVER` unset, no warning line came and the proxy saw no classifier request (two tries, not saved). With `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` and no gateway, no warning came (one try, not saved).
- **Judgement that could not be made** (`auto-check-unchecked.jsonl`, gateway and `CLAUDE_CODE_AUTO_MODE_SERVER=0`): the proxy answered the classifier's requests (model `claude-sonnet-5`, system text beginning "You are a security monitor") with HTTP 500. The CLI wrote `system` `permission_denied` with `decision_reason_type: "classifier"` and `decision_reason` "Classifier unavailable", and the Bash was a failed `tool_result`. The turn then ended with `result` `is_error: true`, `subtype` `success`, `terminal_reason` `completed`, and the process exited 1. The `result` text is the model's own words, and says the check could not run; the CLI's reason is in the `permission_denied` `message`, which says that the model was temporarily unavailable (server error) and that auto mode could not determine the safety of Bash. With HTTP 400 instead (one try, not saved), the message says the request "failed with HTTP 400", the model retried once, and the turn ended the same way with exit 1. Four calls under HTTP 500 (one try, not saved) gave four denials and no `can_use_tool`.
- **Asked instead** (`auto-check-ask.jsonl`, gateway and `CLAUDE_CODE_AUTO_MODE_SERVER=0`): the proxy answered each classifier request with a valid message that had no verdict. The first two calls were `permission_denied` with `decision_reason` "Auto mode could not evaluate this action and is blocking it for safety — run with --debug for details". The third and fourth came as `can_use_tool` with `decision_reason_type: "classifier"`, and `decision_reason` "3 consecutive actions were blocked. …" and "4 consecutive actions were blocked. …". The harness answered deny, and the process exited 1 with `result` `is_error: true`.
- **Read from the CLI's strings, not observed:** the prompt "Auto mode couldn't check this action, so it needs your approval", and "auto mode's safety check does not run for this session", after which calls of the main conversation that need the check are put to the person. The strings also say that a gateway makes the session ineligible for the server-side check ("this session isn't eligible because your requests go through …"), which fits the warning above, but the server-side check's own failures were not reproduced.

Switchboard's default launch does not set `CLAUDE_CODE_AUTO_MODE_SERVER`, and the default runs above had no warning, with the four variables and without. The judgement-failure ending and the ask above came only when a classifier request was answered with an error or with no verdict through a proxy, so they are recorded as the shapes the CLI produces, not as a state Switchboard reached by default.

## Inbound messages (stdout, one JSON per line)

| type | notes | AgentEvent |
|---|---|---|
| `rate_limit_event` | `rate_limit_info.unifiedWindows.{five_hour,seven_day}.{utilization,resetsAt}` — subscription quota | `quota` |
| `system` / `init` | `session_id`, `cwd`, `model`, `permissionMode`, `claude_code_version`, tools, plugins | `session.start` |
| `system` / `status` | `status: "requesting"` etc. | `status` |
| `stream_event` | Anthropic streaming events. `content_block_delta.text_delta` carries text; `message_delta.usage` per API call | `message.delta`, `usage(turn)` |
| `assistant` | Full content blocks as they complete. `tool_use` blocks carry the final input | `tool.call` |
| `user` | `tool_result` blocks (`tool_use_id`, `content`, `is_error`) | `tool.result` |
| `control_request` / `can_use_tool` | `request_id`, `tool_name`, `input`, `description`, `permission_suggestions`, `tool_use_id` | `permission.ask` |
| `tool_progress` | A hook that runs long sends one line every 30 s (`CLAUDE_CODE_HOOK_HEARTBEAT_INTERVAL_MS` changes the interval): `tool_use_id: "hook-<Event>-<id>-heartbeat-<n>"`, `tool_name` = the hook event (`Stop`), `parent_tool_use_id`, `elapsed_time_seconds`, `heartbeat: true`. No flag is needed (`--include-hook-events` is not passed, and no hook start / end line arrives without it). It carries no start time. Verified on 2.1.332 with a `Stop` hook of `sleep 25` and a 5 s interval (5 lines). A `tool_progress` line without `heartbeat: true` is dropped | `hook.progress` |
| `result` | `total_cost_usd`, `usage`, `modelUsage{model:{costUSD,contextWindow,...}}`, `is_error`, `subtype`, `permission_denials`, `duration_ms` | `usage(reported)`, `session.end` |

## Outbound messages (stdin)

- User turn: `{"type":"user","message":{"role":"user","content":"..."}}`. A text that is not the person's (another task's `ops-kit task send`, or the daemon's own resume or follow-up) carries `"isSynthetic":true` before `message`: `{"type":"user","isSynthetic":true,"message":{"role":"user","content":"..."}}`. `userMessageLine(text, {synthetic: true})` writes it; the person's own turns and the first prompt of a plain start do not carry it. In the session log (`~/.claude/projects/<dir>/<session>.jsonl`) the `isSynthetic` key is not kept: on 2026-12-15 with Claude Code 2.1.346 (the same form appears in logs written by 2.1.341 and 2.1.345), such a line's text starts with the prefix `[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`, and the person's lines do not get that prefix. Recorded with Claude Code 2.1.341 on 2026-12-10 (`claude -p`, `--permission-mode default`, haiku, telemetry off as Switchboard sets it; `fixtures/synthetic-user.jsonl`, outside Git, account values replaced):
  - Mid-turn: a synthetic line sent while a `Bash` call ran (25 s) did not end the turn. The Bash finished, the turn went on with no new `system/init` before its `result`, and the final answer followed the line's instruction (`DONE` then `MANGO`).
  - After a `result`: a synthetic line starts a new turn (a new `system/init`, an assistant reply, then `result`). It reaches the model: a later ordinary turn asked which word the note had asked for answered with its word. Whether the model follows it varies: in the kept run it wrote the word; in an earlier run that was not kept as a fixture it declined, saying the text was not confirmed as the user's. What the runner does with the mark is its own decision; Switchboard only guarantees that the line carries it.
- Allow: `{"type":"control_response","response":{"subtype":"success","request_id":R,"response":{"behavior":"allow","updatedInput":<input>}}}`
- Deny: `... "response":{"behavior":"deny","message":"..."}`
- Decline an `AskUserQuestion` (verified 2026-11-05 on 2.1.318, `fixtures/question-tool.jsonl`, outside Git; record your own outside Git with the `runner-adapter-recording` skill): it arrives as a
  `can_use_tool` like any other tool (`requires_user_interaction: true`, in every permission mode) with
  `input.questions[] = {question, header, options[{label, description}], multiSelect}`. The adapter does not ask for an
  approval: it emits `question.ask` (the questions; `header` / `description` absent → null, `multiSelect` absent → false)
  and at once answers a deny whose message is `QUESTION_DEFERRED_REPLY` ("recorded and shown to the user … end your turn
  now with one short line …"). Claude ends the turn with one line and `result` success; the daemon marks the Task as needing
  action, and the person's answers come back as the next user message. No `interrupt` follows the deny:
  with one the turn ends `error_during_execution` (2026-10-29). The older way — the answers riding on an allow as
  `updatedInput.answers`, with the process kept waiting — is not used.
- Interrupt: `{"type":"control_request","request_id":"int-1","request":{"subtype":"interrupt"}}`
- Switch mode (verified 2026-09-06 on 2.1.263, no model call involved): `{"type":"control_request","request_id":"mode-1","request":{"subtype":"set_permission_mode","mode":"acceptEdits"}}`
  → `{"type":"control_response","response":{"subtype":"success","request_id":"mode-1","response":{"mode":"acceptEdits"}}}` followed by
  `{"type":"system","subtype":"status","status":null,"permissionMode":"acceptEdits",…}` (mapped to `status: permission mode: acceptEdits`).
  An unknown mode answers `{"subtype":"error","error":"Cannot set permission mode: must be one of acceptEdits, auto, bypassPermissions, default, dontAsk, plan"}` (a `status` note in the transcript).

## Cost model

- `result.total_cost_usd` is computed at API list price even on a subscription. Switchboard shows it as **API-equivalent** cost.
- `total_cost_usd` and `modelUsage` (per model: `costUSD`, `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`; no 1-hour cache split) are the **session's running totals**, not the turn's: they grow over the turns of one process and carry on after `--resume` (recorded with Claude Code 2.1.311, `fixtures/resume-cost.jsonl`: two Haiku processes of one session, the second `--resume`d — its `total_cost_usd` includes the first's). `modelUsage` includes subagents' models. `result.usage` counts this process only and leaves subagents out. The parser emits one `usage(reported, cumulative: true)` per model of `modelUsage` (none when it is empty, as on a missing session); the Ledger books the difference from the previous total (2026-10-24).
- `rate_limit_event` gives the subscription's real constraint: 5-hour and 7-day window utilization.

## Resume (verified 2026-09-05)

Recorded fixtures (outside Git; record your own outside Git with the `runner-adapter-recording` skill): `fixtures/resume-turn.jsonl` (same session id re-announced by `system/init`, answer drawn from the earlier process) and `fixtures/resume-missing.jsonl` (`--resume` of an unknown id).

- The process does **not** exit after `result`; it waits for more user turns on stdin. Ending stdin does not make it exit promptly either — the daemon ends stdin and kills after a 5 s grace period (`RunnerSession.close()`). The runner is spawned as the leader of its own process group (`detached`) and every kill goes to the whole group (SIGTERM, then one SIGKILL once the runner has exited), so its tool shells and MCP servers do not outlive it.
- The daemon therefore keeps a finished process for `SWITCHBOARD_RUNNER_IDLE_MS` (default 10 min; a negative value keeps processes until shutdown; non-numeric values fall back to the default) for quick follow-ups, then releases it. Not while the process still has background jobs: `system/background_tasks_changed` (verified on 2.1.311, `tasks` = the jobs left, sent when a `run_in_background` shell or a Monitor starts or ends) maps to `background {count}`; a count above 0 holds the release (and counts as activity for the EC2 setup's idle stop), 0 starts the clock. A job's `task_notification` makes the process start a turn on its own (a new `system/init` with no user message); the daemon treats that turn as in flight (`running`) like a sent one, so the release never kills it mid-command. A follow-up that arrives while a release is in progress waits for it, so one session id never has two processes. At daemon shutdown idle processes are killed immediately (no grace). A crash (`uncaughtException` / `unhandledRejection`) goes through the same stop, capped at 20 s (a running Codex turn waits up to 8 s for the interrupt and 3 s for close before its group is killed), before exit 1. Later turns spawn `claude --resume <session_id>`; the conversation context comes from `~/.claude/projects/...`, so this survives a daemon restart.
- A missing session: exit code 1, stderr `No conversation found with session ID: …`, and one `result` line with `subtype: "error_during_execution"`, `is_error: true`, zero usage. The parser turns the `result` line into `session.end(error)`. If the process dies with a non-zero code and **no** `result` line, the adapter drains both pipes (bounded) and emits `error` with the stderr text; the daemon then appends `session.end(error, "runner exited (n)")`. Either way the transcript shows why.
- `error` events never change the task status by themselves; `session.end` (or the exit handler) does. A recoverable mid-turn error therefore cannot stick over a later `session.end(ok)`.
- `system/init` is emitted again for every turn (also inside a live process), always with the same `session_id`.

Eval log (real Claude Code 2.1.261, model `claude-haiku-4-5-20251001`): task "Remember the secret word: pelican" → daemon stopped → new daemon, `POST /api/tasks/:id/send` "What was the secret word?" → `--resume` process answered `pelican`; ledger recorded both turns under the same task.

### Fork from a past turn (recorded on 2.1.314, 2026-10-31)

`--resume <session_id> --fork-session --resume-session-at <uuid>` starts a new session holding the conversation up to and including that message; the source session is unchanged. `--resume-session-at` is not listed in `--help`, so the behaviour is pinned by a recording, `fixtures/fork-turn.jsonl`: two Haiku turns (a password, then a changed password), then a process forked at the first turn, then the source resumed. The fork gets a new `session_id` in `system/init` and answers the first password; the source keeps its id and still answers the second. `fixtures/fork-turn-tool.jsonl` is the same with a first turn that calls a tool: forking at its last `assistant` line keeps the tool's result. `forkMinVersion` on the adapter is the version recorded.

`<uuid>` is the `uuid` of the turn's last top-level `assistant` line, the same value as the line's `uuid` in the transcript. The parser carries it as `session.end.turn`. Lines with `parent_tool_use_id` are a subagent's and live in a transcript of their own, so they do not count. A turn with no `assistant` line has no `turn`.

## Session log (`~/.claude/projects`) — reading terminal sessions (2026-09-09)

Verified 2026-09-09 against logs written by Claude Code **2.1.263** (interactive terminal and `claude -p` alike). Mapping in
`packages/adapters/claude/src/history.ts`; recorded shape in `fixtures/terminal-session.jsonl` (values sanitized; outside Git; record your own outside Git with the `runner-adapter-recording` skill).

Claude Code appends every session to `~/.claude/projects/<dir>/<sessionId>.jsonl`, where `<dir>` is the cwd with every
character outside `[A-Za-z0-9]` replaced by `-` (`/home/user/my_repo` → `-home-user-my-repo`). Subagent transcripts live in
`<sessionId>/subagents/` and are not read. This is the folder `--resume` reads from, so it is also where a session that was
run in a terminal can be picked up from after the fact.

| record | notes | AgentEvent |
|---|---|---|
| `entrypoint` (on `user` / `assistant` / `attachment` / `system`) | `cli` = the terminal, `sdk-cli` = a host driving `claude -p` (Switchboard). Only `cli` records are terminal history; a host records its own session live | — |
| `user`, string content, `promptSource: typed \| queued \| suggestion_accepted` or `origin.kind: human` | what the person typed. `promptSource: system` (task notifications), `isMeta` (`<local-command-caveat>`), `isCompactSummary` are Claude Code's own text | `message.delta(user)`; the first one also `session.start` |
| `user` with neither field | older versions and local-command bookkeeping: plain text (a slash command) is the person's; `<bash-input>` / `<bash-stdout>` / `<command-name>` / `<local-command-stdout>` are not | `message.delta(user)` or nothing |
| `assistant` with `message.model: "<synthetic>"` | text Claude Code wrote itself (a session-limit banner); zero usage | `error`, and `session.end(error)` when it stops the turn |
| `assistant` | one record **per content block**, all with the same `message.id`, `stop_reason` and `usage`. `text` → text, `tool_use` → tool row, `thinking` → dropped | `message.delta(assistant, messageId)`, `tool.call`, one `usage(turn)` per message id |
| `user` with `tool_result` blocks | `tool_use_id`, `content`, `is_error`; a successful Write / Edit result also yields `artifact(diff)` | `tool.result` |
| `user` text block `[Request interrupted by user…]` | Esc in the terminal | `session.end(aborted)` |
| `stop_reason: end_turn` / `stop_sequence` / `refusal` | the turn is over once a record of **another** message follows (blocks of one message arrive together), or at end of file; a message whose end was emitted cannot end the turn again when a late block of it arrives. `max_tokens` does not end the turn | `session.end(ok)` (`error` for refusal), stamped with the stopping record's time |
| `ai-title` | Claude Code's generated session title (repeated; the last one wins) | task title |
| `permission-mode` | mode changes; a typed prompt also carries `permissionMode` | task permission mode / `session.start.permissionMode` |
| `cost-state` | cumulative `totalCostUSD` and per-model tokens, written when the session ends. Not used: cumulative, not incremental; and priced with Claude Code's internal rates, which differ from `pricing.json` | — |
| `attachment`, `system/turn_duration`, `queue-operation`, `file-history-*`, `mode`, `atis-latch`, `bridge-session`, `last-prompt`, `pr-link` | UI state and bookkeeping | — |

There is no `result` line and no `rate_limit_event` in the session log; cost is computed per assistant message from the price
table (`usage(source: turn)` → ledger `priced`). `cost-state` is Claude Code's own figure for the whole session and is
kept only as a reference in the docs.

The parser state (`ClaudeHistoryState`) can be serialized (`serializeHistoryState`) and restored, so a log that is still
being written can be read in slices — across daemon restarts too — without re-announcing the session or counting a
message's usage twice when its blocks straddle a slice.

## Reading the runner's records for usage

`packages/adapters/claude/src/usage-log.ts` implements `RunnerAdapter.usageLog`: it lists the session files under `~/.claude/projects` (`<project>/<session>.jsonl`, and `agent-*.jsonl` at any depth under `<project>/<session>/subagents/`) and returns the API responses in the lines from a byte offset on. The record's shape, as Claude Code 2.1.x writes it:

- One API response is one `message.id`. Its content blocks are logged as one record each, and each repeats the same `usage`; the reader counts the first record of the id and skips the repeats, also when a read ends between them (the state keeps the last id).
- A fork copies the parent's records into the new session file with the same `message.id`, marked by a `requestSessionId` that differs from `sessionId`; such a record is a copy and is not returned. The response is counted in the session it came from.
- A subagent's records carry the parent's session id. Not every one of them has `isSidechain`, so the reader marks a subagent by `isSidechain` or by its file path.
- A record whose model is `<synthetic>` (Claude Code's own banner) or missing is not a response.
- The records hold account and organization ids (`session-owner` lines and fields on each record). The reader does not return them.
- A `cost-state` record holds the running total that `--resume` goes on from. Claude Code writes it when it exits by itself, and not when it is killed (measured on 2.1.358). It has no time of its own; the reader gives it the time of the newest record before it (`saved`).
- Calls that write no assistant record (for example, context compaction) cannot be read from here.
