# Artifacts: reports registered on the Task screen

A report a Task made (an HTML page, an image, a text file; often untracked by git or under a temp directory) can be
registered from the Task screen's `成果物` tab and opened later by switching tabs. The daemon keeps a copy, so the report
opens after the working copy or the temp directory is cleaned up.

## Why not attachments

Attachments are part of the conversation: they cannot be removed or taken again, they are
single files, and HTML / SVG / XML are downloaded, never shown. Artifacts are removed, refreshed and may be folders, so
they have their own table (`artifacts`) and folder. The header tabs are not touched (decided 2026-10-18): `成果物` is one more tab inside
the Task (`会話` / `差分` / `成果物` / `ターミナル`).

## Where things live

- `~/.switchboard/artifacts/<taskId>/<artifactId>/` — the copy. A file: `<name>`; a folder: its contents as they were
  (symlinks are not copied). In the EC2 setup `sb-runner-sync` keeps the copies in S3 with the runners' records, and
  a rebuild brings them back (`aws/host/runner-sync.sh`). The row holds `kind` (`file` / `dir` / `url`), `source` (the path as registered, or the URL),
  `entry` (the page to open; a folder's is `index.html`, else its only top-level `.html`, else NULL: a folder with no page
  opens as a listing that `/artifacts/<key>/` builds from the copy each time, and nothing of it is stored or written into the original),
  `mime` (a folder with no page is `inode/directory`, not `text/html`, so it is not counted as a report), `size`, `removedAt`.
- Register copies into a temp folder next to the target and renames it into place, so a refusal or a crash never leaves
  half a copy. A replacement sets the old copy aside as `<artifactId>.old`; boot puts it back if the new one never arrived
  and deletes unfinished `.tmp-*` folders.
- The same `source` registered again replaces the copy of the one artifact (not a second row).
- Nothing watches the original. `取り直す` (`refresh`) copies it again; if the original is gone it answers 410 and the previous
  copy stays. A URL is never copied (the screen says links can break).
- Remove sets `removedAt` (undo for 24 h: `restore`); boot deletes the copy and the row of one removed a day ago.

## What can be registered, and the limits

