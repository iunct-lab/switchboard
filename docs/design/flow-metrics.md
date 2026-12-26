# flow-metrics (measuring how development proceeds, stage by stage)

For each closed PBI, split the time from the request to the close into 7 stages, and print with one command which stage took the time, how much of it was waiting for the user's reply, how many rounds of review there were, and how long Switchboard's Tasks ran and what they cost. The point is to choose where development loses time by numbers instead of a hunch, and to compare before and after a fix. How the numbers are shown on a screen is in "The Backlog screen and `/api/flow`" below, and the improvement loop is in "The improvement loop" below.

## Background (what it draws on)

- **The work that made claude.ai faster** (https://claude.dev/blog/how-we-made-claude-ai-faster, the same article as [perf.md](perf.md)): it aligned the user journeys as "starts with an action, ends with a result", measured them stage by stage, picked the stage that took the most time and fixed it, and checked the effect by numbers, in a loop. Applied to how development proceeds, the journey is "request → PBI → split into Tasks → start → PR → review → merge → close the PBI"
- **DORA** (https://dora.dev/guides/dora-metrics/): five measures: lead time for changes, deployment frequency, change failure rate, time to restore service and rework rate. They are used to see the direction of improvement, not for comparison or goals (a number made a goal gets distorted)
- **Split the cycle time into stages**: splitting it like "coding / waiting for review / review / deploy" shows the stage that is stuck. Here the stages are cut by the times of Issues, PRs and comments
- Change failure rate and time to restore are not measured. The nearest number is the count of merged PRs a later PR reverted ("Review rounds and reverted PRs" below), which every merged PR can be counted against but which misses failures fixed forward

## Stage definitions

Every stage runs "from the time of one mark to the time of another mark". If even one of the needed marks is missing, the stage is **unknown** (`null`) and is not filled in by guessing. The cutting is done by the pure function [`flowOfPbi`](../../packages/core/src/flow.ts) (its test uses made-up PBIs: `packages/core/src/flow.test.ts`).

| Stage | From | To |
|---|---|---|
| `request` | The creation of the original request's Issue (the first `#N` in the PBI's `## 元要望`; unknown if it says `なし`) | The creation of the PBI |
| `split` | The creation of the PBI | The creation of the last Task (sub-issue) created at or before the first start (the first PR's creation if there is no start mark). A Task created after the start does not count. With neither a start nor a PR, the last Task |
| `wait` | The end of `split` | The first start (a Task's start comment). The first PR's creation if there is no start mark |
| `build` | The first start | The creation of the first PR |
| `review-wait` | The creation of the PR | That PR's first `[<name>] review` comment (any reviewer name of lower-case letters, digits and hyphens, except `[subagent]`, which is not counted). Taken per PR, then the median |
| `review` | That PR's first review | The merge of that PR. Taken per PR, then the median |
| `close` | The merge of the last PR | The time the PBI was closed |

- **Where it reads from**: the `createdAt` / `closedAt` of Issues (PBIs, Tasks, requests), the Issue comments, the Story Points and the sub-issues are read from **the app's stored values** (`GET /api/backlog/records`, which `readStoredRecords` returns; it includes edits waiting to be sent, and counts PBIs that exist only in the app). Only merged PRs (their creation and merge times, and the review-mark comments) are read from GitHub. A PR is matched to a Task by the same `closesOf` rule as the parallel guard (`Closes #N` / `Backlog-Task: N` in the body, and `sb/<N>-` in the branch name). Numbers in an app-only backlog do not correspond to GitHub Issues, so GitHub's `closedByPullRequestsReferences` is not used
- **Marks**: the `createdAt` / `closedAt` / `mergedAt` of Issues and PRs, a Task's start comment (`<!-- parallel-guard:task-claim <token> -->`, or a line that begins with `着手`; a token that yielded and was withdrawn with `parallel-guard:withdraw` is not counted), a PR's `[<name>] review` comment (read by its form, not from a list of names; `[subagent]` is left out. The form is for these metrics only: whether a PR may merge is decided from the recorded review jobs, not from this comment), and the `## 判断待ち` / `## 回答` comments (`issue-workflow`, `判断待ちの出し方`). The skills always leave all of them
- A Task added after the start (a fix from a review gate, an addition after an answer) is not splitting time, so it is not used for a stage boundary
- A PR that was only closed, not merged, is not counted. When one PR closes several Tasks, it is counted once
- **Waiting for a reply** (`userWaitMs`): for the PBI and each Task, add up the span from a `## 判断待ち` to the `## 回答` that closes it, paired per Issue. An answer that names its question (a line that ends with `— 問い <the question's time>`; the app writes it as the first line) closes that question only, and the questions it leaves wait for a later answer; an answer that names none closes every question before it. Spans that overlap on one Issue are counted once. A `## 判断待ち` with no answer counts as 0 (it is still open, or no record exists). Operational confirmations (such as whether to merge) are asked in the Task's conversation, so they leave no mark on the Issue and are not included here
- **Review rounds** (`reviewRounds`): the number of `[<name>] review` comments per PR (the form above). A re-review after a fix also counts as one

## Backlog net growth and deferrals

The speed of closing alone does not show whether the backlog is growing by itself. A third of Tasks end by putting something off, and schedules also file requests automatically, so we count, week by week, the difference between filed and closed, next to the deferred Tasks and the Issues filed from them (it only counts; no rule to stop deferring is made).

- **Week**: 7 days from 00:00 UTC on a Monday (`weekStartOf`). From the first week of the period (the week that contains `days` days ago) up to the current week, empty weeks are also printed as 0
- **Filed, closed, net growth**: for each week, count the `type:pbi` and `type:request` Issues by the `createdAt` / `closedAt` of the app's stored values (`flowOfStored`; the week is UTC). An Issue that is not in the stored values (for example one closed before it was imported) is not counted. Net growth = (PBIs filed + requests filed) − (PBIs closed + requests closed) (`backlogGrowth`)
- **`deferred` (the deferral mark)**: it is set on a Task whose last `session.end` `summary` contains any of `残した``見送り``後回し``スコープ外``別 Issue` (`DEFERRED_WORDS` / `deferredOf`, `packages/core/src/db/issue-work.ts`). The week is decided by the time of that last `session.end` (`deferredTasksSince`)
- **`createdIssues` (the Issues that Task filed)**: read from the Task's events in two ways (`createdIssuesOf`). (1) The Issue URL in the successful `tool.result` that matches a `tool.call` whose input contains `gh issue create` or `request_issue.sh`. (2) A filing inside an app Task (gh-guard stops `gh issue create`, so it is saved through `ops-kit backlog create`, and only a line `作りました（送信待ち）: localId <uuid>` or `#N を作りました（localId <uuid>）` is printed; the same for a script that calls it): the localId is read back to a repo and a number from the create saved during that call (`backlog_operations`) and its record (`backlog_records`). No column is added; it is counted from the events each time. GitHub is not queried. `createdIssues` / `deferred` of `GET /api/tasks/:id`
- **Filed from them**: of the `createdIssues` of the Tasks that carry the deferral mark, the number of Issues in that repository

Limits:

- It matches words, so a negation such as `スコープ外は無し` is also counted as a deferral
- A tool result is cut at 600 characters. A URL that comes after that cannot be read
- For a Task whose `events` body has been archived to S3 (the age at which that happens is the instance's setting),  the `input` of `tool.call` and the body of `tool.result` are gone, so `createdIssues` is empty (`session.end` remains, so `deferred` remains)
- A filing whose `gh issue create` output was reduced to only a number, as in `A=$(gh issue create … | grep -oE '[0-9]+$')`, without printing the URL, cannot be read. A Task that filed this way counts as 0 in "filed from them"
- A localId filing counts only the create saved during that call. Only when another Task's create log is read within the same few seconds as that create is it wrongly attached to this Task. A filing that is not sent yet and has no number does not appear until a number is assigned

## Why the Project's Status history is not used

The change times of the Project's Status are not used for the stage boundaries. An Issue whose Status was changed through the API leaves no `ProjectV2ItemStatusChangedEvent` at all in its timeline. The Status in this repository is changed by workers through the API, so the history cannot be relied on. No mechanism to record Status ourselves is added either (the stages can be split by the times of the marks the skills leave).

## Usage

```bash
bun scripts/flow-report.ts [--days 30] [--repo <owner/name>] [--json <file>]   # 形
W=$(mktemp -d /tmp/switchboard.flow.XXXXXX); bun scripts/flow-report.ts --days 30 --json "$W/flow.json"   # そのまま回せる例
```

- It reads the PBIs (`type:pbi`) closed in the period from the app's stored values (`readRecords`, the same as `ops-kit lint`; it runs only inside an app Task and only when `BACKLOG_URL` is set; with none, unreachable, or before the import, it prints the reason and exits 2). Merged PRs are read from GitHub. The repository to read PRs from is `--repo`; if none, the backlog's repository; for an app-only backlog, the cwd's `origin` (the same `prRepoOf` as the screen; with none of these, it reads no PRs and the PR stages are unknown). The workspace whose stored values are read is chosen the same way as `ops-kit lint` (`--repo` if given, otherwise `GH_REPO`, then `BACKLOG_WORKSPACE` (an app-only backlog), then `origin`)
- There are 7 tables. The first is "median / p90 / count" per stage (unknown ones are not counted), plus the number of PBIs closed in the period, the sum of Story Points and the stage with the largest median. The second is, per PBI, "each stage / waiting for a reply / review rounds / Tasks / cost". `--json` holds `stages` (p50 / p90 / count per stage), `pbis`, `cutPbis` and others
- **Switchboard's Tasks**: from the DB (`switchboard.db` in `SWITCHBOARD_HOME`, read-only), among the Tasks of the workspace whose stored values were read, it counts those that are process Tasks (`stage_issue` is the number of a PBI or a Task) or whose title begins with `#<the number of a PBI or a Task> `, and the bundle Tasks that took the PBI ("By process" below): count, running time (from creation to the last event, not counting trailing `status` events such as the container cleanup note after `done`; the same as `routingLog`) and cost (the total of the ledger). A bundle Task is counted in full on each PBI it took: a bundle over three PBIs puts its whole cost on each of the three rows and in each of their Story Points actuals, so these per-PBI numbers are not to be summed over PBIs (the table by process counts it once). Issue numbers overlap across repositories, so it narrows by workspace. When there is no DB, the Task columns are not printed. For each PBI it also counts how many times an implementation (`stage_action` is `complete`; a resume counts once) was launched among the process Tasks with that PBI number (`pbis[].tasks.implementLaunches` in `--json`), and prints 2 lines after the table: `実装を 3 回以上起動した PBI: <n>/<number of PBIs whose Tasks could be read>（<%>）` (`不明` when no PBI could be read) and `段 wait の中央値`. These are the numbers for seeing whether the improvement to the wait (resuming implementation once the other PBI's merge is in) worked
- The 3rd table is, per week, `PBI 起票 / PBI 閉鎖 / 要望 起票 / 要望 閉鎖 / 純増 / 先送り Task / そこからの起票` ("Backlog net growth and deferrals" above). When there is no DB, the two deferral columns are `-`. `weeks` in `--json`
- The 4th table is the actuals per Story Points: `SP / 件数 / Task の数 / 実装 / Task 1 件あたり / Task 分解 / 費用` (smaller SP first; PBIs without SP are not included). Task count, implementation time, split time and cost are p50 (p25 to p75) (p25 and p75 are nearest-rank); the time per Task Issue shows its p50 only. Task count = the number of the PBI's Task Issues (sub-issues) (`pbis[].taskIssues`; if the list was cut it shows fewer; Tasks closed after being withdrawn also count); cost = the total of Switchboard's Tasks (`tasks` above); a PBI whose DB cannot be read is not included in cost. The run times are the time the runner was working, not the wall clock: a turn is a `session.start` and the `session.end` after it, and the time between a wait (a usage limit, a reply) and the next turn is not counted; an aborted turn runs to the last event before its end that is not a `permission.resolved` (a daemon that starts again closes the open permissions and the turn at its own time); a turn still running is not counted. A Task whose event bodies were archived keeps its `session` rows, so its run time is still read. The implementation time sums the Tasks of the PBI's implementation stage (`stage_action` `complete`), the split time the Tasks that split it into Task Issues (`to-tasks`); a bundle Task has no stage and is left out. The run-time columns count only the PBIs with an implementation Task that ran; the count column counts all the closed PBIs of that Story Points. The run times are read by `spBaselines` (`packages/core/src/backlog-estimate.ts`), the same function the Backlog screen's estimate of an open PBI reads. The screen always reads the PBIs closed in the last 45 days (`ESTIMATE_DAYS`), so the two agree when the report runs with `--days 45`. `bySp` and `baselines` in `--json`. The table itself is not shown on `GET /api/flow` or on the screen
- The 5th is the table by model pair under the Story Points table, with one line per difference between two pairs (`組ごと`; "By model pair" below). `byModelPair: { rows, diffs }` in `--json` (`null` when there is no DB); it is not shown on `GET /api/flow` or on the screen
- The 6th is the table per way of working (`型\tPBI\tSP\t…`, `byProcess`; "By process" below). `byProcess` in `--json`; it is not shown on `GET /api/flow` or on the screen
- The 7th is the table of "Review rounds" below for the same `--days` and `--repo`, followed by one line `見直しの候補: <rule>（<counts>）` per rule that needs a second look (`見直しの候補: なし` when none). A rule is named when at least 3 PRs went through it in the period, the median of its rounds per PR is at least 2, and its fixes per round are under 1 (fixes come only from the `## レビュー対応` triage tables, so a rule whose PRs post no table counts 0 fixes and can be named for that alone; `CANDIDATE_MIN_PRS`, `CANDIDATE_MIN_ROUNDS` and `CANDIDATE_MAX_FIXES_PER_ROUND` in `scripts/review-rounds.ts`; constants, not settings). The line only names it: whether to change the rule is a person's call over the whole table, and nothing is filed from it. When the table cannot be read (the app does not answer, no GitHub repository) one line `レビューと再チェック: 読めなかった（<reason>）` is printed instead and the exit code is not changed. `reviews: { rows, candidates }` in `--json` (`null` when not read); the keys above are unchanged
- Outside the 7 tables, after the Story Points table, comes the list of outliers and the share of PBIs within half to twice the median ("Outliers" below). `--json` has `within`, `judged` and `outliers`, all `null` when the report does not compute them (no DB, or `--days` under 45)
- To get the table for your own repository, run `bun scripts/flow-report.ts --days 30` inside an app Task that looks at that clone, and it comes out first
- How to read it is in "How to read the numbers" below

### GraphQL consumption and when it stops

GitHub's GraphQL allows 5,000 points per hour, shared by all of the machine's Tasks. The thresholds below are the constants `MIN_REMAINING` (the least budget that lets a run start) and `MAX_COST` (the most points one run may spend), and the comments read per PR are `COMMENTS_MAX`, all in `packages/core/src/flow.ts`; the values are read there.

- At the start of a run it reads the remaining points, and **if fewer than `MIN_REMAINING` remain, it reads nothing, prints the reason and stops** (exit 1)
- From GitHub, the flow reads merged PRs (`fetchMergedPrs`); `flow-report` also reads the reverting commits once per run (`fetchRevertedPrs`: the commit search and `commits/<sha>/pulls`, REST, whenever there is a repository). Of the PBIs closed in the period, it reads the PRs merged after the creation date of the oldest PBI, one search page at a time (`PR_QUERY`), up to `COMMENTS_MAX` comments. When no PBI was closed in the period, it does not read the merged PRs. **If one run is likely to exceed `MAX_COST` points, it stops before calling**
- Limit: for a PBI that has a PR with more than `COMMENTS_MAX` comments, the number of reviews comes out low. It is marked with `*` in the table, and the numbers are printed in `cutPbis`. Issue comments are stored values, so only what the import read
- GitHub sometimes returns HTTP 504 (it only reads, so re-running after a few seconds is fine)

## The Backlog screen and `/api/flow`

At the very bottom of the Backlog screen there is a section `流れ（直近 30 日）` (no new screen, tab or chart is added). The point is that even in an environment where commands cannot be typed, you can notice the stuck stage and decide which stage to act on.

- **What it shows**: per stage, the median, the p90, the median of the previous 30 days and the change (7 rows); the number of PBIs closed in the period and their Story Points; the stage with the largest median; and the 5 PBIs with the longest sum of stages (pressing one opens the GitHub Issue). A stage that became 20% or more slower is red, and one that became 20% or more faster is green. A stage that is unknown in either period shows "—" and no change (it is not written as 0 either)
- **`GET /api/flow`**: it `summarize`s the PBIs closed in the last 30 days and the 30 days before that, from the stored values of all registered workspaces, and returns them (`flowView`. Issues are the stored values, PRs come from GitHub. For an app-only backlog it reads the PRs of the GitHub repository of the checkout's `origin`; with none, it reads no PRs and the PR stages are unknown). It can be viewed outside a Task. It stores nothing. A workspace that has never been imported has nowhere to read from, so it is not counted and its name is put in `unread` (the section shows `取り込み前で、数に入っていません`)
- **`estimates` and `outliers`**: `estimates` is, per repository, the Story Points table of the PBIs closed in the last 45 days (with the share within half to twice the median), and `outliers` is the list of those repositories' outliers, newest first ("Outliers" above)
- **`weeks`**: the weekly filed / closed / net growth and the deferred counts of the last 30 days (the total over all repositories). Counted the same way as flow-report's weekly table (the number of Tasks covers only the workspace whose stored values flow-report read), and not shown on the screen
- **1-hour cache**: the result is held in the daemon's memory for 1 hour, and during that time GitHub's PRs are not read. A result with a repository that could not be read (`errors` is not empty) is not kept, and is read again the next time it is opened. It is read again with `?refresh=1` (the screen's `読み直す`)
- **When it cannot read**: when the GitHub API's remaining points are few (under `MIN_REMAINING`), the run would exceed the limit, or `gh` fails, the reason goes into that workspace's `errors` and the other repositories are returned. The section shows a line with the reason, and the Backlog list is read separately from the flow, so it appears as before

## Review rounds

`bun scripts/review-rounds.ts [--days 30] [--repo <owner/name>] [--json <file>]` prints a first line saying when the app's records begin (`記録は <date> から`; `記録はまだ無い` when there are none: a period before it is not in the table, and no earlier period is filled from the comments), then one tab-separated row per rule: each recheck kind of the merge gate (the kinds only a user's answer lifts have no row, since no recheck runs for them), `review` (the main review route) and `direct` (merged with no main review). Nothing is stored; every number is counted from the app's records (the review jobs with their findings, the stored PR comments; `GET /api/merge-records/history`), not from the PR's comments on GitHub. Exit 0 = printed, 2 = could not read or bad arguments. `--json` holds all rows, each with its `afterMerge` and `rounds` parts (`null` when the rule has none).

Under the table, four more lines (`--json` has them as `loops`) count the loops a review can fall into, by the jobs that began in the period: the PRs that asked for the arbiter three times or more; the PRs that asked for the exhaust round (`as: exhaust`) two times or more; the arbiter jobs that began while a main or attacking review of the same PR and head was still running; and the main reviews that began on the head of an earlier passing main review of the same PR that recorded its findings (a run with no new commit).

The columns are in two groups.

**`拾った問題` (problems caught)** has what is known after the merge and what the reviews found:

- **`自動マージ`** (recheck-kind rows only): PRs merged with that kind lifted by a recheck of the merged head and no user answer
- **`戻された`** (same rows): of those, the PRs a revert on main took back
- **`監査の抜き取り` / `監査の finding` / `finding の率`**: PRs with an audit record in the period (an audit job of the app that read the PR's merge commit), and those the latest one found something in. For a recheck kind the PRs are the auto-merged ones of that kind; for `review` and `direct` they are the PRs of that route. A rule with nothing sampled shows a rate of `-`
- **`blocker` / `should-fix` / `nit` / `question`**: the findings of the rounds of the period, by severity
- **`修正` / `Issue 化` / `対処不要` / `回答`**: what the triage summaries of the period say became of them

For a recheck kind the after-merge PRs are only those merged in the period, while `review` and `direct` count every PR audited in the period (this is how `merge-audit` counts each); the counting is that script's (`tally`, `auditRows`) and is not done a second way.

**`掛かった往復` (rounds it took)**:

- **`PR`**: PRs with a round of the rule in the period. **`往復の中央値` / `往復の最大`**: the rounds per such PR
- **`同じ場所への再指摘`**: findings of the 2nd round or later on a `path` that an earlier round of the same PR and rule already named
- **`合格までの分の中央値`**: minutes from the start of the PR's first round of the rule to the pass. For a recheck, the pass follows merge-gate's rule for the kind (`rechecksOf`): a kind passes with a passing arbiter job (an `as: arbiter` review job with no missing viewpoint and no unreadable line; a ruling for the reviewer does not stop it); a PR with none yet is left out. For `review`, it is the end of the last round

A rule with no rounds in the period shows `0` for the round counts and `-` for the medians. The triage columns (`修正` and the others) count the triage tables posted in the period on their own, so a round summarized before the period and triaged inside it adds to them while its rule shows `PR 0`. The time until the pass also ends inside the period: for a recheck, a pass after its end is not used and such a PR has no time in that period; for `review`, the last round before its end closes the time.

### How a round is counted

- A round is one review job that passed and left its findings (its output had a `### Findings` section): of `review` when it is the main review (no `as`, or `fallback` at a usage limit), of each kind it names when it ran as a `recheck` (a job of several kinds is one round of each kind, and each kind's round counts all its findings, since they are not told apart by kind). An audit, an attacking review, a failed job and a word that is not a kind of the merge gate are not rounds
- A finding is a line of the job's `### Findings` section with a weight and a `path:line`, as the job's record keeps it; one whose place could not be read (no path) is not counted
- The reply to a review and the fixes are not read, only the triage table of `## レビュー対応` in the PR's stored comments (one row per reviewer cell: `claude` and `claude（修正の見直し…）` are `review`, `codex（recheck responsibility、2 回目）` is that kind). The stored comments carry no author, so any comment that begins so counts
- The period is cut by the end of the round (and the time of the triage comment). The round number and the repeats count from the PR's first round that was read, so a PR that began before the period is counted from where it began
- The findings are not judged: whether one was a real problem is not decided here, only the table and the marks are counted

### Limits

- The wait before the first round is not included: when the review was asked is not recorded, so the time is measured from the `startedAt` of the first round's job, and the wait before it is not measured. The time is the median over the PRs, to a tenth of a minute
- `review` is the main review merge-gate counts; a reviewer cell without a recheck counts as `review` whatever its name, except the cell of the extra reviewer named by `extraReviewer` in `ops.config.json` and a `subagent` cell; a cell with a recheck counts under its recheck kinds only. A review done before the app recorded its jobs has no job: the records begin at the date the first line says
- Only the jobs of PRs touched from 7 days before the period are read (`LOOKBACK_DAYS`). For a PR whose rounds began earlier than that, the round number, the repeats on a path and the time until the pass start from its first round that was read
- The time until the pass ends at the last round or the first pass before the end of the period
- A recheck's findings are not told apart by kind when it ran several kinds at once (above)
- A high number in a rule with few PRs is a clue, not a verdict (see "How to read the numbers")

### Load

It makes one call to the app (`GET /api/merge-records/history`, a few MB for a period of 30 days) and, for the reverts, reads main's commits with `git log` in this clone (another `--repo` reads them through one paginated REST call). It asks GitHub nothing about this repository's PRs, so there is no rate check. It is meant for a manual run and a periodic report.

## By process

The closed PBIs are also grouped by how they were worked, so that the ways can be compared by time to main, cost and rework. `byProcess` (`packages/core/src/flow.ts`) pools the PBIs of each way; a way no PBI has is left out.

**How a PBI's way is decided** (`process`), in this order:

1. A bundle Task that took the PBI (the Task's provenance lists the Issues it took, `issues`) makes it `p3-bundle`
2. Otherwise a Task whose provenance is the staged pipeline (`process.id` is `p0-pipeline`) that worked on the PBI or one of its Tasks makes it `p0-pipeline`
3. Otherwise it is unknown (`不明`): a Task from before the provenance was recorded, a Task started without a process (typed on Home with the PBI's number in its title) or only under another process, no Task at all, or a run without the DB

A direct fix has no way of its own and is not counted as one: such a change is not a PBI that goes through the stages, so a row for it would compare something else.

**Start and main.** The start is the earlier of the end of stage `wait` (the PBI's first start mark, or the creation of its first PR when there is no mark) and the creation of its bundle Task. Main is the later of the merge of the PBI's last PR and the merges of the PRs its bundle Task opened in the repository the flow reads PRs from (for an app-only backlog, the checkout's `origin`). A bundle Task's PRs are found in its recorded tool calls, the same as the PRs a Task opened elsewhere; once a finished Task's events are archived (a Task that finished more than 30 days before the archive runs) they are no longer there, so a bundle Task archived by then shows no PRs, which leaves its PRs out of main, review rounds and reverted PRs. A long `--days` reaches such Tasks more often. `着手→main` and `着手→閉じる` are the medians of start to main and start to close; a PBI missing a mark is left out of that median.

**Counted once.** A bundle Task can take several PBIs. Within a way, a Task's cost is added once by its id and a PR is counted once by its number, however many of the PBIs refer to it. Without this, a bundle would be charged to every PBI it took. `額/SP` is the pooled cost of the PBIs that have Story Points over their Story Points (a PBI without Story Points adds to `額` only). When the DB was not read, the cost is `不明`, not `$0`. Because a bundle gathers PBIs with large Story Points and PBIs that were waiting on an overlap, compare a bundle with the staged pipeline by `額/SP` and `着手→main`, not by the PBI count.

**Review rounds and reverted PRs.** `レビュー往復` is the median number of `[<name>] review` comments per PR. A regression is a reverted PR: a PR that a later, different PR reverted after it was merged. It is read from the commits on the default branch whose message says `This reverts commit <sha>` (GitHub's commit search, one read per `flow-report`; the screen's `GET /api/flow` does not read it). For each such commit R and the commit S it names, the merged PRs S came in (`commits/<sha>/pulls`) minus the merged PRs R came in are the reverted PRs; a revert inside the same PR, a commit that came in no merged PR, a fix that went forward without reverting, a message that only quotes the phrase in prose (only git's own line counts) and a named commit GitHub does not have (a branch's commit before a rebase) are not counted, and a PR reverted twice counts once. A rollback PR made by `scripts/rollback-pr.ts` (subject `revert: <tag> に戻す`) has no such line and is not counted here, though the `戻された` column of `review-rounds.ts` ("Review rounds" above) counts it. The comparison comments (`[<runner>] compare`) are not read. `後退（戻した PR / PR）` is the number of the way's PRs that were reverted, with the way's PR count in parentheses; every merged PR is in the denominator, so `0（12）` reads as 12 PRs and none reverted. Without a GitHub repository no PR is read and it shows `不明`.

**What the cost covers.** Cost is the total of the ledger for the Task. A subagent's use inside a Claude Task is in the ledger through the model usage the runner reports. A review job the app ran has no Task of its own: its use is booked as ledger rows under the Task that asked for it (source `job`), so it counts when that Task is one of the PBI's. Use that the ledger never saw is not counted: for example a `codex exec` run directly from a Task's shell. A way that relies on such runs looks cheaper than it was.

**Small samples.** A way with fewer than 3 PBIs is marked `（少ない）`; do not compare its medians. When many PBIs are `不明`, do not trust the comparison between the ways either. Like the other tables, it is read for the change before and after an action, not as a target.

## By model pair

The implementation Tasks of the closed PBIs are also grouped by the model pair they ran under, so that a change of the model given to the implementation can be compared by numbers for each Story Points value. `pairTable` is in `scripts/flow-report.ts`; `actualsByModelPair` and `pairDiffs` are the pure functions in `packages/core/src/model-pairs.ts`; and `implementTasksOf` (`packages/core/src/db/issue-work.ts`) reads the Tasks.

**The pair of a Task** is written `<model> / <delegated>`:

- `model` is the model the Task ran on (`tasks.model`). A Task with none is `既定`
- `delegated` is the model the Task handed each Task's implementation to. It is read from the note a stage Task's conversation starts with (`delegatedNote` in `packages/core/src/evals.ts`), taken from the first three events of the Task (`delegatedModelOf`). A Task with no such note is `任せない`
- `tasks.subagent_model` is not used. It holds the value of the setting for the subagent model, not the model a Task handed its implementation to
- Only implementation Tasks (`stage_action` `complete`) count. The split Tasks and the bundle Tasks are not in the table

**Mixed.** A PBI whose implementation Tasks ran under two or more pairs is in the `混在` row of its Story Points. It is not compared with the pairs.

**Columns.** The count is the number of PBIs. The run time is the PBI's implementation run time (`implementMs`, as in the Story Points table). The cost is the PBI's implementation cost, the sum of its Tasks. The review rounds per PR are the mean over a PBI's merged PRs, then the p50 across the PBIs; a PBI with no merged PR is left out of it. The launches are the number of implementation Tasks per PBI. Reverted PRs are the row's PRs that a later PR reverted (`不明` when the reverts were not read; see "By process"). The judged results are the Tasks' judged results, with `未判定` for a Task with none.

**Differences.** For each Story Points value, two pairs that each have at least `PAIR_MIN` (10) PBIs get one line: the ratio of the later pair's medians to the pair with more PBIs, for run time, cost and review rounds. A pair with fewer PBIs gets one line that it lacks PBIs, and no ratio. The 10 is the count a comparison needs, a constant rather than a setting. The lines only show the numbers; nothing is decided from them.

**Limits.** A PBI without Story Points is not counted. A Task whose events were archived keeps its `status` events, so its pair is still read. The pairs are read from the DB; without one, the table is replaced by one line that says so.

## Outliers

A closed PBI whose implementation took more than twice the median of its Story Points is an outlier. The judgement is `flowOutliers` (`packages/core/src/flow-outliers.ts`), which `GET /api/flow` calls, and the report calls the same function, so the same PBI gets the same answer in both. A closed PBI's own page judges it with the same window and the same median (`closedJudgement`, in the same file). The report prints the list after the Story Points table.

- **Window**: the closed PBIs of the repository's workspaces from the last `ESTIMATE_DAYS` (45) days. The median is taken over the same window. The report reads the PBIs for `--days`, and a window shorter than 45 days would give other PBIs, so with `--days` under 45 the report prints one line saying the list needs 45 days or more and prints no list
- **Not judged**: a PBI worked in a bundle Task (`process` `p3-bundle`); a PBI without Story Points; a PBI with no implementation time (no implementation Task ran, or no DB); a Story Points value with fewer than `ESTIMATE_MIN` (5) closed PBIs in the window
- **Ratio**: the PBI's implementation time divided by the median of its Story Points. An outlier is a ratio above `OUTLIER_RATIO` (2). Exactly 2 is within. Being below half is not marked
- **Differences**: five counts of the outlier's work, each shown with the median of the same count over the judged PBIs of its Story Points (the PBI itself is among them): Task Issues (sub-issues), merged PRs, review rounds (the `[<name>] review` comments summed over its PRs), implementation launches, and the number of `## 判断待ち` comments (the waits for a reply). A median that cannot be taken is `-`
- **Share**: the number of judged PBIs within half to twice the median, out of the judged PBIs
- **`--json`**: `outliers` has the same shape as `FlowView.outliers`, newest first; `within` and `judged` are the share

## How to read the numbers

- **Do not make it a goal, do not compare with others.** As DORA warns, making numbers a goal distorts the agents' behavior. What to look at is your own before and after (the median and p90 before and after acting) and which stage is large
- The median is the typical case, and the p90 is the ones that dragged on. The size of a stage is a clue to "where it got stuck"; the cause is decided by reading the PBI's Issue
- Waiting for a reply is the total over the whole PBI, and it does not say at which stage the waiting happened (it is not a breakdown of the stages). Do not decide that a stage is large because of waiting for a reply. It is added per Issue, so time that overlapped across separate Issues is counted twice. Check what is inside the stage in the PBI's Issue comments
- Do not trust the median of a stage with a small count or many unknowns (a PBI whose marks were not left becomes unknown)
- Only PBIs closed in the period are counted. For what is stuck now, look at `止まっている` on the Backlog screen

## The improvement loop

How to run it (pick the stage that takes the most time and raise a request for improvement, then check whether the previous request worked by the medians before and after) is in the skill `.claude/skills/flow-loop/SKILL.md`.
