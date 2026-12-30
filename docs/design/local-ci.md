# Local CI: the CI of a repository that does not use Actions

In a repository that does not use Actions, CI is this: you run `bun scripts/local-ci.ts <PR>` (`--all` runs every test), which runs every step of CI locally. The same entry point also runs when Actions does not start in a repository that uses it (0 steps, or no run at all). For the procedure and the marks of the merge decision see [docs/merge-gate.md](../merge-gate.md), and for the performance check see [perf.md](perf.md).

A PR of another repository is run with `bun <Switchboard の clone>/scripts/local-ci.ts <PR> --repo <owner/name>` from that repository's working tree (decided 2026-10-13). Reading and fetching head and base, the worktree and posting the result all go to that repository (the clone at the root of the working tree it was run in, and that PR), and the steps are read from that clone's `ops.config.json` `ci.steps`, else the `run:` entries of its `.github/workflows/ci.yml` (that repository has no `scripts/ci.ts`, so the `run:` entries are the steps as they are; see "Steps (the same as Actions)" below). When `--repo` is not in the `owner/name` form, the place it was run is not a git working tree, or the working tree's `origin` differs from `--repo`, it posts nothing, prints the reason and exits 2. Without `--repo`, it uses the clone that has the script and the repository of its origin (`GH_REPO` is not read; if there is no origin or it cannot be read as a GitHub owner/name, it posts nothing and exits 2). The mark is counted by `bun scripts/merge-gate.ts <PR> --repo <owner/name>`.

## Target and environment

