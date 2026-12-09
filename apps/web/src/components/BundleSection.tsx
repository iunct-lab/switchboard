import { useEffect, useRef, useState } from "react";
import type { BacklogItem, BundleHold, Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { WorkspaceTag } from "./ui.tsx";
import { bundleClosedReason, bundleReasonLine, bundleWarning, holdBody, releaseConfirmText, latestRead, unreadableHold, UNREAD, type BundleGate } from "../bundle.ts";
import { sameRows } from "../backlogSelect.ts";
import { t } from "../i18n.ts";
import { bundle as m } from "../i18n/bundle.ts";

/**
 * The holds bundles have put on the daemon, one per workspace: an empty list = none, undefined = not read yet, UNREAD =
 * the last read failed (a hold can change on another screen, so an older value is not kept). The caller reads them
 * with `readHolds`, where it reads the list; only the latest read sets the value.
 */
export function useBundleHolds(): [BundleHold[] | undefined | typeof UNREAD, () => Promise<void>] {
  const [holds, setHolds] = useState<BundleHold[] | undefined | typeof UNREAD>(undefined);
  const [readHolds] = useState(() => latestRead(() => api.bundleHolds(), setHolds));
  return [holds, readHolds];
}

/** The button in the selection bar that opens the confirmation; disabled unless the gate is ok, and then the reason is a line under it. */
export function BundleButton(props: { gate: BundleGate; reason: string; onOpen: () => void }) {
  const { gate } = props;
  return (
    <>
      <button className="queue-btn" data-select-bundle disabled={!gate.ok} onClick={props.onOpen}>
        {t(m.button)}
      </button>
      {props.reason && (
        <div className="hint select-reason" data-select-bundle-reason>
          {props.reason}
        </div>
      )}
    </>
  );
}

/**
 * The bundle button with its confirmation. The confirmation belongs to the rows it showed when it opened: when the
 * selection or the gate changes under it (a reload took a row away, a hold appeared), it closes instead of starting
 * something other than what was read.
 */
export function BundleDoor(props: { chosen: BacklogItem[]; gate: BundleGate; metaId: string | null; holds: BundleHold[] | undefined | typeof UNREAD; onStarted: (task: Task) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const [shown, setShown] = useState<BacklogItem[] | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const stale = shown !== null && (!props.gate.ok || !sameRows(shown, props.chosen));
  useEffect(() => {
    if (!stale) return;
    setShown(null);
    setClosed(bundleClosedReason(props.holds, shown?.[0]?.workspaceId));
  }, [stale]);
  return (
    <>
      <BundleButton
        gate={props.gate}
        reason={bundleReasonLine(closed, props.gate)}
        onOpen={() => {
          setClosed(null);
          setShown(props.chosen);
        }}
      />
      {shown && !stale && <BundleConfirm items={shown} warning={bundleWarning(shown[0]!.workspaceId, shown[0]!.workspaceName, props.metaId)} onClose={() => setShown(null)} onStarted={props.onStarted} onChanged={props.onChanged} onError={props.onError} />}
    </>
  );
}

/**
 * The confirmation before a bundle starts: the chosen PBIs by number and title, and the warning (what starting stops,
 * by repository) shown unfolded. 「やめる」 calls nothing; there is no field to type numbers in.
 */
export function BundleConfirm(props: { items: BacklogItem[]; warning: string; onClose: () => void; onStarted: (task: Task) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const start = () => {
    setBusy(true);
    api
      .startBundle(props.items[0]!.workspaceId, props.items.map((i) => i.number))
      .then((task) => {
        props.onChanged();
        props.onStarted(task);
        props.onClose();
      })
      .catch((e) => {
        // a hold placed elsewhere (409) shows here at once, not at the next reload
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
      data-bundle-confirm
      aria-labelledby="bundle-confirm-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) props.onClose();
      }}
    >
      <h2 id="bundle-confirm-title">{t(m.confirmTitle)}</h2>
      <ul className="bundle-confirm-list">
        {props.items.map((i) => (
          <li key={`${i.workspaceId}:${i.number}`} data-bundle-item={i.number}>
            #{i.number} {i.title}
          </li>
        ))}
      </ul>
      <div className="bundle-confirm-warn" role="alert">
        {props.warning}
      </div>
      <div className="hint">{t(m.confirmNote)}</div>
      <div className="bundle-confirm-actions">
        <button className="ghost" data-bundle-cancel disabled={busy} onClick={props.onClose}>
          {t(m.cancel)}
        </button>
        <button className="pri" data-bundle-start disabled={busy} onClick={start}>
          {t(m.start)}
        </button>
      </div>
    </dialog>
  );
}

/** One hold, shown while it stands and not folded: schedules are stopped (and promotion, for Switchboard's own bundle). Releasing asks once and frees this hold only. */
export function BundleHoldLine(props: { hold: BundleHold; workspace: { id: string; name: string }; now: number; onOpenTask: (id: string) => void; onReleased: () => void; onError: (msg: string) => void }) {
  const [busy, setBusy] = useState(false);
  const hold = props.hold;
  const release = () => {
    if (!window.confirm(releaseConfirmText(hold))) return;
    setBusy(true);
    api
      .releaseBundle(hold.taskId)
      .then(props.onReleased)
      .catch((e) => props.onError(t(m.releaseFailed, { error: String(e.message ?? e) })))
      .finally(() => setBusy(false));
  };
  return (
    <div className="hint backlog-hold" data-bundle-hold>
      {!unreadableHold(hold) && <WorkspaceTag ws={props.workspace} />}{" "}
      {holdBody(hold, props.now)}{" "}
      {!unreadableHold(hold) && (
        <button className="ghost link" onClick={() => props.onOpenTask(hold.taskId)}>
          {t(m.openTask)}
        </button>
      )}{" "}
      <button className="ghost" disabled={busy} onClick={release}>
        {t(m.release)}
      </button>
    </div>
  );
}
