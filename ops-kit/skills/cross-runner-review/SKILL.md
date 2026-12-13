---
name: cross-runner-review
<!-- when review=other reviewer=codex -->
description: PR を「実装したのとは別のランナー」（Claude Code が実装したので Codex）にレビューさせる型。レビュアーには会話の文脈を渡さず、fresh clone と PR 情報とレビュー指示だけを渡す。意図と設計の整合、最小性、テスト、そしてセキュリティ・ライセンス・個人情報・公開の読み手の 4 項目を必ず書かせ、PR にコメントとして転記する。PR を出した直後、レビューをやり直すときに読む。前は task-to-pr、次は review-triage-and-merge。
<!-- end when -->
<!-- when review=other reviewer=claude -->
description: PR を「実装したのとは別のランナー」（Codex が実装したので Claude Code）にレビューさせる型。レビュアーには会話の文脈を渡さず、fresh clone と PR 情報とレビュー指示だけを渡す。意図と設計の整合、最小性、テスト、そしてセキュリティ・ライセンス・個人情報・公開の読み手の 4 項目を必ず書かせ、PR にコメントとして転記する。PR を出した直後、レビューをやり直すときに読む。前は task-to-pr、次は review-triage-and-merge。
<!-- end when -->
<!-- when review=same -->
description: PR を「実装したのと同じランナーの新しいセッション」にレビューさせる型（アプリの設定による選択）。レビュアーには会話の文脈を渡さず、fresh clone と PR 情報とレビュー指示だけを渡す。意図と設計の整合、最小性、テスト、そしてセキュリティ・ライセンス・個人情報・公開の読み手の 4 項目を必ず書かせ、PR にコメントとして転記する。PR を出した直後、レビューをやり直すときに読む。前は task-to-pr、次は review-triage-and-merge。
<!-- end when -->
---

# Cross-runner review（実装とは別のセッションに、フラットな立場で）

目的: 実装者の思い込みを共有しないレビュアーに、**差分だけでなく PR の意図**（Task / PBI / docs）を読ませて判断させる。
<!-- when extra=on -->
複数のレビューを集める（主レビュアー 1 + 追加のレビュアー 1。必要なら Claude のサブエージェントも足す: `review-with-subagent`）。
<!-- end when -->
<!-- when extra=off -->
レビューは主レビュアーの 1 つ（必要なら Claude のサブエージェントも足す: `review-with-subagent`）。
<!-- end when -->

## 誰がレビューするか

<!-- when task=out -->
主レビュアーはアプリのレビューの設定（別のランナー / 同じランナー）と実装したランナーで、監督者（6）のランナーは再チェックの設定（主レビュアーでないランナー / 主レビューと同じランナー。未設定ならレビューの設定の値）で決まる。アプリの Task が読む写しには合う側だけが入る。
Task の外では設定が届かないので `review=other`・`recheck=other` の側を読む。`reviewer` は主レビュアー、`runner` は実装したランナー。
<!-- end when -->
<!-- when review=other reviewer=codex -->
主レビュアーは **Codex**（実装したのは Claude Code。実装したのとは別のランナー）。
<!-- end when -->
<!-- when review=other reviewer=claude -->
主レビュアーは **Claude Code**（実装したのは Codex。実装したのとは別のランナー）。
<!-- end when -->
<!-- when review=same reviewer=claude -->
主レビュアーは **Claude Code の新しいセッション**（実装したのと同じランナー。設定による選択で、別のランナーを求めない。例外は 0 の利用上限の代替で、その 1 回だけもう片方のランナーが読む）。
<!-- end when -->
<!-- when review=same reviewer=codex -->
主レビュアーは **Codex の新しいセッション**（実装したのと同じランナー。設定による選択で、別のランナーを求めない。例外は 0 の利用上限の代替で、その 1 回だけもう片方のランナーが読む）。
<!-- end when -->
<!-- when review=same -->

- 材料・実行・転記・4 の見直しは下の手順のまま。別セッションによる独立レビューとして扱い、自己レビューとは区別して報告する
- 要約の 1 行目は `[<runner>] review（同じランナーの別セッション。設定による選択）`（`post_review` の 4 つ目の引数 `（同じランナーの別セッション。設定による選択）`）
<!-- end when -->
<!-- when extra=on -->

追加のレビュアー（例: ローカルモデル）は、どちらのランナーが実装したときも呼ぶ。名前（転記の接頭辞にする）は `ops.config.json` の `extraReviewer`、呼び方・材料の上限は CLAUDE.md にある。以下では `<extra>` と書く。
追加のレビュアーを止めておける（例: 環境変数で有効にするローカルモデル）なら、有効の条件も CLAUDE.md に書く。条件が満たされないときは呼ばず、要約に「<extra>: 無効（<条件>）」と 1 行書く。
<!-- end when -->

## 0. 枠を見る

ランナーの利用上限の見方は CLAUDE.md にある。記録された枠は古いことがあるので、実行が上限で止まったらその出力を優先する。サブエージェントのレビューは判定に数えられないので代替にしない。
<!-- when review=other -->