- Do not run it in the main working tree. Run it from a dedicated worktree of the target repository.
- The target of verification is the content of the PR's newest head merged into the newest tip of the base branch (decided 2026-10-21). It reads `headRefOid` and `baseRefName` from `gh pr view`, fetches `refs/heads/<base>` and `refs/pull/<PR>/head` (GitHub puts this on every PR, fork PRs too) into dedicated refs (`refs/local-ci/<PR>/base` / `refs/local-ci/<PR>/head`) and reads those refs (it does not read `FETCH_HEAD`, because another fetch in the same clone rewrites it. These two refs are overwritten by the next run and are not deleted. The ones for closed PRs remain in the clone; if you do not need them, delete them with `git for-each-ref --format="delete %(refname)" refs/local-ci | git update-ref --stdin`), and checks that the latter equals `headRefOid` (if it differs just after a push, it ends with an error without running anything. It does not retry by itself, so wait a little and rerun). It creates a worktree at the base and merges the head into it with `--no-ff`. It does not use GitHub's `pull/<PR>/merge` (so it can verify even when that does not exist or is stale). local-ci fixes the merge's name and signature (`-c user.name/user.email`, `commit.gpgSign=false`; the clone's settings do not matter). If the merge conflicts (unresolved paths remain), it does not run the steps and reports a failed result. A merge failure other than a conflict is an error and posts nothing.
- `localCi` creates a throwaway worktree in `~/.cache` and a TMPDIR in the OS's temporary directory (`tmpdir()`), and runs with an environment of only PATH / HOME / CI=true / TMPDIR. It does not bring in the daemon's SWITCHBOARD_*, real authentication values or a real Cloud session. The exception is the recordings' location `SWITCHBOARD_FIXTURES` that the caller specified explicitly: only that value is carried over, and if recordings are missing, the replay tests fail. If it is not specified it is not passed, and tests that have no recording count as skipped. The same holds for Actions and a public clone / fork; recordings are not made mandatory. Existing recordings are not distributed, so to verify replay, record with your own runner outside Git following [.claude/skills/runner-adapter-recording/SKILL.md](../../.claude/skills/runner-adapter-recording/SKILL.md), and run `SWITCHBOARD_FIXTURES=<録画のディレクトリ> bun scripts/local-ci.ts <PR>`.
- For the whole of one run (from reading head and base to cleaning up the worktree), it takes one heavy-work slot (`withHeavySlot`, the same as `ops-kit heavy`; the limit and the lower bound of free memory are the machine's setting `~/.config/ops-kit/heavy.json`; see heavy in `ops-kit --help`) before starting. While waiting for the slot to free up, it prints a line with the reason for waiting. The same machine's slot is taken when running a PR of another repository with `--repo`. On a machine that has `sb-offload` (and no `offload.json` saying `use: false`), no step runs here, so no slot is taken: the run waits for the external build without one ("What the machine keeps" and "Running on the machine: `--local`" in `local-ci-offload.md`).
- It runs the steps of CI. The path check, the frozen install, licenses, the type check and tests are not skipped. Only the perf steps (the Web build, fetching main, fonts, performance measurement, the performance judgment) are not run ("Perf is not measured in a PR's run" below). By default `bun test` runs the affected tests only (see "Narrowing `bun test`" below). The list of steps is fixed and not duplicated here; it is read from inside the worktree ("Steps (the same as Actions)" below).
- The pass mark carries, on its second line, the seconds of the type check and of bun test as one line, `<!-- local-ci-seconds {"typecheck":51.2,"test":43} -->` (added 2026-10-31; `LOCAL_CI_SECONDS` / `markerSeconds`. It does not show in GitHub's display. The seconds are measured the same as the table of steps, for the steps named `bun run typecheck` / `bun test` (a narrowed `bun test` changes its `run`, so look it up by name). In a checkout that has `scripts/ci.ts` (this repository), it stops with an error if either step is missing, and for a repository without `scripts/ci.ts` (`--repo`) the line is not added). What compares them is perf-ratchet ([perf.md](perf.md)).
- A result says what ran in its `テスト:` line and carries a machine line, `<!-- local-ci-tests {"ran":<number or null>,"total":<number>} -->` (`LOCAL_CI_TESTS` / `testsOf`). `ran` other than null means a narrowed run: do not read that run's `local-ci-seconds` `test` as the seconds of all tests, and it is not compared with the `test` ceiling below. A `--all` run has no total, so it has no such line.
- After every step passed, those two seconds are compared with the `local.durations` ceilings of the worktree's `scripts/perf-budget.json` (`judgeDurations` in `scripts/perf-ratchet.ts`, see [perf.md](perf.md)). A value over its ceiling does not fail the run: the result stays `[local-ci] pass`, and the comment has a warning heading (`所要時間の警告（合否には数えない…）`) with each `over:` line under it (`warnings` of the result). The seconds do not decide the merge. A checkout without that file or those ceilings is not compared.

## Where it runs

The steps run in one of two places, chosen once per run:

- With `--local`, every step runs on this machine, inside the heavy-work slot, whether or not an external build is available. Run it directly as `bun scripts/local-ci.ts <PR> --local`; a Task asks the app with `ops-kit job request local-ci <PR> --local`.
- Without `--local`, on a machine where `sb-offload` is on PATH (and the setting below does not turn it off), every step runs in one external build, and this machine only decides what to run, makes the work tree, asks for the build and writes the result ("What the machine keeps" in `local-ci-offload.md`). A local-ci process that is gone leaves the result to `--collect` (also run at the daemon's start).
- Without `--local`, on a machine with no `sb-offload` (a fork, a local container), every step runs on this machine inside the slot. Nothing needs to be specified.

Besides `--local`, the one thing that switches this is a per-machine file, `~/.config/switchboard/offload.json` containing `{ "use": false }`: with it, `sb-offload` on PATH is not used and every step runs on this machine inside the slot, as on a machine with no `sb-offload` (delete the file, or write `{ "use": true }`, to go back; a file that is not `{ "use": boolean }` stops the run with an error). The same file may add `"containerE2E": "offload"`: the tag CI then runs the container's two E2E scripts off the machine even under `use: false`, and nothing else moves (any other value of that key stops the tag CI with an error; see "Where the tag CI runs" in `releases-and-rescue.md`). There is no environment variable, and the machine's free resources are not looked at to choose. `--local` changes neither the form of the result mark nor how it is posted: only where the steps run.

## Reusing a pass

Before anything else, a run reads this PR's own comments. When the newest result there is a pass of the current head and `localCiOf`, with this PR as its own top, counts it (the pass is of this head, so its commits are the PR's as they are), the run prints `既に pass（<URL>）` and exits 0: no worktree, no fetch, no post. Anything else runs as usual. This check does not look at PRs above this one; which result merge-gate takes in a stack is in [docs/merge-gate.md](../merge-gate.md). `--force` runs regardless, and so does `--all`, because a narrowed pass is not what it asks for. An unreadable comment list means a normal run, and GitLab MRs always run.

## Narrowing `bun test`

- What changed since HEAD's fork from the default branch (a rename counts as both paths) goes to the worktree's `scripts/test-select.ts`, and only the files it selects run, as `bun test ./<path>`. A stacked PR's base is the branch below it, so a diff from that base would leave out the PRs below; from the fork it is the sum of every PR in the stack.
- A change it cannot judge, a selection that does not run or cannot be read, and `--all` run every test. Only local-ci narrows: the tag CI runs every test.
- Three rules keep the selection from widening: a deleted `.ts` file does not run everything (whoever still read it must have been fixed in the same change, and a file that was not fails to resolve, which does run everything); a barrel of five or more `export *` lines (today `packages/protocol/src/index.ts`) read by name links the importer to the part that defines the name, not to the barrel; and a change under `packages/protocol/` is followed through the import tree like any other change. Fewer tests run, and a test that reads the change in a way the import tree does not show (a child process, for one) and does not declare it in `test-reads` is not selected. Such tests are caught by the tag CI, which runs every test.
- The selection also stops at the two composition roots, `packages/core/src/server.ts` and `packages/core/src/api-test-harness.ts` (`COMPOSITION_ROOTS`). When a change reaches one of them through another file, only the tests that import it directly (or declare it in `test-reads`) are selected; the files that read it in turn (the harness, `main.ts`, the `scripts/*-e2e.ts` files) are not followed. Almost all of core reaches `server.ts`, so following it would add about 96 API tests to nearly every change in core. A change to one of the two files themselves is followed all the way, without stopping at either root. The tests this stops selecting are caught by the tag CI, which runs every test.
- Why a selection failed goes to local-ci's log, not to the result comment: the text holds the machine's paths.

## Incremental run

A PR that already has a pass is not run in full again after a fix. When the newest result in the app's local CI job records of this PR is a pass of an earlier head, `incrementalBase` finds the commits added since:

- The pass's head is fetched; `git cherry <pass head> <head> <merge-base>` marks the commits the pass lacks with `+`, where the merge-base is the PR's fork from the default branch's tip (in a stack the base is the PR below, and a fix added there is one the top's pass has to hold). A rebase that kept every diff adds none, so only real fixes count.
- A merge commit of the PR that is not in the pass's history (a conflict resolved in it) is a change `git cherry` cannot see, so the run falls back to every step. The same holds when the newest result is a fail, is of this head, cannot be read, or the pass's head or the default branch's tip cannot be fetched.
- The files those commits touch, deleted ones included, go to the checkout's `scripts/test-select.ts` instead of the diff from the fork. A change it cannot judge runs every step, and so do `--all`, `--force` and `--change`.
- When no commit was added (a rebase that kept every diff), the command logs one line and exits 0 without a worktree, a build or a post: the earlier pass is the one merge-gate counts. The commits are counted as above. `--force` and `--all` run as usual.
- Otherwise only the install, the type check, the selected `bun test` and, where the CI has them, the quick checks of the whole tree run (`incrementalSteps`, `INCREMENTAL_ALSO`: issue numbers in code comments, the file sizes check (`ops-kit file-size`), the licenses check, the public docs check, the word check on the tree that goes public); the public tree check, the build and the perf steps are left to the tag CI. A CI that lacks the install, the type check or `bun test` runs all of its steps.

The result carries the usual pass mark, so merge-gate counts it like any pass, and one more line, `増分: <7 characters of the pass head> の pass の後の <n> コミット（変更 <m> ファイル）で、型検査と選んだテストだけ`.

## Perf is not measured in a PR's run

A PR's local CI runs the steps without the perf ones (no web build for the bench, no `fetch main`, no perf-bench, no perf-ratchet), so it never measures main again and has no perf verdict or `loaded` choice of its own. The tag CI runs every step, perf included, and measures it; a perf regression is caught there.

## Steps (the same as Actions)

Where the steps come from is read in this order (`checkoutCi`): the worktree's `ops.config.json`'s `ci.steps` first (for a repository that keeps no CI on GitHub; `ci.yml` is then not read), else the `ci.steps` of the settings Switchboard keeps for the workspace, else the `run:` entries of the worktree's `.github/workflows/ci.yml`. With none of them, it exits 2 with one line naming the three places and posts nothing; a `ci` key that is not in its shape is the same. The expansion of `bun scripts/ci.ts` described next applies only to the steps taken from `ci.yml`; `ci.steps` entries run as they are.

The settings kept on Switchboard's side are for a repository that commits nothing for Switchboard's sake ([new-repo.md](new-repo.md), "Settings kept on Switchboard's side"). The file the local CI reads holds only what the owner confirmed: a saved change of the steps waits as a question and is not run until then; where the steps run, as which user and with which environment is in the same document ("Where the configured commands run"). Which settings apply is one rule, a file as a whole: a worktree that has an `ops.config.json` is run with that file alone, even when it has no `ci` key (the workspace's steps are then not used, and `ci.yml` is next); only a worktree without the file reads the workspace's settings. The same steps are read wherever the run starts: a job a Task asks for (`ops-kit job request local-ci <PR>`: for a repository that is not Switchboard's, the daemon runs Switchboard's own `scripts/local-ci.ts` from that repository's folder with `--repo`, and hands it the settings file's place), `bun scripts/local-ci.ts <PR> --repo <owner/name>` run by hand from that repository's folder (the file is found in the daemon's index by the clone's folder), and the tag CI (`bun scripts/tag-ci.ts --repo`). A result whose steps came from the workspace's settings says so in its comment, in one line after the mark: `手順の出どころ: Switchboard の側の設定（workspace <name>、手順のハッシュ <hash>）` — the hash is of the steps' scripts in order, so a change of the steps (which no pull request shows) is visible from one result to the next. The first line of the comment, the mark `[local-ci] pass|fail <head> base=<base>`, is the same as ever.

The source of truth for the steps is `ciSteps` in `scripts/ci.ts` (a list of names and scripts run with `bash -e -c`). `ci.yml` of Actions has only one `run: bun scripts/ci.ts` after checkout and setup-bun, and `scripts/ci.ts` runs `ciSteps` in order and stops at the first step that fails (except steps with `keepGoing`; see below) (the environment is the runner's own. `GITHUB_ACTIONS` selects perf-ratchet's `github` ceiling). local-ci reads the `run:` entries of the worktree's `ci.yml` (`workflowSteps`), expands the `bun scripts/ci.ts` step into the worktree's `ciSteps` of `scripts/ci.ts` (`checkoutSteps`. It is the PR's code, so it is not imported into the local-ci process; it runs `bun scripts/ci.ts --list` in the worktree in the same environment as the steps and receives JSON), and runs them one at a time in the environment above. The part that runs the steps and stops at the first failure (except `keepGoing` steps) (`runCi`) and the exit (`ciExit`: 1 if any failed, 0 if all passed. The code of the failed step itself is in the line `✗ <手順>: exit <code>`. The step's code is not used directly as the exit, so that tsc's 2 is not confused with local-ci's 2 for "nothing was run") are the same in both. If a PR changes the steps, that PR's steps run. For a repository without `scripts/ci.ts` (`--repo`), the `run:` entries of `ci.yml` are the steps as they are.

The perf steps (`perf-bench.ts` and `perf-ratchet.ts check`) run before `bun test`, so a perf result does not wait for the whole test run (about five minutes). They carry `keepGoing: true` in `ciSteps`: when one of them fails, `runCi` does not stop there, `bun test` still runs, and the run fails at the end (`ciExit`). One run therefore reports both the perf result and the test result, and a fix for one does not reveal a red in the other on the next run. Every other step still stops the run at its first failure. Actions prints one `✗ <step>: exit <code>` line per failed step. The steps stay one list for Actions and local-ci, and they never run in parallel: perf-bench is not measured next to another load. A repository without `scripts/ci.ts` (`--repo`) has no `keepGoing` and stops at the first failing `run:` as before.

## Parallel `bun test` (measured, not adopted)

CI runs `bun test` in one process. Two workers were measured on 2026-12-30 and were not adopted, so the `bun test` step carries no flag.

Conditions: Bun 1.5.0, 4 vCPUs, 16 GB, one commit of main, `CI=true` with the recordings (`SWITCHBOARD_FIXTURES`), each run inside a heavy-work slot, the conditions taken in turn. 663 test files. The host was not idle: other heavy work ran beside most runs. "Other slots full" means two more full serial test runs filled the other slots.

| Condition | Runs | Median s (min to max) | Tests (pass + fail + skip) | Red runs | Lowest free memory |
|---|---|---|---|---|---|
| serial | 5 | 1195.2 (1180.1 to 1562.9) | 9752 | 2 | 10792 MB |
| `--parallel=2` | 10 | 683.8 (619.1 to 813.9) | 9752 | 10 | 10469 MB |
| `--isolate=modules --parallel=2` | 5 | 692.2 (654.4 to 788.8) | 9752 | 5 | 10886 MB |
| serial, other slots full | 3 | 1552.6 (1507.3 to 1682.5) | 9752, 9752, 9753 | 2 | 8569 MB |
| `--parallel=2`, other slots full | 3 | 916.0 (901.9 to 1046.7) | 9752 | 3 | 9801 MB |

`--parallel=2` was the candidate: it was the faster of the two, and its saving (512 s against the median of the first five serial runs) is larger than the spread of the serial runs (383 s). The test counts match, and in its ten runs without extra load no test failed only in parallel (the one red test also failed when its file ran alone in one process).

It was not adopted because of the loaded runs. In one of the three, the `ops-kit/src/gh-guard.test.ts` case "gh api's REST, a graphql mutation and gh project item-*" hit the 5 second test timeout. It passed in every serial run under the same load that reached it (the slowest took 4.9 s) and when its file ran alone. The rule was that any test failing only in parallel keeps parallel runs out. This was one timeout of a test that runs close to its limit under load, not evidence of shared state between workers.

The other condition was not adopted: with `--isolate=modules`, one test of `apps/web/src/perf.test.ts` failed in all five runs and passes in serial. More than two workers were not measured, because up to three heavy jobs share the 4 vCPUs.

Memory: the measured run used at most about 2.9 GB resident (the two filler runs beside it were not sampled). When the runs share a systemd unit that has a `MemoryMax`, watch the unit's own headroom (`memory.max` minus `anon` and `shmem` of its cgroup), not only the host's free memory: the unit can reach its limit while the host still has memory free.

## Reporting the result

Whether or not there is an Actions run, the result is posted to the PR as the forge's `verification` (a PR comment on GitHub; `reportResult`). The first line is the mark, followed by the target (the 40 digits of head and base) and a table of the results of the steps that ran:

| Result | First line | Body |
|---|---|---|
| All steps passed | `[local-ci] pass <head sha> base=<base sha>` | The table of steps. It does not say which PRs of the stack this pass contains (merge-gate decides that with git) |
| A step failed | `[local-ci] fail <head sha> base=<base sha>` | Every failed step (the perf check and `bun test` can both fail in one run), each with its exit and the lines picked from its whole output: `(fail)` / `over:` / `raised:` / `improved:` / `grew:` / `無進捗で打ち切り` (up to 20 lines per step), then the table of steps. The whole text is in the record on the machine that ran it (paths are not written) |
| The head cannot be merged into the base | `[local-ci] fail <head sha> base=<base sha>` | A conflict. The steps were not run |

When the perf check ran and printed a `bundle:` line, pass or fail, the comment has a part `bundle（gzip、マージ後と main の先端の差）:` after the lines of what was tested: the check's `bundle:` line (js / css, the merged size, main's tip, the difference in B and %) and its `grew:` lines when one of them grew 1% or more. A conflict has none (nothing ran).

Just before posting, it reads head and base again in the same way (`notify`). If the head changed during the run, it posts nothing and exits 1 (it does not write the result for a head that was not tested; run it again). If only the base moved forward, it still posts, with the base it ran on in the mark (`base=<the base it ran on>`), and logs one line saying the base moved and which base the result is for: each counting side reads that `base=` itself (merge-gate does not compare a PR's base; a local change's and a GitLab merge request's counting ask for the base's current tip and gives a reason to run again), so a result for an old base is never taken for one of the new base. It does not rerun because the base moved forward after the post, or because the head changed through the automatic rebase after a lower PR is merged (if the diff of each commit is the same, merge-gate counts it as included in the pass's head with `git cherry`. The mark is only the first line, so as not to require a format of another repository's copy of local-ci. When to run it and how merge-gate counts it are in "When to run local CI and how it counts" of [docs/merge-gate.md](../merge-gate.md)). It does not post when it could not read them again either. The text to be posted passes the kit's check for authentication values (`runForgeOperation`). If posting fails because of authentication or permissions, it prints the reason and stops with exit 1 (it does not post by another route; for a Task, confirm in the conversation). The mark is read by `LOCAL_CI_RESULT` (pass or fail, the head, then `base=`; for how the merge decision treats it see [docs/merge-gate.md](../merge-gate.md)).

### Known failures

A test that fails for a reason outside the change (a flaky test, a test broken by an earlier merge) can be registered so that it does not stop every PR. The registry is `known-failures.json` at the repository root, an array of entries:

```json
[{ "test": "scripts/foo.test.ts > a case of foo", "issue": 123, "until": "2026-12-01" }]
```

- `test`: `<file> > <title>`. `<file>` is the path `bun test` prints as a heading (`<path>:`) before that file's results, and `<title>` is what follows `(fail) ` on the failed test's line, without the trailing `[<n>ms]` (bun puts the describe blocks and the title there, `<describe> > <title>`, but not the file). It must match exactly
- `issue`: the number of the issue that tracks the fix
- `until`: the last day (UTC, `YYYY-MM-DD`) the entry is in effect. The guideline is about 7 days from registering. An entry is never extended automatically; renew it by hand with a new date if the fix is not done yet

The registry is read from the base (the PR's base commit), never from the head, so a PR cannot excuse its own failures: an entry added by a PR takes effect only after that PR is merged.

`ops-kit lint` checks each entry's `issue` too: it is a violation when that issue is not an open request or PBI (it is closed, or it is another kind of issue), or when it has no open PBI with a Priority (the PBI itself, or, for a request, the PBIs whose `## 元要望` line names it). The fix is to remove the entry in a PR or to give a PBI a Priority. A repository without the file is not checked, the registry is read only when the linted repository is the checkout's own (its `origin`), and `--no-project` does not check the Priority.

The failures are subtracted only when the single failed step is `bun test`, its output has at least one `(fail)` line, and bun's summary agrees with those lines: the ` <n> fail` count equals the number of `(fail)` lines and there is no ` <n> error` line (a file that fails to load and an error between tests print no `(fail)` line, and would otherwise hide behind the registered ones). If any other step failed too (the type check, the perf check), nothing is subtracted. A registry that cannot be read (an entry without `issue` or `until`, for example) subtracts nothing and the comment says so. Each `(fail)` line that matches an entry that is in date is subtracted; if no line is left, the run is a pass. A line that matches an entry whose `until` has passed is not subtracted and counts as a failure, and the comment names it.

The same applies to a result collected later from an external build (`--collect`). The comment keeps the same first line (`[local-ci] pass ...`) and adds the parts `既知の失敗を差し引いた（known-failures.json、base の登録）:` and `期限切れで差し引かなかった:`, each a list of lines like `` - `<test>`（#<issue>、期限 <until>） ``. A fail that has some lines subtracted lists only the lines that were not.

Tag CI does the same with the registry at the tag's own commit: a tag whose only failures are registered ones in date is a `[tag-ci] pass <sha>`, and the Release's `## CI` lists the subtracted tests under the heading `既知の失敗を差し引いた（known-failures.json、このタグのコミットの登録）:` and the expired ones under `期限切れで差し引かなかった:`, apart from the `が落ちた:` part that a later run reads.

The public copy (`publicSync`) does not receive this file (`publicSync.exclude`). Its `issue` is a number in the development repository, which cannot be opened on the public side, and in a fork's checkout `ops-kit lint` and the backlog's next-PBI pick would read that number as the fork's own issue. Every reader (local-ci, tag CI, lint, the backlog pick) treats a missing file as no entries, so the public copy and a fork run with an empty registry, and a fork creates its own file when it registers a failure.

### Local changes (`--change`)

A change of a repository without a remote (the kit's `forgeOf` is `app`: no `forge` and no `origin`), or of a workspace whose setting `localChanges` keeps its changes in the app runs with `bun scripts/local-ci.ts --change <n> [--all] [--force]`, from inside its checkout, with `BACKLOG_URL` and `BACKLOG_WORKSPACE` (an app Task has them) to read the change. With a PR number or `--repo` it exits 2 (the result is never posted on a PR of the same number). The other way round, a PR number in a checkout whose `forge` names `app` exits 2 too (it is never posted on the change of the same number).

- Target: the change's `changeRefs` (the branches' tips, read by `git rev-parse` at each read). Nothing is fetched (there is no remote; the local `refs/heads/<branch>` are read) and gh is not called
- Steps, environment, worktrees and conflicts are as for a PR (`localCi`): the head merged `--no-ff` into the base's tip. Tests are chosen against the base's tip. Worktrees and logs go to `~/.cache/switchboard.local-ci-change-<workspace id>-<n>…`. No bundle row is recorded (that goes to a GitHub records branch)
- Result: the same first line, posted as a comment on the change by the `app` row of `reportResult`'s services. The re-read before posting (`notify`) is the PR's: if the head moved, nothing is posted (exit 1); if only the base moved, the result is posted with the base it ran on, and the merge gate does not count that pass (it asks for a run on the base's current tip, below)
- Reuse: when the change's newest mark is a pass of the current head and base, it does not run again (exit 0; `--force` / `--all` run it). The merge gate (`scripts/merge-gate.ts --change`) counts a pass only for the current head and the base's current tip (there is no tag CI after a local merge). The whole flow: [local-changes.md](local-changes.md)

### Tag CI

The CI of a tag put on main after a merge (`bun scripts/tag-ci.ts [--repo <owner/name>]`) runs this document's steps in the same environment (it shares with `localCi` the part `runCheckout`, which runs the steps in a worktree and keeps the full text of a failure in `~/.cache`. The target is not a PR's merge but the tag's commit itself). The line a person reads is not the PR's `[local-ci]` but `[tag-ci] pass|fail <sha>` in the body of that tag's GitHub Release; the result that is read is the app's record of the job (`docs/design/releases-and-rescue.md`, "Tag CI"). If you add `SWITCHBOARD_FIXTURES` and recordings are missing, the tag CI runs no steps, writes no mark and stops with exit 2 (it is a shortage on the machine, not the tag's result). The rule of starting from the newest tag and going back when it fails, and how to read it, are in the "Tag CI" section of [releases-and-rescue.md](releases-and-rescue.md).

## Running the steps while keeping full output and measurements

The steps are run by `runIdle` in `ops-kit/src/idle-run.ts`. A step that prints no output for 15 minutes (`STEP_IDLE_SECONDS` in `scripts/ci.ts`) is cut together with its process group, and is treated as a failed step with exit 124 and the reason line `無進捗で打ち切り: 900 秒出力がなかった`. There is no limit on the total time. A process the step started in the background is killed when that step ends (unlike Actions, it does not remain until the next step). If local-ci itself is stopped by a signal, it is not treated as a step failure and ends without posting anything.

For a failed step, `local-ci.ts` keeps the full text in `~/.cache/switchboard.local-ci-<owner>_<name>-<PR>-log.*` and prints the lines `(fail)`, `over:`, `raised:`, `improved:`, `grew:` and `無進捗で打ち切り`, the last 30 lines and its path (added 2026-10-17. Steps that passed are not kept. The directory of the previous failure of the same PR is removed at the next failure, so there is one latest per PR). When more than one step failed in a run (a perf step and `bun test`), each one's whole output is a file `<n>-<step>.log` in that same directory, `<n>` being the step's place in the run.

The following is the procedure for when you also need the full text of the steps that passed, or `perf-result.json` (decided 2026-10-22). It uses the same `localCi` engine, environment and commands, and saves each step's full text and measurements before cleanup. It does not change whether a step succeeded or the judgment rules, and it does not post a pass mark to the PR automatically.

In a dedicated worktree, run it with the target number given in `PR`.

```bash
PR=1116
CI_EVIDENCE=$(mktemp -d /tmp/switchboard.ci-evidence.XXXXXX)
cat > "$CI_EVIDENCE/run.ts" <<'TS'
import { existsSync } from "node:fs";
import { join } from "node:path";
const [prArg, root, evidence] = process.argv.slice(2);
const { localCi, remoteRepo } = await import(join(root, "scripts/local-ci.ts"));
let sequence = 0;
const sh = async (cmd: string[], cwd?: string) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd[0]} failed (exit ${code})`);
  return out;
};
const step = async (script: string, cwd: string, env: Record<string, string>) => {
  const p = Bun.spawn(["bash", "-e", "-c", script], {
    cwd, env, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited,
  ]);
  const output = out + err;
  await Bun.write(join(evidence, `step-${++sequence}.log`), output);
  return { code, output };
};
// the PR's repository is this worktree's origin, as local-ci.ts without --repo (GH_REPO is not read)
const repo = remoteRepo(await sh(["git", "-C", root, "remote", "get-url", "origin"]));
if (!repo) throw new Error("origin is not a GitHub owner/name");
const result = await localCi(Number(prArg), root, { sh, step, log: () => {} }, repo);
await Bun.write(join(evidence, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ sha: result.sha, ok: result.ok, steps: result.results.length }));
process.exitCode = result.ok ? 0 : 1;
TS
bun "$CI_EVIDENCE/run.ts" "$PR" "$PWD" "$CI_EVIDENCE"
```

Exit 0 means every step passed, and exit 1 means a failure (this procedure does not post to the PR). Do not attach `[local-ci] pass` to a run that failed. Read the log before publishing it, and do not paste raw output that contains authentication values, references to a real Cloud session or personal information.

## When the performance check fails

A PR's run has no perf verdict. An `over:` / `raised:` / `improved:` / `grew:` result comes from the tag CI, in the Release's `## CI` part; what to do with it is in [perf.md](perf.md).

## Type check (tsc and bun check)

`bun run typecheck` runs a type check in each package. Two checkers read the same `tsconfig.json`: `tsc --noEmit -p tsconfig.json` and `bun check -p tsconfig.json`. The `typecheck` script of each package's `package.json` says which one is in use. If you want to know whether the faster one gives the same verdict on your machine, compare them yourself. `scripts/` is not a package, so the root `typecheck` script checks it as well, with `bun check -p scripts/tsconfig.json`.

To compare, in each package's directory (the depth of the path to `node_modules` depends on where the package is):

```bash
../../node_modules/.bin/tsc --noEmit -p tsconfig.json --pretty false
bun check -p tsconfig.json --no-pretty --all
```

What to compare:

- On the code as it is, both should exit 0.
- Append one deliberate error, such as `export const __typeErr: number = "s";`, to the end of one file in the package's tsconfig, and run both again. Both should exit non-zero and print the same `<file>(<line>,<col>): error TS2322: …` line. Only the exit code may differ (2 for tsc, 1 for `bun check`); the success or failure of `bun run typecheck` and of CI does not change. Revert the error afterwards.
- An error in a file that `exclude` leaves out (for example the test files that use `bun:test` in `apps/web`) is left uncounted by both, because `bun check` follows `exclude` too.
- Time and peak memory: `/usr/bin/time -v bun run typecheck`, a few runs each, on a machine with enough free memory and no other heavy work. Compare the medians. The difference depends on the machine, so measure it there.

`bun check` takes the tsconfig with `-p`. If there is an error it prints `<file>(<line>,<col>): error TS…` lines and exits 1. Past a pipe, `--no-pretty` is the default; on a terminal it also shows the surrounding code. `--all` does not group the same error even when it exceeds 50.

The form of the output varies with the environment: in the environment of CI and local-ci (`CI=true`, no agent variables) and past a pipe it is one `<file>(<line>,<col>): error TS…` line, the same as tsc; on a terminal it includes the surrounding code; inside an agent (where `CLAUDECODE` and the like exist) it is `<error file="…" line="…" column="…" code="TS…">`. All of them print the file and line.
