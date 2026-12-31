import type { Migration } from "../migration.ts";
import { migration as m0001 } from "./0001-task-columns.ts";
import { migration as m0002 } from "./0002-backlog-operations-overwritten.ts";
import { migration as m0003 } from "./0003-status-conflicts-sent-again.ts";
import { migration as m0004 } from "./0004-thinking-runs-collapsed.ts";
import { migration as m0005 } from "./0005-background-status.ts";
import { migration as m0006 } from "./0006-outbound-kept-on.ts";
import { migration as m0007 } from "./0007-delegated-note-tail.ts";
import { migration as m0008 } from "./0008-eval-extra-split.ts";
import { migration as m0009 } from "./0009-task-outcome-columns.ts";
import { migration as m0010 } from "./0010-task-reviewed-at.ts";
import { migration as m0011 } from "./0011-task-archived-at.ts";
import { migration as m0012 } from "./0012-task-stage-columns.ts";
import { migration as m0013 } from "./0013-task-judged-columns.ts";
import { migration as m0014 } from "./0014-outcome-done-renamed-finished.ts";
import { migration as m0015 } from "./0015-outcome-kept-by-status.ts";
import { migration as m0016 } from "./0016-task-title-pending.ts";
import { migration as m0017 } from "./0017-task-provenance.ts";
import { migration as m0018 } from "./0018-task-events-archive-columns.ts";
import { migration as m0019 } from "./0019-task-status-at.ts";
import { migration as m0020 } from "./0020-workspace-columns.ts";
import { migration as m0021 } from "./0021-workspace-issue-artifacts.ts";
import { migration as m0022 } from "./0022-workspace-sweep.ts";
import { migration as m0023 } from "./0023-workspace-allocation.ts";
import { migration as m0024 } from "./0024-task-machine.ts";
import { migration as m0025 } from "./0025-routing-log-suggested-by.ts";
import { migration as m0026 } from "./0026-task-shadow-of-unique.ts";
import { migration as m0027 } from "./0027-uplink-src-ids.ts";
import { migration as m0028 } from "./0028-ledger-billed-columns.ts";
import { migration as m0029 } from "./0029-ledger-reported-total.ts";
import { migration as m0030 } from "./0030-ledger-billing.ts";
import { migration as m0031 } from "./0031-schedule-action.ts";
import { migration as m0032 } from "./0032-settings-auto-start.ts";
import { migration as m0033 } from "./0033-answer-policy-use-counts.ts";
import { migration as m0034 } from "./0034-ui-layers-schedule-prompt.ts";
import { migration as m0035 } from "./0035-schedule-samples-record.ts";
import { migration as m0036 } from "./0036-schedule-model-effort-result.ts";
import { migration as m0037 } from "./0037-perf-sample-columns.ts";
import { migration as m0038 } from "./0038-backlog-queue-last-note-at.ts";
import { migration as m0039 } from "./0039-artifact-app-columns.ts";
import { migration as m0040 } from "./0040-staging-diff-columns.ts";
import { migration as m0041 } from "./0041-backlog-operations-failed-sent-again.ts";
import { migration as m0042 } from "./0042-local-change-fields.ts";
import { migration as m0043 } from "./0043-pull-request-files-read-again.ts";
import { migration as m0044 } from "./0044-pull-request-closes.ts";
import { migration as m0045 } from "./0045-session-start-effort.ts";
import { migration as m0046 } from "./0046-backlog-close-fields.ts";
import { migration as m0047 } from "./0047-outcome-from-stop-records.ts";
import { migration as m0048 } from "./0048-task-grants-by-repository.ts";
import { migration as m0049 } from "./0049-task-grants-head.ts";
import { migration as m0050 } from "./0050-cli-updates.ts";
import { migration as m0051 } from "./0051-comment-written-at.ts";
import { migration as m0052 } from "./0052-queued-attachments.ts";
import { migration as m0053 } from "./0053-queued-resume.ts";
import { migration as m0054 } from "./0054-stage-auto.ts";
import { migration as m0055 } from "./0055-stage-auto-history.ts";
import { migration as m0056 } from "./0056-job-facts.ts";
import { migration as m0057 } from "./0057-task-grant-heads.ts";
import { migration as m0058 } from "./0058-backlog-queue-stall.ts";
import { migration as m0059 } from "./0059-job-model.ts";
import { migration as m0060 } from "./0060-promotion-decisions.ts";
import { migration as m0061 } from "./0061-operation-task.ts";
import { migration as m0062 } from "./0062-experiments.ts";
import { migration as m0064 } from "./0064-routing-log-models.ts";
import { migration as m0065 } from "./0065-bundle-hold-promotion.ts";
import { migration as m0066 } from "./0066-github-calls.ts";
import { migration as m0067 } from "./0067-drop-scope-stops.ts";
import { migration as m0068 } from "./0068-bundle-holds.ts";
import { migration as m0069 } from "./0069-runner-ids-custom.ts";
import { migration as m0070 } from "./0070-task-summaries.ts";
import { migration as m0071 } from "./0071-runnerless-schedule-values.ts";
import { migration as m0072 } from "./0072-artifact-refusals.ts";
import { migration as m0073 } from "./0073-task-judged-ask.ts";
import { migration as m0074 } from "./0074-jobs-task-index.ts";
import { migration as m0075 } from "./0075-task-stop-unread.ts";
import { migration as m0076 } from "./0076-workspace-dev-flow.ts";
import { migration as m0077 } from "./0077-settings-runner-choices.ts";
import { migration as m0078 } from "./0078-workspace-queue-created.ts";
import { migration as m0079 } from "./0079-complete-task-own-row.ts";
import { migration as m0080 } from "./0080-queued-synthetic.ts";
import { migration as m0081 } from "./0081-job-ledger-model.ts";
import { migration as m0082 } from "./0082-artifact-pinned.ts";
import { migration as m0083 } from "./0083-workspace-local-changes.ts";
import { migration as m0084 } from "./0084-ledger-session.ts";
import { migration as m0085 } from "./0085-stalled-resume.ts";
import { migration as m0086 } from "./0086-usage-log-totals.ts";
import { migration as m0087 } from "./0087-jobs-status-index.ts";
import { migration as m0088 } from "./0088-one-usage-limit.ts";
import { migration as m0089 } from "./0089-workspace-skills.ts";
import { migration as m0090 } from "./0090-backlog-record-first-id.ts";
import { migration as m0091 } from "./0091-logged-rows-priced.ts";
import { migration as m0092 } from "./0092-report-worked-by.ts";
import { migration as m0093 } from "./0093-conductor-read.ts";
import { migration as m0094 } from "./0094-nudges.ts";
import { migration as m0095 } from "./0095-patrols.ts";
import { migration as m0096 } from "./0096-backlog-read-indexes.ts";
import { migration as m0097 } from "./0097-midturn-summary-ask.ts";

