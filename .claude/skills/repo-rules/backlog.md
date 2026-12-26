# バックログ・決まりの置き場所・画像・コードのコメント

## リポジトリと Project

- リポジトリ: このリポジトリ（`gh repo view --json nameWithOwner -q .nameWithOwner`）。Issue・コメント・ラベル・Project は `ops-kit backlog`（Task の中でも外でも同じ）
- Project の URL: リポジトリ変数 `SWITCHBOARD_PROJECT_URL`（同名の環境変数を優先）。自分の Project URL を登録する。新しい Issue は `ops-kit backlog create` で作ると Task の中ではアプリが Project に入れる。フィールドは `ops-kit backlog triage` / `set`（Status は自分で付ける）
- バックログの道具: `ops-kit backlog`（`--help`）と `ops-kit lint --fresh`。ほかのリポジトリのバックログは、Task の中では `--workspace <id>`、Task の外では `GH_REPO=<owner/name> SWITCHBOARD_PROJECT_URL=<URL>`。`scripts/setup/` の入口はブートストラップと検査（`bootstrap_project.sh` / `request_issue.sh` / `scan_issues.sh`）の用で、中身は `ops-kit/`（`bun ops-kit/src/cli.ts --help`）
- 秘密の検査（投稿の前に止める `gh` の前段と、後からの定期・全件の検査）: `docs/design/secret-guard.md`
- Story Points の目安: 尺度と目安は `issue-workflow` の「### Story Points」。このリポジトリで基準にする閉じた PBI は `private/CLAUDE.md`
- 設計ルール: README の `## Design rules`（`## License` の手前まで）。ライセンスは Apache-2.0（依存を足すなら `bun pm licenses`）
- コードの置き場所: 新しい API の経路・型・DB の問い合わせ・migration・機能の関数・テストをどのファイルに書くかと、ファイルの大きさの上限と検査は `docs/design/code-layout.md`
- 並列ガード: `bun scripts/parallel-guard.ts`（`claim` / `overlap` / `release`。スキルの `<guard>`）。アプリが同期しているリポジトリでは `--repo` を付けなくてよい（付けてもアプリの保存に書く）。Task の外でほかのリポジトリの PBI を扱うときだけ `--repo` で名指しする
- 言語の例外と提案の扱い: ヘッダーのタブの名前（Home・Backlog・Schedules など）は英語で、タブを足すときもほかのタブに合わせる。言語や体裁を揃える提案は、見た目でない実益の理由があるときだけ、その理由で Issue にする
- 決まりの置き場所: このリポジトリだけの決まりは `CLAUDE.md`・このスキル（`.claude/skills/repo-rules/`）か `docs/design/` に書く（共通キットとの分け方、メモリに置くもの、出どころを書かないことは `issue-workflow` の「記録の義務」の 5）。ランナーのメモリは Claude なら `~/.claude/projects/*/memory/`。`AGENTS.md` は `CLAUDE.md` を指すので、`CLAUDE.md` とそこから指すファイルに書けば Codex にも届く
- Backlog のキュー: PBI の実装の順で、Project の Priority とは別（設計は backlog の設計文書の「キュー」の節）。「キューの先頭に」と頼まれたらキューを変える。「キューの先頭に」と頼まれたら Priority は変えない（Priority も、と頼まれたときだけ変える）。Task の中では `ops-kit backlog queue <番号>… --first`（末尾なら `--last`。ほかのリポジトリなら `--workspace <id>`）で名指しの PBI を 1 回で動かす。有効・無効と同時に動かす数は利用者の設定なので頼まれなければ変えない

## コードのコメントと Issue 番号

- 根拠は文で書き、長ければ `docs/design/<file>.md` の節の名前で指す。値としての番号（テストのデータ、入力欄の例）は書いてよい。検査は `bun ops-kit/src/cli.ts issue-refs <path…>`

## 画像（要望・PBI に貼るもの）

GitHub の API では Issue に画像を添付できないので、`feedback-assets` ブランチに contents API で置き（作業ツリーは触らない）、`https://github.com/${REPO}/raw/feedback-assets/<path>` を本文に埋める（REPO は `gh repo view --json nameWithOwner -q .nameWithOwner`）。フィードバックボタン経由の要望は、prompt 末尾の「添付ファイル」ブロックに画像のパスがある。

```bash
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
# 1 回だけ: orphan ブランチが無ければ API で作る
gh api repos/${REPO}/git/ref/heads/feedback-assets >/dev/null 2>&1 || {
  BLOB=$(gh api repos/${REPO}/git/blobs -f content="feedback screenshots; never merged" -f encoding=utf-8 -q .sha)
  TREE=$(gh api repos/${REPO}/git/trees -f "tree[][path]=README" -f "tree[][mode]=100644" -f "tree[][type]=blob" -f "tree[][sha]=$BLOB" -q .sha)
  COMMIT=$(gh api repos/${REPO}/git/commits -f message="feedback-assets: root" -f tree="$TREE" -q .sha)
  gh api repos/${REPO}/git/refs -f ref=refs/heads/feedback-assets -f sha="$COMMIT" >/dev/null
}
# 画像ごと: feedback/<要望Issue番号>-<n>.png。base64 は引数に載せない（1 MiB の PNG で "Argument list too long"）
jq -n --arg branch feedback-assets --arg message "feedback #<num>: screenshot" --rawfile content <(base64 < /path/to/shot.png | tr -d '\n') \
  '{branch:$branch, message:$message, content:$content}' > "$W/upload.json"
gh api -X PUT repos/${REPO}/contents/feedback/<num>-1.png --input "$W/upload.json" >/dev/null
curl -sI -H "Authorization: token $(gh auth token)" https://github.com/${REPO}/raw/feedback-assets/feedback/<num>-1.png | head -1   # 200 or 302
```
