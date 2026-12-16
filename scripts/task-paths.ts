/** Which Issues a PR is linked to; shared by parallel-guard, merge-gate, local-merge and the app's backlog sync. The rule lives in packages/core/src/change-tasks.ts (`linkedIssues`), so the app and the scripts read it the same way. */
export { linkedIssues } from "../packages/core/src/change-tasks.ts";