主レビュアーが利用上限なら、**待たずに実装したランナーの新しいセッションで代替する**。代替は利用者に聞かずに行い、利用者が既に認めた代替・共有の範囲は同じ範囲で聞き直さない。自己レビューと区別して報告する。
<!-- end when -->
<!-- when review=other reviewer=codex -->
Codex の 5 時間枠が **0.9 以上**、またはレビュー実行の出力に利用上限が出たら、新しい Claude のセッション（2 の頼み方）で代替する。
<!-- end when -->
<!-- when review=other reviewer=claude -->
Claude の枠（週間上限なども）が上限、またはレビュー実行の出力に利用上限が出たら、新しい Codex のセッション（2 の頼み方）で代替する。
<!-- end when -->
<!-- when review=same reviewer=claude -->

設定が Claude の新しいセッションで、Claude の枠（週間上限を含む）が上限、またはレビュー実行の出力に利用上限が出たら、待たずに Codex の新しいセッションで代替する（その 1 回だけ。設定は変えない）。
<!-- end when -->
<!-- when review=same reviewer=codex -->

設定が Codex の新しいセッションで、Codex の 5 時間枠が 0.9 以上、またはレビュー実行の出力に利用上限が出たら、待たずに Claude の新しいセッションで代替する（その 1 回だけ。設定は変えない）。
<!-- end when -->
<!-- when review=other reviewer=codex task=in -->
- 仕事で代替するなら、実装したランナーの Claude を名指しして `--as fallback` を付ける（付けないとアプリが断る）: `ops-kit job request review $N --runner claude --as fallback --cwd "$R" --prompt "$M/prompt.md" --out "$M/claude.md"`
<!-- end when -->
<!-- when review=other reviewer=claude task=in -->
- 仕事で代替するなら、実装したランナーの Codex を名指しして `--as fallback` を付ける（付けないとアプリが断る）: `ops-kit job request review $N --runner codex --as fallback --cwd "$R" --prompt "$M/prompt.md" --out "$M/codex.md"`
<!-- end when -->
<!-- when review=same reviewer=claude task=in -->
- 仕事で代替するなら、もう片方の Codex を名指しして `--as fallback` を付ける（付けないとアプリが断る）: `ops-kit job request review $N --runner codex --as fallback --cwd "$R" --prompt "$M/prompt.md" --out "$M/codex.md"`
<!-- end when -->
<!-- when review=same reviewer=codex task=in -->
- 仕事で代替するなら、もう片方の Claude を名指しして `--as fallback` を付ける（付けないとアプリが断る）: `ops-kit job request review $N --runner claude --as fallback --cwd "$R" --prompt "$M/prompt.md" --out "$M/claude.md"`
<!-- end when -->
<!-- when task=out -->
- 直接走らせて代替するなら、2 の代替のランナーの側のコマンド。
<!-- end when -->
<!-- when review=other -->
- 転記は 3 の `post_review` で実際のランナーを who にし、要約の 1 行目を `[<runner>] review（同じランナーの別セッション。<上限のランナー> が利用上限のため代替）` にする（4 つ目の引数）。自己レビューだけでこの印を付けない。
- 代替も利用上限なら、未レビューのままマージせず、運用の確認として Task の会話で止める。追加認証が要るレビューを自動で選ばない。
<!-- end when -->
<!-- when review=same -->
- 転記は 3 の `post_review` で、実際に走ったランナーを who にして、1 行目を `[<runner>] review（別のランナー。<上限のランナー> が利用上限のため代替）` にする（4 つ目の引数）。上限でないときにこの印を付けない。
- 代替も利用上限なら、未レビューのままマージせず、運用の確認として Task の会話で止める。追加認証が要るレビューを自動で選ばない。
<!-- end when -->
- 4 の修正後の見直しも同じ代替を使う（仕事なら上と同じ頼み方）。`WHO` は今回のレビュアー、`NOTE` は上の代替の印、`PREV` は前回のレビューが実際に書かれたファイルにする。

監督者（6）のランナーが上限なら代替せず、`usage-limit` で戻る時刻まで待つ。

## 1. 材料を用意する（会話の文脈は渡さない）

レビュアーには**この clone とこのファイルだけ**を見せる。自分の会話・Task 実装時の判断・memory は渡さない。

レビュアーの起動（2）は、clone の `CLAUDE.md`・`AGENTS.md`（実装者向けの決まり）と、利用者のメモリ・MCP・スキル・プラグインを読ませない。設計ルールは `_review/design-rules.md` で渡す。
まず、同じリポジトリ名の `review<PR番号>` / `recheck<PR番号>` のうち MERGED / CLOSED と確かめた clone だけを消し（open の PR、確かめられなかった番号、別のリポジトリ名の clone は残す）、置き場（ディスク上）の空きを見る。`STOP:` が出たら clone せず、`du` の上位をそのまま利用者に報告して止まる（消すのは利用者）。消えていたらこの節を流し直す。

