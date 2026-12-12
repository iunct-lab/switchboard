import { useEffect, useState } from "react";
import type { RemedyOp } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { errorKey, pressRemedy, remedyChoices, remedyFor } from "../remedy.ts";
import { rescueLink } from "../release.ts";
import { t, type Msg } from "../i18n.ts";
import { remedy } from "../i18n/remedy.ts";

const OP_LABEL: Record<RemedyOp, Msg> = {
  "daemon-restart": remedy.daemonRestart,
  "rescue-restart": remedy.rescueRestart,
  "rescue-rollback": remedy.rescueRollback,
  "rescue-tmp-clean": remedy.rescueTmpClean,
};

/**
 * The remedy of an error line (beside 「調査を頼む」): 「対処を登録…」 when none is registered for the line's error key,
 * otherwise the registered operation's button and 「×」 to remove it. Nothing is pressed on registration; a restart asks
 * first and a rescue operation only opens the rescue page at its button (`remedyAction`).
 */
/**
 * The registered remedies and the rescue page, read once for every error line on the screen and shared: a save on one
 * line reaches every mounted line with the same key. Read again when the first line mounts after all had gone, and by any
 * line that mounts while an earlier read has not succeeded.
 */
type Shared = { remedies: Record<string, RemedyOp>; rescue: string | null };
let shared: Shared = { remedies: {}, rescue: null };
let read = { remedies: false, rescue: false };
const listeners = new Set<(s: Shared) => void>();
const publish = (next: Partial<Shared>) => {
  shared = { ...shared, ...next };
  for (const l of listeners) l(shared);
};
function useRemedies(): Shared {
  const [state, setState] = useState(shared);
  useEffect(() => {
    const fresh = listeners.size === 0;
    if (fresh || !read.remedies) api.settings().then((s) => ((read.remedies = true), publish({ remedies: s.remedies }))).catch(() => undefined);
    if (fresh || !read.rescue) api.release().then((r) => ((read.rescue = true), publish({ rescue: rescueLink(r) }))).catch(() => undefined);
    listeners.add(setState);
    setState(shared);
    return () => void listeners.delete(setState);
  }, []);
  return state;
}

/**
 * The remedy of an error line (beside 「調査を頼む」): 「対処を登録…」 when none is registered for the line's error key,
 * otherwise the registered operation's button and 「×」 to remove it. Nothing is pressed on registration; a restart asks
 * first and a rescue operation only opens the rescue page at its button (`pressRemedy`).
 */
export function ErrorRemedy(props: { text: string }) {
  const { remedies, rescue } = useRemedies();
  const [busy, setBusy] = useState(false);
  // a failure belongs to the text it happened on, as 「調査を頼む」's does
  const [failed, setFailed] = useState<{ text: string; message: string } | null>(null);
  const msg = failed?.text === props.text ? failed.message : null;
  const op = remedyFor(remedies, props.text);
  const fail = (text: string, m: Msg) => (e: unknown) => setFailed({ text, message: t(m, { error: String((e as Error)?.message ?? e) }) });

  const save = (next: RemedyOp | null) => {
    const text = props.text;
    setBusy(true);
    setFailed(null);
    api
      .setRemedy(errorKey(text), next)
      .then((saved) => publish({ remedies: saved.remedies }))
      .catch(fail(text, remedy.saveFailed))
      .finally(() => setBusy(false));
  };

  const press = async () => {
    if (!op) return;
    const text = props.text;
    setBusy(true);
    setFailed(null);
    try {
      const done = await pressRemedy(op, {
        rescuePage: rescue,
        tasks: () => api.tasks(),
        confirm: (c) => window.confirm(c),
        restart: (force) => api.restartDaemon(undefined, force),
        open: (url) => location.assign(url),
      });
      if (done === "no-rescue") setFailed({ text, message: t(remedy.rescueUnavailable) });
    } catch (e) {
      fail(text, remedy.pressFailed)(e);
    } finally {
      setBusy(false);
    }
  };

  if (!op)
    return (
      <>
        <select className="remedy-add" aria-label={t(remedy.add)} value="" disabled={busy} onChange={(e) => e.target.value && save(e.target.value as RemedyOp)}>
          <option value="">{t(remedy.add)}</option>
          {remedyChoices(rescue !== null).map((o) => (
            <option key={o} value={o}>
              {t(OP_LABEL[o])}
            </option>
          ))}
        </select>
        {msg && <span className="warn">{msg}</span>}
      </>
    );
  return (
    <>
      <button className="ghost link remedy" disabled={busy || (op !== "daemon-restart" && rescue === null)} onClick={press}>
        {t(OP_LABEL[op])}
      </button>
      <button className="ghost link remedy-unset" title={t(remedy.unsetTitle)} aria-label={t(remedy.unsetTitle)} disabled={busy} onClick={() => save(null)}>
        {t(remedy.unset)}
      </button>
      {msg && <span className="warn">{msg}</span>}
    </>
  );
}
