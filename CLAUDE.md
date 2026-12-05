# Switchboard — このリポジトリ固有の値

開発の流れ（要望 → PBI → Task → PR → レビュー → マージ）はスキル（`ops-kit/skills/` の `issue-workflow` ほか）に従う。スキルに書かれていない、このリポジトリだけの値はここに置く（`issue-workflow` の「使う側のリポジトリが持つもの」の各項目）。スキルとこのファイルが食い違えば、このファイルに従う。

## リポジトリと Project

- リポジトリ: このリポジトリ（`gh repo view --json nameWithOwner -q .nameWithOwner`）。`gh` の PR の書き込み（作成・コメント・編集・マージ・クローズ）には `-R "$(gh repo view --json nameWithOwner -q .nameWithOwner)"` を付ける。Issue・コメント・ラベル・Project は `ops-kit backlog`（Task の中でも外でも同じ）
- Project の URL: リポジトリ変数 `SWITCHBOARD_PROJECT_URL`（同名の環境変数を優先）。選択肢（Priority）・必須の節: root の `ops.config.json`。自分の Project URL を登録する。新しい Issue は `ops-kit backlog create` で作ると Task の中ではアプリが Project に入れる。フィールドは `ops-kit backlog triage` / `set`（Status は自分で付ける）
- バックログの道具: `ops-kit backlog`（`--help`）と `ops-kit lint --fresh`。ほかのリポジトリのバックログは、Task の中では `--workspace <id>`、Task の外では `GH_REPO=<owner/name> SWITCHBOARD_PROJECT_URL=<URL>`。`scripts/setup/` の入口はブートストラップと検査（`bootstrap_project.sh` / `request_issue.sh` / `scan_issues.sh`）の用で、中身は `ops-kit/`（`bun ops-kit/src/cli.ts --help`）
- 公開リポジトリへの同期: 開発元の手順は `private/CLAUDE.md` に移した。公開の写しを作るなら、公開先・外すファイル・書き換えるファイルは root の `ops.config.json` の `publicSync`（仕組みはキットの README の「Syncing to the public repository」）。文書（`*.md`・`*.html`）を足したら、公開なら `include` に、非公開なら `exclude` にファイルのパスで書く（書かないと `scripts/public-include.test.ts` が落ちる。コードのディレクトリはディレクトリのまま出る）
- 認証に使える値（このマシンの AWS のプロファイル名・SSO のセッション名も）を Issue・PR に書かない（`issue-workflow` の「Issue・PR・コメントに書かない値」）。Switchboard が起動したランナーでは `gh` の前段（`ops-kit/bin/gh`、`docs/design/secret-guard.md`）が投稿の前に止める。既に書かれたものは、デーモンの毎日の予定「認証の値の検査」が登録済みのリポジトリとその公開先（`publicSync.target`）を前回からの差分で読み、当たりは片づけ方つきで判断待ちに出る。全件の検査（`bash scripts/setup/scan_issues.sh`）は private のリポジトリを Public に切り替える前の 1 回（`SWITCHBOARD_ACTIONS` が `on` のリポジトリでは週に 1 回 `.github/workflows/secret-scan.yml` も走る）
- Story Points の目安: 尺度と目安は `issue-workflow` の「### Story Points」。このリポジトリで基準にする閉じた PBI は `private/CLAUDE.md`
- 設計ルール: README の `## Design rules`（`## License` の手前まで）。ライセンスは Apache-2.0（依存を足すなら `bun pm licenses`）
- コードの置き場所: 新しい API の経路・型・DB の問い合わせ・migration・機能の関数・テストをどのファイルに書くかは `docs/design/code-layout.md`（機能のファイルに書き、多くの機能が触るファイルを増やさない。ソースは 1 ファイル 1,000 行、テストは 2,000 行まで: `bun scripts/file-size.ts`）
- 互換層の前提: 利用者は 1 人、外部クライアントは無い。旧形式を読む層は作らず、データは `packages/core/src/db/migrations/` の migration で 1 回移す
- 並列ガード: `bun scripts/parallel-guard.ts`（`claim` / `overlap` / `release`。スキルの `<guard>`）。アプリが同期しているリポジトリでは `--repo` を付けなくてよい（付けてもアプリの保存に書く）。Task の外でほかのリポジトリの PBI を扱うときだけ `--repo` で名指しする
- 言語: 公開に出る文書（README・公開する `docs/design/`・`aws/README.md`・`SECURITY.md`）は英語で、本文に Issue 番号 `#N` を書かない（公開側では開けない。根拠は日付と中身の文で書く）。確かめ方は `bun scripts/public-docs.ts check [file…]`（既定は `publicSync.exclude` を除いた `docs/` 以下・`aws/README.md`・`SECURITY.md`。README は含まないので `check README.md` と渡す）。画面の文言・コマンド・工程の prompt は原文のまま backtick かコードブロックに入れる。開発に入る入力（このファイル・スキル・Issue テンプレート・工程のプロンプト）と画面は日本語。ただしヘッダーのタブの名前（Home・Backlog・Schedules など）は英語で、タブを足すときもほかのタブに合わせる（2026-11-03 の利用者の指摘）。共通キットの `ops-kit/public/`（英語）は変えない。言語や体裁を揃える提案は、見た目でない実益の理由があるときだけ、その理由で Issue にする
- 決まりの置き場所: 利用者の指摘からできた決まりはメモリではなく記載に書く。どのリポジトリでも同じなら共通キットのスキル、このリポジトリだけならこのファイルか `docs/design/`。ランナーのメモリ（Claude の `~/.claude/projects/*/memory/`）にはマシン・アカウント・経緯の事実だけを置く（`issue-workflow` の「記録の義務」の 5）。`AGENTS.md` はこのファイルを指すので、ここに書けば Codex にも届く。利用者の決まりの印（利用者の言葉から来た決まりの行にだけ付ける日付つきの印）の形は `issue-workflow` の「記録の義務」の 5
- Backlog のキュー: PBI の実装の順で、Project の Priority とは別（設計は backlog の設計文書の「キュー」の節）。「キューの先頭に」と頼まれたらキューを変える。「キューの先頭に」と頼まれたら Priority は変えない（Priority も、と頼まれたときだけ変える）。Task の中では トークンをプロセスの引数に出さないよう、`q() { printf 'header = "Authorization: Bearer %s"\n' "$(cat "$BACKLOG_TOKEN_FILE")" | curl -s -K - "$@"; }` を定義し、`q "$BACKLOG_URL/queue"`（GET）して、`items`（`{workspaceId, number}` の並び）の先頭に対象を足し（同じ `workspaceId` と `number` の組は外して 1 つに。番号だけで外さない: 別の workspace の同じ番号を外してしまう）、`{"items": [...]}` だけを `q -X PUT -H 'content-type: application/json' -d … "$BACKLOG_URL/queue"` で送る（書かなかった有効・無効・同時の数は残る）。`workspaceId` は `q "${BACKLOG_URL%/api/backlog}/api/workspaces"` の、`path` が対象のリポジトリで登録した checkout（Task の worktree ではない）と一致するものの `id`（名前では選ばない。同じ名前が複数ありうる。一意に決まらなければ利用者に聞く）。GET の直後に続けて送る（PUT はキュー全体を置き換えるので、間に画面で変えられるとその変更を消す）。送ったあと応答の `items` の先頭が対象かを読んで確かめる。有効・無効と同時に動かす数は利用者の設定なので頼まれなければ変えない

