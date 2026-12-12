import { msgs } from "../i18n.ts";

/**
 * An error line's remedy (`components/ErrorRemedy.tsx`): the choice that registers one, the button it leaves, the 「×」 that
 * removes it, and the confirmation a daemon restart asks first (`remedy.ts` builds the action).
 */
export const remedy = msgs({
  add: { ja: "対処を登録…", en: "Add a remedy…" },
  unset: { ja: "×", en: "×" },
  unsetTitle: { ja: "この対処を外す", en: "Remove this remedy" },
  daemonRestart: { ja: "デーモンを再起動", en: "Restart the daemon" },
  rescueRestart: { ja: "救援: 再起動", en: "Rescue: restart" },
  rescueRollback: { ja: "救援: 前の版に戻す", en: "Rescue: roll back" },
  rescueTmpClean: { ja: "救援: /tmp の古いものを消す", en: "Rescue: clean old /tmp files" },
  restartConfirm: { ja: "デーモンを再起動します。今動いている Task（裏で動いているものも）は止まります:\n{tasks}\n\n再起動しますか？", en: "Restart the daemon? These working Tasks (background ones too) will stop:\n{tasks}\n\nRestart?" },
  restartConfirmNone: { ja: "デーモンを再起動します。今動いている Task はありません。再起動しますか？", en: "Restart the daemon? No Task is running. Restart?" },
  rescueUnavailable: { ja: "この構成では救援画面がありません", en: "There is no rescue page in this setup" },
  pressFailed: { ja: "対処を実行できませんでした: {error}", en: "Could not run the remedy: {error}" },
  saveFailed: { ja: "対処を保存できませんでした: {error}", en: "Could not save the remedy: {error}" },
});
