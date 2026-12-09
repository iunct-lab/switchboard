/**
 * The kernel report's shapes (docs/design/process-kernel.md): who chose a Task's process (`ReasonKind`), one row of the strata
 * table (`Stratum`), and one row of the choice table (`ChoiceScore`). The core computes them (`packages/core/src/kernel-report.ts`);
 * the report script prints them and the API returns them.
 */

/** The kind of reason a Task's process was chosen by (see `reasonGroup` in the core for the finer grouping). */
export type ReasonKind = "button" | "auto" | "returned" | "other" | "none";

export type Stratum = {
  /** `<process id, 候補なし or 記録なし>`; with `byBundle`, `<that>@<skills hash prefix or ->` */
  key: string;
  process: string;
  skills: string;
  n: number;
  /** How many of the group's Tasks each kind of reason chose; sums to `n`. */
  reasons: Record<ReasonKind, number>;
  /** Done Tasks only (`status_at - created_at`); null when none is done. */
  durationMsMedian: number | null;
  /** Sum of the ledger's `cost_usd` per Task; null when no Task has a row. */
  costUsdMedian: number | null;
  /** `userInstructions + asks` of the Task's rules eval; null when no Task has one. */
  interventionsMedian: number | null;
  instructionBytesMedian: number | null;
};

/** One row of the "選び方の成績" table: how a kind of reason fared (see `reasonGroup` in the core). */
export type ChoiceScore = { group: string; chosen: number; returned: number; merged: number };

/**
 * `GET /api/kernel-report`: the strata and the choice scores of a window of the Tasks (`days` is 7, 30 or 90), of one workspace
 * (`workspaceId`) or all of them (null). A stratum's `title` is its process candidate's title, read from the meta checkout's
 * `ops-kit/processes`; absent when that checkout is not there or the candidate is not named.
 */
export type KernelReportView = { days: 7 | 30 | 90; workspaceId: string | null; now: number; since: number; tasks: number; strata: Array<Stratum & { title?: string }>; choices: ChoiceScore[] };