## 前提（要望を PBI にする前に照らすもの）

`request-to-backlog` の「前提と照らす」と `pbi-to-tasks` の設計チェックが、PBI のユーザーストーリーをこの各行と照らす。矛盾すれば PBI にしない（PBI が既にあれば Task にせず Ready にしない）で `## 判断待ち` で聞く。

- インスタンスは 1 つ。開発と本番を兼ね、別の開発用・検証用のインスタンスは無い（利用者は 1 人。上の「互換層の前提」）。記録の正本と GitHub への書き込み口を持つ。乗るマシンはどこでもよく、今は EC2（言葉: インスタンス = Switchboard 1 つ（デーモン・DB・画面）、マシン = それが乗る計算機（1 つ以上）、実行環境 = Task が動く道具・版・パスの一式（1 つに揃える）、作業場 = 実行環境の上でランナーと worktree が動く場所（インスタンスの一部。1 つ以上））
- 別のマシンの作業場は外向きの通信だけで、記録・GitHub への書き込み・自動の判断を自分では持たない
- Task がここで全部できる。Task が昇格・再起動・マージを叩く（昇格は、自分以外の Task が動いても待ってもいなければ聞かずに叩き、動いていれば待つ。下の「Switchboard の Task と動いているコード」）。Task から操作を取り上げる要望は運用を止める
- loopback で待ち受けるデーモンは、localhost に届く人を持ち主として信頼する。同じ OS ユーザーの Task は DB もシェルも触れるので、localhost の 1 つの口に認証を足しても Task は回避できる（#31、`docs/design/workspace-mcp.md` の「Local API token」、#1755 の結果）
- パスキーのログインはインターネット越しの構成（CloudFront 経由）だけ。loopback では求めない（`docs/design/cloud-hosting.md` の「3. Architecture: start EC2 only when it is used」のログインの流れ、#748）
- 頼まれていない OS や環境（Mac・launchd など）の対応・手順・検証を PBI・Task・文書に足さない（実行環境は 1 つで、OS ごとの対応や分岐を足さない。別のマシンでは同じ実行環境をコンテナで動かす）
- 画面の見た目・操作を変える PBI は `**置き場所**: 床|天井|壁 — 理由` を書く。毎回は触らない値を床（Home など最初の画面）に並べる案は、天井（Settings・畳んだ節）へ置くか、床に置く理由を書く。安全に関わる確認は畳まず、機能は消さない（原則は `docs/design/ui-layers.md`）
- 今は動いていない仕組み（Actions・無効にした定期実行など）を理由に、安全の検討を省かない。動かしたときに起きることで判断する。権限は、自動化に使われたときと乗っ取られたときで考える（2026-11-07 の利用者の指摘。共通キットの `pbi-to-tasks` の設計チェックにも同じ趣旨の行がある）
- 費用の上限で Task を止める案（Task に予算を自動で付ける、既定の予算を入れる・下げる）は PBI にしない。予算で止まった Task は成果がゼロになり、費用は利用者がサブスクの残りで調整する。Task の費用（モデルの利用料）を下げる案は、同じ成果が出ることを数字で示せるもの（安いモデルで判定と利用者の手が変わらない、など）だけ。利用者が自分で付ける予算と、今ある予算の機能の不具合の修正は対象外（2026-11-25・2026-11-27 の利用者の指摘）
- Switchboard 自身にしか使えない開発の機能を作らない。指示・工程・束などの機能は、登録したどのリポジトリでも同じに使える形で作る。限定が要るなら理由を書いて利用者に聞く（2026-11-21 の利用者の指摘）
- Switchboard は Claude Code / Codex を単体で使うより縛らない。エージェントの判断を決まりで置き換えない（README の「Agent DECIDES」）。エージェントへの決まり（スキル・CLAUDE.md の文）や強制（拒否・決まった文・印・必須の記録や手順・自己報告）を足す案は、無いと壊れるもの（秘密の漏れ・データの消失・承認の素通り・取り消せない外向きの操作・レビューを通らないマージ・利用者が決めたことと守る条件）か、実際に 2 回以上起きた失敗（Task を名指し）を書き、同じ変更で外せる決まりを 1 つ名指しする。どちらも書けない再発防止・念のため・揃える・まだ誰も踏んでいない端のケースへの備えは PBI にせず、消す・縮める・何もしない案を先に出す。使われない仕組みは無価値で、複雑さだけが残る（2026-12-01 の利用者の指摘）
- 操作・開始・再開を許す入力は、アプリが自分で作った記録（画面・会話での利用者の回答、アプリが回した仕事の結果）だけ。Issue・PR のコメントは最新を取り込んで参考にするが、それを根拠に行動を決めない（2026-12-05 の利用者の指摘）
- 特定の外部製品の名前・既定値・専用の分岐を、製品のコード・同梱の設定・画面・テストの期待値に置かない。接続が報告する契約と能力で扱い、隠すだけの条件を足して済ませない（公開に出るツリーの語の数は `ops-kit word-check` が、`ops.config.json` の `wordCheck` の基準値で数える）（2026-11-27 の利用者の指摘）

