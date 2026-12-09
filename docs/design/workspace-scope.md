# Workspace scope

The header holds one Workspace scope: "All", or one registered Workspace. A screen that lists work of several Workspaces shows only the chosen one's. The scope exists so that, as Workspaces multiply, unrelated Tasks, questions and backlog items do not mix on one screen, and so that picking a Workspace is done once instead of once per screen.

## State

- The scope is one value: a Workspace id, or null for all. There is no bundle of Workspaces; a second shape would be added when a bundle is.
- It is kept in the browser under the key `switchboard.scope` (all removes the key) and in the URL as `?ws=<id>` (`ws=all` for all). The URL wins when it names a scope, so a link opened in another tab shows the same Workspace; without `ws` the saved value is read. Moving between screens keeps the query, including a move started from an artifact.
- An id that is not registered (a Workspace that was removed), or one the header does not list, becomes all, in the saved value and in the URL. While the Workspace list has not been read from the daemon yet, nothing is changed (an empty list that was read, after the last Workspace is removed, does make the scope all), so a saved scope is not lost to a list that has not arrived.
- A saved value under the old per-screen Backlog key is not read or migrated; the person picks again.

## The header

The scope is a row of chips: "All", then each shown Workspace in the order they were registered (the order does not change with use). One press picks it. A chip shows the Workspace's name and, when something waits for the person there, that count (the same count the `判断待ち` screen's heading uses). Its title (hover or long press) also gives the Workspace's live Task count, `自分自身` for Switchboard's own Workspace and `開発なし` for one that does not use the development flow; the chip itself does not show them. "All" carries the whole count of things waiting, so the total stays on screen however narrow the scope is. For that reason the header has no `ほかに N →`.

While the scope is all, a Workspace name on a row picks that Workspace as the scope with one press, and the row does not open. The names are the ones the rows already show: Home's Task, question and waiting rows, the `判断待ち` rows, and the Backlog's sync and bundle-hold lines. The press on a name is stopped there, so the row's own action (opening the Task or the Issue) does not run; Enter and Space pick the same way. Once a Workspace is picked, its names are plain tags again, since every row already holds that scope. The rail names no Workspace on a row (its tooltip only), so nothing there picks.

On a PC the row sits under the header. While one Workspace is picked, its path, `ターミナル` and `設定` are at the right of the row, and Home's Workspace line is not drawn, so the header takes one line of chips. On a PC, when the chips do not fit the row, a `▾` button sits at the right end of the chips; when they fit, there is no `▾`. A vertical turn of the mouse wheel over the chips moves them sideways. `▾` opens a list of "All" and every Workspace, in the same order as the chips, with the picked one marked and a count where something waits; a press on a row picks that Workspace and closes the list, and a press outside the list or Escape closes it without picking. The list shows every choice, including the chips off the row's visible width. The phone's row has neither the `▾` nor the wheel turn.

On a phone the row sits just above the lower bar (`判断待ち` and `一覧`) and scrolls sideways when the chips do not fit; the picked chip is brought into view, and each chip is at least 36 px tall. There `ターミナル` and `設定` are on Home's Workspace line. `ターミナル` opens the shell of the Workspace it is shown for: a Workspace is picked first, so the scope moves to that Workspace.

## What the scope cuts

The left column (Running, waiting, Tasks), Home (what waits, what runs, what waits to start, recent), `判断待ち`, the Backlog (items, sync, flow) and the evaluations list of Insights. Each of them takes the scope from the header; none of them has a Workspace filter of its own.

## What the scope does not cut

- The whole count of things waiting for the person: the phone's bottom bar and the "All" chip always show the total. Narrowing the view must not hide a question or an approval that waits in another Workspace.
- The target of an instruction or a schedule: the Workspace select in the composer and in Schedules is chosen per request. Its first value follows the scope, but changing it does not change the scope.
- Schedules' list: some schedules apply to every Workspace, so the list is not cut; the target select stays.
- Ledger, Resources and Settings: they have no Workspace axis.
