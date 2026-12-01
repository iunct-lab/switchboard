import { msgs } from "../i18n.ts";

/** The Backlog's 「PR の後をデーモンに任せて実装…」 button and its confirmation: `components/DriveDoor.tsx`, `drive.ts`. */
export const drive = msgs({
  button: { ja: "PR の後をデーモンに任せて実装…", en: "Implement, with the daemon taking over after the PR…" },
  confirmTitle: { ja: "PR の後をデーモンに任せて実装（#{n}）", en: "Implement with the daemon taking over after the PR (#{n})" },
  confirmBody: {
    ja: "Task が実装して PR を出したら止まり、ローカル CI・主レビュー・マージ判定はデーモンが順に回します。Task が起きるのは、直すもの（CI の失敗、blocker・should-fix の指摘）があるときだけです。",
    en: "The Task implements and stops once it opens the PR; the daemon runs local CI, the primary review and the merge verdict in turn. The Task wakes only when something needs fixing (a CI failure, a blocker or should-fix finding).",
  },
  confirmNote: {
    ja: "マージ判定が merge のときだけマージし、Task と PBI を閉じます（PBI に利用者確認・マージの後の行が残れば、閉じずに In review にします）。マージの確認は今までどおり判断待ちに出ます。型から外れたら（衝突・再チェックなど）、今の工程（/pbi-complete）に戻して続けます。",
    en: "It merges only on a merge verdict, then closes the Task and the PBI (a PBI with lines left for your confirmation or for after the merge stays open at In review). A merge question still goes to waiting for a decision as before. When it leaves the pattern (a conflict, a recheck), it goes back to the current process (/pbi-complete) and carries on.",
  },
  start: { ja: "始める", en: "Start" },
  cancel: { ja: "やめる", en: "Cancel" },
  gateOne: { ja: "PR の後をデーモンに任せるのは、PBI を 1 件だけ選んだときだけ使えます", en: "Handing the part after the PR to the daemon works only with exactly one PBI selected" },
  gateNotPbi: { ja: "PR の後をデーモンに任せるのは、PBI だけです（#{n} は PBI ではありません）", en: "Handing the part after the PR to the daemon works only on a PBI (#{n} is not one)" },
  gateTasks: {
    ja: "PR の後をデーモンに任せるのは、Task が 1 件の PBI だけです（#{n} は Task {count} 件）",
    en: "Handing the part after the PR to the daemon works only on a PBI with exactly one Task (#{n} has {count})",
  },
  closedChanged: { ja: "選んだ行が変わったため確認を閉じました", en: "The confirmation was closed because the selected rows changed" },
  startFailed: { ja: "デーモンに任せる実装を始められませんでした: {error}", en: "Could not start the implementation the daemon follows up: {error}" },
});