## テスト

```bash
bun scripts/typecheck.ts        # 型検査。このマシンで回り（外のビルドは使わない）、枠は待たない（空きメモリが型検査だけの床（既定 512 MB）を下回る間だけ待つ）。--local は同じ動き
bun scripts/test-changed.ts     # <関係するテスト>。Task の中はこれ（枠はスクリプトが取る。SWITCHBOARD_SUPERVISED はスクリプトが抜く）
env -u SWITCHBOARD_SUPERVISED bun test <file> -t "<name>"     # 変数を継承すると selfdev の dry-run テストが落ちる
```

レビューの clone に依存を入れるコマンド（スキルの `<依存の準備>`。clone の中で流す。lockfile のとおりに入れ、依存の install scripts は走らせない）: `bun install --frozen-lockfile --ignore-scripts`

型検査（`bun scripts/typecheck.ts`）はこのマシンで回り、外のビルドを使わず、重い処理の枠を取らない（`ops-kit heavy` で包まない。空きメモリが型検査だけの床を下回る間だけ待つ。床は既定 512 MB で、heavy.json の `minFreeMb` ではなく、マシンごとに `~/.config/ops-kit/heavy.json` の `floors.typecheck` で変える。枠の仕組みはキットの README の「Heavy-process slots」）。`test-changed`（一式に広がることがある）は枠を自分で取る（`ops-kit heavy` で包まない）。`sb-offload` があるマシンでは選んだテストを（録画を読むものも）全部外のビルドで回し、枠を持たない。`~/.config/switchboard/offload.json` が `{ "use": false }` のマシンは、`sb-offload` があってもホストで枠を取って回る（`docs/design/local-ci.md` の「Where it runs」）。1 ファイルの `bun test` は包まない。ローカル CI（`bun scripts/local-ci.ts`）は自分で枠を取るので `ops-kit heavy` で包まない。一式（`ops-kit heavy -- env -u SWITCHBOARD_SUPERVISED bun test`）は Task の中で手では回さない（`bun scripts/test-changed.ts` が判定できない変更は、スクリプトが自分で一式に広げる）。PR の CI は差分の決まった head で 1 回回り（Actions は全テスト、`bun scripts/local-ci.ts` は影響範囲に絞る）、全テストの安全網はタグの CI。足したテストは実装を 1 か所壊して赤を見る。壊し方は PR 本文に（`task-to-pr` の「足す前に」）。

