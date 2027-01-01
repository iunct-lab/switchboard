# device-auth (receiving the approval of an unattended run on screen)

When an unattended Task needs a cloud approval (an SSO device code or the like), its URL and code are shown on the Task's screen, and when the user approves in their own browser the Task goes on (decided 2026-10-08). The values are not left in Issues, PRs or stored records.

Reason: if the only way an unattended agent can tell the user something is an Issue, it will write the device code and the approval URL in an Issue comment ([secret-guard.md](secret-guard.md)). With only a rule not to write the values, a Task that needs approval stays stopped until the user resumes it in an interactive session.

This is a different route from the runner's own login (`packages/core/src/runnerlogin.ts`). There the daemon runs the runner's login command. Here the code is printed by a command the agent runs inside a Task.

## Route

```
agent ──(shell)──> device-auth -- <command>                  ops-kit/bin/device-auth (ops-kit/src/device-auth.ts)
                              │  extracts the URL and the code from the output. Masks them in the output returned to the agent
                              │  POST / DELETE  $DEVICE_AUTH_URL (key = the contents of $DEVICE_AUTH_TOKEN_FILE)
                              v
daemon     /api/tasks/:id/device-auth                        packages/core/src/deviceauth.ts (an in-memory Map and timers)
                              │  WS: { type: "task.deviceAuth", taskId, auth | null } (not an event)
                              v
screen     the card on the Task's screen                     apps/web/src/components/DeviceAuth.tsx
```

| Part | Where | Role |
|---|---|---|
| Helper command | `ops-kit/bin/device-auth [--expires-in <seconds>] -- <command...>` | Runs the command as a child process and reads the output line by line. When a URL and a code appear (the same rule as `runnerlogin.ts`: an `XXXX-XXXX(X)` outside a URL, or `user_code=` in a URL), it POSTs. Until the command ends, the values found are replaced in the output with `[画面に表示]`, and lines that `findSecrets` hits are masked too. When the command ends it DELETEs and returns its exit code; on expiry it stops the command, DELETEs and exits 124 |
| Destination | `startSession` in `packages/core/src/tasks/sessions.ts` | Adds `DEVICE_AUTH_URL=http://127.0.0.1:<port>/api/tasks/<id>/device-auth` and `DEVICE_AUTH_TOKEN_FILE=<the API key file>` to the runner's environment (`StartOptions.env`; the same channel as the `PATH` of the front of `gh`) |
| Container | `DeviceAuths` in `packages/core/src/deviceauth.ts` | One per Task. A non-`https:` URL, a code over 64 characters, or an expiry outside 1 to 900 seconds gets 400. It is removed on expiry, DELETE, or the Task's end (`onTaskEnd`), and `auth: null` is sent to the screen |
| Screen | `apps/web/src/components/DeviceAuth.tsx` | "`<ホスト> で承認してください`", the link to the approval page, the code and a copy button, the remaining time, and the command. It removes itself at `expiresAt` |
| API | `GET / POST / DELETE /api/tasks/:id/device-auth` | POST is accepted only for a Task whose runner is running (an ended Task gets 409) and only within the person's signal, or as the code that follows a URL shown alone (otherwise 409 `not armed`). A POST with `{"probe":true}` (no value) asks the same question for a code that comes before its URL: it answers 200 or 409 and records nothing. An error response does not include values from the body |

