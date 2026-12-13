---
name: review-triage-and-merge
description: PR に付いたレビュー（複数レビュアー）の指摘を 1 件ずつ「修正 / Issue 化 / 対処不要」に振り分け、修正して返信し、要約に件数表を書き、マージ可否を判断してマージし、Issue に結果を残すまでの型。レビューコメントが出そろったとき、マージするか迷ったときに読む。前は cross-runner-review、スタックの流れ全体は pbi-complete。
---

# Review triage → merge

目的: 指摘を**全部**処理してからマージする。処理は **修正** / **Issue 化** / **対処不要** の 3 種類だけで、どれにも振っていない指摘が残る PR はマージしない。

## 1. 集める

```bash
N=<PR番号>
gh api "repos/{owner}/{repo}/pulls/$N/comments" --paginate | jq -r '.[] | "\(.id)\t\(.path):\(.line // .original_line)\t\(.body | split("\n")[0] | .[0:100])"'
gh api "repos/{owner}/{repo}/pulls/$N/comments/<id>" -q .body
gh api "repos/{owner}/{repo}/pulls/$N/reviews"  --paginate | jq -r '.[] | select(.body != "") | "---- review \(.id) \(.user.login)\n\(.body)"'
gh pr view $N --comments --json comments -q '.comments[] | "---- \(.author.login)\n\(.body)"'
```

攻める側のレビュー（`[<runner>] attack`。`cross-runner-review` の 2b）の指摘も、1〜4 で主レビューと同じに処理する。監督者の転記（`[<runner>] arbiter`）は指摘ではなく裁定で、2 の「収束しないとき」のとおりに使う。複数のレビュアーの同じ指摘は 1 件にまとめ、返信に「[<レビュアー A>] と [<レビュアー B>] の同じ指摘」と書く。

**ローカルの変更では**: 上の `gh` は呼ばない。指摘の一覧は `ops-kit backlog view <変更> --fresh` のコメントを読む。

## 2. 振り分ける

| 振り分け | いつ | やること |
|---|---|---|
| **修正** | blocker。should-fix で Task の範囲内。non-blocking（nit・question）は採るかを実装者が決める（直す nit は同じ修正コミットに入る 1 行程度だけ） | `Not fixed:` が付いた指摘（直したはずが直っていない）もふつうの指摘として、この枝で直す。同じ論点に 2 回目の `Not fixed:` が付き出し切りがまだ無いなら、直す前に 3 の「同じ論点が続いたら」。ほかもこの枝で直す。回帰テストを先に書き、修正前に fail することを見る。指摘の行に `Test: _review/tests/<file>` があれば先にそれを、レビューの clone（`cross-runner-review` の 1 の `$R`）から worktree のテストの置き場へ写して（相対 import は直す）走らせ、修正前に落ちるのを見る（`_review/` の下に写さない）。書く前に `task-to-pr` の「足す前に」を通す（回帰テストは要る） |
| **Issue 化** | 正しいが Task の範囲外（別の受け入れ条件、別の場所、リファクタ、将来の改善）。同じ PBI なら Task、別の価値なら PBI（元要望は「なし（PR #N のレビュー）」） | Issue を作り（`ops-kit backlog create`。Task なら `--parent <PBI>`）、返信に番号。PBI の決定ログにも 1 行。既にある次の Task に回すなら、その Task の本文（手順か「守る条件」の行）に足してから、返信に Task の番号と「本文に足した」を書く |
| **対処不要** | 観点がずれている: 設計原則（設計ルール。場所は CLAUDE.md）や PBI の決定ログ・スコープ外に反する提案、互換層・一度しか使わない抽象・念のための切り替えの設定の追加（環境・運用で変わる値の上書きの口は除く。`pbi-to-tasks` の設計チェック）、レビュアーの誤読、実行環境の上で検証できない懸念、使われない経路・誰も踏まない端のケースへの備え（Issue にもしない。安全・データ・承認・守る条件に触るものは除く）。採らないと決めた non-blocking | 返信に**根拠**（ファイル・Issue・doc の名指し）。「意図的です」だけは不可。non-blocking の見送りは要約の「見送った nit・question」の表に 1 行（指摘と理由）で足りる |

採る question は事実で答える。**レビュアーが正しくて自分の修正が間違いのこともある**。より小さく安全な直し方があればそちらに切り替える。優先度: blocker → should-fix → question → nit。blocker が「対処不要」になるのは誤読のときだけ（根拠を書く）。

