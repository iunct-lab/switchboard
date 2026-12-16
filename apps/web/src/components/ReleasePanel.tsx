import { useEffect, useRef, useState } from "react";
import { api } from "../api/index.ts";
import { headTarget, pendingForce, promoteTarget, releasePanel, rescueLink, shortSha, type PromoteTarget, type ReleaseStatus } from "../release.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import { HostTools } from "./HostTools.tsx";
import { InvestigateButton } from "./InvestigateButton.tsx";
import { ErrorRemedy } from "./ErrorRemedy.tsx";
import type { Task } from "@switchboard/protocol";

/** Which version runs, whether HEAD is newer, and the button that promotes it. Under sb-rescue only; elsewhere one line. */
export function ReleasePanel(props: { disabled?: boolean; onPromoted?: () => void; /** a 「調査を頼む」 that started a Task opens it through this */ onTaskStarted?: (task: Task) => void; /** its 「調査の Task を開く」 opens the Task by id */ onOpenTask?: (id: string) => void }) {
  const [release, setRelease] = useState<ReleaseStatus | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // the version the person pressed the button for, while running Tasks hold it (see pendingForce)
  const [confirming, setConfirming] = useState<PromoteTarget | null>(null);
  useEffect(() => {
    const load = () => api.release().then(setRelease).catch(() => undefined);
    void load();
    const timer = setInterval(load, 3000); // a promotion ends in a restart: keep asking until the result is in the history
    return () => clearInterval(timer);
  }, []);
  const view = releasePanel(release);
  // A warning opens the card it sits in once per visit: after the person closes it, a later poll does not open it again.
  // `open` is not given to SettingsCard through React (see Settings.tsx: a re-render must not close an opened card).
  const root = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const warn = view?.warn ?? false;
  useEffect(() => {
    if (!warn || opened.current) return;
    const card = root.current?.closest("details");
    if (!card) return;
    opened.current = true;
    card.open = true;
  }, [warn]);
  if (!view) return null;
  const target = view.release;
  // The commit on the button is the commit that is sent: HEAD may have moved since the last poll. A public copy's clone sends the tag.
  const current = promoteTarget(release, view);
  const head = headTarget(view);
  const forcing = pendingForce(confirming, current) ?? pendingForce(confirming, head);
  const send = (commit: string, force: boolean) => {
    setConfirming(null);
    api
      .promote(commit, force)
      .then((r) => {
        setMsg(t(settings.promoteStarted, { sha: shortSha(r.commit) }));
        props.onPromoted?.();
      })
      .catch((e) => setMsg(String(e.message ?? e)));
  };
  // A version with a concern, or one that could not be checked, goes up only after the person has read why and said OK.
  const press = () => {
    if (!current) return;
    // not checked yet: this starts the check and goes up when it clears, so nothing goes up now and there is nothing to confirm
    if (target?.pressNeedsCheck) return void recheck(true);
    if (target?.confirm && !window.confirm(target.confirm)) return;
    if (view.busyTasks > 0) setConfirming(current);
    else send(current.commit, false);
  };
  // HEAD goes up without the newest tag's check (the checkout's own commit, as before the tags)
  const pressHead = () => {
    if (!head) return;
    if (view.busyTasks > 0) setConfirming(head);
    else send(head.commit, false);
  };
  const recheck = (promote = false) =>
    api
      .recheckRelease(promote)
      .then((r) => setMsg(r.started && r.tag ? t(settings.checkStarted, { tag: r.tag }) : r.tag ? t(settings.checkNowLatest, { tag: r.tag }) : null))
      .catch((e) => setMsg(String(e.message ?? e)));
  const label = !target ? null : target.pressNeedsCheck ? settings.releaseUpdateCheckFirst : target.state === "concern" ? settings.releaseUpdateConcern : target.state === "failed" ? settings.releaseUpdateUnchecked : settings.releaseUpdate;
  return (
    <div id="release-panel" ref={root}>
      {view.lines.map((l, i) => (
        <div key={i} className={l.warn ? "hint warn" : "hint"}>
          {l.text}
          {l.warn && props.onTaskStarted && props.onOpenTask && (<><InvestigateButton row={{ kind: "release", text: l.text }} screen="Settings" onStarted={props.onTaskStarted} onOpen={props.onOpenTask} /><ErrorRemedy text={l.text} /></>)}
        </div>
      ))}
      {release?.managed && (
        <div className="actions" style={{ marginTop: 6 }}>
          {target && label ? (
            <button className="pri" disabled={props.disabled || !view.canPromote} onClick={press} title={t(settings.releaseUpdateTitle)}>
              {t(label, { tag: target.tag })}
            </button>
          ) : (
            <button className="pri" disabled={props.disabled || !view.canPromote} onClick={press} title={t(settings.promoteTitle)}>
              {view.promoteSha ? t(settings.promoteButton, { sha: shortSha(view.promoteSha) }) : t(settings.promoteButtonNone)}
            </button>
          )}
          {view.head && (
            <button className="ghost" disabled={props.disabled || !!release.busy} onClick={pressHead}>{t(settings.promoteHead, { sha: shortSha(view.head.sha) })}</button>
          )}
          <button className="ghost" disabled={props.disabled || !!release.busy || target?.state === "running"} onClick={() => recheck()}>{t(settings.checkNow)}</button>
        </div>
      )}
      {release?.managed && view.busyTasks > 0 && <div className="hint">{t(settings.promoteBusy, { n: view.busyTasks })}</div>}
      {forcing && (
        <div className="actions" style={{ marginTop: 6 }}>
          <button className="pri" disabled={props.disabled || !!release?.busy || (forcing === current?.commit && !view.canPromote)} onClick={() => send(forcing, true)}>{t(settings.promoteNow)}</button>
          <button className="ghost" onClick={() => setConfirming(null)}>{t(settings.cancel)}</button>
        </div>
      )}
      {msg && <div className="hint">{msg}</div>}
      <HostTools release={release} />
      {rescueLink(release) && (
        <div className="hint">
          <a href={rescueLink(release)!}>{t(settings.rescuePage)}</a>
        </div>
      )}
    </div>
  );
}
