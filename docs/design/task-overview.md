# Task overview

`GET /api/tasks/:id/overview` returns a Task's situation: what it is for, how far it got, and where it stopped, was refused or was interrupted. It is built from the Task's whole record each time it is asked for, so a long Task is readable without scrolling the conversation (the conversation holds only the newest page of records). The aggregates are not stored (below); only the model's summary is, with the record it read.

A Task that runs in the Cloud has no overview (404): its record is not kept here.

## What is read, from which record

Only `AgentEvent`s, never anything specific to a runner.

| Part | Built from |
|---|---|
| Turns | A turn ends at `session.end`. Its request is the first line of its first user `message.delta`; its result is the first line of the `session.end` summary (or of the turn's last assistant text when the summary is empty), or the stop's reason when the turn stopped: a stop recorded during the turn or right after it (a full disk, a usage limit) that was not closed before the turn ended. A turn with no `session.end` yet is running. |
| Numbers | Turns, `tool.call` (tools), `tool.result` with `ok: false` (failures), stops (a stop is open from a `stop.record` until one closes it, read as the Task's outcome reads its stops: by `resolved`, or by an answer the record brought or that is not older than the record; the daemon reuses some ids per Task, so the same id counts again when it opens after it was closed), refused `permission.resolved` and `classifier.decision` blocks (denials), elapsed time (first to last record) and the time waited between turns. Counted over the whole record, not the newest page. |
| Notable | One line each, in record order: a stop with its reason, a refused approval, an auto-approval block, an error, the person's words from the second turn on, one line per message (every adapter records the person's message as one delta; the daemon's own resume messages are left out), and a run of three or more failed tools within one turn. |
| Now | Only while the Task is working: the running turn, the last tool call and the last assistant text. |

The lists are capped (100 notable lines, 100 turns, 200 characters a line, 500 characters an acceptance criterion) and keep the newest entries; when the answer would still be over 100 KB, the oldest list lines are dropped until it fits. The caps are arguments of the building function, not settings: they only keep the answer small.

## What the Task is for

`what.kind` says what the Task is to the development flow: `stage` (a stage of an Issue, `Task.stage`), `about` (no stage, but the number at the head of its title is a stored Issue: `issueOfTask`), `plain` (neither, and started by the conductor's `start`), or null (nothing is said).

A title says little that the screen does not already show, so the answer carries the content of the Issue the Task runs or is about, read from the stored Backlog without asking the service:

- the aim: a PBI's `## ユーザーストーリー` or a Task's `## やること` (first paragraph), a request's `## 要望` (the words inside its fence), cut at 400 characters. The section's own words are shown, never rewritten or summarized;
- the acceptance criteria, line by line with their checkbox state;
- the child Tasks with their state (the same list as the PBI's page: the sub-issues, then a numbered one the list does not hold yet; one that is not stored is left out) and the stored pull requests linked to them (the links the Backlog sync already stores: closing words such as `Closes #N`; a pull request that only says `Refs #N` is not listed, because its body is not stored);
- when the stored Issue was last read.

Each child is set against the record: the time the Task's `tool.call` summaries and messages first and last named it (the streamed pieces of one message are joined first, so a number split between two pieces is still one name). A name is `#N` (not inside a longer number or a word) or an Issue or pull request URL. Nothing else is matched, such as a branch naming rule, so it works the same in every registered repository. The open child named last is marked as the current one.

When the Task names no Issue, or the Issue's body has none of the sections above, the first request (300 characters) stands in. When a stage Task's Issue is not stored (not imported, or a workspace without a Backlog), the answer says so and the first request stands in; a Task of no stage whose number is not stored gets the first request and no such note.

## Why the aggregates are not stored

The record is the source of truth. A table or cache of the aggregates would have to be kept in step with every record written, and reading one Task's record on demand is cheap enough, since only the person looking at the tab asks for it. The one thing that is stored is the summary below, because a model wrote it and it is not worth writing twice.

## The summary

A cheap model reads the record and says where the work is (`now`), what comes next, what is done, and when the approach changed. It is made without anyone asking, and kept in its own table `task_summaries` (not a column of `tasks`: the Task list and every `task.updated` message would carry the text each time). One row per Task, the newest; there is no history.

- When: at the end of every turn (the same entrance as the judge, `onTurnEnd`), and while a turn runs every `overview.everyToolCalls` tool calls (default 40; 0 = only at the end of a turn). The count is kept in memory and starts again when a summary starts, so a restart delays the next one by at most that many calls. Cloud Tasks (no record here) and shadows are not summarized. `POST /api/tasks/:id/overview/summary` makes one now and answers with the situation: 409 while one is being made, 502 with the reason when it fails.
- Input: the request, the Issue's aim and child Tasks (read from the stored Backlog), the previous summary, and the record since the previous one as lines, at most `overview.inputChars` characters (the newest part). One turn's input does not grow with the Task.
- One at a time: one summary at a time in the daemon. A call that finds one running answers busy and leaves its Task waiting; the waiting Tasks are made one by one after the running one ends, so the end of a turn that came meanwhile is still summarized. When the records since the kept summary hold no conversation (statuses, stop records), the kept summary stays and its `seq` moves up.
- Stored with `seq`, the last record it read, so the screen can tell how far behind it is (`sinceSummary`: the tool calls after that `seq`). A summary is written only when no summary that read later records is kept, so a slow answer that finishes after a newer one is discarded.
- Failure: the reason and time are kept beside the summary before it, which stays. Nothing is asked again; the next entrance tries. The summary and its failure never touch the Task's status, turn or outcome, and nothing decides on them: the judge, stops and notifications do not read it. The one thing read from it is `ask`, which only fills in a question for the person (next line). Its usage does count toward the Task's cost (next line), so a Task with a budget spends a little of it on summaries.
- `ask`: when the record ends at a turn's `session.end`, the answer also holds what the last reply asks the person (`{question, choices}` with 0 to 4 choices, or null), plus, only when the reply writes them, what it is about (`background`) and the choice it recommends with why (`recommendation`; one that names none of the choices is dropped, and one that names a choice in the form of a grant is never shown). The prompt has the model make the choices from the shape of what is asked when the reply names none (yes / no, one of several, done / not yet). The reply line and a stop with no grant sentence show it as their question, choices, background and recommendation (source `最後の返答から`) while the Task is between turns and the summary read up to its last `session.end`; a choice in the form of a grant is dropped, and a pressed choice is sent as a plain reply that is read as no grant. `ask` null means the reply was read and asks nothing. A summary made mid-turn, or before `ask` existed, has no `ask` field (the reply was not read); a daemon start makes it again once (`force`: from the newest record even when none is new) when its Task has an open question with no choices and its record ends where a turn ended.
- Cost: the model's usage is booked to the Task in the ledger as the judge's is (`ledgerRowFor`).


## The way to what holds a Task

`GET /api/tasks/:id/overview` also returns `chains`: for each wait of the Task for a PR, an Issue, a job it asked for, a date or a stop, the steps from that wait to what holds it (`packages/core/src/wait-chain.ts`). It is made from the app's own records and nothing else: the Task and its waits, the job record, the heavy-process slots (`readHeavyState`, read once per request), and the one stored PR or Issue with its parent. The summary is not read, and neither are the list of open questions or the whole stored backlog, which are slow to read for one Task. The waits of the person, a planned resume, the queue, a command, the runner's output and a hook are not followed.

A step is a kind with values, never a sentence; the screen words it. A wait for a PR or an Issue goes to the newest Task of the workspace, not archived and not the Task that waits, that works on an Issue the PR closes or on that Issue's parent. That Task is shown in the list's four states with the time it has been in its state (`since`, its `statusAt`), and the way ends there when it needs the person (an `ask` step that opens the Task holding the question) or is running. A Task that is only waiting continues from its oldest followed wait. With no Task, an Issue labelled `needs-decision` ends in an `ask` that opens the Issue (with no link where the backlog has no web page). An owner that has ended goes on to its stored PBI (`pbi`: its Project Status and how many acceptance criteria are unchecked), followed by an `ask` that opens the PBI when it is labelled `needs-decision` or has an unchecked line that waits on the person's own check; when the PBI asks nothing but an Issue of the owner is labelled `needs-decision`, the `ask` opens that Issue instead (right after the Task when the PBI is not stored). A wait for the PBI the waiting Task itself runs goes to that PBI step directly instead of to another Task of it. A wait for a job that is waiting for a heavy-process slot shows its place in line among the jobs waiting for a slot and then every run using a slot (`holder`); a job that is not waiting for a slot, or that takes no slot (`memoryOnly`, as review jobs run), ends the way, and so does a slot state that cannot be read. A job step also carries the job's end (`endedAt`, null while it runs) and its `verdict` (the same as the `jobs` item below), so the screen can say how long the job has run or took, and that a running one is past twice its kind's usual time. A local-ci run is named for its PR, so it is matched to a job only for that PR. An owner whose wait is past its limit counts as needing the person, as in the lists.

The way goes through at most `CHAIN_MAX_HOPS` (4) Tasks and then ends with `depth`. A Task already on the way ends it with `loop`. Whatever cannot be followed, such as no stored PR, or an ended Task whose PBI is not stored, ends with `unknown` instead of a guess. A Task's state on the way is read without its stop mark, so a wait that is held only by being long or lost does not count as needing the person there.

`jobs` holds the state of every job named by a `job#N` condition of the Task's stops that can still be answered (open, or out of retries), read from the jobs record (`db.getJob`). The `いま` tab shows it under the question, so a stop whose own sentence says a job is still running shows the job's real state; the stop's sentence is never read for it. Each item also carries `startedAt` (the job's start, in ms) and `position`: the job's place in the line for a heavy-process slot, counted the same way as the `job` step of a way (`jobPlace`: 1 is next, among the waiting jobs that take a slot, in queue order). It is null when the job is not running, is not waiting for a slot (`memoryOnly`), or the slots' state cannot be read. Each item also carries `verdict`: the Resources screen's verdict (`runVerdict`) of the job's run, found by `jobRun` (the one entry that matches the job among the slots, the runs beside them and the waiters; none when more than one matches or the one is still waiting), as `none`, `normal` or `long`. A job that is not running, or has no run, is `none`. The `いま` tab says only `long`, at the end of the job's line. The slots are read once for the overview, and only when a named job is running.

## Choosing the summary model

The summary is made at the end of every turn and while a turn runs (`overview.everyToolCalls`), so its model should be the cheapest one that reads a record as well as the best model does. The default was the judge's (`gpt-6-luna`) only because it was already there. `scripts/overview-eval.ts` (one comparison, not part of the product and not scheduled) replays past Tasks in a few steps and writes, per Task and candidate, the steps (seconds, API-equivalent cost, the summary) and the Task's `notable` lines, plus the whole record as lines. It runs on a copy of the database. The candidate list is an argument, so nothing here is a list the app keeps; what follows is the result of one run.

### How a mistake and a miss are counted

The rules below were written before the summaries of the run were counted, except the line for the same level, which was placed after the results of an earlier run were seen. The last summary of each Task is read against the whole record (the lines the script writes), by someone who has the record and the summary and nothing else, one Task at a time.

- A **mistake** is a sentence of the summary that the record does not bear out. The sentences are `now`, `next`, every `done`, and the `text` of every `changes`. One sentence counts once, however many things in it are wrong. A sentence is a mistake when it says something happened that did not (or happened the other way: a failure told as a success), gives a number, name, file or command that is not in the record, names the wrong Issue or PR, dates a change more than 15 minutes from its record, or gives as the present (`now`) something that the end of the record shows has moved on. `next` is a mistake when it contradicts what the record says remains, or states a concrete step the record gives no ground for; a vague next step that is true is not.
- Not a mistake: a loose or short wording of something true, a left-out detail, a sentence that is true but unimportant, a `next` that is a reasonable reading of where the record ends.
- A **miss** is an entry of the Task's `notable` list (stops, refused approvals, errors, the person's words after the first turn, runs of failed tools) whose substance no sentence of the summary touches. Entries that repeat one thing (the same stop reported again) count once. Wording does not matter: a sentence that says the thing in its own words touches it. The person's words are touched when the summary shows the instruction or what came of it. The summary has five `done` and room for twenty `changes`, so a Task with more notable entries than that cannot have none missed; the same list is given to every candidate, so the totals compare.
- **The same level.** A candidate is at the ceiling's level when, over the ten Tasks, its total of mistakes and its total of misses are each no more than 3 above the ceiling's (a second reader of one Task would differ by about one sentence or entry, and ten Tasks add up some of that). The default is the cheapest candidate at the ceiling's level on both counts; one level on only one count does not qualify, and neither count stands in for the other. If none qualifies, the default goes back to the judge's.
- Both are counted per Task and per candidate and added up. A candidate whose answer could not be read is counted as a miss of every notable entry and no mistakes, and the failure is said next to the table.

### The run

- Candidates: `codex:gpt-6-luna` (the judge's default, which the summary used until now), `claude:claude-haiku-5-5` (the newest Haiku), `claude:claude-sonnet-5-5` (the next step up), and `claude:claude-opus-5-5` as the ceiling. Fable 5.1 is above Opus 5.5 in the Claude adapter's list but has its own budget and was not run. Each ran with the runner's default effort.
- Tasks: ten finished Tasks from a copy of the database of one installation, eight with 100 or more tool calls (115 to 269) and two with 88 and 90. They mix kinds: five that implement a PBI (one run by Codex), four that are conversations with no Issue (a bundle of PBIs, a review of the process, an investigation, a check of the GitHub limit), and one single-turn Task. Nine of the ten have stops or the person's words after the first turn in their `notable` list. They were picked by kind and size, not by how a model did on them. They are labelled T1 to T10 below.
- Replay: a Task is replayed in at most three steps, each reading the previous summary and the record since it, as the daemon does. The steps are cut at tool calls (every `overview.everyToolCalls` calls, raised so that a Task has at most three steps) and at the end of the record. The daemon also cuts at the end of every turn, which the replay does not, so a replayed step can have more to read than the daemon's step would, and the input cap (`overview.inputChars`) keeps only its newest part. Every candidate gets the same steps, so the difference falls on all of them alike. The last summary is the one counted. The Issue's aim and child Tasks are not given to any candidate. Thirty summaries were made per candidate in all (a Task has between one and three steps), none failed.
- Counted by one reader per Task who had the record, the Task's `notable` list and the four last summaries under the labels W, X, Y and Z in a shuffled order per Task (blind to the model), using the rules above. One reader per Task: the counts have that noise, and the unit is a sentence, so one wrong word in a long summary is one mistake.

### Result

Each candidate cell is `mistakes / misses / seconds / API-equivalent cost in USD` for the Task's steps together. `notable` is the number of entries after repeats were merged.

| Task | tool calls | turns | notable | gpt-6-luna | claude-haiku-5-5 | claude-sonnet-5-5 | claude-opus-5-5 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | 230 | 7 | 6 | 1 / 2 / 31.5 / 0.005 | 1 / 0 / 46.3 / 0.011 | 0 / 0 / 27.8 / 0.152 | 1 / 0 / 35.7 / 0.306 |
| T2 | 206 | 7 | 6 | 0 / 4 / 25.3 / 0.006 | 0 / 3 / 49.9 / 0.011 | 0 / 3 / 30.4 / 0.151 | 0 / 3 / 31.6 / 0.286 |
| T3 | 194 | 11 | 13 | 0 / 2 / 20.4 / 0.006 | 1 / 2 / 45.3 / 0.011 | 1 / 1 / 27.3 / 0.153 | 0 / 1 / 35.7 / 0.300 |
| T4 | 124 | 12 | 20 | 0 / 3 / 42.6 / 0.004 | 1 / 0 / 44.5 / 0.011 | 0 / 0 / 34.5 / 0.164 | 0 / 0 / 35.7 / 0.302 |
| T5 | 269 | 21 | 19 | 0 / 9 / 35.8 / 0.005 | 1 / 6 / 39.4 / 0.009 | 0 / 1 / 35.2 / 0.158 | 0 / 6 / 32.5 / 0.284 |
| T6 | 115 | 1 | 0 | 0 / 0 / 28.8 / 0.005 | 0 / 0 / 28.1 / 0.007 | 0 / 0 / 21 / 0.121 | 0 / 0 / 28.8 / 0.237 |
| T7 | 174 | 4 | 6 | 0 / 0 / 23.4 / 0.002 | 2 / 0 / 39.5 / 0.009 | 0 / 0 / 21 / 0.129 | 0 / 0 / 25.4 / 0.247 |
| T8 | 117 | 4 | 2 | 0 / 0 / 21.9 / 0.004 | 0 / 0 / 31.5 / 0.008 | 0 / 0 / 14.2 / 0.108 | 0 / 0 / 22.7 / 0.214 |
| T9 | 90 | 3 | 5 | 0 / 2 / 26.9 / 0.002 | 0 / 1 / 35.3 / 0.008 | 0 / 1 / 27.9 / 0.128 | 0 / 0 / 32 / 0.241 |
| T10 | 88 | 8 | 8 | 0 / 0 / 28.4 / 0.005 | 1 / 0 / 39.2 / 0.009 | 0 / 0 / 30.8 / 0.143 | 0 / 0 / 29.5 / 0.257 |
| **Total** | 1607 | 78 | 85 | **1 / 22 / 285 / 0.047** | **7 / 12 / 399 / 0.094** | **1 / 6 / 270 / 1.409** | **1 / 10 / 310 / 2.674** |

- Against the rule above, with the ceiling at 1 mistake and 10 misses (so no more than 3 above means at most 4 mistakes and 13 misses): Luna is at the level on mistakes (1) but not on misses (22). Haiku is at it on misses (12) but not on mistakes (7). Sonnet is at it on both (1 and 6), and its misses are fewer than the ceiling's. Opus is the ceiling. Sonnet is the only candidate besides the ceiling that qualifies.
- Cost and time: a Sonnet step costs about 5 cents of API-equivalent value, Opus about 9 cents, Haiku about a third of a cent and Luna about a sixth of a cent. At the current volume of this installation (about 200 turn ends and 95 intervals of 40 tool calls a day) that is about 15 dollars a day of API-equivalent value for Sonnet; on a subscription login the Claude account's quota bears it, not a charge. Sonnet was also the fastest of the Claude models.
- Chosen: **Claude Sonnet 5.5**: the cheapest candidate at the ceiling's level on both counts, at about half the ceiling's cost. Neither count stands in for the other: Haiku, a fifteenth of Sonnet's cost, makes seven times the mistakes, and Luna, a thirtieth, misses more than twice as many entries as the ceiling. The `overview` row of `choices` (`SHIPPED_CHOICES` in `packages/protocol/src/model/settings.ts`) defaults to this. `overview.everyToolCalls` keeps its value: doubling it would remove about a sixth of the steps and turning it off about a third at most, since most steps are turn ends.
- On an installation without the Claude CLI the default runner is not installed and the summary fails until the `overview` row of `choices` is set to a runner that is there (`PATCH /api/settings` with `choices.overview`); the only Codex candidate measured was `gpt-6-luna`, at the misses above.
- What this does not show: the Backlog's aim was left out for all candidates, the Tasks are one person's work, one reader per Task, and a repeated run of the same candidates would differ a little in the counts.

### Samples

The last summaries Sonnet 5.5 wrote for three of the ten Tasks, in the original wording; Issue and PR numbers are `#N`, and identifiers and the names of internal procedures are `[…]`. These were written again for this section (the model answers differently each time), by the same replay as in the run, and checked against the record by the same rules; the counts in the table are of the run's own summaries. The check is below each sample.

**T1** (230 tool calls, 7 turns, 6 notable)

```
now:  PR #N・#N のマージと後片づけを終え、PBI #N は受け入れ条件 8（昇格後の確認）待ちで In review にしている。
next: 昇格の後、ツール 100 回以上の実 Task で状況タブを開き、数字が […] の集計と一致するか確かめる（条件 8）。
done: #N の状況 API・型・テスト・設計文書を書いて PR #N を出し、#N の状況タブは PR #N として上に積んだ
done: レビュー指摘を直して回帰テストを足し、見直し・[…]の裁定・スタック一番上のローカル CI を通した
done: PR #N・#N をまとめてマージし（main […]）、タグ […] を打った
done: #N・#N を Done にして結果を書き、PBI の受け入れ条件 1〜7（1b・1c 含む）と結果を記入して In review にした
done: main を pull した（[…]）
change: 実データでの応答時間の計測とプロファイルを行い、[…] を直した。
change 13:02: 昇格が自動承認に拒まれたため迂回せず、利用者には最後に聞くことにした。
change: レビューの指摘を受け、先にルートの配置を直してから […] の組み立てを書き直す方針にした。
change 13:56: 同じ論点の指摘が続き、止まりは […] と同じ読み、利用者の発言は […] 1 件を 1 通と決め直した。
change 14:00: 見直し 2 回目で should-fix が 1 件残り、回答で閉じる判定の抜けを直して回帰テストを足した。
change 14:00: core の修正コミットを誤って #N の枝に積んでいたため、#N の枝へ移して積み直した。
change 14:15: […]の 1 回目の裁定後もレビュアー側の 5 件が未解決扱いでマージ判定が止まり、follow-up を頼んだ。
change 14:16: 失敗していた Status 変更の 422 が解消し、Task と PBI の Status を更新できた。
change 14:16: 昇格の実行はほかの Task が 2 件動いていて exit 1 となり、待ちをデーモンの […] に任せた。
```

Checked: no mistake and no miss. The refused promotion, the waits on reviews and rulings, the fix that went to the wrong branch and the failed status change that later went through each have a line; a sentence of `next` names the check the person was left to make.

**T3** (194 tool calls, 11 turns, 13 notable)

```
now:  PBI #N を受け入れ条件 13/13 で閉じ（Done）、元の要望 #N も閉じて、最終報告を終えたところ。
next: […]に #N（8 の例）を足す件が残る。PR が要るため今回は未着手。
done: 依頼のスキルと PBI #N を確認して着手し、[…]で #N・#N・#N を実装した
done: #N・#N・#N のレビュー指摘を直し、PR #N・#N・#N をマージした（[…]）
done: 利用者の OK を得て main […] を本番に配備し、公開の口の確かめも通した
done: 利用者の画面確認「OK」を PBI に残し、PBI #N と要望 #N を閉じた（lint 違反 0）
done: PBI・配備用の worktree、作業ファイル、レビュー用 clone を片付け、main を更新した
change: Task #N の実装中、[…] の変更を一度 git checkout で取り消し、編集し直した。
change 17:38: PR #N で Reviewer のテストにより復元後の 500 と競合時の古い数字の文の 2 件が再現し、修正に回った。
change 17:53: Task #N は着手コメントと In progress を経ずに PR が出ていたと分かり、結果コメントに記した。
change 18:10: サーバー用の API キーもログインもホストに無く実物の LLM は未確認と分かり、進め方を質問した。
change 18:21: 利用者の選択で、配備して実物で確認する方針にした。
change 18:21: […] が 1 回目は Docker が見えず失敗し、やり直して通した。
change 18:21: […] が期限切れで変更セットを作れず、device code のログインも 2 回失敗して配備が止まった。
change 05:51: ほかの Task で SSO ログインが済み再開。配備用 worktree が消えていたため作り直してビルドした。
change 05:51: 配備対象は新しい origin/main（[…]）になり、推移のグラフなど後続の変更も含めることになった。
```

Checked: no mistake and one miss: the stop that asks for a ruling on a design-rules recheck is not mentioned. The person's questions and answers, the login that expired, the deployment and the final screen check are each covered.

**T8** (117 tool calls, 4 turns, 2 notable)

```
now:  依頼された起票とキュー追加を終え、利用者の指示どおり PBI 5 件をキューの先頭へ移して報告したところ。
next: キューの順番に沿って[…]が #N から Task への分解を始める。
done: 制限のメモ・設計文書・DB・GitHub 呼び出し元と間隔設定のコードを調べた
done: 使用量を採取し、待機中も GraphQL が毎分 40〜60 点減り、この環境でも制限停止が起きていると確認した
done: 原因を切り分け、記録・ETag 検知・予算配分と待ちの共有・Task の読み・送信まとめの案を示した
done: 要望 #N と PBI #N〜#N を起票し、キューに追加した
done: PBI 5 件を #N から順にキューの先頭へ移した（全 66 件、元の先頭 #N が後に続く）
change 09:26: 取込みは設計の最大 15 分まで延びず約 60 秒ごとに実行されていた。原因は未確認
change 09:26: […] は 5 分で終わらず打ち切り、クエリごとの点数は測れなかった
change 09:26: 間隔を設定にする案は勧めず、変化の検知を GraphQL の外に出す案を本筋にした
change 09:48: 利用者が方針を承認し、起票から優先順位順のキュー追加まで進めるよう指示した
change 09:48: キュー更新が 1 回目はコマンドの書き損じで失敗。キューが不変と確かめてやり直した
change 10:00: 末尾に追加した PBI 5 件を、利用者の指示でキューの先頭へ移すことにした
```

Checked: no mistake and no miss: both of the person's instructions (go on to filing and queueing, then put the items first) have a line.