### 収束しないとき（監督者）

きっかけ（どれかが当たれば回す）:

- `Disputes:` が付いた指摘（実装者の答えにレビュアーが従わなかったもの）がある
<!-- when mergeGate=on -->
- コミットを積まずに閉じた blocker・should-fix（対処不要・Issue 化）がある。主レビューも見直しも回さず、すぐ頼む
<!-- end when -->
- 差分が 500 行（`task-to-pr` の Task の粒度の目安）を超える PR は、1 回目のレビューの後

`cross-runner-review` の 6 の監督者を頼む（同じ head の主レビュー・攻める側の仕事が終わってから）。裁定ごとに振り分ける:

- `[reviewer]`: 「修正」（3 のまま。直して返信し、確かめは `cross-runner-review` の 4 の見直し。監督者は頼み直さない。再チェックの PR は `cross-runner-review` の 6）
- `[implementer]`: 閉じる。各指摘のスレッドに `対処不要: 監督者の裁定（実装者の側）: <裁定のルール>` で返信して resolve する（4）。この返信は 4 の「対処不要」の返信と同じ扱いで、5 の「全指摘に答えがある」に数える。以後の回は同じ論点を挙げない
- `[in]`（出し切りの回の指摘）: 「修正」。`[out]`: Issue にしてから返信して閉じる（「Issue 化」）
- `missing` の観点: `cross-runner-review` の 6 のとおり

利用者には聞かない（`## 判断待ち` も Task の会話の確認も出さない）。

## 3. 直す

### 同じ論点が続いたら（直す前に）

きっかけ: 修正後の見直しか再チェックで、前の回に直した指摘と**同じ論点**（同じ守る条件か、同じ方針: 失敗時の扱い・値の意味・状態の持ち方。場所や文が違っても判断が同じなら同じ）に、2 回目の `Not fixed:` が付き、出し切りがまだ無い（1 回目はふつうに直す）。別の入口に別の穴が見つかるのは別の論点（1 件ずつ直す）。

次の修正を積まずに、この順で方針を決め直す:

1. 似た既存の仕組みを探し、同じ形にできるならそうする
2. 方針を 1 文で PBI の決定ログに書く（日付つき）
3. 出し切りの回を頼む（`cross-runner-review` の 6 の「出し切りの回」。`ops-kit review-exhaust prompt` と `--as exhaust`）。出たケースを監督者が 1 回、内か外かで裁く（`cross-runner-review` の 6）。利用者には聞かない（`## 判断待ち` も Task の会話の確認も出さない）。裁定と `$M/exhaust.md` の `### Approach` に合わせて 2 の 1 文を直す
4. Task の手順を方針（内のケースを全部入れたもの）に合わせて直す（`ops-kit backlog edit <Task>`）。内を全部直してから、修正を 1 コミットで積む

出し切りが済んだ後の同じ論点の指摘（`Not fixed:` も）は、ふつうに直して見直しで閉じる。

### 修正する

```bash
cd <その Task の worktree>; git checkout <その Task の枝>
# 回帰テスト → fail を確認 → 修正 → pass。テストのコマンドは CLAUDE.md（`task-to-pr` の 4）
git commit -am "fix(<area>): review follow-ups for #<PR> — <何を>"   # amend・fixup・squash で既存のコミットに混ぜない
gh stack rebase && gh stack push   # 単発なら git push
```

見直しを頼む前に、修正した指摘ごとに `Scenario:`（入力・状態）を再現して直ったことを確かめる（テストで書ける指摘は回帰テストが pass すること。書けない指摘は、再現したコマンドと出力か、直した行を読み直した結果）。直っていなければ、見直しを頼まずに直し続ける。

修正が Task の手順・受け入れ条件から外れたら（別の直し方にした、範囲を広げた・削った）、見直しの前に Task のコメント（`ops-kit backlog comment <Task>`）に書き、PBI の決定ログ（`ops-kit backlog edit <PBI>`）に日付つきで 1 行書く。

PR 本文は、見直しのたびには合わせず、マージ判定の前に 1 回だけ今の実装に合わせる: `gh pr view $N --json body -q .body > "$W/pr.md"` → 直す → `gh pr edit $N --body-file "$W/pr.md"`（`$W` は 4 の `mktemp -d`）。ローカルの変更では本文（`ops-kit backlog view <変更> --json` の `.issue.body`）を `F=$(… --body-out)` で取って直し、`ops-kit backlog edit <変更> --body-file "$F" [--rev <版>]`。修正を push したら（ローカルの変更ではコミットしたら）`cross-runner-review` の 4 を回す。

