<!-- タイトルは Conventional Commits 風に: feat:/fix:/test:/docs:/chore: など -->

## 概要 / Summary

<!-- 1 PR = 1 Task。`Closes #<Task番号>` を書く（Task の手順が残るなら `Refs #<Task番号>`。PBI/Epic を直接 Closes しない）。Task の Issue に結果コメントを残す（.claude/skills/issue-workflow） -->

<!-- 何を、なぜ変えたか。関連Issueがあれば `Closes #123`（手順が残るなら `Refs #123`） -->

## 影響コンポーネント / Affected components

- [ ] packages/protocol（AgentEvent / RPC — 変更は互換性に注意）
- [ ] packages/core
- [ ] packages/adapters/claude · codex · adk · agui
- [ ] apps/web
- [ ] 文書 / infra (.github, scripts)

## テスト観点 / Testing

- [ ] 関係するテスト（CLAUDE.md のコマンド）が green（アダプタ変更は録画 fixture を更新・追加した）
- [ ] `bun run typecheck` が green
- [ ] 実ランナーで手動確認した（該当時。使ったランナーとモデルを書く）

## チェックリスト / Checklist

- [ ] 承認を迂回する既定値を足していない（System ENABLES, Agent DECIDES, User APPROVES）
- [ ] ベンダ CLI のコード・プロトコル定義・バイナリを取り込んでいない（ライセンス境界）
- [ ] どのランナーが無くても core が起動する

<!-- 文書更新の確認欄は Task が doc のファイルと書く中身を名指ししたときだけ加える。運用だけの Task には加えない。アプリが持つ可変の値は写さない。 -->
