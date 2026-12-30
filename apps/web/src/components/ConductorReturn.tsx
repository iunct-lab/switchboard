import { useLayoutEffect, useRef, useState } from "react";
import type { Workspace } from "@switchboard/protocol";
import { returnHead, rowText, type ReturnRow } from "../conductor.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { useMdView } from "../mdView.ts";
import { workspaceTag } from "../taskList.ts";
import { jstDateTime, jstTime } from "../time.ts";
import { Markdown } from "./Markdown.tsx";
import { CopyButton, WorkspaceTag } from "./ui.tsx";

/**
 * What came back from a Task the conductor asked for. The text is that Task's words: drawn like a reply (Markdown or as
 * written), never carried out. A long one is cut by height until pressed; the cards are not folded together.
 */
export function ConductorReturn(props: { row: ReturnRow; workspaces: Workspace[]; onError: (msg: string) => void; onOpenTask: (id: string) => void; onFollowUp: (row: ReturnRow) => void }) {
  const r = props.row;
  const [view] = useMdView();
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const clip = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // whether it is cut depends on the width: measured again when the text's height moves
  useLayoutEffect(() => {
    const box = clip.current;
    const inner = body.current;
    if (!box || !inner || open) return;
    const measure = () => setLong(box.scrollHeight > box.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [open, view, r.text]);
  const dot = r.status === "error" ? "err" : r.status === "aborted" || r.asks ? "wait" : "ok";
  return (
    <article className="card conduct-return">
      <div className="conduct-return-head">
        <span className={`dot ${dot}`} />
        <b>{t(returnHead(r))}</b>
        <WorkspaceTag ws={workspaceTag(props.workspaces, r.workspaceId ?? null)} />
        <span className="at" title={jstDateTime(r.at)}>
          {jstTime(r.at)}
        </span>
      </div>
      <div className="conduct-return-title">{r.title}</div>
      {r.text ? (
        <div ref={clip} className={`conduct-return-text${open ? "" : " clipped"}${long && !open ? " faded" : ""}`}>
          <div ref={body}>{view === "preview" ? <Markdown text={r.text} /> : r.text}</div>
        </div>
      ) : (
        <div className="muted">{t(home.conductorReturnEmpty)}</div>
      )}
      {long && (
        <button className="ghost link conduct-return-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? home.conductorReturnLess : home.conductorReturnMore)}
        </button>
      )}
      {r.cut && <div className="hint">{t(home.conductorReturnCut)}</div>}
      <div className="conduct-return-actions">
        <button onClick={() => props.onOpenTask(r.taskId)}>{t(home.conductorOpenTask)}</button>
        <button onClick={() => props.onFollowUp(r)}>{t(home.conductorFollowUp)}</button>
        <CopyButton text={() => rowText(r)} onError={props.onError} />
      </div>
    </article>
  );
}
