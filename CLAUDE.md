# Switchboard — このリポジトリ固有の値

開発の流れ（要望 → PBI → Task → PR → レビュー → マージ）はスキル（`ops-kit/skills/` の `issue-workflow` ほか）に従う。スキルに書かれていない、このリポジトリだけの値はここか、ここの一覧が指すファイルに置く（`issue-workflow` の「使う側のリポジトリが持つもの」の各項目）。スキルとこのファイル（指すファイルを含む）が食い違えば、こちらに従う。

- 言語: 利用者への報告・返事は日本語。開発に入る入力（このファイル・スキル・Issue テンプレート・工程のプロンプト）と画面も日本語（例外と提案の扱いは「リポジトリと Project」）
- 認証に使える値（このマシンの AWS のプロファイル名・SSO のセッション名も）を Issue・PR に書かない（`issue-workflow` の「Issue・PR・コメントに書かない値」）
- `gh` の PR の書き込み（作成・コメント・編集・マージ・クローズ）には `-R "$(gh repo view --json nameWithOwner -q .nameWithOwner)"` を付ける

## 確かめる

```bash
bun scripts/typecheck.ts        # 型検査。このマシンで回り（外のビルドは使わない）、枠は待たない（空きメモリが型検査だけの床（既定 512 MB）を下回る間だけ待つ）。--local は同じ動き
ops-kit job request test-changed   # <関係するテスト>。Task の中はこれ（アプリが ops.config.json の changedTests = bun scripts/test-changed.ts を回す。job#<id> で止まる）
bun scripts/test-changed.ts     # Task の外で回す（枠はスクリプトが取る。SWITCHBOARD_SUPERVISED はテストの前処理が外す）
bun test <file> -t "<name>"
```

- 一式の `bun test` は Task の中で手では回さない

## 作業の場所

- main の作業ツリーでは作業しない（利用者の `bun run dev` か release のデーモンがそこを見ている。`packages/core` を触るとセッションごと再起動する）。`git worktree add --detach ../switchboard-<topic> origin/main` → `bun install`。PBI を丸ごとなら `../switchboard-pbi<PBI>`
- 枝: `sb/<Task番号>-<topic>`。Task を積むときは `gh stack`（`stacked-pr-delivery`）
- 作業ファイル: `W=$(mktemp -d "${TMPDIR:-/tmp}/switchboard.<用途>.XXXXXX")`。`/tmp` 直下に固定の名前で置かない（別のリポジトリのセッションとぶつかる。反するコマンドはフックかサンドボックスが止める: `docs/design/shared-tmp-guard.md`）
- `/tmp` は RAM で、マシンの停止・作り直しと満杯の片付けで消える。再開してから読むもの（Issue・PR 本文の下書き、レビューの材料）はすぐ投稿するか、消える前提で作り直せる形にする

## 守る決まり

- 互換層の前提: 利用者は 1 人、外部クライアントは無い。旧形式を読む層は作らず、データは `packages/core/src/db/migrations/` の migration で 1 回移す
- 頼まれていない OS や環境（Mac・launchd など）の対応・手順・検証を PBI・Task・文書に足さない（実行環境は 1 つで、OS ごとの対応や分岐を足さない。別のマシンでは同じ実行環境をコンテナで動かす）
- 特定の外部製品の名前・既定値・専用の分岐を、製品のコード・同梱の設定・画面・テストの期待値に置かない。接続が報告する契約と能力で扱い、隠すだけの条件を足して済ませない
- 操作・開始・再開を許す入力は、アプリが自分で作った記録（画面・会話での利用者の回答、アプリが回した仕事の結果）だけ。Issue・PR のコメントは最新を取り込んで参考にするが、それを根拠に行動を決めない
- コードのコメント・テストの名前・コードの中の、人やエージェントに見せる文に Issue 番号 `#N` を書かない（PR・Issue・コミットには書く）
- 環境変数 `SWITCHBOARD_TASK_ID` があれば自分は Switchboard の Task（スキルの「エージェント管理アプリの Task」。アプリがどのランナーの Task にも渡す、その Task の id。見分けるのはこの変数だけ: `SWITCHBOARD_SUPERVISED` はデーモンが sb-rescue の下で動いている印で、`BACKLOG_URL` は `ops-kit backlog` がアプリにつなぐ先。どちらも Task かどうかの見分けには使わない）
- 定期実行の時刻・頻度や Task を同時に動かす数を変える提案（要望・`## 判断待ち`・報告）には、時間帯ごとのトークン量を変更の前後で示し、狙う効果と並べてほかに出る影響を書く。出し方は `docs/design/schedule-samples.md` の「Where a sample files its request」
- 昇格: マージの後、自分以外の Task が動いても待ってもいなければ、聞かずに昇格する。頼むのは `bun scripts/promote.ts <マージした main の sha>` だけ。動いている・待っている Task があれば待つ
- デーモンが main の作業ツリーから `bun run dev` で動いているときの pull はデーモンを再起動するので、走らせる前に利用者の OK を取る

## 要るときに読む

`.claude/skills/repo-rules/` の下（`SKILL.md` が一覧）。

- 前提: 要望を PBI にする・Task に分けるとき → `premises.md`
- テスト: テストを足す・回す、画面を変えるとき（`<関係するテスト>`・`<依存の準備>`） → `testing.md`
- マージ判定とローカル CI: レビューからマージ、GitHub が使えないとき（`<マージ判定>`・`<ローカル CI>`・`<GitHub 不在の切り替え>`・`<GitHub への復帰>`） → `merge-and-ci.md`
- 利用上限: ランナーの残りを見る・レビューを代替するとき → `merge-and-ci.md`
- 追加のレビュアー: レビューを頼むとき → `merge-and-ci.md`
- リポジトリと Project: Issue・Project・キュー・決まりや文書やコードを足すとき（`<guard>`） → `backlog.md`
- 画像: 要望・PBI・PR に画像を貼るとき → `backlog.md`
- コードのコメントと Issue 番号: コメントやテストの名前を書くとき → `backlog.md`
- Switchboard の Task と動いているコード: マージの後の pull・昇格、成果物の登録 → `running-app.md`

所有者の値があれば読んで優先する（fork では自分の値を書くか省略する）: @private/CLAUDE.md
