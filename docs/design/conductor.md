# The conductor

The first screen is one conversation: the person writes goals into it and answers the questions that wait on them. This document says why it is built the way it is, why its sessions rotate where they do, and how to count what it costs. What it does is in the code: `packages/core/src/server/conductor.ts`, `conductor-ops.ts`, `conductor-patrol.ts`, `conductor-context.ts` and `conductor-prompt.ts`.

## One Task that is in no list

The conductor is one Task of the origin `conductor`. A conversation needs a history, sending, a runner process, resuming and a record of tokens, and a Task has all of them. It is in no Task list and takes no run slot, because it is the way in to the other Tasks and not one of them: the person does not file it, and a full queue does not keep them from writing. There is one per instance, because the list of questions covers every workspace.

It remembers through the app's records, not through its context. Each turn is given the state of that moment, held under a size. A new session is also given the fixed instructions and the last exchanges. The app cuts the sessions and does not rely on the runner's own compaction.

## The app carries out the operations

The conductor runs in the runner's read-only mode, in an empty folder of its own. To answer a question, file a request, start a stage or a Task, tell a Task, or keep how the person wants to be told, it writes a `switchboard-conduct` fence in its reply, and the app carries the fence out after the turn. The same path works with every runner that has a read-only mode, and the app can check each operation before it happens: the turn started from a message the person sent from the screen, the question is open and may be answered by words, and the operation grants nothing. The result is written into the conversation by the app, so what was done does not rest on what the model says it did.

