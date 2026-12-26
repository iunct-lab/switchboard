# テスト

## テスト

型検査・関係するテスト（`<関係するテスト>`）・1 ファイルのテストのコマンドは `CLAUDE.md` の「確かめる」。

レビューの clone に依存を入れるコマンド（スキルの `<依存の準備>`。clone の中で流す。lockfile のとおりに入れ、依存の install scripts は走らせない）: `bun install --frozen-lockfile --ignore-scripts`

型検査・`test-changed`（一式に広がることがある）・1 ファイルの `bun test`・ローカル CI（`bun scripts/local-ci.ts`）は `ops-kit heavy` で包まない（`test-changed` とローカル CI は枠を自分で取る）。型検査が待つ空きメモリの床は、heavy.json の `minFreeMb` ではなく、マシンごとに `~/.config/ops-kit/heavy.json` の `floors.typecheck` で変える（枠の仕組みはキットの README の「Heavy-process slots」）。`sb-offload` があるマシンでは、`test-changed` は選んだテストを（録画を読むものも）全部外のビルドで回し、枠を持たない（`~/.config/switchboard/offload.json` で止める: `docs/design/local-ci.md` の「Where it runs」）。`test-changed` が判定できない変更は、スクリプトが自分で一式に広げる。PR の CI をいつ回し何を回すかは `merge-and-ci.md` の「マージ判定とローカル CI」。

変更ごとのテストの型（軽い順。上の行で足りるなら下の行へ行かない。足す前の検討は `task-to-pr` の「足す前に」）:

| 変更 | テスト |
|---|---|
| core の関数 | `packages/core/src/<name>.test.ts`。起動なしの関数の単体。これで足りるなら次へ行かない |
| web の描画ロジック | `apps/web/src/*.test.ts`（DOM の型は `transcript.test.ts`。`bun:test` ファイルは web の typecheck から除外）。描画だけならここで止める |
| アダプタ | Git の外の録画 fixture の再生（録り方と確かめ方は `runner-adapter-recording` スキル）。変換はここで止める |
| API | `startServer` を偽アダプタで起動して `fetch`（`packages/core/src/*.api.test.ts` の型。偽アダプタと起動の共通の準備は `packages/core/src/api-test-harness.ts`）。起動を要るのは HTTP の経路そのものを見るときだけ。関数で書けるものは関数で |
| 単体で書けない UI / 経路 | 上のどれでも確かめられないときだけ。偽ランナーのデーモン + headless Chrome（CDP）で、起動は `verify-live-ui` の「隔離した偽ランナーのデーモン」のとおり（boot.ts は自分で書かず写して使う）。`SWITCHBOARD_CANDIDATE=1` は外さない（無いとコピーの中の Task が使用上限の自動再開で本物のセッション id のまま動き、GitHub への未送信の書き込みも送る）。偽ランナーは `packages/core/src/devproxy.test.ts` の型 |
| 境界（プロキシ・認証・CORS） | 実構成の E2E（`devproxy.test.ts` の型）。境界そのものを見るときだけ |

動いている Switchboard での確認（live check）は `verify-live-ui` スキル（デーモンと Web UI `localhost:5173`）。

画面に関わる変更（`apps/web` の描画・CSS）の PR は、撮った画面を自分の目で見てから出し、本文に貼る（撮り方・幅・画面イメージとの並べ方は `verify-live-ui` の「画面を撮って見る」、置き場は `backlog.md` の「画像」）。題が読めない・横にはみ出す・1 字幅で縦に並ぶ・ボタンが崩れる・ヘッダーなどの帯が要る段数より多い（1 つの項目だけで 1 段を取る、詰めれば収まるのに段が増える。スクリプトの「帯の余分な段」）なら直してから出す。PBI に `**画面イメージ**` があれば、違いを本文に書く。動き・文言の E2E だけで画面を確かめたことにしない（#4020）

`task-to-pr` の「足す前に」が言う開発の流れの道具は `scripts/`・`ops-kit/`・`aws/`・`rescue/`。