変更ごとのテストの型（軽い順。上の行で足りるなら下の行へ行かない。足す前の検討は `task-to-pr` の「足す前に」）:

| 変更 | テスト |
|---|---|
| core の関数 | `packages/core/src/<name>.test.ts`。起動なしの関数の単体。これで足りるなら次へ行かない |
| web の描画ロジック | `apps/web/src/*.test.ts`（DOM の型は `transcript.test.ts`。`bun:test` ファイルは web の typecheck から除外）。描画だけならここで止める |
| アダプタ | Git の外の録画 fixture の再生（`runner-adapter-recording` スキル）。自分のランナーで録画して Git の外に保存し、`bun scripts/fixtures.ts list` で配置を確認する。変換はここで止める |
| API | `startServer` を偽アダプタで起動して `fetch`（`packages/core/src/*.api.test.ts` の型。偽アダプタと起動の共通の準備は `packages/core/src/api-test-harness.ts`）。起動を要るのは HTTP の経路そのものを見るときだけ。関数で書けるものは関数で |
| 単体で書けない UI / 経路 | 上のどれでも確かめられないときだけ。偽ランナーのデーモン（`startServer` を `mktemp -d "${TMPDIR:-/tmp}/switchboard.e2e.XXXXXX"` の `boot.ts` から、`SWITCHBOARD_HOME` は DB のコピー（このとき `SWITCHBOARD_CANDIDATE=1` を必ず渡す。無いとコピーの中の Task が使用上限の自動再開で本物のセッション id のまま動き、GitHub への未送信の書き込みも送る）、ポートは `lsof` で空きを見て 47911 以上。`ops-kit heavy -- bun "$W/boot.ts"` で起動（キットの README の「Heavy-process slots」））+ `bun run --cwd apps/web build` + headless Chrome（`--remote-debugging-port`、CDP）。boot.ts は自分で書かず `.claude/skills/verify-live-ui/SKILL.md` の boot.ts を写して使う。偽ランナーは `packages/core/src/devproxy.test.ts` の型 |
| 境界（プロキシ・認証・CORS） | 実構成の E2E（`devproxy.test.ts` の型）。境界そのものを見るときだけ |

