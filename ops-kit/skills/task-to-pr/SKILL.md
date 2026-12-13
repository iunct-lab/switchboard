---
name: task-to-pr
description: Task Issue 1 件を最小の実装で 1 本の PR にする型。着手の記録、worktree と枝、Task に書いた場所だけを触る規律、テスト（単体で書けなければ偽の依存 + headless ブラウザの E2E）、何を・なぜ・どう確かめたかが読める PR 本文。Task に着手するとき、PR を出す直前、「ついでに」直したくなったときに読む。前は pbi-to-tasks、次は cross-runner-review。
---

# Task → PR（1 Task = 1 PR、最小の差分）

目的: 差分は Task の手順に書いた場所だけ。テストの無い PR は出さない。

## 手順

### 1. 読む・記録する

1. `ops-kit backlog view <Task> --fresh` と親 PBI（`## 親 PBI`）、PBI の `## 元要望`、Task が指す `docs/design/*.md`。「満たす受け入れ条件」を控える
2. Task の手順に「利用者に確認して止める」があるか。あるなら、その工程の直前で `issue-workflow` の「判断待ちの出し方」で問いの種類を分けて**止める**: 実装の判断は `## 判断待ち`（ラベルは同じ節）、運用の確認（マージ・昇格・デプロイ・認証など）は Issue に書かず、Task の会話に問い・選択肢・推奨を書いてターンを終える。実装の判断に返事が来ないときの扱いは種類で分ける:
   - **要件の解釈**（どちらの読みで作るか）: 実装しない。その Task を In progress のまま止め、他の Task に進む。勝手に一方の解釈で作らない
   - **お金 / 他 OS / 破壊的操作**: 安全側（何も消費しない、既定 off、消さない）だけ実装して進む。問いの `## 判断待ち`（ラベル `needs-decision`）は出したまま残す
3. 着手コメント（ブランチ / 進め方 / 想定する検証。`ops-kit backlog comment <Task> --body-file -`）→ `ops-kit backlog set <Task> Status "In progress"`
4. 他のセッションと同じファイルを触らないか（並列ガードのコマンドが CLAUDE.md にあるとき。以下 `<guard>`）: 着手コメントの前に `<guard> overlap <Task>`、In progress にした後に `--claimed` を付けてもう一度。exit 1 / 2 なら着手せず（In progress にしていたら `ops-kit backlog set <Task> Status Backlog` で戻し）、重なった相手とパスを Task にコメントして別の Task に進む（`pbi-complete` の「並列で動かす」）。止まるなら、停止の報告（reason `depends`）の `conditions` に `overlap` の出力の `conditions` をそのまま写す

### 2. 場所を作る

**main の作業ツリーでは作業しない**（見分け方は CLAUDE.md）。
worktree の場所・枝の名前・依存の導入は CLAUDE.md の worktree と枝の規則（以下 `<場所>` / `<枝>`。枝は Task ごとに 1 本）。

```bash
git fetch -q origin
git worktree add --detach <場所> origin/main && cd <場所>          # 依存の導入も CLAUDE.md の手順で
git checkout -b <枝> && gh stack init <枝>     # 最初の枝（単発でも init する）
# 既にスタックがあり、その上に積むなら: 下の枝にいる状態で  gh stack add <枝>
```

**ローカルの変更では**（Task への指示が「この workspace の変更はアプリに置く」と言うとき）: worktree は `git worktree add --detach <場所> main`（fetch しない）、枝は `git checkout -b <枝>` だけ（`gh stack init` はしない。積まない）。

### 3. 実装の規律

- **Task の手順に書いたファイルと名前で作る。** 増やす必要が出たら、まず Issue にコメント（なぜ。`ops-kit backlog comment <Task> --body-file …`）してから増やす。設計文書・CLAUDE.md・スキルへの規則の追記も同じ扱いで、Task に無い新しい規則は PR に入れず、PBI の決定ログか新しい Task に回す
- **挙動・値・手順を変えたら、変えた語（関数名・設定キー・コマンド・数値・手順の名前）で同じ事実を書いているほかの文書・スキル・コード内コメントを `grep -rn` し、食い違うものは同じ PR で直す。** ただし設計文書の実装の説明の段落は直さず消す（`issue-workflow` の「設計文書に書くもの」）。直さず残すものは「変えなかったこと」に書く
- **運用の規則の文（スキル・CLAUDE.md・設計文書）を変える PR は、関係するスクリプトを実行して実際の動きと、同じファイルのほかの行とに照らす。** 同じ規則を 2 か所に書かず既にある行を指す。観測していないことは「未検証」と書く。`path:line` は書く前にその行を開く。他リポジトリの Issue・PR は `owner/repo#N` で書く
- **ついでの整形・改名・リファクタをしない。** Task に無い方針・拒否・機構の追加と、別 Task の修正も同じ（規則の文の追記はこの節の「Task の手順に書いたファイルと名前で作る」の項のとおり PR に入れない）。気づいたことは Issue コメントか新しい Task に。そうした変更が要るなら、PR に入れる前に Task へ逸脱としてコメントし（`issue-workflow` の「記録の義務」の 2）
- **互換層・フラグ・一度しか使わない抽象を足さない**（`pbi-to-tasks` の設計チェック）。共有する型を変えるなら、それを読む全員を同じ PR で直す
- **見つけた穴を次の Task に回すときは、受け取る Task の本文に書く**（`issue-workflow` の「本文を書き換えるとき」）
- 差分の目安 500 行（テスト込み）。超えるなら Task を割って Issue に書く
- 秘密・絶対パス・ユーザー名を fixture / docs に入れない（`/Users/dev` に洗う）。Issue・PR・コメントにも認証に使える値を書かない（`issue-workflow` の「Issue・PR・コメントに書かない値」）。作業ファイルは `W=$(mktemp -d "${TMPDIR:-/tmp}/<リポジトリ名>.<用途>.XXXXXX")` の下に置き（消すときもそのパスだけ）、`git status --short` を読んでから `git add`
- CLAUDE.md が求めるなら、`gh` の書き込みには `-R <owner/name>` を付ける。`-R` を取れない `gh stack` は、作業しているリポジトリの worktree の中でだけ実行する

