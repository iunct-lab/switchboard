# Local changes: review and merge without a pull request

A workspace whose backlog is kept in Switchboard, or whose GitHub repository is kept as the place main is pushed to, can
go from a request to a merge into `main` without a pull request: a Task's branch becomes a *change* kept in Switchboard
instead of a PR, the main reviewer reviews it, the local CI and the merge gate judge it by the same rules as a PR, and a
script merges it the way GitHub's Rebase and merge does. Nothing calls GitHub. Two pushes go to a remote, and only the
ones this document names: a workspace's work branch is pushed to its origin as a copy, and, with the setting
`localChanges`, the merged `main` is sent to origin (see "Sending main to origin").

## Which workspaces

A workspace's changes are kept in the app in one of two ways.

- No remote: the backlog is kept here (the workspace's `backlog` is `switchboard`), and the kit's `forgeOf`
  (`ops-kit/src/forge.ts`) names the app's own service, `app` (`LOCAL_SERVICE`). The checkout has neither a `forge` in
  `ops.config.json` nor an `origin`; `forgeOf` refuses `{ "service": "app" }` on a checkout with an origin.
- With an origin: the workspace's setting `localChanges` (default off) keeps its changes in the app. Its Issues stay where
  they are, the work branch is pushed to origin as a copy, and the merged `main` is sent to origin. The stage prompts get
  `localForge` and `push` from `changesInApp` (`backlog-local.ts`). This setting is the only way to choose the app's
  changes for a checkout with an origin, so a `forge: app` in `ops.config.json` is refused there.

The default is the PR path: a workspace with an origin keeps its PRs until its setting is turned on. The setting is
refused without an origin (422), when turning it on while a PR is open (409), while a merge made during a GitHub outage is
still on the base unreported (409: send it with forge-resync and run its report first), and when turning it off while a
change is open (409). So a workspace switches only when it has no open PR or change.

The stage prompts of such a workspace (`buildStartPrompt`'s `localForge`, `packages/core/src/backlog-prompt.ts`) tell the
Task to use changes instead of PRs, and each delivery skill has a `ローカルの変更では` paragraph next to the step it
replaces. Any other workspace with a remote keeps its PRs.

## The change

A change is a stored backlog Issue with a `change` field: `{ head, base, mergeCommit, mergedAt, reviewedHead }`, `head` and `base`
being branch names. It is numbered with the Issues, as GitHub numbers pull requests. There is no new table or
endpoint:

| What | How |
|---|---|
| Make one | `POST /api/backlog` with `change: { head, base }` (`ops-kit backlog create --head <branch> --base main`). On a workspace that syncs with GitHub, made only with its setting `localChanges` on, or as a stand-in for a pull request while GitHub is out of use (409 otherwise). Refused when a branch is not in the checkout (422), when `head` is `base` (422), or when the same `head` already has an open change (409) |
| Read one | `GET /api/backlog/:number`: the Issue, its comments oldest first, and `changeRefs` — the branches' tips read by `git rev-parse` at each read (they are never stored: they move with every commit). With `change=1`, `changeTasks` (the Issues it closes, by the same reading as the merge: `Closes #n`, `Backlog-Task: n`, the branch `sb/<n>-`, with each one's title and parent PBI) and, with `diff=1` too, `diff`: the files and their patches, read from git when the page is opened (`base...head` while open; once merged, the `base tip` of the merge records that name its merge commit, and no diff when they disagree on the base; the paths and counts come from `git diff -z --numstat`, not from the patch headers). `diff=1` without `change=1` is 400 |
| List them | `GET /api/backlog`'s `changes`: every open one, and each workspace's newest 10 closed. Each row carries `tasks` (the Issues it closes), so a Task's row can name its change without a read per change. `syncs[].unsent` says how many merged commits origin does not have yet |
| Comment | `POST /api/backlog/:number/comment` (`ops-kit backlog comment`): the review summary, the triage table, and the marks |
| Merge | `PATCH /api/backlog/:number` with `state: "CLOSED"` and `change: { mergeCommit, mergedAt, reviewedHead }` (only together; `reviewedHead` is required, a 40-digit sha). A merged change keeps its first record: a different one is refused (409), the same one again changes nothing. A closed change is not opened again: make a new one |

The Backlog screen shows a `変更` section while the workspace keeps any change (the closed ones are folded under it while a change is
open, and shown unfolded when none is; with no change at all there is no section). Each row is named `L<n>`, and opening it goes to the change's own page,
`/backlog/<workspace id>/changes/<n>` (the URL opens the same page). The page (`apps/web/src/components/ChangePage.tsx`)
shows the title, the state, `head → base` with the tips, the marks (the newest main review, the newest local CI result,
the rechecks of the head; whether they count is the merge gate's), the Tasks it closes with their parent PBIs, the body,
the diff (one fold per changed file; a file with more than 500 changed lines starts closed, and a diff that cannot be
read says why) and every comment, newest first. The list keeps each workspace's newest 10 closed changes; an older one
is opened by its URL.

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

A Task asks for the run as a job of the app (`ops-kit job request local-ci <n> --change`), and the job's result is the record the
merge gate counts. A run from a terminal leaves no record and counts for nothing.

The steps are read from `ops.config.json`'s `ci.steps` in the checkout; without that key they come from
`.github/workflows/ci.yml`. With neither, it exits 2 with one line naming where they go and posts nothing. A repository
with no test files gets `テスト: なし` in the result.

## Merge gate

`bun scripts/merge-gate.ts --change <n>` judges with the same `judge` as a PR. Only the facts are read differently
(`readChange`): files and lines from `git diff --numstat`, the newest author date from `git log`, conflicts from
`git merge-tree`, the marks from the change's comments, no threads. The local CI pass and the main review are read from
the jobs the app ran for the change, not from the comments. A local CI pass counts only for the current head
**and** the base's current tip: there is no tag CI after a local merge to catch two changes that break together. Large
changes stop as for a PR: `[再チェック <kind>]` is lifted by a `[recheck] <kind> pass <head>` comment on the change,
and `[聞く]` (the gate scripts themselves) waits for the person.

## Merge

`bun scripts/local-merge.ts <n>` judges again, then rebases the branch onto the base's tip in a throwaway worktree (no
merge commit, author dates kept), fast-forwards the base (only from the tip it judged; a dirty worktree of the base
stops it), deletes the branch (only at the head it judged), closes the change with its merge commit and closes the
Tasks it names (`Backlog-Task: n`, `Closes #n`, the branch `sb/<n>-`). Anything that stops before the base moves
changes nothing. After that, what is left is reported and the base stays.

## Sending main to origin

With the setting `localChanges`, a merge goes to origin too. The rules, in the order they apply:

1. **Before the rebase**, `git ls-remote origin refs/heads/<base>` is read. If origin's `main` is not an ancestor of the
   base the merge judged, the merge stops with both shas and nothing changes (exit 1). A missing object counts as not an
   ancestor. If origin gives no answer (unreachable, no branch), the merge goes on: the push below is what then fails.
   The outage of GitHub is not asked: GitHub is not in the way of a change kept here.
2. **After the record**, the base is pushed as a fast-forward: `git push origin <tip>:refs/heads/<base>`. There is no
   force form, and git refuses a push that is not a fast-forward. Only the commits origin lacks are sent, and each must
   belong to a `[local-merge]` record; a commit made on the base by hand is not sent (exit 1, the merge is kept).
3. **A push that git refuses** (origin's main moved on after the check) stops with exit 1 and both shas. The merge is
   kept and nothing is overwritten.
4. **Any other failure** (the network, authentication, a hook or a rule of origin) keeps the merge, names the unsent
   commits, and exits 3. The unsent commits show as `syncs[].unsent` in `GET /api/backlog` and in the `変更` section. They
   are sent by the next merge of the workspace or by `bun scripts/local-merge.ts --push`, which is run from the
   workspace's own repository. Its exit codes: 0 sent (or nothing to send), 1 stopped (origin moved on, a commit on the base that no merge judged, or sent but the change's mark not written), 2 not run, 3 not sent.
5. **The work branch** is deleted from origin only after the judged commits are on origin, and only at the head that was judged.

Once origin has a merge, its change is marked reported, so forge-resync has nothing to send for it. Until then the app keeps
listing it past its newest 10 closed changes.

What is not protected: anyone who can push to origin's `main` directly, and any process of the same OS user that runs
`git push` (the same trust as the rest of the app). A commit pushed there by someone else is not judged, and this
setting does not add a branch protection on origin. The check is made only when a merge runs. The app never force-pushes
and never rewrites origin's history, so a commit that is on origin stays there.

## End to end

`bun scripts/local-change-e2e.ts` runs the above on a fake-runner daemon in a temporary directory, with a `gh` on PATH that
fails if called. The first stage is a workspace without a remote: a request, a PBI and its Task, the stage prompt, a branch
with two commits, the change and its review, the change's local CI as a job of the daemon (the review is the app's record
of a passing main review: a review job's runner does not start in the test), then `merge-gate.ts` and `local-merge.ts` as
child processes. The second stage (`--no-origin` leaves it out) is a workspace whose checkout has an origin and whose setting
is on: its prompt must send main with `local-merge.ts --push`; a merge reaches origin; with origin unreachable the merge stays
unsent (exit 3) and `--push` sends the same sha once origin answers; a change with no review is not merged (exit 1) and origin's main stays; with origin's main moved on by another commit the merge
stops with both shas (exit 1). It prints each stage and `ok`. `SCREENSHOT=<file.png>` (after `bun run --cwd apps/web build`,
with Chrome) also saves the first change's page, opened by its URL. Its runner is fake, so how a real
runner follows the stage prompt is seen only in a real Task.

## Out of scope

- Stacked branches: one branch at a time, merged before the next is cut from `main`.
- Moving an open PR or a change between GitHub and the app, and importing GitHub's PRs with their reviews and CI results
  into the app. The setting is turned on or off only when no PR or change is open.
- Branch protection on origin, and several people or permissions: one user.
- Moving a workspace's changes to GitHub when its sync is turned on.
