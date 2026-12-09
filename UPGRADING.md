# Upgrading

This file says what each major version of Switchboard changes, what you need to do by hand, and whether you can go back to the version before it.

## How public versions are numbered

A public version is written `vMAJOR.MINOR.PATCH`. The major number goes up only when the publisher declares that the product has reached a functional milestone. No change raises it by itself.

The minor and patch numbers follow the largest level of change since the previous publication. A development major change is published as a public minor, a development minor change as a public minor, and a development patch change as a public patch. Each publication raises one level once, however many changes it holds.

Minor and patch Releases have no body. A major Release's body is one line that points at that version's section in this file.

## v1.0.0

### What it brings

- Starting work from a process candidate. Each request is run by one process, chosen when the work starts. Five candidates exist:
  - `p0-pipeline`: the staged pipeline (request, PBI, Tasks, pull request, review, merge).
  - `p1-direct`: one agent from the signal to a pull request, with no planning documents.
  - `p2-baseline`: a new repository's first working baseline, from a concept text.
  - `p3-bundle`: a set of PBIs chosen by the owner, delivered together as a stack of pull requests.
  - `p4-drive`: one Task and one pull request, with the daemon running the steps after the pull request. It needs a git repository whose origin is on GitHub.
- A record kept with each Task of the process it was started under and the reason for the choice.
- A table per candidate that compares the Tasks started on it, so the candidates can be compared on the same measures.

### What breaks

- Records made under an older runner id (any runner id other than `claude`, `codex` and `custom:<name>`) are moved to `custom:<id>` when the new version first starts. This covers past Tasks, the ledger and the routing log.
- The dedicated environment variable that used to configure an agent connection no longer has an effect.
- In the AWS deployment, the stack parameter that named one Lambda function is removed, and the host no longer has permission to call that function.

These changes were already published in v0.81.0, because the development release that made them was a major change published as a public minor. This section lists them as the difference from v0.80.0.

### What you need to do

- Nothing for the records: the move runs by itself, once.
- If your own `routing.yaml` has a rule whose `runner` is an older runner id, or your own `pricing.json` has a `billing` or `aliases` key with one, change that value to `custom:<id>` by hand. These files are read as you wrote them; nothing renames the keys for you.
- Add each agent connection again in Settings, with the old runner id as its name. A connection added there is named `custom:<name>`, so the moved Tasks continue on it only when the names match. The environment variable is not read.
- If you pass the removed parameter to the AWS deployment, remove it from your deploy command or parameter file.

### Can you go back

Yes. The version before the upgrade starts and shows every past Task. But in that older version:

- a Task whose runner moved to `custom:<id>` cannot be continued;
- a connection added in Settings with the same name is not used;
- new Tasks on that agent start only with the old environment-variable setup, under the old id;
- records the older version writes under the old id are not moved when you upgrade again. They show, but cannot be continued.

Going back does not restore the database: the older version reads the database as the newer one left it. See [Migrations are additive](docs/design/releases-and-rescue.md#migrations-are-additive).