動いている Switchboard での確認（live check）は `verify-live-ui` スキル（デーモンと Web UI `localhost:5173`）。

画面に関わる変更（`apps/web` の描画・CSS）の PR は、`ops-kit heavy -- bun scripts/screens-audit.ts --screens <触った画面>`（`bun run --cwd apps/web build` の後。実データの写しの候補のデーモンで、スマホ縦 390×844 と PC 1280×900 を中のスクロールごとに撮る）で撮った画面を自分の目で見てから出し、本文に貼る（置き場は下の「画像」の `feedback-assets`）。スマホ縦は必ず見る。題が読めない・横にはみ出す・1 字幅で縦に並ぶ・ボタンが崩れる・ヘッダーなどの帯が要る段数より多い（1 つの項目だけで 1 段を取る、詰めれば収まるのに段が増える。スクリプトの「帯の余分な段」。2026-11-07 の利用者の指摘）なら直してから出す。PBI に `**画面イメージ**` があれば、撮った画面と並べて見比べ、違いを本文に書く。動き・文言の E2E だけで画面を確かめたことにしない（2026-11-06 の利用者の指摘。#4020）

`task-to-pr` の「足す前に」が言う開発の流れの道具は `scripts/`・`ops-kit/`・`aws/`・`rescue/`。

## 作業の場所

- main の作業ツリーでは作業しない（利用者の `bun run dev` か release のデーモンがそこを見ている。`packages/core` を触るとセッションごと再起動する）。`git worktree add --detach ../switchboard-<topic> origin/main` → `bun install`。PBI を丸ごとなら `../switchboard-pbi<PBI>`
- 枝: `sb/<Task番号>-<topic>`。Task を積むときは `gh stack`（`stacked-pr-delivery`）
- 作業ファイル: `W=$(mktemp -d "${TMPDIR:-/tmp}/switchboard.<用途>.XXXXXX")`。`/tmp` 直下に固定の名前で置かない（別のリポジトリのセッションとぶつかる）。`ops-kit/bin/deny-shared-tmp`（Claude Code の PreToolUse。Task にはデーモンが `--settings` で渡し（#773）、このリポジトリでは `.claude/settings.json` でも登録。Codex の Task は hook ではなく、`/tmp` を閉じたサンドボックスで止める（#787。上の形はどちらのランナーでもそのまま通る: Codex の Task ではアプリが渡す `$TMPDIR` の下に、`TMPDIR` が無ければ `/tmp` に作る。`/tmp/…` の直書きは Codex の Task で失敗する）。`docs/design/shared-tmp-guard.md`）が反するコマンドを止める。`/tmp` は RAM で、マシンの停止・作り直しと満杯の片付け（#1720）で消える。再開してから読むもの（Issue・PR 本文の下書き、レビューの材料）はすぐ投稿するか、消える前提で作り直せる形にする（#1988）