/**
 * Every migration, in the order `migrate` runs them: the order they were written in. A new one is a new file with the next
 * number, added at the end of this list (db.test.ts "migration numbers" fails on a number used twice, a file not listed
 * here, and a list out of order).
 */
export const MIGRATIONS: readonly Migration[] = [
  m0001, m0002, m0003, m0004, m0005, m0006, m0007, m0008, m0009, m0010, m0011, m0012,
  m0013, m0014, m0015, m0016, m0017, m0018, m0019, m0020, m0021, m0022, m0023, m0024,
  m0025, m0026, m0027, m0028, m0029, m0030, m0031, m0032, m0033, m0034, m0035, m0036,
  m0037, m0038, m0039, m0040, m0041, m0042, m0043, m0044, m0045, m0046, m0047, m0048,
  m0049, m0050, m0051, m0052, m0053, m0054, m0055, m0056, m0057, m0058, m0059,
  m0060, m0061, m0062, m0064, m0065, m0066,
  m0067, m0068, m0069, m0070, m0071, m0072, m0073, m0074, m0075, m0076, m0077, m0078, m0079,
  m0080, m0081, m0082, m0083, m0084, m0085,
  m0086, m0087, m0088, m0089, m0090, m0091, m0092, m0093, m0094, m0095, m0096, m0097,
];
