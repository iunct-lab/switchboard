import type { Workspace } from "@switchboard/protocol";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";

/** A Workspace card's 「開発の流れ」: 使う (the default) or 使わない. Off, Backlog and its automatic progress stay out; Tasks, schedules, the terminal and git are unchanged. */
export function WorkspaceDevFlow(props: { workspace: Workspace; disabled?: boolean; onSet: (on: boolean) => void }) {
  const on = props.workspace.devFlow !== false;
  return (
    <label className="hint" style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}>
      {t(settings.devFlow)}
      <select aria-label={t(settings.devFlow)} value={on ? "on" : "off"} disabled={props.disabled} onChange={(e) => props.onSet(e.target.value === "on")}>
        <option value="on">{t(settings.devFlowOn)}</option>
        <option value="off">{t(settings.devFlowOff)}</option>
      </select>
    </label>
  );
}

/** The row of a Workspace that has no GitHub sync line (a 「使わない」 one is left out of the Backlog's syncs): its name and the same choice, so it can be switched back. */
export function WorkspaceDevFlowRow(props: { workspace: Workspace; disabled?: boolean; onSet: (on: boolean) => void }) {
  return (
    <div className="row github-sync" data-workspace={props.workspace.id} style={{ alignItems: "center", gap: 6 }}>
      <span>{props.workspace.name}</span>
      <WorkspaceDevFlow {...props} />
    </div>
  );
}