### 4. テスト（必ず）

順番: **失敗するテストを先に書く**（`git stash push <impl>` → test → fail を見る → `git stash pop`）→ 実装 → pass。

テストのコマンド（型検査 / 関係するテスト（CLAUDE.md が名指しするコマンド。以下 `<関係するテスト>`。無ければ全体）/ 追加した 1 件）は CLAUDE.md。全部通ることを見る。`<関係するテスト>` があるリポジトリでは、全体を Task の中で手では回さない（どの範囲を回すかは CLAUDE.md）。

**足す前に**、順に検討し、足りたところで止める: (1) 既存のテストに条件・ケースを足せるか (2) 関数の単体テスト（デーモンや DB を起動しない）で書けるか (3) 足りないときだけ、新しいテスト・起動を伴うテストを書く。

足したテストは、実装を 1 か所壊して（例: 足した分岐・ガードの行を消す、戻り値を変える）赤になるのを実行して見る。壊し方と赤になったテスト名を PR 本文に書く。赤にならないテストは変更を確かめていないので直す。

新しい動き方を証明するテストは、その動き方で動いていることを自分で確かめる: 条件が「〜の無い環境で」「〜の道で」と言うなら、その環境・道に入っていることをテストの中で断言する。Task が `守る条件:` を担うなら、そのテストは条件の両側を本物の実装でつなぐ（偽は外のサービスだけ）。

断言は出来上がるもの（戻り値・出力・画面・保存された値）の振る舞いを確かめる。在るかどうかだけを見る断言や、設定の文字列を読み直すだけのテストで済ませない（文書・スキルの文そのものを変える PR の、文の在りかのテストは除く）。テストが変える環境変数・グローバル状態・ポート・日付は後始末する（元に戻す・空きを確かめる・時刻を固定する）。

開発の流れの道具（CLAUDE.md が挙げる）の規則を変えるときは、規則 1 つに代表のケースを 1 つ置き、同じ判定を見る既存のテストがあれば足さない。

変更の種類ごとのテストの型は CLAUDE.md（無ければ既存の同型のテストに合わせる）。単体で書けない UI / 経路は **E2E**: 偽の依存でサーバーを起動し（作業ディレクトリは `mktemp -d`、データはコピー、ポートは空きを確かめる）、headless ブラウザで操作して、**操作と期待結果と実際の出力**を PR 本文と結果コメントに貼る。
「テストを書けない」は PR を出さない理由であって、テスト無しで出す理由ではない。E2E も無理なら Task を止めて Issue に書く。動いている実物での確認は CLAUDE.md の live check の方法で行い、見た事実を PR 本文に書く。

**テストを消す・統合するとき**: 消すテストが検出していた不具合を 1 つ以上挙げ、実装を壊して残るテストが赤になることを実行して見る。壊し方と赤になったテスト名を PR 本文に書く。残るテストが赤にならないなら、そのテストは消さない。

### 5. commit と PR