Read-only is the runner's mode, not a sandbox. What the runner runs without asking is the runner's decision (it has run a `curl` that only reads the app's own API), and the app denies every ask it makes.

## A Task named by its id

The person pastes the id of a Task or of a session and expects the conductor to know which Task it is. The app looks it up and writes the Task into the state; the conductor is given no command to look it up with. What a runner runs without asking differs between the read-only modes of the runners, so a command would work with some and not with others, and every question would take one more round trip.

What is told may go to a finished Task. The Task a person names is usually one that has finished, and a reply typed on its screen goes on with its conversation, so the conductor's words do the same. They carry the mark of words that are not the person's there too: they answer none of its stops and permit nothing.

## Code is looked at by a Task

The conductor does not read a workspace's code, even for a short question. What a read-only mode lets a runner run without asking differs between runners, so reading would work with some and not with others, and every file read stays in the context of the one conversation that every question goes through, which makes its sessions rotate sooner. A question that needs the code, a screen or real data goes to a Task, and what the Task found comes back into the conversation.

## Work on a PBI starts as a stage

A request to take a PBI or a request further, to check it or to close it starts the stage the Backlog row's button would start, through the same checks. A Task started from the conductor's text alone does the work outside the flow: nothing has it record what it did on the Issue, and nothing keeps a second Task from the same Issue.

The conductor names what the person wants done (go on, check, close), not the stage. The app picks the stage from where the item is, with the table the button uses, so a stage the model reads wrong starts no other stage. An item in progress is taken further by its implementation.

A Task of no stage stays possible, for an investigation or a review. One about a PBI or a request is tied to it by `#<number> ` at the head of its title, which the cost and Task counts already read.

## The app brings back what a Task found

The end of a Task the conductor started or told goes into the conversation as a record the app puts together: the head of the Task's last reply and the Task's id. No turn is used for it. So it costs no tokens, nothing starts because a result arrived, and the Task's words stay a record, not an instruction to the conductor.

A turn that stopped to wait for something the app goes on after is not an end. One request often makes a Task stop several times for CI or a review, and telling the first stop would mean the conclusion never arrives. A turn that stopped on a question to the person is told: a Task that looked something up writes its conclusion and its question in the same reply. It is told again after the answer.

## What moved is told from the records

The person does not watch the Tasks, so a change has to come to them: a Task ended or failed, a question became theirs, a Task is stalled, the queue starts nothing. The app already records each of these, so it tells them as one line each without a turn. It costs no tokens, and it does not depend on a model noticing. What counts as the person's turn is what the list of questions says it is; a second rule would drift from the first. What was already there when the app first looked is not told, or the first day would open with every old question.

Most Tasks that end are ones a schedule or a stage start began, dozens a day. A line for each would push the questions that wait on the person down the screen. So each end is recorded, but those that ran by themselves count as one unread.

## What it watches is kept, not read on opening

The queue, the Tasks and the schedules are shown as one list, made by one function from the app's own records, so whatever else is given the state of the instance sees what the screen shows. The queue and the stalled Tasks need the stored backlog and the questions, and reading the backlog takes seconds on a real instance. The screen is to draw at once, so it is not read when the list is opened: the look for nudges keeps what it made from its own read, and the list says from when that is. It is kept in memory only, and made again by the first look after a start. The rest is cheap and read at each request.

## The patrol is not a turn of the conversation

The conductor looks around by itself every `conductor.patrolEveryMs` and once each morning, and writes what it makes of it into the conversation. It does so in one read-only call of its own, as a summary is made, not in the conversation's session. In the session, a message the person writes would wait behind the patrol, the context would grow with every patrol and rotate sooner, and a patrol with nothing to tell would stay in the conversation. A schedule was not used either: its Tasks would fill the Task list and cannot write into the conversation.

Nothing a patrol writes is carried out by being written. Its words and proposals are given to the next turn of the conversation, so the person can ask for one, and the turn does it the way it does any other. A proposal also runs when the person presses its button: the screen names the record, not the operation, so what runs is what was written and shown, through the same checks, once. An answer to a question is no proposal, and the Task it reaches is told the text is the conductor's and not the person's. A patrol that is not the morning's and finds no new nudge calls no runner.

A proposal is judged before the patrol writes it, by the checks its press makes, so a written proposal is one a press can start. A person reads each card as a choice they can make; a card that the press refuses wastes that choice, and the same refusal would come back at every patrol. A PBI whose prerequisites or release are not met is held back here too, though its button does start it: that start stops at once, so a card for it would only lead to a stop. Where the stage cannot start, the patrol offers the other stage of the same Issue that can, or says what holds it and what the person does about it. A refused proposal is not written again while its reason is the same; it comes back when the state changes, and a start the judgement passed but the press refused waits for the Issue or Task to change first, as the judgement did not know of it.

## Words do not permit a merge

A merge permission, a tool approval, a choice that carries a permission sentence and a change of a workspace's settings are answered by their buttons. A button records what was on the screen when it was pressed: the question, the PR and its head. A sentence such as "go ahead and merge" names none of these exactly. The conductor's reading of it is a model's reading, made in a conversation that also holds text other Tasks wrote. So the app refuses the fence whatever the model wrote, and the button comes to the conversation instead of the person being sent to another screen: a person told to press it elsewhere may not find it.

The conductor asks for a question's card with `show`, and a refused answer brings it too. `show` records no answer and no permission. An answer the person already gave in words is shown as chosen, and stops there: the choice is the model's reading of the words, and the press is what records it, with the passkey where that login is on. One press sends the chosen questions one by one through the same route as any button. A question that permits something is not among them: it is answered on its own card, where what it permits is read.

A question the work went on from on its recommended choice is answered by words, to confirm it or to overturn it, with the passkey login on or off, although its button asks for the passkey again. Such a question is written only where a wrong choice can be fixed afterwards, and words already answer the heavier ones, where the work stopped and waits. So a button for the lighter question only made the person find it on another screen and say the same thing again.

A change of what is public is different: it is not undone by a later fix. The app does not guess it from the wording of a question, which would both miss some and catch others. A choice that makes such a change carries a permission sentence, as the rules for writing a question require, and the app refuses words for every question that has one. A question written without the sentence is not refused by the app; only the conductor's instructions keep words from answering it.

## When a new session takes over

The next turn starts a new session when the last API call's context is over `conductor.rotateTokens`, or when the conversation has been quiet for `conductor.rotateIdleMs` (the defaults are in `packages/protocol/src/model/settings.ts`).

Measured with a real runner, on an isolated daemon with made-up questions:

- A new session starts at about 25,000 tokens, and a turn adds about 2,000 (more when it reads the backlog)
- A turn that goes on in a session costs about a third of the first turn of a new one, which writes its context to the prompt cache again
- The runner wrote the conductor's prompt cache with a lifetime of one hour

**Idle time.** Within an hour the context is still cached, and going on is the cheaper way. After it the cache has expired, so going on writes the whole context again, which costs more than a new session as soon as the context is larger than a new session's (worked out from the prices; a turn after an expired cache was not measured). So the interval is the cache's lifetime.

**Size.** A larger context costs a little more on every call (cache reads), and a new session costs one cache write. With the measured growth and the prices of the measured model, the two balance near 60,000 tokens, about 17 turns. The estimate is flat around that point, so the exact value matters little. The time a turn takes did not grow visibly up to about 48,000 tokens. Above that nothing was measured.

A model with other cache prices or another cache lifetime would give other values. That has not been measured, and both values are settings.

**The cut is a record.** Where a new session takes over, and where the person starts a new topic, the app records the place in the conversation with the number of exchanges the new session was handed. A screen cannot work this out from the session ids: the page it loaded may not hold the session before, and how many exchanges went over is kept nowhere else.

**After the person's cut.** A new topic is one the person does not want carried over, so no later session is handed what was said before it, whatever made that session start. The operations are handed over all the same: the work they started goes on whatever the talk is about.

## What it costs

The queries below read the daemon's database and write nothing. Set `FROM` and `TO` to the ends of the period. To compare the follow-ups a person writes into Tasks before and after, run it once for a period before the conductor and once for the same kind of period after it.

```bash
FROM='<start, ISO 8601 with offset>'
TO='<end>'
timeout 60 sqlite3 -readonly -header "$SWITCHBOARD_DAEMON_HOME/switchboard.db" <<SQL
CREATE TEMP VIEW period AS SELECT unixepoch('$FROM') * 1000 AS a, unixepoch('$TO') * 1000 AS b;
CREATE TEMP VIEW conductor AS SELECT id FROM tasks WHERE origin = 'conductor';
-- one row per message: its chunks are consecutive events
CREATE TEMP VIEW msg AS
  WITH d AS (
    SELECT task_id, seq, ts, json_extract(json, '\$.text') AS text, seq - row_number() OVER (PARTITION BY task_id ORDER BY seq) AS grp
    FROM events INDEXED BY events_user_say
    WHERE substr(json, 1, 34) = '{"t":"message.delta","role":"user"'
  ),
  m AS (SELECT task_id, min(seq) AS seq, min(ts) AS ts, group_concat(text, '') AS text FROM (SELECT * FROM d ORDER BY task_id, seq) GROUP BY task_id, grp)
  SELECT *, row_number() OVER (PARTITION BY task_id ORDER BY seq) AS nth FROM m;

-- follow-ups to Tasks: every message after a Task's first one, but the daemon's own and another Task's reply
SELECT count(*) AS followups,
  count(DISTINCT task_id) AS tasks,
  count(*) FILTER (WHERE instr(text, '利用者の発言（指揮の会話）:') > 0) AS answered_in_conductor,
  count(*) FILTER (WHERE instr(text, '（指揮からの連絡。') > 0) AS told_by_conductor
FROM msg, period
WHERE nth > 1 AND task_id NOT IN conductor AND substr(text, 1, 12) != '[Switchboard' AND text NOT LIKE '（Task % からの返信）%' AND ts >= a AND ts < b;

SELECT
  (SELECT count(*) FROM msg, period WHERE task_id IN conductor AND ts >= a AND ts < b) AS person_messages,
  (SELECT count(*) FROM events e, period WHERE e.task_id IN conductor AND substr(e.json, 1, 18) = '{"t":"session.end"' AND e.ts >= a AND e.ts < b) AS turns,
  (SELECT count(DISTINCT json_extract(e.json, '\$.runnerSessionId')) FROM events e, period WHERE e.task_id IN conductor AND substr(e.json, 1, 20) = '{"t":"session.start"' AND e.ts >= a AND e.ts < b) AS sessions;

-- the turns the app started by itself (the patrols that called a runner) and what they spent; the totals below hold them too
SELECT count(*) AS app_turns, coalesce(sum(tokens), 0) AS app_tokens, round(coalesce(sum(usd), 0), 2) AS app_usd
FROM (
  SELECT sum(l.input_tokens + l.cache_read + l.cache_write + l.output_tokens) AS tokens, sum(l.cost_usd) AS usd
  FROM patrols p JOIN ledger l ON l.session = p.session AND l.task_id IN conductor, period
  WHERE p.at >= a AND p.at < b
  GROUP BY p.id
);

-- usd is the API price of the tokens, as the runner reported it
SELECT coalesce(sum(input_tokens), 0) AS input, coalesce(sum(cache_read), 0) AS cache_read, coalesce(sum(cache_write), 0) AS cache_write,
  coalesce(sum(output_tokens), 0) AS output, coalesce(sum(input_tokens + cache_read + cache_write + output_tokens), 0) AS tokens,
  round(coalesce(sum(cost_usd), 0), 2) AS usd
FROM ledger, period WHERE task_id IN conductor AND ts >= a AND ts < b;
SQL
```

`followups` counts what reached Tasks as a follow-up, however it was sent. `answered_in_conductor` and `told_by_conductor` are the words that came through the conversation. The rest is not only what a person typed into a Task: an answer given with a button, on any screen and in the conversation too, reaches the Task without a mark of where it was pressed, and some of the daemon's own messages do not open with `[Switchboard`. So `followups` less those two is an upper bound of what was typed into Tasks. The same rule counts both periods, so they can be compared with each other.
