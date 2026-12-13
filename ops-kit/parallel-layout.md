# Layout that lets work run in parallel

Several Tasks can change a repository at the same time only if they rarely change the same file. This note is the rule for where new code goes, in any language. It holds ideas, not a template: the directory names and the file types are for the repository to choose. Each point gives a fact from this repository that led to it, dated when it was checked.

## 1. One feature's change touches that feature's files

Group code by feature (one file per concern), not by kind (all routes in one file, all types in one file). A change for one feature then stays in that feature's files, and two Tasks for two features do not wait for each other.

What happened here: on 2026-11-18 the daemon's server, backlog and tasks files were split by feature. In the 30 days before that split (2026-10-19 to 2026-11-18, merges left out, counted on 2026-12-11), the single server file was changed by 353 commits.

Where the split is not made, the cost shows up as waiting. The parallel guard holds back a Task whose named files another running Task also names, so a large shared file makes every Task that touches it wait for the others.

## 2. Tests sit beside the code they test

A test file next to its source is found by name and moves with the source. A single large test file that covers many features is changed by every one of them.

What happened here: before the 2026-11-18 split, one database test file (`packages/core/src/db.test.ts`) held 1,856 lines and tested most of the database layer. The repository's test rule puts each test beside its source, with the source's name (`docs/design/code-layout.md`). A line limit for test files (`fileSize.testLimit` in `ops.config.json`) was added on 2026-12-11.

## 3. Shared files take one line per addition

Some files cannot be split: a list of routes, a list of migrations, a shared type entry point. Each new feature adds one line to them. Keep such a file to lines only. If two changes may edit it side by side without waiting for each other, list it under the kit's `sharedFiles` setting, so the parallel guard and the merge gate know it is meant to be changed that way.

What happened here: `docs/design/code-layout.md` names the route list in `server.ts`, the context of the server, the protocol's entry point, the migration list and the API test harness as files that many features touch one line at a time. On 2026-12-11 `sharedFiles` listed the context, the protocol entry point, the migration list, the API test harness and the stylesheet. The route list is not in it, so two Tasks that both name `server.ts` wait for each other. The merge gate reads `sharedFiles` when it judges a pass (`docs/merge-gate.md`, "Shared files").

## 4. No hand-edited register of everything

A file that every feature must edit to be known (a registry of tools, a list of all screens) makes each new feature conflict with every other one at the same place. Either remove the registry, so the code is found by its location, or keep it as one entry per line in name order, so two additions at different names land on different lines and merge without a conflict. A register that only grows at its end puts every addition on the same place.

What happened here: `packages/protocol/src/index.ts` is a register of the model files, with one `export *` line for each file. On 2026-12-11 its lines were mostly, but not wholly, in name order (`model/drive.ts` comes after `model/feedback.ts`), and the file is in `sharedFiles` because many features add a line to it.

## 5. Numbers that two Tasks may take are not taken in advance

A migration, or any file that needs the next free number, is the easiest case to lose silently: two changes take the same number, merge without a text conflict, and break when they run together. Give such files a number that two Tasks cannot both pick, such as the time the file was made (year to second), instead of the next free number; a test that no two files share a number still catches what slips through.

What happened here: this repository numbers its migrations with the next free number, so two Tasks can take the same one. `packages/core/src/db.test.ts` has a test ("migration numbers: no two migrations carry the same number or the same user_version, and the list is the directory in order") that fails when they do, after the fact, and the migration list is in `sharedFiles`. `docs/merge-gate.md` gives two migrations with the same number as its example of a change that merges without a text conflict and still breaks.

## 6. Generated output is not committed

A file that a build or a type check writes again on every run is kept out of the repository and listed in the ignore file. Committing it makes every regeneration a change in every branch that rebuilds it.

What happened here: the types generated for one runner adapter (`packages/adapters/codex/src/generated/`) were once in Git; on 2026-12-11 the type check writes them from the package it installs, and the folder is listed in `.gitignore`.

## 7. Watch the size of files

A file that grows past its limit usually holds several features. Count the lines of the source and test files on each change, warn above a limit without stopping the change, and when a file comes near the limit, move one concern of it to a new file beside it.

What happened here: `ops-kit file-size` reads the limits from `fileSize` in `ops.config.json` (added on 2026-12-11). The files that were already over the limit when the check was added are listed in `fileSize.stillOver` with their line counts as ceilings. Each change is compared with the base's list: a ceiling raised or an entry added is warned about, like a file over the limit, and the work is not stopped.

## Using it

- A new repository: before the first feature, write in its concept or architecture document a table of where each kind of thing goes and which files are shared. The table is cheaper to write at the start than to move later.
- An existing repository: run `ops-kit hotspots` first. It counts the commits per file over the last 30 days and lists the files that change most often, so the numbers show which files to watch before any decision about splitting them.