## コードのコメントと Issue 番号

- 公開に出すコードのコメント・テストの名前・人やエージェントに見せる文に Issue 番号 `#N` を書かない（公開側は番号を開けない）。根拠は文で書き、長ければ `docs/design/<file>.md` の節の名前で指す。値としての番号（テストのデータ、入力欄の例）は書いてよい。検査は `bun ops-kit/src/cli.ts issue-refs <path…>`
- 番号を外した行の経緯の辿り方は開発元の運用（`private/CLAUDE.md` の「コードのコメントと Issue 番号」）

## Switchboard の Task と動いているコード

- 環境変数 `SWITCHBOARD_TASK_ID` があれば自分は Switchboard の Task（スキルの「エージェント管理アプリの Task」。アプリがどのランナーの Task にも渡す、その Task の id。見分けるのはこの変数だけ: `SWITCHBOARD_SUPERVISED` はデーモンが sb-rescue の下で動いている印で、`BACKLOG_URL` は `ops-kit backlog` がアプリにつなぐ先。どちらも Task かどうかの見分けには使わない）
- 成果物の登録は返答の中の `switchboard-artifact` のフェンス（`docs/design/artifacts.md`）。画面イメージの問いに書く Task の id も `SWITCHBOARD_TASK_ID`（`issue-workflow` の「画面イメージ」）
- マージ後の main の作業ツリーの更新は共通の `ops-kit pull-main`（`pbi-complete` の 6-6、`docs/design/main-pull.md`）。ただしデーモンが main の作業ツリーから `bun run dev` で動いている（`ps -eo args | grep -q '[s]cripts/dev.ts'`）なら、pull は `--watch` でデーモンを再起動するので、走らせる前に利用者の OK を取る（Task の会話で聞く。`issue-workflow` の「判断待ちの出し方」の運用の確認。Issue に書かない）。release（sb-rescue の `~/.switchboard/releases/<sha>`）で動いているなら pull では再起動しない
- 動いている Switchboard への反映（昇格）: マージの後、自分以外の Task が動いても待ってもいなければ、聞かずに昇格する（2026-10-08 の利用者の指示）。昇格は `bun scripts/promote.ts <マージした main の sha>` で頼む（呼んだ Task を除いて、ほかに動いている・待っている Task があれば頼まずに exit 1 で、そのときは待つ。exit 2（判定できない・頼めない。release から動いていない 409、デーモンに届かない）のときは昇格せず、理由を報告に書いて続ける。待つのはデーモンの `promoteWhenIdle`。`POST /api/daemon/promote` を直接（`curl` などで）叩かない）。exit 0 で頼んだ後に昇格を待つなら、`depends` で conditions に `{"key":"promoted#<マージした main の sha>","value":"open","met":false}` を書いて止まる（動いている版がその sha を含むとアプリが続きを送る）。動いている・待っている Task があれば昇格しない（昇格はデーモンを再起動し、動いている Task を切る）。待つのは自分で続けなくてよい — アプリの「バックログを進める」が発火のたびに最新のリリースタグを昇格し、Task が動いていれば Task が空いたときに昇格する（`packages/core/src/promotion.ts` の `PromotionStep`、`packages/core/src/server/promotion.ts` の `promoteWhenIdle`）。始めた PBI の Task が全部止まったら、次の PBI を始める前に、main が動いている版より進んでいれば先に昇格する（2026-10-17）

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

## 利用上限