Only a path that, after `realpath`, is inside the task's cwd / scope, `os.tmpdir()` or the task's private temp directory, and that of each task it was forked from, followed up through the forks (only while that directory is a real one of this user's, in a temp area that only this user writes in),
and is not the daemon's token file or the artifacts store itself. Outside, `..`, and a symlink that leaves the area are 403.
A relative path is read from the task's working directory. Limits (constants in `packages/core/src/artifacts.ts`): 20 MB per
file, 50 MB and 1000 files per folder; over is 413 and nothing is kept. Any folder can be registered: one without a page
(only Markdown, scripts, screenshots, or nothing at all) is not refused.

## API

| Method and path | Does |
|---|---|
| `GET /api/tasks/:id/artifacts` | the task's artifacts not removed |
| `POST /api/tasks/:id/artifacts` `{source, title?}` | register (201) |
| `DELETE /api/artifacts/:id` | remove (undoable) |
| `POST /api/artifacts/:id/restore` | undo a removal |
| `POST /api/artifacts/:id/pin` / `DELETE /api/artifacts/:id/pin` | pin an HTML report to Insights' band / take the pin off (both answer the artifact; 400 for a non-HTML artifact, 404 when removed or unknown) |
| `POST /api/artifacts/:id/refresh` | copy the original again (410 if gone, 400 for a URL) |
| `POST /api/artifacts/:id/view` | `{url: "/artifacts/<key>/<entry>"}`, or `/artifacts/<key>/` for a folder with no `entry` (400 for a URL) |
| `GET /artifacts/:key/*` | the copy's files, outside `/api` (below) |
| `GET /api/reports?q=&before=&workspaceId=&limit=` | every task's HTML artifacts, newest first; `workspaceId` keeps one workspace's Tasks (Across Tasks, below) |
| `GET /api/artifacts?q=&before=&workspaceId=&limit=` | every task's artifacts of every kind, newest first; `workspaceId` keeps one workspace's Tasks (Across Tasks, below) |
| `GET /api/reports/pinned` | the pinned reports of every workspace, in the order they were pinned (Pinned reports, below) |

## How it opens (`viewOf` in `apps/web/src/artifacts.ts`)

| Type | Opens as |
|---|---|
| `text/html`, XHTML, SVG | a frame: `<iframe sandbox="allow-scripts">`, scripts run |
| `image/*` | `<img>` |
| `text/*`, JSON, YAML, XML | text, fetched and shown in `<pre>`. `text/markdown` also gets a `プレビュー` / `テキスト` switch (`isMarkdown`; the same value as the conversation tab's, kept in the browser): the preview renders it as React elements — raw HTML stays text, images become links, only http(s) and mailto links are clickable |
| a folder with no page (`entry` NULL) | the listing page (below), served at `/artifacts/<key>/` |
| a `.md` file of a folder, opened from that listing | the same preview, `テキスト` and `コピー` as a `text/markdown` file on its own, drawn by the screen (below) |
| a URL, PDF, anything else | a new browser tab (a URL) / a new tab and a download link |

A Markdown file of a folder is drawn by the screen with the same parts as a lone one. The frame is opaque, so a press on a
Markdown row of the listing only asks: the listing's one fixed script posts `{ type: "switchboard-open-file", path }` (the
row's address) to the screen, which hears it from the shown artifact's own frame only, takes a `.md` path inside the
folder (`folderPath` in `apps/web/src/artifacts.ts`), reads `/artifacts/<key>/<path>` and puts `← 一覧` on the bar; while a
file is open, the bar's path is the folder's plus the file's, and the full-screen title is the file's path in the folder. Opening
a file, and `← 一覧`, each add a history entry (`sbArtifactFile`, the artifact's id and the path): back and forward move between
the files and the listing, and the same file is shown after `取り直す` or after another artifact of the Task was looked at. A key
older than 30 minutes is renewed before the listing or a file is loaded again. In the
text drawn this way, a relative link to another file of the folder opens it in place (a file that is not Markdown in the
frame) and a relative image is shown; an address that leaves the folder stays text, and `http(s)` and `mailto` links open
as in any preview. `新しいタブ` on the full-screen bar opens the open file itself, so Markdown is its text there. A page of a
folder (`index.html`) posts nothing: its links to Markdown show the text, as does the listing opened on its own.

The bar's `ダウンロード` saves a file the tab shows as its stored copy, and a folder as one zip of its copy (`?download=zip`, below).

The listing of a folder with no page is one HTML document built by `listingPage` in `packages/core/src/artifacts.ts` when
`GET /artifacts/<key>/` is asked, from the files of the copy (`ArtifactStore.listing`: name order, symlinks skipped, as the copy was
made). Its head says `N ファイル · <total size>`; each file is a row with a link (each path segment percent-encoded) and its size,
and images are also shown below in a grid of lazy `<img>`. Names and the title are escaped as HTML; the page's one script is the fixed one above. A file
inside a folder is served as its own type when a browser shows that type in the frame (text, images, media, fonts, JSON, XML, PDF);
a file of another type (one nobody knows, or YAML) whose first 4096 bytes hold no NUL is `text/plain; charset=utf-8`
(`servedMime`), so a script or a config reads in the frame. A file that is neither a known type nor text is a name and a size without a link:
the frame's `sandbox` does not allow downloads and that is not widened. A lone file artifact keeps its type as before.

A frame, an image or text also has `全画面` (added 2026-10-18): the same content over the whole screen (`position: fixed`, same
`sandbox`), with a bar on top — ← `戻る`, the title, `新しいタブ`. Three ways back to the Task screen: `戻る`, Esc (while the focus is not inside the report — its keys stay in its opaque frame), and the
browser's / phone's back (opening pushes a history entry; a link inside the report adds its own, and so does a file of a
folder, so back first moves inside the report).

## Safety: a page that runs has no rights on the UI's origin

The daemon's UI origin can call the whole local API (loopback asks no token), so a report must not run as that origin.

- A report is served from `GET /artifacts/<key>/…` with `content-security-policy: sandbox allow-scripts; frame-ancestors 'self'`
  — no `allow-same-origin`, so the document's origin is opaque: no cookie, no `localStorage`, no reading the parent. The
  `<iframe>` carries the same `sandbox`. Also `nosniff`, `referrer-policy: no-referrer`, `content-disposition: inline`, UTF-8 for text.
- The route is outside `/api` because `/api` never takes a token in a URL. Its credential is the key
  `<artifactId>.<expiresMs>.<HMAC-SHA256>`: issued by `POST /api/artifacts/:id/view` (so only a caller `/api` lets in),
  valid one hour, the secret made at each daemon start and kept in memory. A forged key is 403, an expired one 410; a key opens
  its own artifact only, and a removed artifact is 404. The Host check (DNS rebinding) and the CDN header still apply; refusals
  count toward the failure limit; the access log writes `/artifacts/<key>` for the key.
- Files, and the listing, are confined to the artifact's copy (the listing is built from the copy only, and carries the same headers as a page): the path is decoded once and then `..` (also as `%2e%2e`), a backslash, NUL, an absolute path and a symlink out are 404; an encoded `/` is just a `/` inside the folder.
- A script inside the page that calls `/api` or `/ws` sends `Origin: null`; `sameOrigin` (`auth.ts`) refuses it (403).
- A folder's copy can be downloaded as one zip: `GET /artifacts/<key>/?download=zip` (the root only, same key). It is the only response that is an
  `attachment` (`content-disposition: attachment`, `application/zip`, the file named by the title); it keeps the sandbox CSP and the other page headers,
  and it is not a page: the zip holds the copy's files as they are, symlinks left out, names relative to the copy root. A file artifact, or a folder without the
  query, answers as before. The zip is built in memory with `node:zlib` (`deflateRawSync`, `crc32`), no dependency: `Bun.Archive` writes only tar.

The page can still read and, once confirmed, write the API through the screen that shows it (the artifact bridge, `scratch-apps.md`): the frame
stays opaque, it posts a request to its parent, and the screen (`ArtifactBody`) answers only a message whose
`event.source` is that artifact's own frame, reads `GET /api/…` with its own login — and calls a write only after the
person confirms that one request — and posts the answer back to that frame. A page opened on its own has no screen around it and nothing answers. The check is on the frame's window,
not on the document in it: a link that moves the frame elsewhere keeps the window, and two opaque origins cannot be
told apart. What keeps a page from another site out of that window is the UI's own CSP (`default-src 'self'`, so
`frame-src` is the daemon's origin); the Vite dev server sends `frame-src 'self'` for the same reason.

## Across Tasks: reports and every artifact

In this section a report is narrower than at the top of this file: an HTML artifact of any Task — `kind` file or dir,
`mime` `text/html` (or XHTML), not removed. No flag, column or table marks one. Two lists read the same query
(`listArtifactsAcross` in `packages/core/src/db/artifacts.ts`, the parameters read by `acrossQuery` in `routes/shared.ts`):

- `GET /api/reports?q=&before=&workspaceId=&limit=` — the reports.
- `GET /api/artifacts?q=&before=&workspaceId=&limit=` — every artifact of every kind (file, folder, URL) that is not removed, so a
  report made by a Task nobody remembers is found without finding the Task first.

Both are newest first by `updated_at` (one taken again rises), then by id. `limit` is an integer 1..100, default 20 when
absent, and a blank or non-digit value is 400. `q` (trimmed, blank = none, at most 200 characters) keeps the rows whose
title, original path (`source`) or Task's title contains it, `%` and `_` taken literally. The daemon filters, not the
screen: the screen reads a page at a time, and a filter applied to the rows already read would miss the older ones.
`before` is the id of the previous page's last row; the next page is the rows after it in the same order, so rows with
the same time on a page boundary are neither repeated nor skipped. An id that names no artifact is 400. Each row is the
`Artifact` plus `taskTitle` and `scheduleTitle` (the schedule's title when one started the Task, else null), so a screen
can say who made it. Neither list reads the Task's own state: an archived Task, hidden from the Task list, still has its
artifacts listed.

Where they show:

- **Insights** — the header tab that was Evals until 2026-10-18 (the view's name stays `evals`): a
  `レポート` section above the per-task evaluations (`apps/web/src/components/Reports.tsx`). A row is the title ·
  `MM/DD HH:MM · <the schedule's or the Task's title>` · `留める` / `外す` (the `レポート` list only; a pinned one says `外す`) · `Task を開く` · ×. The newest report (or the one Home was pressed on)
  is open on arrival and a row switches to another, in place, with the same sandboxed body as the Task's `成果物` tab
  (`ArtifactBody`, exported from `Artifacts.tsx`); × removes through `DELETE /api/artifacts/:id`
  with the same `元に戻す`; `Task を開く` opens that Task on its `成果物` tab with that report selected (`View`
  `{ name: "task", artifact }`). With no report the section is one hint line — no list, no table.
  The section switches between `レポート`（HTML） and `すべての成果物` (two buttons with `aria-pressed`; the switch is the view's
  `{ name: "evals", artifacts: true }`, and the header's Insights tab opens the reports). Under the switch, one filter
  input (`題・パス・Task の題`) sends `q` once typing pauses for 250 ms and reads from the top again; nothing matching is one line
  `「<words>」に合う成果物はありません`. Fifty rows are read at a time and a full page offers `さらに表示`, which reads the page
  after the last row (`before`). In `すべての成果物` a row also names its kind — HTML, `画像`, `テキスト`, PDF (the MIME's second
  half for anything opened in a new tab), `フォルダ` or URL (`kindLabel` in `apps/web/src/reports.ts`). Opening, `全画面` with
  ← `戻る`, × and `Task を開く` are the same as for a report. A read that a newer one replaced is dropped, failed or not, and
  `さらに表示` reads one page at a time.
- **Home** — under `今日のコスト`, the heading `レポート` with `成果物をすべて見る` beside it (Insights in `すべての成果物`), and one row:
  the newest report in the header's Workspace (`GET /api/reports?limit=1&workspaceId=`, read once per visit and again when the
  Workspace changes), opening Insights with it (`View`
  `{ name: "evals", report }`). With artifacts but no report, the heading and its link without the row; with neither,
  nothing.

Retention is the artifact's own (removed = 24 h of undo, then swept); nothing is kept per report.

## Pinned reports

A report the person pins (`POST /api/artifacts/:id/pin`) is listed by `GET /api/reports/pinned` in the order it was
pinned, and the Insights screen shows those as its band. The pin is the column `pinned_at` on the artifact's own row
(ms; NULL = not pinned, added by migration 0082). There is no table, no setting and no limit on how many.

- The pin lives with the row. A re-registration of the same path (same id, the copy replaced), a refresh, a removal and
  its undo keep it, because `updateArtifact` never writes `pinned_at`. It is lost only by `DELETE .../pin`, or by the
  boot sweep after the removal's 24 hours.
- A work machine's delta does not move it: the uplink leaves `pinned_at` out of an `artifacts` row, so an upsert keeps
  the instance's pin, and a new row from a work machine comes in unpinned.
- Only an HTML report can be pinned (`mime` `text/html` or XHTML, a file or a folder with its page). Pinning one that is
  already pinned keeps its first time. A removed or unknown artifact is 404.
- A pinned report never comes due as a throwaway app (`markAppUse`, see `scratch-apps.md`). Unpinned, the next counted
  day follows the ordinary rule again.
- The list is not paged: a person pins a few reports, and the list is read once each time Insights opens. Its rows are
  `ReportRow`, as `GET /api/reports` gives them.

Where they show (`apps/web/src/components/Insights.tsx`, `Reports.tsx`, `insightsPages.ts`):

- The `レポート` list's rows (not `すべての成果物`) have `留める`; a pinned row says `外す`. Either press reads the list again and
  then the band, and a failure is said on the line below the list. A removal (×) and its `元に戻す` also refresh the band.
- The band is one row above the screen, scrolling sideways: `一覧` first, then the pinned reports' titles in the order they were
  pinned. With no pinned report there is no band at all. The band reads `GET /api/reports/pinned` whatever the header's
  Workspace is (it is not filtered by it), and again after each pin, unpin, removal or undo. The reports list and the list of
  every artifact keep the header's Workspace (`workspaceId`), so a pinned row stays in the band whichever workspace is shown.
- A band item opens its report as a page of its own, at `/insights/p/<artifact id>`: the band, then the report fills what is left
  of the screen (the same sandboxed body as elsewhere, with no card or list around it). Reload, another tab and the browser's back
  and forward return to that page; `一覧` goes back to the list.
- The header's Insights opens the page looked at last, if it is still pinned (whatever the header's Workspace is). That address is
  remembered per browser (localStorage, so a phone and a PC keep their own), and `一覧` forgets it. An address of a report that
  is not pinned, or was removed, shows the list.

### The daemon's own copy (`addCopy`, 2026-11-03)

`ArtifactStore.addCopy(task, path, title)` registers a file the daemon itself knows the path of, outside every task's scope:
the insights schedule's `report.html` under Claude Code's `usage-data` (insights), and the page of an outline job, in the job's
folder ([daemon-jobs.md](daemon-jobs.md)). It skips
the scope check only; the deny list (the token, the database), the store itself and the size limits apply as for `add`, and
the same path registered again for the same task replaces that artifact's copy. Nothing else calls it: a Task's agent and
the screen go through `add` and its scope.

## The agent's own registration

A runner registers a report it made by writing one fence in its reply — the same for Claude, Codex and an ADK / AG-UI agent, with no tool
or MCP endpoint:

````
```switchboard-artifact
{"path":"<a file or a folder: absolute, or relative to the task's working directory>","title":"<optional>"}
```
````

- The preamble of a new session carries one paragraph saying so (`artifactPrompt()` in `packages/core/src/artifacts.ts`, after the
  stop report's paragraph of `stopRecoveryPrompt`). It names the real path of the task's own temp directory (also `$TMPDIR`), so a fork can tell it apart from the paths carried over from its parent. A process started again on the same session is not told again, and the
  insights Task gets no preamble at all.
- The daemon reads the fence as it reads `switchboard-stop` (`FenceReader<T>` in `stops.ts`, one reader per kind on the
  live session): only a fence opened at the start of a line and outside any other fence — a quoted example in a code
  block is not a registration. A fence whose body is not JSON of `ArtifactReport` (`path` 1..4096, `title` up to 200)
  leaves one status line `成果物を登録できませんでした（フェンスが読めません: <why>）`; text that is not such a fence is not read at all. A fence
  whose closing line is the reply's last, with no newline after it, is closed by what ends the reply (a tool call, an
  ask, the session's end) and read before that is recorded, so its row still comes before the tool row or `完了` (fixed 2026-10-18).
  The next message, the person's or the runner's, closes it too, but after that message is recorded (the person's files
  come right before their message), so there the row follows that message.
- A read fence goes through `ArtifactStore.add` like a path typed on the `成果物` tab: the same scope (the task's cwd / scope and
  temp directories), the same limits, and the same path registered again replaces that artifact's copy (same id, the newer
  content). A registration is recorded as the daemon-only event `artifact.saved {id, title}`; a refusal (outside the scope,
  too big, missing) as one status line `成果物を登録できませんでした（<reason>）` — never a stop.
- Each refusal (an unreadable fence included) is also kept for the task in `tasks.artifact_refusals` (JSON `[{path, why}]`, at
  most 5, the newest; the same path and reason is kept once), so the agent, which does not read status lines, learns of it. The next
  turn starts with one section, `[Switchboard: 登録できなかった成果物]`: a line `- <path>: <why>` per refusal and the places
  that can be registered (the task's temp directory, its working folder, its scope). It goes once, where the turn is handed
  over: the preamble of a process started or resumed (cleared after `adapter.start` returned; a start that throws keeps it) and
  the text sent to a live process. An answer to the runner's question, a slash command (live or resumed) and a bare command go
  as written and keep it for the next turn. Only the refusals that went out are cleared; one refused meanwhile waits. The echo of the person's words drops the section. A fork starts with none; the
  daemon restarting keeps it, since it is a column. It is a fact and the places, not a rule or a stop.
- The conversation shows `artifact.saved` as a row `成果物: <title>　開く` after the reply that carried the fence (the reply
  stays one bubble when it goes on after the fence: the fold continues it past the row), and the tab's count is read again
  for each such row, so the label keeps up without a press; `開く` switches to the `成果物` tab with that artifact
  selected (`TaskView`'s `openArtifact`, the same way Insights' report list opens one): the tab reads its list again first,
  so a registration made after the tab was opened is there, and every press selects it again (a sequence next to the id),
  so the row works a second time after another artifact was picked on the tab; a row whose artifact was removed since says
  `その成果物は消されています` until the next choice on the tab (a tab of the strip, `開く`, `追加`, ×, `元に戻す`). `会話をコピー` writes the row as one line `- 成果物: <title>`, like a tool row. No approval is
  asked: a copy is made and the person looks at it.

## On the GitHub Issue of a closed PBI

Reports otherwise live only in the daemon's copy and open only from Switchboard's screens; someone who reads a PBI's result on GitHub alone does not find them. A workspace can ask for them on the Issue.

- **What**: the artifacts of the Tasks that worked on the PBI or on one of its sub-issue Tasks (`tasksOfIssues`: a stage Task of that Issue, or a Task whose title starts with its number) that are a single Markdown file (`.md`, `.markdown`), a single HTML file (`.html`, `.htm`) or a link. Not folders, images or any other kind (an Issue artifact is one document or a link; nothing bundles or converts), and not removed ones.
- **When**: once, when the PBI's Issue is closed (`editStoredIssue` queues one `artifact` operation per artifact after the close; `artifactOperations` in `packages/core/src/backlog-edit.ts`). Nothing is sent before the close or to a PR, and nothing follows a later edit or removal in Switchboard: the copy on GitHub is one-way and Switchboard's stays the original.
- **Where and how**: the daemon's backlog send (`packages/core/src/backlog-send.ts`) runs `gh issue artifact create` on that Issue — the same queue, order (after the close), limits and waits as every other backlog edit. Issue artifacts are a public preview of GitHub's with no API, reachable through its CLI only, so the commands are built in one place (`issueArtifactGh`); their exact arguments and output have not been checked against the real CLI.
- **Off by default**: per workspace, `Workspace.issueArtifacts` (Settings, the workspace's row under `GitHub 同期`: `PBI を閉じたら成果物を Issue に付ける`; `PATCH /api/workspaces/:id {issueArtifacts}`). It can be turned on only while the workspace syncs with GitHub (409 otherwise) and has no effect while the sync is off. It is off because the feature is a preview, CLI-only, and what it sends leaves the machine.
- **Not twice**: no marker is put into the document (the copy stays byte for byte). Instead the artifact's name on the Issue decides: one already there under the name is done, which also settles an answer lost after the create. Names follow gh's rule (letters, numbers, spaces, periods, hyphens and underscores; a letter or number at both ends; at most 100 characters; `artifactName`, applied again when sent) and distinct within the PBI when they are queued.
- **What it keeps to**: sent only when the person turned it on for that workspace and its GitHub sync is on. The document's text, the name and a link's URL go through the same check for values that sign in as every other backlog send (`findSecrets`); a hit is not sent and is left as a failed operation with the reason, shown with the Issue's held edits. Nothing is sent to a public repository: the repository's visibility is read right before each send, and anything but private is refused. A refused or failed report holds back neither the other reports nor the Issue's later edits.
- **What it cannot keep to**: internal information in a shape the check has no rule for (host names, amounts, people's names) is visible to whoever can read the private repository. Once sent, GitHub keeps its own history; removing the artifact in Switchboard does not remove GitHub's copy. Anything running as the same OS user can call `gh` directly; that path is the secret guard's (`secret-guard.md`), not this one's.
- **Not there**: GitLab (no such feature: the operation is refused as unsupported), another machine's workspace whose artifacts are not on the instance (the operation finds no copy and is skipped), a setting that allows a public repository.

Checked by `packages/core/src/backlog-send-artifacts.test.ts` "issue artifacts" with a fake `gh`, and `packages/core/src/workspaces.api.test.ts` "workspace issueArtifacts". Not checked: the real `gh issue artifact` and the Issue's Artifacts list on GitHub.

## Not done, by decision

Watching the original, embedding a URL, an ADK agent's own `artifact(file)` events (still attachments), reading old formats, a
Workspace MCP tool for the registration (the fence reaches every runner). Across Tasks: searching inside the artifacts'
contents (the title, the path and the Task's title come first), folders or tags to arrange them (the band keeps the order the
reports were pinned in), a header tab of its own for pinned reports (they are a band on Insights; the header tabs stay as they
are), finding files that were never registered.

## Verified

- Tests: `packages/core/src/artifacts.test.ts` (register / copy / refresh / folder entry, and a folder with no page: three shapes and
  an empty one registered, the original untouched by register and refresh, a later `index.html` taken as the page, the listing's rows
  and links, escaping, no symlink listed, kept out of the reports / scope / limits / undo / sweep /
  cut-off replacement / serving / key / confinement / `Origin: null`; `reports across tasks`: HTML only, newest first,
  removed until restored, `limit` 0 / 101 / 1.5 / abc / blank / 1e1 → 400, the schedule's title), `apps/web/src/artifacts.test.ts`,
  `apps/web/src/reports.test.ts` (`reportMeta`),
  `packages/core/src/devproxy.test.ts` (`/artifacts` through the dev proxy).
- Tests for the lists across Tasks: `packages/core/src/artifacts.test.ts` `artifacts across tasks` (every kind from two
  Tasks newest first with the Task's title, removed until restored; `q` on the title, the path and the Task's title with
  `%` and `_` literal, also on `/api/reports`, 201 characters → 400; 1000 rows read 100 at a time through `before` with no
  repeat or gap, `limit` 101 / 0 / blank and an unknown `before` → 400; an archived Task's artifact, absent from
  `GET /api/tasks`); `apps/web/src/reports.test.ts` (`kindLabel`, `artifactMeta`, `acrossParams`).
- On screen (a fake-runner daemon and a headless browser, at a phone width and a PC width): register a folder by a relative path and open its page and image; from inside the frame `document.cookie` and `localStorage` must throw `SecurityError`; remove with × and bring back with `元に戻す`; `取り直す` shows the new text, and once the original is deleted it says why and keeps the old one; `全画面` fills the screen below the bar and `戻る` / Esc return to the `成果物` tab; the conversation's `成果物: … 開く` row opens that artifact in the tab; the header tabs stay as they are; no console errors.
- Not covered by tests: the `利用者確認` row of the Task screen's artifacts and of the list of every artifact; check it on your running Switchboard.
