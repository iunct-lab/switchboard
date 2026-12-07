# Workspace scope

The header holds one Workspace scope: "All", or one registered Workspace. A screen that lists work of several Workspaces shows only the chosen one's. The scope exists so that, as Workspaces multiply, unrelated Tasks, questions and backlog items do not mix on one screen, and so that picking a Workspace is done once instead of once per screen.

## State

- The scope is one value: a Workspace id, or null for all. There is no bundle of Workspaces; a second shape would be added when a bundle is.
- It is kept in the browser under the key `switchboard.scope` (all removes the key) and in the URL as `?ws=<id>` (`ws=all` for all). The URL wins when it names a scope, so a link opened in another tab shows the same Workspace; without `ws` the saved value is read. Moving between screens keeps the query, including a move started from an artifact.
- An id that is not registered (a Workspace that was removed), or one the header does not list, becomes all, in the saved value and in the URL. While the Workspace list has not been read from the daemon yet, nothing is changed (an empty list that was read, after the last Workspace is removed, does make the scope all), so a saved scope is not lost to a list that has not arrived.
- A saved value under the old per-screen Backlog key is not read or migrated; the person picks again.

## The header

A button with the picked name opens a list of "All" and each shown Workspace; each row carries that Workspace's count of things waiting for the person (the same count the `判断待ち` screen's heading uses) and its count of live Tasks, and "All" carries the whole count of things waiting. When the daemon can open a shell, each Workspace row also has a `ターミナル` button of its own: it opens that Workspace's shell and leaves the scope as it is. While one Workspace is picked and something waits elsewhere, the header also shows `ほかに N →`; pressing it returns to all and opens `判断待ち`. The whole count is therefore on screen however narrow the scope is. When nothing waits outside the scope, the button is not shown.

## What the scope cuts

The left column (Running, waiting, Tasks), Home (what waits, what runs, what waits to start, recent), `判断待ち`, the Backlog (items, sync, flow) and the evaluations list of Insights. Each of them takes the scope from the header; none of them has a Workspace filter of its own.

## What the scope does not cut

- The whole count of things waiting for the person: the phone's bottom bar, the header's "All" option and `ほかに N →` always show the total. Narrowing the view must not hide a question or an approval that waits in another Workspace.
- The target of an instruction or a schedule: the Workspace select in the composer and in Schedules is chosen per request. Its first value follows the scope, but changing it does not change the scope.
- Schedules' list: some schedules apply to every Workspace, so the list is not cut; the target select stays.
- Ledger, Resources and Settings: they have no Workspace axis.
