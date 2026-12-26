# マージと CI・利用上限・追加のレビュアー

## マージ判定とローカル CI

- マージ判定: `bun scripts/merge-gate.ts <PR> [--allow-large] [--merge|--merge-stack]`（スキルの `<マージ判定>`。規則は `scripts/merge-gate.ts`）。exit コード・理由の外し方（`[再チェック <kind>]` は監督者の仕事、`[聞く]` は利用者の許可。大きさと指示のファイルでは聞かない）・印は `docs/merge-gate.md`、`--merge` / `--merge-stack` の回し方と判定の外のマージは `pbi-complete` の 5
- 往復の表: `bun scripts/review-rounds.ts --days 30`（決まりごとの拾った問題と掛かった往復。`--repo <owner/name>` で別のリポジトリ、`--json <file>` で保存。使うときは `request-to-backlog` の「3. PBI を書く」）
- ローカル CI: Actions を使わないリポジトリ（`<PREFIX>_ACTIONS` が `on` でない）の CI はこれで、`bun scripts/local-ci.ts <PR>`（スキルの `<ローカル CI>`）。Actions が始まらないか run が無いときの扱い・いつ回すか・どう数えるかは `docs/merge-gate.md` の「When to run local CI and how it counts」、base の枝の保護で BLOCKED になるときは同じ文書の「Branch protection and local results」、回る手順・pass の再利用・テストの絞り込みは `docs/design/local-ci.md`（EC2 の構成で外で回す分は `docs/design/local-ci-offload.md`）
- Task の中のローカル CI とレビューは、`ops-kit job request local-ci <PR>`（`task-to-pr` の「5. commit と PR」）/ `ops-kit job request review <PR> …`（`cross-runner-review` の 2）でアプリに頼み、`job#<id>` を止まりの理由（reason `depends`）に書いてターンを終える（背景の `sleep` の待ちのループで待たない。`--cwd` の制限と仕組みは `docs/design/daemon-jobs.md`）。Task の外は直接回す
- GitHub が一時的に使えないとき（当たるものと当たらないものは `docs/design/forge-integration.md` の「While GitHub cannot be used, and coming back」）: 切り替えは `bun scripts/forge-fallback.ts --task <Task> --pbi <PBI> --head <枝> [--pr <PR>] -- <gh の引数…>`（スキルの `<GitHub 不在の切り替え>`。切り替えた後の進め方は `task-to-pr` と `pbi-complete` の「ローカルの変更では」）。復帰は `bun scripts/forge-resync.ts [--pbi <PBI>]`（exit 5 の同期の PR は `--merge-sync <PR>` で入れる）→ `bun scripts/forge-resync.ts --report`（スキルの `<GitHub への復帰>`）
- 既知の失敗の登録: root の `known-failures.json`（形と扱いは `docs/design/local-ci.md` の「Known failures」）。`task-to-pr` の「ローカル CI が登録に無い失敗で落ち、base でも落ちると確かめたら」はここへ足す
- 性能の上限: `scripts/perf-budget.json`。上げるときの規則は `docs/design/perf.md` の「Ratchet」の **Raising**（上げた PR の書き方は `task-to-pr` の「5. commit と PR」）

## 利用上限

```bash
sqlite3 -header ~/.switchboard/switchboard.db "select runner, account, window, case when resets_at < strftime('%s','now') then 0 else utilization end as utilization, resets_at, ts from quota_by_account"     # runner | account（ランナーのアカウントの識別子のハッシュ。空 = 読めない） | window | utilization | resets_at(epoch s) | ts(ms, 記録した時刻)
date -d @<resets_at>
```

`resets_at` が過ぎた行は枠が戻っているので、`utilization` は 0 で返る（記録は枠が戻ったあと更新されないことがある）。

工程ボタンの API（`/api/backlog/<n>/start`）が積んだ Task（応答の `resumeReason` が `"start"`）を返したら、その Task は別の Task を始めず、`resumeAt` の時刻を報告して止まる（上限の直前で代わりが無いとき、起動せずにリセット時刻まで積まれる）。

主レビュアーのランナーの `five_hour` が 0.9 以上、またはそのランナーが使用上限で止まったら、主レビューをもう一方のランナーで代替する（頼み方と監督者の扱いは `cross-runner-review` の 0）。ただしレビューの設定が同じランナーのときは、主レビューは代替せず待つ。攻める側のレビューは設定によらず、待たずに代替する（同じスキルの 2b）。

## 追加のレビュアー

`cross-runner-review` の `<extra>` の呼び方は、使うならこの節か `private/CLAUDE.md` に書く。`ops.config.json` に `extraReviewer` が無ければ（未設定なら）追加レビュアーなしと報告する。そのとき Task が読むスキルにその手順は入らない。