```bash
sqlite3 -header ~/.switchboard/switchboard.db "select runner, account, window, case when resets_at < strftime('%s','now') then 0 else utilization end as utilization, resets_at, ts from quota_by_account"     # runner | account（ランナーのアカウントの識別子のハッシュ。空 = 読めない） | window | utilization | resets_at(epoch s) | ts(ms, 記録した時刻)
date -d @<resets_at>
```

`resets_at` が過ぎた行は枠が戻っているので、`utilization` は 0 で返る（記録は枠が戻ったあと更新されないことがある）。

工程ボタンの API（`/api/backlog/<n>/start`）が積んだ Task（応答の `resumeReason` が `"start"`）を返したら、その Task は別の Task を始めず、`resumeAt` の時刻を報告して止まる（上限の直前で代わりが無いとき、起動せずにリセット時刻まで積まれる）。

主レビュアーのランナーの `five_hour` が 0.9 以上、またはそのランナーが使用上限で止まったら、レビューはもう一方のランナーの `ops-kit job request review … --runner <もう一方> --as fallback` の仕事で代替する（`cross-runner-review` の 0。レビューの設定が同じランナーのときは代替せず待つ。サブエージェントのレビューはアプリに記録が残らず、判定に数えられない）。攻める側のレビュー（`cross-runner-review` の 2b）は、レビューの設定によらず、上限ならもう一方のランナーの `--as attack` の仕事で代替する（Codex に依存しない。2026-11-24 の利用者の指摘）。監督者（`cross-runner-review` の 6。ランナーは再チェックの設定が決める）は代替せず、戻る時刻まで待つ。

## マージ判定とローカル CI

