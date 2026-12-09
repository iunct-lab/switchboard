import type { Workspace } from "@switchboard/protocol";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { settings } from "../i18n/settings.ts";

/** One line over Home when the scope is one Workspace: its name and path, a shell in it, and its settings. `inline` is the same without the name and the card: the scope band's right side, beside the chips. */
export function WorkspaceBand(props: { workspace: Workspace; inline?: boolean; onOpenTerminal?: (id: string) => void; onOpenSettings: (id: string) => void }) {
  const w = props.workspace;
  const Tag = props.inline ? "span" : "section";
  return (
    <Tag className={props.inline ? "ws-band-inline" : "card ws-band"}>
      {!props.inline && <strong className="ws-band-name">{w.name}</strong>}
      {w.devFlow === false && <span className="tag" data-dev-flow-off>{t(settings.devFlowOffMark)}</span>}
      <span className="mono hint ws-band-path">{w.path}</span>
      {props.onOpenTerminal && (
        <button className="ghost" title={t(home.wsTerminalTitle, { path: w.path })} onClick={() => props.onOpenTerminal?.(w.id)}>{t(home.wsTerminal)}</button>
      )}
      <button className="ghost" onClick={() => props.onOpenSettings(w.id)}>{t(home.wsBandSettings)}</button>
    </Tag>
  );
}