**1 回のレビューの修正は 1 コミットにまとめてから見直しを頼む**。直し方は、端のケースを広げる推測より、限界を書いた保守的な規則を選ぶ。文書に「〜だけ」「全部」のような網羅の主張を書かない。

## 4. 返信する

blocker / should-fix と、採った nit・question は **1 コメント 1 返信**。**見送る nit・question**（対処不要・記録）は 1 件ずつ返信せず、要約コメントの表に根拠を並べ、要約を投稿してからスレッドを resolve する。返信の型:

```
修正: <何をどう直したか> — <commit sha 短縮>。確かめた方法: <回帰テスト名（追加先: 既存 / 単体 / 新規）か、Scenario を再現したコマンドと結果>
Issue 化: #<n>（<なぜこの PR の外か>）
対処不要: <根拠>。<ファイル / Issue / doc>   ← 監督者が実装者の側に裁定したときの根拠は、その裁定のルール
回答: <事実>
```

振り分けが全部済んでから `$W/replies.json` に書く（`[{"comment": <指摘のインラインコメントの id>, "body": "<返信>", "resolve": true}]`。見送る nit・question は `body` の無い `{"comment": <id>, "resolve": true}` の行）。順は「要約 → まとめた返信と resolve」: 要約を投稿してから `ops-kit pr reply-threads` を 1 回回す。

```bash
W=$(mktemp -d "${TMPDIR:-/tmp}/<リポジトリ名>.triage<PR番号>.XXXXXX")
gh pr comment $N --body-file "$W/summary.md"
ops-kit pr reply-threads $N --file "$W/replies.json"   # 返信を 1 件ずつ gh api で送らず、素の graphql の mutation も使わない
```

exit 1 は、名指しされた行だけが送られなかった印。その行だけを新しいファイルに入れて送り直す（全部を送り直すと返信が重なる）。resolve だけは `ops-kit pr resolve-thread <id>...`。

要約コメント（`$W/summary.md`。1 行目は必ず `## レビュー対応` — `ops-kit review-handled` がこの見出しで拾う）:

```markdown
## レビュー対応
| レビュアー | 件数 | 修正 | Issue 化 | 対処不要 | 回答 |
| <主レビュアーの名前> | .. | .. | .. | .. | .. |
<!-- when extra=on -->
| <extra> | .. | .. | .. | .. | .. |
<!-- end when -->
主な修正: <何をどう直したか>  Issue 化: #.., #..  対処不要の根拠: <指摘ごとの根拠>
| 見送った nit・question（[レビュアー] `path:line` と 1 文の引用） | 根拠 |
| .. | .. |
## マージ判断
<可 / 不可 と理由（下のチェックリストの結果）>
```

**ローカルの変更では**（`task-to-pr` の「ローカルの変更では」）: スレッドが無いので指摘ごとの振り分けと返信は、変更へのコメント 1 件に表で書く（`| 指摘（引用） | 振り分け | 返信 |`。上の要約も同じコメントに）。

<!-- when mergeGate=on -->
**コミットを積まずに閉じた blocker・should-fix**（対処不要・Issue 化）は、見直しを頼まず、`cross-runner-review` の 6 の監督者を頼む（2 の「収束しないとき」）。
<!-- end when -->

## 5. マージ可否

全部 yes ならそのままマージする（聞き直さない。`pbi-complete` の「この依頼が含む範囲」）。1 つでも no なら理由を要約に書いて止める（PR は open のまま。マージしてよいかは Task の会話で聞き、実装の判断は Issue の `## 判断待ち`。`issue-workflow` の「判断待ちの出し方」）:

