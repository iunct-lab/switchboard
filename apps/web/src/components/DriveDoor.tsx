import { useEffect, useRef, useState } from "react";
import type { BacklogItem, Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { driveGate } from "../drive.ts";
import { sameRows } from "../backlogSelect.ts";
import { t } from "../i18n.ts";
import { drive as m } from "../i18n/drive.ts";

/**
 * The 「PR の後をデーモンに任せて実装…」 button with its confirmation, in the selection bar next to the bundle's. Like
 * the bundle's, the confirmation belongs to the rows it showed when it opened: when the selection changes under it, it
 * closes instead of starting something else.
 */
export function DriveDoor(props: { chosen: BacklogItem[]; onStarted: (task: Task) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const gate = driveGate(props.chosen);
  const [shown, setShown] = useState<BacklogItem | null>(null);
  const [closed, setClosed] = useState(false);
  const stale = shown !== null && (!gate.ok || !sameRows([shown], props.chosen));
  useEffect(() => {
    if (!stale) return;
    setShown(null);
    setClosed(true);
  }, [stale]);
  const reason = gate.ok ? (closed ? t(m.closedChanged) : "") : gate.reason;
  return (
    <>
      <button
        className="queue-btn"
        data-select-drive
        disabled={!gate.ok}
        onClick={() => {
          if (!gate.ok) return;
          setClosed(false);
          setShown(gate.item);
        }}
      >
        {t(m.button)}
      </button>
      {reason && (
        <div className="hint select-reason" data-select-drive-reason>
          {reason}
        </div>
      )}
      {shown && !stale && <DriveConfirm item={shown} onClose={() => setShown(null)} onStarted={props.onStarted} onChanged={props.onChanged} onError={props.onError} />}
    </>
  );
}

/** The confirmation before it starts. 「やめる」 calls nothing. */
function DriveConfirm(props: { item: BacklogItem; onClose: () => void; onStarted: (task: Task) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const start = () => {
    setBusy(true);
    api
      .startBacklog(props.item.workspaceId, props.item.number, "complete", { process: "p4-drive" })
      .then((task) => {
        props.onChanged();
        props.onStarted(task);
        props.onClose();
      })
      .catch((e) => {
        // the server's refusal (the count, an overlap, a lease) shows at once, with its own reason
        props.onChanged();
        props.onError(t(m.startFailed, { error: String(e.message ?? e) }));
        props.onClose();
      })
      .finally(() => setBusy(false));
  };
  return (
    <dialog
      ref={dialog}
      className="bundle-confirm"
      data-drive-confirm
      aria-labelledby="drive-confirm-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) props.onClose();
      }}
    >
      <h2 id="drive-confirm-title">{t(m.confirmTitle, { n: props.item.number })}</h2>
      <p>{t(m.confirmBody)}</p>
      <div className="hint">{t(m.confirmNote)}</div>
      <div className="bundle-confirm-actions">
        <button className="ghost" data-drive-cancel disabled={busy} onClick={props.onClose}>
          {t(m.cancel)}
        </button>
        <button className="pri" data-drive-start disabled={busy} onClick={start}>
          {t(m.start)}
        </button>
      </div>
    </dialog>
  );
}
