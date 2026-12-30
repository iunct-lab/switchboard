export * from "./events.ts";
export * from "./model/answer.ts";
export * from "./model/artifact.ts";
export * from "./model/ask.ts";
export * from "./model/backlog-edit.ts";
export * from "./model/backlog-records.ts";
export * from "./model/backlog.ts";
export * from "./model/balance.ts";
export * from "./model/bundle.ts";
export * from "./model/checks.ts";
export * from "./model/cli-update.ts";
export * from "./model/conductor.ts";
export * from "./model/evals.ts";
export * from "./model/experiments.ts";
export * from "./model/feedback.ts";
export * from "./model/drive.ts";
export * from "./model/flow.ts";
export * from "./model/history.ts";
export * from "./model/intervention.ts";
export * from "./model/kernel-report.ts";
export * from "./model/job.ts";
export * from "./model/knowledge.ts";
export * from "./model/ledger.ts";
export * from "./model/conductor-watch.ts";
export * from "./model/nudge.ts";
export * from "./model/ops.ts";
export * from "./model/overview.ts";
export * from "./model/perf.ts";
export * from "./model/policy.ts";
export * from "./model/preset.ts";
export * from "./model/pricing.ts";
export * from "./model/routing.ts";
export * from "./model/runner.ts";
export * from "./model/schedule.ts";
export * from "./model/settings.ts";
export * from "./model/shared.ts";
export * from "./model/skill.ts";
export * from "./model/sources.ts";
export * from "./model/stop.ts";
export * from "./model/task.ts";
export * from "./model/usage-log.ts";
export * from "./model/waits.ts";
export * from "./model/workspace.ts";
export * from "./rpc.ts";
export * from "./adapter.ts";
export * from "./person-wait.ts";

export const PROTOCOL_VERSION = "0.1.0";

/** The start of the daemon's status line for a reply put in the run-slot queue (the screen shows that line in the conversation). */
export const REPLY_QUEUED = "実行枠待ちに返信を入れました";

/**
 * The starts of the daemon's status lines about a permission in a reply (the screen shows those lines in the conversation).
 * `CONSENT_SAID`: what a read of the person's own words writes, by its outcome; a tool that groups the past replies names
 * these and does not write the sentences itself.
 */
export const CONSENT_SAID = { recorded: "返信を許可として記録しました", unrecorded: "返信から許可を読みましたが、記録していません", failed: "返信から許可を読めませんでした", tooLong: "文が長すぎて許可を読めませんでした" } as const;
/** The line that says which grant of a fixed permission sentence was recorded, and for which head. */
export const GRANT_SAID = "許可を記録しました";
/** The words in the status line of a reply held in memory for a process's background jobs (not yet in the stored queue; lost if the daemon stops). */
export const REPLY_HELD = "裏の処理の終わりを待って待ち列に入れます";
