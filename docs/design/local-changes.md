# Local changes: review and merge without a forge

A workspace whose backlog is kept in Switchboard only, and whose repository has no remote, can still go from a request
to a merge into `main`: a Task's branch becomes a *change* kept in Switchboard instead of a pull request, the main reviewer
reviews it, the local CI and the merge gate judge it by the same rules as a PR, and a script merges it the way GitHub's
Rebase and merge does. Nothing calls GitHub, fetches or pushes (the setting below is the one place a push goes out).

## Which workspaces

- The backlog is kept here (the workspace's `backlog` is `switchboard`), and
- the kit's `forgeOf` (`ops-kit/src/forge.ts`) names the app's own service, `app` (`LOCAL_SERVICE`): the checkout has
  neither a `forge` in `ops.config.json` nor an `origin` (`forgeOf` refuses `{ "service": "app" }` on a checkout with an origin).

A GitHub workspace (or any with a remote) also keeps its changes in the app when its setting `localChanges` (default off) is on: its branches are pushed to the origin, its Issues stay where they are, and the stage prompts get `localForge` and `push` from `changesInApp` (`backlog-local.ts`). The setting is refused without an origin (422), when turning it on while a PR is open (409), while a merge made during a GitHub outage is still on the base unreported (409: send it with forge-resync and run its report first), and when turning it off while a change is open (409).

The stage prompts of such a workspace (`buildStartPrompt`'s `localForge`, `packages/core/src/backlog-prompt.ts`) tell the Task
to use changes instead of PRs, and each delivery skill has a `ローカルの変更では` paragraph next to the step it replaces.
Any other workspace with a remote keeps its PRs.

## The change

A change is a stored backlog Issue with a `change` field: `{ head, base, mergeCommit, mergedAt, reviewedHead }`, `head` and `base`
being branch names. It is numbered with the Issues, as GitHub numbers pull requests. There is no new table or
endpoint:

| What | How |
|---|---|
| Make one | `POST /api/backlog` with `change: { head, base }` (`ops-kit backlog create --head <branch> --base main`). Refused on a workspace that syncs with GitHub (422), when a branch is not in the checkout (422), when `head` is `base` (422), or when the same `head` already has an open change (409) |
| Read one | `GET /api/backlog/:number`: the Issue, its comments oldest first, and `changeRefs` — the branches' tips read by `git rev-parse` at each read (they are never stored: they move with every commit) |
| List them | `GET /api/backlog`'s `changes`: every open one, and each workspace's newest 10 closed |
| Comment | `POST /api/backlog/:number/comment` (`ops-kit backlog comment`): the review summary, the triage table, and the marks |
| Merge | `PATCH /api/backlog/:number` with `state: "CLOSED"` and `change: { mergeCommit, mergedAt, reviewedHead }` (only together; `reviewedHead` is required, a 40-digit sha). A merged change keeps its first record: a different one is refused (409), the same one again changes nothing. A closed change is not opened again: make a new one |

The Backlog screen shows a `変更` section when a change is open (the closed ones are folded). A row opens in place with
the tips, the marks (the newest main review, the newest local CI result, the rechecks of the head; whether they count
is the merge gate's), the body and every comment (`apps/web/src/changes.ts`).

## Review

As for a PR, the main reviewer the review setting (`reviewRunner`) names reviews (`cross-runner-review`), with a worktree of the branch instead of a clone,
`git diff main...<branch>` as the diff and `ops-kit backlog view <change>` as the description. The summary is one
comment whose first line is `[<runner>] review`. There are no review threads: the triage of each finding and its reply go
in one comment as a table.

## Local CI

`bun scripts/local-ci.ts --change <n>` runs the same steps as for a PR: the head merged into the base's tip in a
throwaway worktree. The result's first line is the same `[local-ci] pass|fail <head> base=<base>`, posted as a comment
on the change through the `app` row of `reportResult`'s services (`ops-kit/src/forge-app.ts`). It re-reads the change
before posting and posts nothing if the head moved; if only the base moved, it posts with the base it ran on, and the
merge gate does not count that pass (it asks for a run on the base's current tip). A pass of the same head and base is not run again (`--force`).

The steps are read from `ops.config.json`'s `ci.steps` in the checkout; without that key they come from
`.github/workflows/ci.yml`. With neither, it exits 2 with one line naming where they go and posts nothing. A repository
with no test files gets `テスト: なし` in the result.

## Merge gate

`bun scripts/merge-gate.ts --change <n>` judges with the same `judge` as a PR. Only the facts are read differently
(`readChange`): files and lines from `git diff --numstat`, the newest author date from `git log`, conflicts from
`git merge-tree`, the marks from the change's comments, no threads. A local CI pass counts only for the current head
**and** the base's current tip: there is no tag CI after a local merge to catch two changes that break together. Large
changes stop as for a PR: `[再チェック <kind>]` is lifted by a `[recheck] <kind> pass <head>` comment on the change,
and `[聞く]` (the gate scripts themselves) waits for the person.

## Merge

`bun scripts/local-merge.ts <n>` judges again, then rebases the branch onto the base's tip in a throwaway worktree (no
merge commit, author dates kept), fast-forwards the base (only from the tip it judged; a dirty worktree of the base
stops it), deletes the branch (only at the head it judged), closes the change with its merge commit and closes the
Tasks it names (`Backlog-Task: n`, `Closes #n`, the branch `sb/<n>-`). Anything that stops before the base moves
changes nothing. After that, what is left is reported and the base stays.

With the setting `localChanges` (a workspace with an origin that keeps its changes in the app), the merge goes to origin
too. Before the rebase, `git ls-remote origin refs/heads/<base>` is read: an answer that is not an ancestor of the judged
base stops the merge with both shas, nothing changed (a missing object counts as not an ancestor; no answer goes on). The
outage is not asked. The Tasks close at once. After the record, the base is pushed as a fast-forward
(`git push origin <tip>:refs/heads/<base>`, never a force), and only when every commit origin lacks belongs to a
`[local-merge]` record (a commit made on the base by hand is not sent: exit 1, the merge is kept). Git's refusal of a push
that is not a fast-forward stops with the same line and keeps the merge; another failure (the network, a hook or a rule
of origin) leaves the merge, names what is unsent, and `bun scripts/local-merge.ts --push` sends it later (only from the
workspace's own repository: elsewhere it exits 2). Once origin has a merge, its change is marked reported, so forge-resync
has nothing to send for it; until then the app keeps listing it past its newest 10 closed changes. The work branch leaves
origin once the judged commits are there.

## End to end

`bun scripts/local-change-e2e.ts` runs all of the above on a fake-runner daemon in a temporary directory: a request, a
PBI and its Task, the stage prompt, a branch with two commits, the change and its review, then `local-ci.ts`,
`merge-gate.ts` and `local-merge.ts` as child processes with a `gh` on PATH that fails if called. It prints each stage
and `ok`. `SCREENSHOT=<file.png>` (after `bun run --cwd apps/web build`, with Chrome) also saves the Backlog screen with
the change opened. The check with a real runner is the person's.

## Out of scope

- Stacked branches: one branch at a time, merged before the next is cut from `main`.
- Moving a workspace's changes to GitHub when its sync is turned on.
- Several people and permissions: one user.