- [ ] マージ判定（CLAUDE.md のコマンド。ローカルの変更では `<マージ判定> --change <変更>`、マージは Task への指示が名指しする `local-merge.ts <変更>`。無ければこのチェックリストを自分で確かめる）が exit 0（stop の `reasons` は要約の「マージ判断」に貼る。理由の扱いは `pbi-complete` の 5: `[聞く]` は、利用者が Task の会話で `PR #<n> をマージしてよい` と認めるまでマージしない）
- [ ] 全部の指摘に答えがある: 修正 / Issue 化 / 対処不要 / 回答 のどれかで、返信済み（見送る nit・question は要約の表で）。blocker は修正済みか、誤読の根拠つき
- [ ] 主レビュアーの独立レビューがある（`cross-runner-review` の「誰がレビューするか」。利用上限のときは同じスキルの 0。自己レビューだけでは満たさない。レビューできなければ未レビューとして止める）
<!-- when extra=on -->
  （追加のレビュアーは未着でもよく、届いたら転記して比較する）
<!-- end when -->
- [ ] security / license / personal data / public readers の 4 項目が主レビューにあり、finding は処理済み。攻める側のレビューが要る PR（マージ判定の JSON の `attack` が空でない）は、その仕事の記録が今の head にあり、指摘も処理済み
- [ ] CI 緑: `gh run list --commit "$(ops-kit backlog view $N --pull --fresh --json | jq -r .pull.head)"` に run が無いか全部 skip なら Actions を使わないリポジトリ（キットの workflow は `<PREFIX>_ACTIONS` が `on` でなければこうなる）で、CI はローカル CI: 今の head でマージ判定が CI の成功と数える pass の記録を見て、無ければ頼む（`ops-kit job request local-ci <PR>`。Task の外は CLAUDE.md の `<ローカル CI>`）。run があればその結果を見る。**Actions が始まらない**（run が数秒で failure、ジョブのステップが 0 件）ときも待たずローカル CI で進める（テストが実際に落ちた CI の代わりにはならない）
- [ ] PR 本文が今の差分と一致（修正で変わったなら `gh pr edit` で直す。レビュアーの指摘を避けるために PR の説明を書き換えない）
- [ ] Task の DoD が事実として満たされている（テスト / typecheck / 実構成、および Task が名指しした doc）
- [ ] `git diff --stat origin/main...HEAD` に迷いファイル（作業ファイル、fixture の絶対パス）が無く、`ops-kit backlog view $N --pull` の `mergeStateStatus` が CLEAN

**ローカルの変更では**: `gh` の行は呼ばない。CI 緑は `<ローカル CI> --change <変更>` の合格、迷いファイルは `git diff --stat main...<枝>`、base と CLEAN は `<マージ判定> --change <変更>` が見る。

**GitHub が使えないときは**: `task-to-pr` の同名の段落のとおり `<GitHub 不在の切り替え>` で切り替える。PR の代わりをする変更（`--pr`）はローカルではマージされない: レビューとローカル CI の記録だけ進め、マージは GitHub が戻ってから PR で行う

## 6. マージと記録

スタックは**一番上の PR でまとめて**（`pbi-complete` の 5）。マージ判定のコマンド（CLAUDE.md）に `--merge` / `--merge-stack` があれば判定とマージを 1 つのコマンドで（単発は `<マージ判定> $N --merge`）。その引数が無いリポジトリでは、単発は `gh pr merge $N --rebase --delete-branch`、スタックは `gh stack merge $N --rebase -y`。判定の外のマージは `pbi-complete` の 5（判定の外で `gh stack merge <top>` を呼ばない）。
<!-- when mergeGate=on task=in -->
`PR #<n> を判定の外でマージしてよい` の許可文が記録されているときだけ `gh` の前段を通る（`ops.config.json` に `mergeGate` があるリポジトリのアプリの Task）。
<!-- end when -->

```bash
<マージ判定> $N --merge-stack   # $N はスタックの一番上。下の PR も判定し、全部 merge ならまとめて
```

マージ直後:
1. PR が `Refs #<Task>` なら、Task に途中経過のコメント（マージした PR と残りの手順）を書き、Status を `In progress` に戻して閉じない（`issue-workflow` の記録の義務 3）。`Closes #<Task>` なら、Task に結果コメント（`issue-workflow` のテンプレ）と `ops-kit backlog set <Task> Status Done`。open のままなら `ops-kit backlog edit <Task> --state closed`
2. `git fetch -q origin && git ls-tree -r --name-only origin/main | grep -i <消したもの>` で復活ファイルが無いか
3. `cross-runner-review` で作ったレビュー用ディレクトリ（`$R` の実際のパス）を消す。glob で消さない。worktree はスタックが全部入ってから `git worktree remove`
4. PBI の全 Task が Done なら PBI の結果節（`pbi-complete`）