```bash
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
NAME=${REPO#*/}; MIN_KB=716800   # 閾値 700 MB（clone と依存）
REVIEW_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/ops-kit/review"; mkdir -p "$REVIEW_ROOT"
for d in "$REVIEW_ROOT/$NAME".review[0-9]* "$REVIEW_ROOT/$NAME".recheck[0-9]*; do
  [ -d "$d" ] || continue
  n=${d##*/}; n=${n#"$NAME".}; n=${n#review}; n=${n#recheck}
  case $n in ''|*[!0-9]*) continue;; esac
  s=$(ops-kit backlog view "$n" --pull --json | jq -er .pull.state) || continue   # 確かめられなければ残す
  case $s in MERGED|CLOSED) echo "rm $d ($s)"; rm -rf "$d";; esac
done
AVAIL=$(df -Pk "$REVIEW_ROOT" | awk 'NR==2{print $4}')
[ "$AVAIL" -ge "$MIN_KB" ] || { echo "STOP: $REVIEW_ROOT の空きが ${AVAIL} KB（${MIN_KB} KB 未満）。clone しない"; du -sk "$REVIEW_ROOT"/* 2>/dev/null | sort -rn | head -10; }
```

材料は `ops-kit review-prep` が作る（clone・依存の準備・`_review/` の材料・下の指示の `prompt.md`。`--out` は消して作り直す。依存の準備の失敗は PR に書く）。監督者（6）もこの clone と `_review/` を使う（4 の見直しと 6 の後まで残す）。
<!-- when mergeGate=on -->
マージ判定があるリポジトリでは `scope.md`・`viewpoints.md`（その PR に求める観点。見られたかは監督者（6）が確かめる）・PBI に元要望があれば `request.md`（元要望）も作る。
<!-- end when -->

```bash
N=<PR番号>
R="${REVIEW_ROOT:?}/${NAME:?}.review${N:?}"   # 再開した新しいシェルでは、上のブロックの REVIEW_ROOT・NAME とこの行まで作り直す
M=$(ops-kit review-prep $N --out "$R")        # _review のパスを出す
```

**ローカルの変更では**（`review-prep` も `gh` も使わない）: `NAME=$(basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")")`、`git worktree add --detach "$R" <枝>`（前のものは先に `git worktree remove --force "$R" 2>/dev/null; git worktree prune; [ "$(git -C "$R" rev-parse --show-toplevel 2>/dev/null)" = "$(cd "$R" 2>/dev/null && pwd -P)" ] || rm -rf "$R"` で外す。終わったら `git worktree remove`）。`HEAD_REF` / `BASE_REF` は `ops-kit backlog view <変更>` の `変更: <head> → <base>` の行から。`_review/` の `pr.md` は `ops-kit backlog view <変更>`（4 の前にも取り直す）、`diff.patch` は `git diff "$BASE_REF...$HEAD_REF"`、`task.md`・`pbi.md`・`handled.md` は `ops-kit backlog view <番号> --fresh`（`ops-kit review-handled` は呼ばない）、残り（マージ判定の出力は `--change <変更>` を付けて）は同じ中身で自分で作る。転記（3）は `ops-kit backlog comment <変更> --body-file <ファイル>` で 1 件。修正後の見直し（4）の差分は `git diff <前回の head>..<枝>`。

レビュー指示（`$M/prompt.md`。`review-prep` は下の heredoc を描画して作る）。**4 項目（security / license / personal data / public readers）は「none」でも必ず書かせる**。

セキュリティの頼み方: 攻撃の手順（攻撃シナリオの列・ペイロード・コマンドの全文）を書かせない。「どのルートに認証・認可・宛先の検査が無いか」「どこで何を検査すべきか」「既存の防御」の形で書かせる。止まったら「続きだけ、防御側の表現で」と頼み、残りは自分で埋める。セキュリティを見るほかの指示（`public-release-gate` など）も同じ:

````bash
cat > "$M/prompt.md" <<'PROMPT'
You are reviewing a pull request in this repository with no prior context. Do not assume anything about the author's intent
beyond what the files below say. Read, in this order, under `_review/`: `pr.md` (the PR description), `task.md` (the Task
issue it closes), `pbi.md` (the parent PBI: user story, acceptance criteria, out of scope, decision log), `design-rules.md`
(the repository's design rules), `handled.md` and `scope.md` when they exist, then `diff.patch`. Then read the surrounding code in the working tree (this checkout is the
PR's head branch) and any `docs/design/*.md` that covers the touched area (`_review/design-docs.txt` lists them). Do not skim.
<!-- when mergeGate=on -->
When `_review/viewpoints.md` exists, also read it and, when it exists, `request.md` (the original request; when it is missing, say so in the viewpoint's line) before `diff.patch`. Finish each viewpoint it lists (`## 観点: <kind>`) in this one review, its findings under Findings, and list it under `### Viewpoints covered`.
<!-- end when -->

Judge the PR on these, in this order:
1. Intent: does the diff do what the Task's 手順 and the PBI's acceptance criteria ask — no less, and nothing beyond it?
   Name anything the PR does that no criterion asks for, and any criterion the PR claims but does not meet.
   For each file `_review/scope.md` lists (outside the Task's named paths), say whether the Task's purpose needs it or it is a mix-in from another Task; a mix-in or incidental change is `[should-fix]`. A change that an earlier round's finding in `_review/handled.md` asked for is not a mix-in.
   If the diff changes design documents (e.g. `docs/design/*.md`), say whether each change is within the PBI's acceptance criteria and the original request (`pbi.md`); list out-of-scope edits as `[should-fix]`.
2. Design consistency: contradictions with `design-rules.md`, the relevant `docs/design/*.md`, the PBI's スコープ外 and
   決定ログ, or the existing shape of neighbouring code. Flag compatibility layers, one-use abstractions,
   just-in-case feature or path toggles (not overrides for values that depend on the environment or usage, such as sizes, counts, periods, intervals, limits — the design check expects those to be derived or overridable),
   per-adapter branches, new tables/endpoints where an existing one would do.
   A design-document paragraph that only restates what the code does (`issue-workflow`, 設計文書に書くもの) and now disagrees with it: `[nit]`, the paragraph is deleted. A contradiction with anything else it holds (background, numbers, rules, steps, decisions) is still a finding.
   Conditions to keep: when the PBI's 決定ログ lists 守る条件 with their entry points, and the Task has a `守る条件:` line, check
   that the diff keeps each of the Task's conditions at every listed entry point and that the test the Task names for it
   joins the real implementations of both sides (only an outside service faked). Report as `[should-fix]` a listed entry
   point the diff leaves open, and an entry point you find by searching that the list lacks, only when something
   reaches it; otherwise `[nit]`. A finding that only asks for a new guard, rule or record weighs by the definitions
   added after these instructions (safety, data, approval, 守る条件); "to be safe" alone is `[nit]`.
   Flag any diff that copies a value the running app owns and can change (a registered schedule's cron/prompt/budget/runner,
   a settings value or default, a default model name) into docs/skills/templates/CLAUDE.md; point to its source instead.
3. Correctness: concrete bugs with a failure scenario (input/state → wrong output). Reproduce claims by reading the code.
4. Tests: does a test cover each changed behaviour? Would it fail without the change?
5. MANDATORY, even when the answer is "none":
   - security: secrets or tokens in the diff; path traversal; anything that weakens Origin/auth checks; command or
     SQL injection; defaults that skip a user's approval; active content served without sandboxing; unsafe file writes.
   - license: vendored or copied third-party code; new dependencies and their licenses (must be compatible with this repository's license);
     generated protocol files from vendors.
   - personal data: absolute paths with a username, e-mails, real names, session ids, hostnames, tokens — in code,
     fixtures, docs, screenshots.
   - public readers: read `publicSync` in the root `ops.config.json`. For the changed lines of documents (`*.md`) under an `include` entry and not under an `exclude` entry
     — leaving out the files read as instructions for development (`CLAUDE.md`, `AGENTS.md`,
     skills, issue and PR templates) — read them as a stranger who does not know this repository's development. List, one line each as
     `[should-fix]`, anything such a reader cannot use: the maintainer's hosts, measurement or review history, per-commit differences,
     commit hashes, issue numbers the reader cannot open, internal operating practice. Write none when there is no `publicSync` or
     no such line.

Output exactly this Markdown, nothing else:

### Findings
- [blocker|should-fix|nit|question] `path/from/repo/root.ts:LINE` — one sentence. Scenario: what input/state leads to what wrong result. Evidence: a test that shows the break, or the written rule relied on (`path:line` or section) — on blocker and should-fix lines only. Test: _review/tests/<file> — when you wrote a test that shows the break, leave it there and name it (before any `Disputes:` or `Not fixed:`); the implementer runs it before fixing.
(one line per finding; LINE is a line in the new file; write `- none` if there are no findings)
### Intent and design
(what the PR is for, whether it stays inside the Task, contradictions found or "none")
### Security / License / Personal data
- security: none | finding
- license: none | finding
- personal data: none | finding
- public readers: none | finding
### Read outside the diff
- `path:function` (or `- none`)
- `path:line` — one sentence (a problem this change did not make; no weight)
<!-- when mergeGate=on -->
### Viewpoints covered
- `<kind>` — what you checked (one line per viewpoint; `- none` without `viewpoints.md`)
<!-- end when -->
### Verdict
(one line: mergeable as is / mergeable after the should-fix items / not mergeable — and why)
PROMPT
````

指摘の重さの定義、`handled.md` の使い方、`Disputes:` / `Not fixed:` の付け方は `prompt.md` に書かず、起動のときに足される文（`ops-kit review-note <runner>`）が持つ。

## 2. 走らせる

<!-- when task=in -->
主レビュアーは自分のシェルで走らせず、アプリに仕事として頼む（`ops-kit job request review`）。`--prompt` を読み `--out` に書く（どちらも `--cwd` の中。`--cwd` は `$R`）:

<!-- end when -->
<!-- when task=in reviewer=codex -->
```bash
ops-kit job request review $N --runner codex --cwd "$R" --prompt "$M/prompt.md" --out "$M/codex.md"
```
<!-- end when -->
<!-- when task=in reviewer=claude -->
```bash
ops-kit job request review $N --runner claude --cwd "$R" --prompt "$M/prompt.md" --out "$M/claude.md"
```
<!-- end when -->
<!-- when task=in -->

request が出す `job#<id>` と JSON を止まりの報告に書き（reason `depends`・conditions に `job#<id>`）、ターンを終える（背景の `sleep` や `run_in_background` で待たない）。終わるとアプリが結果の要約を添えて再開するので、`--out` のファイルを読んで 3 に進む。
主レビュアーでないランナーに頼むのは、理由を `--as` で言うときだけ（fallback・attack・arbiter・audit）。マージ判定が数えるのは仕事の記録だけで、PR への投稿（`post_review`）は人が読むため。仕事で頼まず自分のシェルで回した結果は数えられない。ローカルの変更のレビューと `local-ci` は `--change` を付けて頼む。
<!-- end when -->

<!-- when task=out -->
アプリの Task の外では、アプリのレビューの仕事と同じ引数で直接走らせる（指示の後ろに `ops-kit review-note <runner>` の文を足す）。先にどちらのランナーでも:

```bash
H="$HOME/.local/state/ops-kit/heavy"; mkdir -p "$H"; T=$(mktemp -d "${TMPDIR:-/tmp}/${NAME:?}.rv.XXXXXX")   # 枠の置き場と、レビュアーの $TMPDIR（短いパス。4 の後に $R と一緒に消す）
```

Codex がレビュアーのとき:

```bash
CODEX=$(command -v codex)
( cd "$R" && { cat "$M/prompt.md"; echo; ops-kit review-note codex; } | TMPDIR="$T" ops-kit heavy --memory-only --name "review codex" -- ops-kit idle-run --idle 900 -- "$CODEX" exec --sandbox workspace-write -c sandbox_workspace_write.network_access=false -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true --add-dir "$H" --add-dir "$T" --skip-git-repo-check --ephemeral -c project_doc_max_bytes=0 -c 'mcp_servers={}' --disable plugins --disable apps -o "$M/codex.md" - ) > "$M/codex.log" 2>&1
```

Claude Code がレビュアーのとき（書けるのは `_review/tests/` だけで、走らせてよいのは `ops-kit heavy -- bun test` だけ。bwrap か socat が無ければ plan で読むだけ）。`MAY` は 4 の見直しにも使う:

```bash
if command -v bwrap >/dev/null && command -v socat >/dev/null; then
  MAY=(--permission-mode dontAsk --settings "$(jq -cn --arg w "$(realpath "$H")" --arg g "$(realpath "$R")/.git" '{sandbox:{enabled:true,failIfUnavailable:true,autoAllowBashIfSandboxed:false,allowUnsandboxedCommands:false,filesystem:{allowWrite:[$w],denyWrite:[$g]},network:{allowedDomains:[]}}}')" --allowedTools "Bash(ops-kit heavy -- bun test:*)" "Edit(_review/tests/**)" "Write(_review/tests/**)")
else
  MAY=(--permission-mode plan)   # 読むだけ
fi
( set -o pipefail; cd "$R" && TMPDIR="$T" ops-kit heavy --memory-only --name "review claude" -- ops-kit idle-run --idle 900 -- env CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude -p "${MAY[@]}" --strict-mcp-config --disable-slash-commands --output-format stream-json --verbose "$(cat "$M/prompt.md"; echo; ops-kit review-note claude)" | tee "$M/claude.jsonl" | jq -r 'select(.type=="result").result' ) > "$M/claude.md" 2> "$M/claude.log"
```

直接走らせるときはバックグラウンドで始めてよい（timeout はレビューが終わるまで切らない長さにする。切るのは `idle-run`）。`ops-kit heavy` は `idle-run` の外側に置く。
<!-- end when -->

**固まったとき**（結果の要約に exit 124 = `idle-run` が無出力で切った）: `$M/<runner>.md` を転記せず、理由（`[<runner>] 無進捗で打ち切り（<秒> 秒出力なし）。レビューは付いていない`）を PR コメントに残して、一度だけやり直す。やり直しでも切れたら止まって報告する。

<!-- when extra=on -->
**追加のレビュアー**（`ops.config.json` の `extraReviewer` が名指しし、有効の条件を満たしていれば、どちらのランナーが実装したときも）。呼び方・材料の上限は CLAUDE.md。
この clone を読めないレビュアー（コンテナの中のローカルモデルなど）には、材料を prompt に埋める。diff のほかに **Task / PBI が名指しする `docs/design/*.md` と、diff が触るファイルの全文**（変更後）を入れる。
上限を超えるぶんは「[truncated: <file> …]」と書き、切ったファイルを要約コメントに列挙する。出力は `$M/<extra>.md` に書く。

<!-- end when -->
<!-- when task=in extra=on -->
追加のレビュアー（`curl`）は枠を通さないので仕事にしない。主レビュアーを先に頼み、そのあと自分のシェルの前景で `curl -m` を切って走らせ、終わるか切れてからターンを終える（背景で走らせるとセッションが閉じない）。
<!-- end when -->
**マージを止めるのは主レビュアーだけ。**
<!-- when extra=on -->
追加のレビュアー（ローカルモデルなら 50KB の材料で 10 分以上かかることがある）は終わっていなくても先に進み、後から届いたら転記して主レビュアーとの比較に使う（2026-09-18 の利用者の指示）。
<!-- end when -->
終わったら各出力に `### Findings` があるか見る。無ければ（枠切れ、sandbox で止まった、モデルが形式を守らなかった）ログ（Claude Code は `$M/claude.jsonl` も）を読んで一度だけやり直す。

## 2b. 攻める側のレビュー（安全に関わる PR だけ）

PR を出した直後、主レビューを頼むのと同じ時点で `bun scripts/merge-gate.ts <PR>`（`--merge` なし。ローカルの変更では `--change <変更>`）を流し、出力の JSON の `attack`（当たったパスの一覧）が空でなく、reasons に攻める側のレビューが無いという行があれば、主レビューと同時にもう 1 回、攻める側のレビューを頼む。`attack` が無い PR では頼まない。スタックではその PR を出した直後に頼み、最後にまとめない。主レビューの `prompt.md` に混ぜない。

- 材料は 1 の同じ clone と `_review/`。指示は `ops-kit review-attack prompt > "$M/attack-prompt.md"`。失敗したら頼まず止まって報告する
- レビュアーは主レビュアーと同じランナーの新しいセッション。上限なら設定によらず（0 と別に）待たずにもう一方のランナーの新しいセッションで代替し、両方が上限のときだけ `usage-limit` で待つ（2026-11-24 の利用者の指摘）
<!-- when task=in -->
- 仕事として頼む（理由は `--as attack`。2 と同じ止まり方）: `ops-kit job request review $N --runner <主レビュアーのランナー> --as attack --cwd "$R" --prompt "$M/attack-prompt.md" --out "$M/attack.md"`。代替は `--runner <もう一方>`（`--as attack` のまま）
<!-- end when -->
<!-- when task=out -->
- 直接走らせる（2 のコマンドの `prompt.md` を `attack-prompt.md` に、出力を `attack.md` に替える）
<!-- end when -->
- 出力に `### Findings` が無ければ転記せず、2 と同じく一度だけやり直す
- 転記は 3 の `post_review` を、1 行目だけ `[<runner>] attack` にして（関数の写しは作らず、変数 `POST_MARK=attack` を前に付ける）: `POST_MARK=attack post_review $N <runner> "$M/attack.md" '' <攻める側の仕事の id>`。代替なら 4 つ目の引数に `（<上限のランナー> が利用上限のため代替）`。`[<runner>] review` では転記しない。ローカルの変更では転記先は変更へのコメントで、1 行目は同じ `[<runner>] attack`
- 4 の修正後の見直しと同じく、修正を積んだら修正の差分（`fix.range-diff`）で攻める側の見直しを頼み直す。4 のブロックで `prompt.md`→`attack-prompt.md`、`prompt-fix.md`→`attack-prompt-fix.md`、`PREV=_review/attack.md`、出力 `attack-fix.md`、`--as attack`、`POST_MARK=attack post_review` に替える。follow-up の文（Follow-up rounds）は 4 のまま。コミットを積まずに閉じた攻める側の指摘は見直さず、6 の監督者を頼む

## 3. PR に転記する

レビュアーは `_review/tests/` のテストのほかにファイルを変えず、PR にも書かない。**自分がレビュアーの名前の接頭辞つきで転記する**（`[<runner>]`。下の `post_review` の 2 つ目の引数）。差分の中の指摘は 1 件のレビューの行のスレッドに、差分の外の指摘と残りは要約コメントに（`ops-kit pr post-review` が送る）。
仕事の id は 5 つ目の引数か、呼び出しの前の `JOB=<id>`（2 で頼んだ仕事。直接の実行は付けない）。

```bash
post_review() { # <pr> <who> <file> [1 行目の印の続き] [仕事の id]   ※ スクリプトとして保存せず、使う呼び出しの中で定義する。POST_MARK=attack を前に付けると 1 行目が `[<who>] attack` になる（2b）
  local pr=$1 who=$2 f=$3 note=${4:-} job=${5:-${JOB:-}}
  job=${job#job#}
  ops-kit pr post-review "$pr" --who "$who" --file "$f" --mark "${POST_MARK:-review}" ${note:+--note "$note"} ${job:+--job "$job"}
}
<!-- when review=other -->
JOB=<id> post_review $N <runner> "$M/<runner>.md"   # 0 の代替で頼んだときは、実際のランナーとそのファイル、4 つ目の引数に代替の印
<!-- end when -->
<!-- when review=same -->
JOB=<id> post_review $N <runner> "$M/<runner>.md" '（同じランナーの別セッション。設定による選択）'   # 0 で上限のためもう片方に代替したときは、実際に走ったランナーとそのファイル、4 つ目の引数は 0 の代替の印
<!-- end when -->
<!-- when extra=on -->
post_review $N <extra> "$M/<extra>.md"   # 仕事ではないので JOB を付けない
<!-- end when -->
```

転記したら Task の Issue に 1 行（「レビュー: <レビュアーごとの件数>、要約は PR」。`ops-kit backlog comment <Task> --body-file -`）。`$R` は**まだ消さない**（4 の見直しで使う）。
転記した時点の head を `OLD` として控える: `git -C "$R" rev-parse HEAD`（値を文字で控える）。

## 4. 修正後の見直し

レビューのあとに修正コミットを積んだら、**マージ前に主レビュアーに見直させる**。
<!-- when mergeGate=on -->
コミットを積まずに blocker・should-fix を閉じたとき（対処不要・Issue 化）は、見直しを頼まず、6 の監督者を頼む。直した指摘に `Not fixed:` が付いたら、ふつうの指摘として直してもう一度ここへ戻る。
<!-- end when -->
材料は**この PR の修正コミットだけ**の差分、前回のレビュー、作り直した `handled.md`。出力形式は 1 と同じ:

```bash
# OLD = 3 で控えた、前回レビューした head
P=$(ops-kit backlog view $N --pull --json); HEAD_REF=$(jq -r .pull.headRefName <<<"$P"); BASE_REF=$(jq -r .pull.baseRefName <<<"$P")
git -C "$R" fetch -q origin "$HEAD_REF" "$BASE_REF"
gh pr view $N --json number,title,body,url -q '"# PR #\(.number) \(.title)\n\(.url)\n\n\(.body)"' > "$M/pr.md"
NEW=$(git -C "$R" rev-parse "origin/$HEAD_REF")
git -C "$R" range-diff "$(git -C "$R" merge-base "$OLD" "origin/$BASE_REF")..$OLD" "$(git -C "$R" merge-base "$NEW" "origin/$BASE_REF")..$NEW" > "$M/fix.range-diff"
{ printf '\n# git diff %s %s (after a rebase this also carries base changes; the range-diff above has only this PR commits)\n' "$OLD" "$NEW"; git -C "$R" diff "$OLD" "$NEW"; } >> "$M/fix.range-diff"
git -C "$R" checkout -q "$NEW"
( cd "$R" && <依存の準備> ) || echo "依存の準備が失敗"   # 1 と同じ
gh pr diff $N > "$M/diff.patch"   # ローカルの変更では git -C "$R" diff "$BASE_REF...$NEW" > "$M/diff.patch"
<!-- when mergeGate=on -->
<マージ判定> $N --viewpoints > "$M/viewpoints.md"; grep -q . "$M/viewpoints.md" || rm -f "$M/viewpoints.md"   # ローカルの変更では --change <変更>
<!-- end when -->
ops-kit review-handled $N --kind review > "$M/handled.md"; [ -s "$M/handled.md" ] || rm -f "$M/handled.md"
PREV=_review/<runner>.md   # 前回のレビューが実際に書かれたファイル
{ cat "$M/prompt.md"; echo; echo "This is a follow-up round (see Follow-up rounds below). The PR was already reviewed at $OLD; your previous review is $PREV."; \
  echo "Its job: are earlier findings closed, and do the fixes add new problems? Start from _review/fix.range-diff (this PR's commits since then)."; \
  echo "Use the same output format."; } > "$M/prompt-fix.md"
rm -f "$M/fix-review.md"
# 2 と同じに仕事へ頼み（`--prompt "$M/prompt-fix.md" --out "$M/fix-review.md"`）、job#<id> で止まる。再開したら R・M・N・NOTE を作り直し、WHO=<runner>、RC=<結果の要約の exit>、JOB=<仕事の id> を置いて下の最後の行へ。Task の外は 2 の直接のコマンドの `prompt.md`→`prompt-fix.md`、出力→`fix-review.md` で走らせ、RC・WHO を取る
<!-- when review=other -->
NOTE=   # 0 の代替なら、その印の続き
<!-- end when -->
<!-- when review=same -->
NOTE='（同じランナーの別セッション。設定による選択）'   # 0 の代替なら、その印
<!-- end when -->
[ "$RC" = 0 ] && grep -q '^### Findings' "$M/fix-review.md" && post_review $N $WHO "$M/fix-review.md" "$NOTE" "${JOB:-}" \
  || echo "見直しが exit $RC か、出力に ### Findings が無い。ログを読んで一度だけやり直す。空のまま転記しない"
```

exit 124 の扱いは 2 と同じ。**`### Findings` の無い出力は転記しない**（`post_review` は中身が空でも要約を書く）。rebase だけ（`gh stack rebase`、マージ後の自動 rebase）なら見直しは要らない。見直しで新しい指摘が出たら `review-triage-and-merge` の 2 から。
見直しと、要るなら 6 の監督者が済んで採否が終わったら `rm -rf <1 で作った $R のパス>`（2 の `$T` も。`review*` のような glob で消さない）。

## 6. 監督者（割れた論点を裁く。`[再チェック <kind>]` を外す）

使いどころは、`review-triage-and-merge` の 2 の「収束しないとき」と 3 の「同じ論点が続いたら」と、マージ判定の `[再チェック <kind>]`（`pbi-complete` の 5）。PR を読み直す回ではない。監督者は新しいサブエージェントで、これまでの回の材料だけを読み、次の指摘ごとに、書かれたルール（README の Design rules、PBI の受け入れ条件・スコープ外・決定ログ、指摘の場所の `docs/design/*.md`）で裁く（拠れるルールが無ければ実装者の側）。設計文書の実装の説明の段落は、拠れるルールに数えない（`issue-workflow` の「設計文書に書くもの」）。観点があれば、それが見られたかも答える。
- `Disputes:` が付いた指摘（実装者の答えにレビュアーが従わなかったもの）と、実装者がコミットを積まずに閉じた blocker・should-fix（対処不要・Issue 化）: 実装者とレビュアーのどちらの側か（`[implementer|reviewer]`）
- 出し切りの回（下）の指摘: 受け入れ条件か守る条件の内か外か（`[in|out]`）
- `Not fixed:` が付いた指摘は、実装者が直すなら裁かない（ふつうの指摘として直す）。コミットを積まずに閉じたときだけ、上の 1 つ目として裁く

**同じ head の主レビュー・攻める側の仕事が終わってから頼む**。終わる前に始めた裁定は、その回の指摘を外せない。利用者の確認は挟まない（`## 判断待ち` も Task の会話の確認も出さない）。

材料は 1 の clone の `_review/`（`handled.md`・各回のレビューの出力・`tests/`・`pbi.md`・`design-rules.md`）と関係する `docs/design`。
<!-- when mergeGate=on -->
観点の材料は 1 で作った `viewpoints.md`。
<!-- end when -->
最新の head の材料に作り直し、指示を道具で作る:

```bash
git -C "$R" fetch -q origin "$HEAD_REF" && git -C "$R" checkout -q "origin/$HEAD_REF"
ops-kit review-handled $N --kind review > "$M/handled.md"; [ -s "$M/handled.md" ] || rm -f "$M/handled.md"
<!-- when mergeGate=on -->
<マージ判定> $N --viewpoints > "$M/viewpoints.md"; grep -q . "$M/viewpoints.md" || rm -f "$M/viewpoints.md"   # ローカルの変更では --change <変更>
<!-- end when -->
ops-kit review-arbiter prompt "$M" > "$M/arbiter-prompt.md"   # 失敗したら止まって報告する
rm -f "$M/arbiter.md"
```

<!-- when task=in -->
アプリに仕事として頼む（2 と同じ。`job#<id>` で止まる）。`--runner` も `--kinds` も付けない（ランナーはアプリが再チェックの設定から選ぶ）:

```bash
ops-kit job request review $N --as arbiter --cwd "$R" --prompt "$M/arbiter-prompt.md" --out "$M/arbiter.md"
```
<!-- end when -->
<!-- when task=out -->
アプリの Task の外では 2 と同じ直接の実行で、`$M/prompt.md` を `$M/arbiter-prompt.md` に、出力を `$M/arbiter.md` に替える（仕事の記録が無いので判定には数えられない）。
<!-- end when -->
<!-- when recheck=same -->
監督者は主レビューと同じランナーの新しいセッションが読む（再チェックの設定の値）。
<!-- end when -->
<!-- when recheck=other -->
監督者は主レビュアーでないランナーの新しいセッションが読む（再チェックの設定の値）。
<!-- end when -->

出力は道具で読む（exit 1 = reviewer 側の裁定か `missing` の観点がある / 2 = 読めない。2 は一度だけやり直し、まだ 2 なら転記せず止まって報告する）:

```bash
ops-kit review-arbiter check "$M/arbiter.md"; echo $?
```

転記は PR への 1 件のコメントで、**1 行目を `[<runner>] arbiter`**（`<runner>` は仕事の記録の runner）、続けて出力の全文。インラインにしない。ローカルの変更では `ops-kit backlog comment <変更> --body-file -`:

```bash
{ printf '[<runner>] arbiter\n\n'; cat "$M/arbiter.md"; } | gh pr comment $N --body-file -
```

**この転記は表示のみ**。マージ判定が読む裁定は仕事の記録（`as: arbiter`）だけで、`[<runner>] arbiter` のコメントを書いても判定は通らない。

振り分けは `review-triage-and-merge` の 2。`missing` の観点は、名指しした主レビュアーの見直し（4）の後に監督者を頼み直す。

レビュアーの側の裁定（`[reviewer]`、内の `[in]`）は、直して push し、4 の見直しが確かめる（指摘を閉じるために監督者は頼み直さない）。直っていなければ見直しがふつうの指摘として挙げ直し、`Not fixed:` の流れになる。ただし、マージ判定が `[再チェック <kind>]` を出す PR は、修正で差分が変わると前の監督者の記録が新しい head を覆わないので、見直しの後に新しい head で監督者を頼み直す（再チェックを外すため）。

### 出し切りの回（出し切りは論点ごとに 1 回）

`review-triage-and-merge` の 3「同じ論点が続いたら」から来る。次の修正を積む前に、その論点の場所（前の回の指摘の場所を全部）だけについて、残りの壊れるケースを 1 つの新しいセッションに全部出させる（落ちるテストつき）。`<前の指摘のファイル>` は前の回のその論点の指摘の行を書いたファイル:

```bash
ops-kit review-exhaust prompt <path:line>... <前の指摘のファイル> > "$M/exhaust-prompt.md"   # 失敗したら止まって報告する
rm -f "$M/exhaust.md"
```

<!-- when task=in -->
アプリに仕事として頼む（2 と同じ。`job#<id>` で止まる）。`--runner` は付けない（主レビュアーのランナーが既定）:

```bash
ops-kit job request review $N --as exhaust --cwd "$R" --prompt "$M/exhaust-prompt.md" --out "$M/exhaust.md"
```
<!-- end when -->
<!-- when task=out -->
アプリの Task の外では 2 と同じ直接の実行で、`$M/prompt.md` を `$M/exhaust-prompt.md` に、出力を `$M/exhaust.md` に替える。
<!-- end when -->

出力に `### Findings` が無ければ転記せず、2 と同じく一度だけやり直す。転記は 3 の `post_review` で、4 つ目の引数に `（出し切りの回）` を付ける。出た指摘は主レビューの 1 回の指摘と同じに振り分ける。出力 `_review/exhaust.md` は 6 の監督者の材料になり、監督者がこの回の指摘を 1 回で内か外かに裁く（内は全部直してから修正を 1 コミットで積む。外は Issue にして閉じる）。`### Approach`（ケースをまとめて無くす案）は `review-triage-and-merge` の 3 が方針に使う。出し切りの回は主レビューの代わりにならず、修正の後の見直し（4）は別に回る。