No approve button is placed. The user approves in their own browser, and Switchboard holds no cloud credentials ("No keys" in the README's Design rules).

## Logging in all at once

When several Tasks are stopped waiting for an SSO login, the user logs in just once from the card of the group on the awaiting-decision screen (the `SSO・配備のまとまり` section, which gathers SSO login waits and deploy refusals across Tasks and workspaces into one card per kind; `packages/core/src/approval-batch.ts`). "`ログインする`" sends the continuation only to the oldest Task, and the code of that Task's `device-auth` is also shown on the group's card with the same component as the Task's screen (`DeviceAuth.tsx`). Once that Task has moved on, only the continuation is sent to the remaining Tasks, and they are not made to log in again. The press is also the person's signal for that one Task: its command may show the code only within 300 seconds of the press (see [Showing a code only after the person's signal](#showing-a-code-only-after-the-persons-signal)).

Premise: runners run as the same OS user and in the same environment as the daemon, so one Task's login stays in the machine's SSO cache, and until its expiry the other Tasks use the same cache. The adapters pass the daemon's environment to the child as it is (`childEnv`, [`packages/adapters/claude/src/index.ts`](../../packages/adapters/claude/src/index.ts) and [`codex`](../../packages/adapters/codex/src/index.ts); only Claude Code's own marker variables are removed, and neither `HOME` nor `AWS_*` is changed), and all that is added to a Task's environment is `StartOptions.env` of `startSession` (`DEVICE_AUTH_URL` and the like). In a setup where the runner changes `HOME` or `AWS_*` per Task (a different user, a container), this premise does not hold, and the remaining Tasks stop again by themselves (they return to the group, so it can be pressed again). Switchboard holds no AWS credentials and does not log in on their behalf.

## Showing a code only after the person's signal

A Task often reaches a login while nobody is at the screen. Its code then lasts its 600 seconds unseen, the command ends with exit 124, and the Task stops; when the person comes back, a new code is approved within tens of seconds. In the week of 2026-12-07 to 2026-12-14, nine logins across at least six Tasks ended this way, each costing the person a reply, a new code and another wait. What was lost was the person's first look, not the approval. So a Task's command shows a code only right after the person did something for that Task on the screen.

Each Task carries the person's signal in memory for 300 seconds (`ARMED_SEC`). These are signals, each only when the request comes in as the screen's (`screenLook`):

- a reply the person sends to the Task, on the Task's screen or as an answer on the awaiting-decision screen (including an answer the person saves as a policy at the same time; a reply that names a sending Task, or an answer a saved policy gives later, is not one of its own)
- a reply another Task sends, while that Task still holds a signal: the receiver gets the time the sender has left (it is not extended, and a longer signal of the receiver stays)
- an allow the person gives to the Task's permission request, on the Task's screen or on the approval card of the awaiting-decision screen (a deny, an allow a saved policy gives, an allow over the WebSocket, and a bare call's allow are not)
- `今すぐ再開` pressed for the Task
- a press of `ログインする` in the SSO batch, for the one oldest Task it sends on, and the approval of a deploy in the batch, for each Task the person chose
- a Task the person starts from the screen (the new-Task form and the buttons that start a Task, such as a backlog stage, a schedule's `今すぐ実行`, feedback, or adding and removing a work machine), and a stage Task that the person's answer to a question starts

These continuations are not signals: a dependency resolved or a usage-limit resume that the daemon sends by itself, a reply from another Task that holds no signal, and the "login done" sends to the rest of a batch. A command that asks to show a code without a fresh signal gets 409 `not armed`, nothing is shown, and `device-auth` stops the command. When a command prints its URL first and its code later, the code that follows that same URL and command needs no new signal; any other code does.

The 300 seconds are for the path from the person's action to the command, which is expected to take well under a minute. A signal from hours earlier does not show a code that no one is waiting for. The signal runs out by itself; it is not cleared when the runner's process is let go, because delivering the person's reply can do that.

The signal is not a security boundary. It is set by the daemon's loopback routes, and a Task of the same OS user can reach those routes (the trust in loopback in the `前提` section of CLAUDE.md). The rule moves the time a code is shown to when the person is there; it does not stop a Task that wants to show one.

Options that were considered and not taken:

- **The daemon runs the login command itself when the person asks for a new code.** The command is the Task's, and running it outside the Task would make Switchboard log in on the person's behalf, which it does not do (see "No approve button is placed" above). The `ログインする` press already brings the Task's own command to the screen within seconds.
- **A longer wait.** The default 600 seconds already equals the longest single shell call of a runner, and the code has its own lifetime set by the provider, so a longer wait cannot keep a code alive until the person is back.
- **A GET query before running the command.** The POST is already the check. A query before it reads the same state, which can change between the two calls, and it adds a round trip to every command that never shows a code (one that is already logged in).

## Why the values do not remain

- **The agent does not see the values**: `device-auth` masks the command's output before returning it. There is no source for the values to enter the agent's conversation, the tool results (the events in the DB), or the text it writes to an Issue
- **Nothing goes into the DB**: the daemon keeps them in memory only. There is no table or migration. Disappearing on a restart is fine (the code expires in 10 to 15 minutes)
- **WS messages are not stored**: `task.deviceAuth` is not an event, so it does not enter `events` and is not carried on `task.updated`. The screen does not put it in `localStorage` or a Service Worker either
- **No new key is added**: no per-Task token is made. The runner can already read the API key file as the same user as the daemon, so only the file's location is passed

## Expiry

- The default is 600 seconds. `--expires-in` (1 to 900) only when the CLI shows a different expiry. The expiry is not read from the command's output (its form differs by CLI)
- The expiry counts from the start of the command, and the POST's `expiresInSec` is the remaining seconds (so the screen's remaining time and `device-auth`'s expiry agree)
- On expiry, interruption, or a failed hand-over, the command and the descendants it started (`pgrep -P`) are stopped
- If only a URL appears and the code does not come for 1 second, it is sent with the URL only (the flow where the page shows the code itself). If the code comes later, it is sent again with the code

## What it does not stop

- **When the command is run directly without `device-auth`**: the values enter the agent's output. If it then tries to write them to an Issue or PR, the front of `gh` stops it, and what was already written is found by `scan-issues` ([secret-guard.md](secret-guard.md)). The rule is in the shared skill `issue-workflow`, `Issue・PR・コメントに書かない値`
- **That a false URL can be shown on screen**: the URL is what the command the agent ran printed. The daemon accepts only `https:`, but it cannot choose where the URL leads. So the card uses the host name as its heading and also shows the original command. The user judges the approval by whether it is a login page they know
- **Whether the destination is loopback**: `device-auth` sends the code and the daemon's key (the contents of `DEVICE_AUTH_TOKEN_FILE`) to the destination of `DEVICE_AUTH_URL`. It does not check that the destination is loopback. The one who passes the value is the daemon (its own loopback address), and only a Task of the same OS user can rewrite it. That Task can also read the key file directly, so checking would protect nothing more (the trust in loopback in the `前提` section of CLAUDE.md). The same goes for the destination of sb-rescue (`SWITCHBOARD_RESCUE_URL`), which the daemon calls with the key at promotion, and sb-rescue passes it when it starts the daemon
- **When `DEVICE_AUTH_URL` is absent** (run outside Switchboard, or the daemon is old): `device-auth` exits 2 without running the command. The agent shows no values, asks in the Task's conversation, and stops
- **When no person's signal has come** (the daemon answers 409 `not armed`): the command and what it started are stopped, nothing is shown, and `device-auth` exits 75 with a message on stderr saying what to do. The Task stops on auth and waits for the person's reply or a press of `ログインする`. The rule is in [Showing a code only after the person's signal](#showing-a-code-only-after-the-persons-signal)

## How to check

`packages/core/src/deviceauth.e2e.test.ts`: a fake runner runs a fake login through `device-auth`, and the test checks that the values reach the screen (API and WS), that approval moves the Task on and only the exit code reaches `gh`, that expiry gives `auth: null` and exit 124, and that no value is in any table of the DB or in other WS messages. The unit tests are `deviceauth.test.ts` (daemon), `ops-kit/src/device-auth.test.ts` (helper command) and `apps/web/src/deviceAuth.test.ts` (screen).
