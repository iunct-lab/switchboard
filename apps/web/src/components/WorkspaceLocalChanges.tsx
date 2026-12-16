import type { Workspace } from "@switchboard/protocol";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";

/**
 * A Workspace's 「変更の道」: its change as a PR on GitHub (the default), or kept in the app and pushed to origin's main. The app
 * refuses a switch it cannot make (no origin, a PR or change open, a merge not reported): the refusal is the row's error.
 */
export function WorkspaceLocalChanges(props: { workspace: Workspace; disabled?: boolean; onSet: (on: boolean) => void }) {
  const on = props.workspace.localChanges === true;
  return (
    <label className="hint" title={t(settings.localChangesHint)} style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}>
      {t(settings.localChanges)}
      <select aria-label={t(settings.localChanges)} value={on ? "app" : "pr"} disabled={props.disabled} onChange={(e) => props.onSet(e.target.value === "app")}>
        <option value="pr">{t(settings.localChangesPr)}</option>
        <option value="app">{t(settings.localChangesApp)}</option>
      </select>
    </label>
  );
}
