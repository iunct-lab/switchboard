import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import { hostToolsView, type ReleaseStatus } from "../release.ts";

/** Under 動いている版: the host's pinned tools that wait for a rebuild, and when the last rebuild was. Nothing where there is no 作り直す. */
export function HostTools(props: { release: ReleaseStatus | null }) {
  const view = hostToolsView(props.release);
  if (!view) return null;
  return (
    <div className="host-tools">
      <div className="hint">{view.title}</div>
      {view.rows.length > 0 && (
        <div className="host-tools-rows">
          <span className="head">{t(settings.hostToolsColTool)}</span>
          <span className="head">{t(settings.hostToolsColInstalled)}</span>
          <span className="head">{t(settings.hostToolsColPinned)}</span>
          {view.rows.map((r) => [
            <span key={`${r.label}-l`}>{r.label}</span>,
            <span key={`${r.label}-i`} className={r.warn ? "warn" : undefined}>{r.installed}</span>,
            <span key={`${r.label}-p`}>{r.pinned}</span>,
          ])}
        </div>
      )}
      <div className="hint">{view.note}</div>
    </div>
  );
}
