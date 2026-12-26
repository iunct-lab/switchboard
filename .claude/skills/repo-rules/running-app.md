# 動いているコードと成果物

## Switchboard の Task と動いているコード

- 成果物の登録は返答の中の `switchboard-artifact` のフェンス（`docs/design/artifacts.md`）。画面イメージの問いに書く Task の id も `SWITCHBOARD_TASK_ID`（`issue-workflow` の「画面イメージ」）
- マージ後の main の作業ツリーの更新は共通の `ops-kit pull-main`（`pbi-complete` の 6-6、`docs/design/main-pull.md`）。走らせる前に、デーモンが main の作業ツリーから `bun run dev` で動いているかを `ps -eo args | grep -q '[s]cripts/dev.ts'` で確かめる。当たれば `CLAUDE.md` の「守る決まり」の pull の行に従う（再起動させるのは dev の `--watch`。聞き方は `issue-workflow` の「判断待ちの出し方」の運用の確認）。release（sb-rescue の `~/.switchboard/releases/<sha>`）で動いているなら pull では再起動しない
- 動いている Switchboard への反映（昇格）: 聞かずに昇格する条件と頼むコマンドは `CLAUDE.md` の「守る決まり」の昇格の行。コマンドは、頼んだら exit 0、呼んだ Task のほかに動いている・待っている Task があれば頼まずに exit 1、判定できない・頼めない（release から動いていない 409、デーモンに届かない）なら exit 2（昇格せず、理由を報告に書いて続ける）。昇格はデーモンを再起動して動いている Task を切るので、空くまで待つのはデーモンの `promoteWhenIdle`。exit 0 で頼んだ後に昇格を待つなら、`depends` で conditions に `{"key":"promoted#<マージした main の sha>","value":"open","met":false}` を書いて止まる（動いている版がその sha を含むとアプリが続きを送る）。exit 1 のときは自分で待ち続けなくてよい — アプリの「バックログを進める」が発火のたびに最新のリリースタグを昇格し、Task が動いていれば Task が空いたときに昇格する（`packages/core/src/promotion.ts` の `PromotionStep`、`packages/core/src/server/promotion.ts` の `promoteWhenIdle`）。始めた PBI の Task が全部止まったら、次の PBI を始める前に、main が動いている版より進んでいれば先に昇格する（2026-10-17）
