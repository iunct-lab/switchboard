import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";

/** 「小さい要望は自動で直行にする」: off = the automatic processing starts no request in the direct candidate, in any repository; the row's button is not affected. */
export function AutoDirectToggle({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (autoDirect: boolean) => void }) {
  return (
    <>
      <label className="hint toggle">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {t(settings.autoDirectToggle)}
      </label>
      <div className="muted">{t(settings.autoDirectHint)}</div>
    </>
  );
}

/** 「Task 1 件の PBI を 1 件おきに進行型で始める」: on = a PBI with one Task (in a repository that opens PRs) starts under p4-drive and p0-pipeline in turn; a PBI with two or more Tasks, and a repository that does not open PRs, keep the current process. */
export function AlternateDriveToggle({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (alternateDrive: boolean) => void }) {
  return (
    <>
      <label className="hint toggle">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {t(settings.alternateDriveToggle)}
      </label>
      <div className="muted">{t(settings.alternateDriveHint)}</div>
    </>
  );
}

/** 「Switchboard 自体の開発」: off = Switchboard's own backlog is not read, no improve / すぐ直す for Switchboard itself (other repositories keep すぐ直す), requests go upstream. */
export function DevelopSelfToggle({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (developSelf: boolean) => void }) {
  return (
    <>
      <label className="hint toggle">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {t(settings.developSelfToggle)}
      </label>
      <div className="muted">{t(settings.developSelfHint)}</div>
    </>
  );
}