- マージ判定: `bun scripts/merge-gate.ts <PR> [--allow-large] [--merge|--merge-stack]`（exit 0 = merge / 1 = stop / 2 = 判定不能。`--merge`（単発）/ `--merge-stack`（スタックの一番上の PR を名指しし、下の開いた PR もそれぞれの今の head で判定して、全部が merge のときだけ下とまとめてマージする）は判定が merge のときだけマージまで進む。Task の許可に入る既定のマージはこれ。利用者が Task の会話で判定の外のマージを認めたときは 単発の PR は `gh pr merge <n> --rebase --delete-branch --match-head-commit <head>`、スタックの PR は最下段から 1 本ずつ `gh api -X PUT repos/<owner>/<name>/pulls/<n>/merge-async -f sha=<head> -f merge_method=rebase`（`--delete-branch` なし。上の PR は自動 rebase の後の head で許可を聞き直す。前段は判定の外の `gh stack merge` を通さない。`pbi-complete` の 5）。規則は `scripts/merge-gate.ts`、手順と印は `docs/merge-gate.md`）。スキルの `<マージ判定>`。理由のうち `[再チェック <kind>]`（モデルが読む種類だけ）は、`docs/merge-gate.md` の「Recheck」の監督者（`ops-kit job request review <PR> --as arbiter`、`cross-runner-review` の 6）をアプリの仕事として頼み、その仕事の記録（head と結果）で外れる。`[聞く]`（ゲート・ホスト・GitHub の権限に触る変更など。大きさと指示のファイルでは聞かない）は、判定が出す問い（Task の題・実装した内容・変わる点・許可文）をそのまま会話に貼り、利用者が認めたとき（Task の中では会話で `PR #<n> をマージしてよい` と答える。回すのは `--allow-large`。Task の外で利用者が自分の端末で回す `--allow-large` はそれ自体が同意）だけ
- 往復の表: `bun scripts/review-rounds.ts --days 30`（決まりごとの拾った問題と掛かった往復。`--repo <owner/name>` で別のリポジトリ、`--json <file>` で保存）。レビュー・再チェック・マージ判定の決まりを変える PBI は、背景にこの表の該当の行を写す（`request-to-backlog` の「3. PBI を書く」）
- ローカル CI: Actions が始まらない（ジョブのステップ 0 件）か run が無い（全部の run が skip された、も同じ）ときは `bun scripts/local-ci.ts <PR>` で Actions と同じ手順（`scripts/ci.ts`）を、最新の head を最新の base にマージして回す。結果はアプリの仕事の記録（`ops-kit job request local-ci <PR>` の `result.ci`。端末から回した run は記録を残さず数えない）に残り、スタックでは全部の PR の指摘の処理が済んでから一番上で 1 回回し、merge-gate は一番上の最新の結果が pass で、その PR の今のコミットがその pass の head に同じ差分で入っていれば（`git cherry`）CI の成功と数える（いつ回し、どう数えるかは `docs/merge-gate.md` の「When to run local CI and how it counts」。自動 rebase と base の前進では回し直さない）。base の枝の保護が必須チェックを求めると BLOCKED で止まる（ローカルの結果では満たせない。確かめ方は `docs/merge-gate.md` の「Branch protection and local results」）。スキルの `<ローカル CI>`。`bun test` は影響範囲だけを回す（`--all` で全部、全テストの安全網はタグの CI）。同じ head の最新の結果が merge-gate の数える pass なら回さず exit 0（`--force` か `--all` で回す）。EC2 の構成では重い手順（型検査・`bun test`）を外で回す（`docs/design/local-ci-offload.md`）。詳細は `docs/merge-gate.md`
- Task の中のローカル CI とレビューは、自分のシェルで回して待たず `ops-kit job request local-ci <PR>` / `ops-kit job request review <PR> --runner … --cwd <別の clone> --prompt … --out …`（`--cwd` は Task の作業フォルダ・登録した checkout・終わっていない Task の作業フォルダだと断られる）でアプリに頼み、`job#<id>` を止まりの理由（reason `depends`）に書いてターンを終える（背景の `sleep` の待ちのループで待たない。仕組みは `docs/design/daemon-jobs.md`）。Task の外は従来どおり直接回す
- GitHub が一時的に使えないとき（障害・タイムアウト・戻る時刻のある上限。認証・権限の失敗（401・403・404）では切り替えず、止めて報告する）: 切り替えは `bun scripts/forge-fallback.ts --task <Task> --pbi <PBI> --head <枝> [--pr <PR>] -- <gh の引数…>`（スキルの `<GitHub 不在の切り替え>`。exit 3 = ローカルの変更 `L<n>` に切り替えた。以降は `merge-gate.ts --change` → `local-ci.ts --change` → `local-merge.ts`。判定の規則は PR と同じで、PR の代わりをする変更（`--pr`）はローカルではマージしない）。復帰は `bun scripts/forge-resync.ts [--pbi <PBI>]`（exit 5 の同期の PR は `--merge-sync <PR>` で入れる）→ `bun scripts/forge-resync.ts --report`（スキルの `<GitHub への復帰>`）。force push と rebase はしない。設計は `docs/design/forge-integration.md` の「While GitHub cannot be used, and coming back」
- 既知の失敗の登録: root の `known-failures.json`（`{test, issue, until}`。ローカル CI が base から読んで差し引く）。仕組みは `docs/design/local-ci.md` の「Known failures」。`task-to-pr` の「ローカル CI が登録に無い失敗で落ち、base でも落ちると確かめたら」はここへ足す
- 性能の上限: `scripts/perf-budget.json`。上げるときの規則は `docs/design/perf.md` の「Ratchet」の **Raising**（上げた PR の書き方は `task-to-pr` のチェックリスト）

## 追加のレビュアー

`cross-runner-review` の `<extra>` は自分の環境で設定する（名前は root の `ops.config.json` の `extraReviewer`、呼び方はこの節か `private/CLAUDE.md`）。`extraReviewer` が無ければ（未設定なら）追加レビュアーなしと報告する。そのとき Task が読むスキルにその手順は入らない。

@private/CLAUDE.md

fork した人は所有者の値を `private/CLAUDE.md` に書くか、`private/CLAUDE.md` を省略する。
