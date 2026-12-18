import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import { jstDateTime } from "../time.ts";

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

/** 「待ちを記録せずに止まった Task を、頼んだ仕事の終わりで続ける」: on = a Task that stopped without a wait on a job it asked for gets the job's result when the job ends (the stage Issue must be open). */
export function JobEndResumeToggle({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (jobEndResume: boolean) => void }) {
  return (
    <>
      <label className="hint toggle">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {t(settings.jobEndResumeToggle)}
      </label>
      <div className="muted">{t(settings.jobEndResumeHint)}</div>
    </>
  );
}

/** 「エラーが出たら自動で調査を始める」: on = a new error (a promotion or archive failure after `since`) starts an investigation Task by itself; off = only the button 「調査を頼む」 starts one. */
export function AutoInvestigateToggle({ checked, since, disabled, onChange }: { checked: boolean; since: number | null; disabled: boolean; onChange: (enabled: boolean) => void }) {
  return (
    <>
      <label className="hint toggle">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {t(settings.autoInvestigateToggle)}
      </label>
      <div className="muted">{checked && since !== null ? t(settings.autoInvestigateHintSince, { since: jstDateTime(since) }) : t(settings.autoInvestigateHint)}</div>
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
