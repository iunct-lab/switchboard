import { useState } from "react";
import type { Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { investigateArgs, investigatePress, type ErrorRow, type Started } from "../error-investigate.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";

/**
 * 「調査を頼む」 beside an error line: starts the investigation Task with the line's text and opens it. Once started, the same
 * button opens that Task by its id while the line keeps the same text and this button stays mounted (a banner across
 * screens; a Settings row only until Settings is left). Nothing is kept: a new mount starts from 「調査を頼む」 again.
 */
export function InvestigateButton(props: { row: ErrorRow; screen: string; onStarted: (task: Task) => void; onOpen: (id: string) => void }) {
  const [started, setStarted] = useState<Started>(null);
  const action = investigatePress(started, props.row.text);
  const [busy, setBusy] = useState(false);
  // a failure belongs to the text it was pressed on, as the started Task does
  const [failed, setFailed] = useState<{ text: string; message: string } | null>(null);
  const error = failed?.text === props.row.text ? failed.message : null;
  const press = () => {
    if (action !== "start") return props.onOpen(action.open);
    const text = props.row.text;
    setBusy(true);
    setFailed(null);
    const args = investigateArgs(props.row, props.screen);
    api
      .investigate(args.text, args.screen)
      .then((task) => {
        setStarted({ text, taskId: task.id });
        props.onStarted(task);
      })
      .catch((e) => setFailed({ text, message: String(e.message ?? e) }))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <button className="ghost link investigate" disabled={busy} onClick={press}>
        {t(action === "start" ? settings.investigate : settings.investigateOpen)}
      </button>
      {error && <span className="warn">{error}</span>}
    </>
  );
}