```bash
<!-- when backlog=github -->
git add <files> && git commit      # 題: feat(core): … (#Task) / fix(web): … / docs: …  本文: 何を・なぜ・検証したこと。Task の PR だけ Closes #N（未実施の手順が残る PR は `Refs #N`）
<!-- end when -->
<!-- when backlog=app -->
git add <files> && git commit      # 題: feat(core): … (Task <番号>) / fix(web): … / docs: …  本文: 何を・なぜ・検証したこと。ローカルのバックログ（GitHub 連携の無い workspace）では、`#<番号>` が GitHub の別の Issue を閉じるので、題にも本文にも閉じるキーワードと `#<番号>` を書かず `Backlog-Task: <Task>` の 1 行にする
<!-- end when -->
gh stack submit --auto --open      # push + PR。draft なら gh pr ready <n>
W=$(mktemp -d "${TMPDIR:-/tmp}/<リポジトリ名>.pr<Task>.XXXXXX"); echo "$W"     # 本文は "$W/pr.md"
gh pr edit <n> --title "<題>" --body-file "$W/pr.md"
ops-kit backlog set <Task> Status "In review"
echo "PR: #<n>（<1 行>）" | ops-kit backlog comment <Task> --body-file -
```

<!-- when task=in -->
**ローカル CI を回すとき**（CLAUDE.md がローカル CI を名指しするとき）: 自分のシェルで回して待たず、`ops-kit job request local-ci <PR>` でアプリに頼み、出た `job#<id>` を止まりの報告（reason `depends`）に書いてターンを終える。fail なら直して出し直し、再度頼む。
<!-- end when -->
<!-- when task=out -->
**ローカル CI を回すとき**（CLAUDE.md がローカル CI を名指しするとき）: アプリの Task の外では `ops-kit job` は使えないので、CLAUDE.md のコマンドを直接回す。
<!-- end when -->

**ローカル CI が登録に無い失敗で落ち、base でも落ちると確かめたら**（CLAUDE.md が既知の失敗の登録を名指しするとき）: (1) その失敗の要望を探し、無ければ作る (2) その場で P1 以上の PBI にするか、Priority の付いた open の既存の PBI に紐づける (3) 要望の番号で、登録に期限つきで足す PR を出す (4) 判定の外のマージの承認を利用者に求めない（登録がマージされれば、ローカル CI が差し引く） (5) 登録はローカル CI が PR の base の枝から読むので、登録の PR がマージされたら、スタックなら全部の枝を main に rebase して push し（`gh stack rebase` → `gh stack push`）base に登録を届かせてから、base が main の単発の PR ならそのまま、ローカル CI を頼み直す。

**ローカルの変更では**（2 と同じ workspace）: `gh stack submit` / `gh pr edit` の代わりに `ops-kit backlog create --title "<題>" --body-file "$W/pr.md" --head <枝> --base main`（先頭に `Backlog-Task: <Task>` の 1 行）で変更を作り、`ops-kit backlog comment <Task> --body "変更: #<変更>（<1 行>）"`。push はしない。

**GitHub が使えないときは**（CLAUDE.md が `<GitHub 不在の切り替え>` を名指しするとき）: PR を作る gh のコマンドを `<GitHub 不在の切り替え> --task <Task> --pbi <PBI> --head <枝> -- pr create …` で呼び直す。exit 1 = gh そのものの失敗（切り替えずに直す）。exit 3 = ローカルの変更 `L<n>` に切り替えた。以降は各スキルの「ローカルの変更では」の行で進める — ただし変更を指す `ops-kit backlog view` / `comment` / `edit` には `--change` を付け、push・リリースタグ・`ops-kit pull-main` はしない。exit 2 = 切り替えられなかった（停止の報告 `transient` で止まる）。聞く理由（`[聞く]`）のある変更はローカルではマージしない（GitHub が戻ってから PR で進める）

PR 本文は、`## 概要` の節で始め、何を・なぜ変えたか、どう確かめたか（実行したコマンドと結果、E2E なら操作と出力）が読めればよい。固定の項目や表は求めない。検証は実際に走らせたものだけを書き、後回しにしたものは後回し先を書く。マージ判定・ホスト・GitHub の権限のファイルに触る PR は、本文に `## ゲートの変更` の節を足し、何がどう変わるか（厳しくなる / 緩くなる / 変わらない）を 1〜3 行で書く（マージ判定が利用者に出す問いにそのまま入る）。CLAUDE.md が名指しする性能の上限を上げた PR は、上げた項目ごとに理由と増分（前 → 後、%）を本文に書く。上げるのは利用者の判断なので、マージの前に聞く。理由をコミットにだけ書かない。

<!-- when backlog=github -->
本文の `## 概要` に `Closes #<Task>`（手順が残るなら `Refs #<Task>`）を書く。
<!-- end when -->
<!-- when backlog=app -->
ローカルのバックログでは、本文の `## 概要` の先頭に `Backlog-Task: <Task>` を、それだけで置く（上の 1 行はこの節の先頭に、それだけで置く。後ろに文字を続けない）。閉じるキーワードは書かない。
<!-- end when -->

未実施の手順（後回しの検証を含む。マージの後に書く結果コメントの行は数えない）が残る PR、利用者の判断を待つ Task（`## 判断待ち` に回答が無い、`（利用者確認: …）` の行が残る）の PR は `Closes` ではなく `Refs #<Task>` にし、残りの手順を Task にコメントする。マージの後も Task は開いたままで、残りは次の PR（`Closes`）で終える。

commit 末尾と PR 本文末尾の帰属の行は、そのときランナーが受けている指示（帰属の行の指定）に従う。無ければ書かない。

### 6. 次

`cross-runner-review`（主レビュアーのレビュー）→ `review-triage-and-merge`。スタックの上に次の Task を積むなら、この枝から `gh stack add`。

