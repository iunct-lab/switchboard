#!/usr/bin/env bash
# request_issue.sh "<title>" <body-file> — 要望 Issue（type:request）を作り Status Backlog — ops-kit（bun ops-kit/src/cli.ts --help）の入口。設定は root の ops.config.json。アプリの Task の中（BACKLOG_URL）では gh で作らずアプリに保存する（ops-kit backlog create と同じ。Project はアプリがその workspace に入れるので URL は要らない）。Task の外のほかのリポジトリ（GH_REPO を含む）では SWITCHBOARD_PROJECT_URL を付ける
R="$(cd "$(dirname "$0")/../.." && pwd)"
[[ -n "${BACKLOG_URL:-}" || -n "${SWITCHBOARD_PROJECT_URL:-}" || "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" == "$(git -C "$R" rev-parse --path-format=absolute --git-common-dir)" ]] || { echo "ここは Switchboard のリポジトリではないので、SWITCHBOARD_PROJECT_URL=<この Project の URL> を付けて実行してください" >&2; exit 1; }
exec bun "${OPS_KIT:-$R/ops-kit}/src/cli.ts" request --config "$R/ops.config.json" "$@"
