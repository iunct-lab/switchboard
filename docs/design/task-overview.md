# Task overview

`GET /api/tasks/:id/overview` returns a Task's situation: what it is for, how far it got, and where it stopped, was refused or was interrupted. It is built from the Task's whole record each time it is asked for, so a long Task is readable without scrolling the conversation (the conversation holds only the newest page of records). Nothing is stored: a stored summary would drift from the record it summarizes, and one Task's record stays the same order of size as it grows.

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

A title says little that the screen does not already show, so the answer carries the content of the Issue the Task runs (`Task.stage`), read from the stored Backlog without asking the service:

- the aim: a PBI's `## ユーザーストーリー` or a Task's `## やること` (first paragraph), a request's `## 要望` (the words inside its fence), cut at 400 characters. The section's own words are shown, never rewritten or summarized;
- the acceptance criteria, line by line with their checkbox state;
- the child Tasks (sub-issues) with their state and the stored pull requests linked to them (the links the Backlog sync already stores: closing words such as `Closes #N`; a pull request that only says `Refs #N` is not listed, because its body is not stored);
- when the stored Issue was last read.

Each child is set against the record: the time the Task's `tool.call` summaries and messages first and last named it (the streamed pieces of one message are joined first, so a number split between two pieces is still one name). A name is `#N` (not inside a longer number or a word) or an Issue or pull request URL. Nothing else is matched, such as a branch naming rule, so it works the same in every registered repository. The open child named last is marked as the current one.

When the Task runs no Issue, the first request (300 characters) stands in. When it runs an Issue but none is stored (not imported, or a workspace without a Backlog), the answer says so and the first request stands in.

## Why it is not stored

The record is the source of truth. A table or cache of the aggregates would have to be kept in step with every record written, and reading one Task's record on demand is cheap enough, since only the person looking at the tab asks for it.
