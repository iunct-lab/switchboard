import { useEffect, useState } from "react";
import type { ClosedBacklogRow } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import type { BacklogView } from "../backlogView.ts";
import { CLOSED_PAGE, closedView } from "../closedList.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { common } from "../i18n/common.ts";
import { jstDateTime } from "../time.ts";
import { IssueLink } from "./BacklogOwner.tsx";
import { WorkspaceTag } from "./ui.tsx";

/** The rows last read and whose they are, kept while the screen is away so that coming back shows them at once. */
let lastClosed: { workspaceId: string | null; items: ClosedBacklogRow[] } | null = null;

/** One closed request or PBI: the number (its page in the app) and title, the Workspace, SP · Priority, やらない and when it was closed. */
export function ClosedRow(props: { row: ClosedBacklogRow }) {
  const r = props.row;
  const facts = [r.storyPoints !== null ? `SP ${r.storyPoints}` : null, r.priority].filter(Boolean).join(" · ");
  return (
    <div className="row backlog-item closed-row">
      <span className="t">
        <IssueLink workspaceId={r.workspaceId} number={r.number} url="">#{r.number}</IssueLink> {r.title}
      </span>
      <WorkspaceTag ws={{ id: r.workspaceId, name: r.workspaceName }} className="m workspace" />
      {facts && <span className="m">{facts}</span>}
      {r.dropped && <span className="mark">{t(m.closedDropped)}</span>}
      <span className="m">{t(m.closedAt, { at: jstDateTime(Date.parse(r.closedAt)) })}</span>
    </div>
  );
}

/** The card of the list: the count of the rows the view leaves, the first `limit` of them, and さらに while there are more. */
export function ClosedCard(props: { rows: ClosedBacklogRow[] | null; view: BacklogView; limit: number; failure: string | null; onMore: () => void }) {
  const shown = props.rows && closedView(props.rows, props.view);
  return (
    <section className="card backlog-closed">
      <div className="row head">
        <h5>
          {t(common.stateClosed)} {shown && <span className="hint">{shown.length}</span>}
        </h5>
      </div>
      {props.failure && <div className="muted">{t(m.closedReadFailed, { error: props.failure })}</div>}
      {!shown && !props.failure && <div className="muted">{t(m.loading)}</div>}
      {shown?.length === 0 && <div className="muted">{t(m.none)}</div>}
      {shown?.slice(0, props.limit).map((r) => <ClosedRow key={`${r.workspaceId}:${r.number}`} row={r} />)}
      {shown && shown.length > props.limit && (
        <button className="ghost" data-closed-more onClick={props.onMore}>
          {t(m.closedMore, { n: Math.min(CLOSED_PAGE, shown.length - props.limit) })}
        </button>
      )}
    </section>
  );
}

/**
 * The closed requests and PBIs of the Workspace in scope (null = all), read when shown, when the scope changes and when
 * `reloads` moves (再読込). How far さらに has gone starts again when a condition or the scope changes.
 */
export function ClosedList(props: { workspaceId: string | null; view: BacklogView; reloads: number }) {
  const { workspaceId, view } = props;
  const [read, setRead] = useState(lastClosed);
  const [failure, setFailure] = useState<string | null>(null);
  const conditions = JSON.stringify([workspaceId, view.types, view.priorities, view.query, view.sort]);
  const [more, setMore] = useState({ conditions, limit: CLOSED_PAGE });
  const limit = more.conditions === conditions ? more.limit : CLOSED_PAGE;
  useEffect(() => {
    let live = true;
    setFailure(null);
    api.closedBacklog(workspaceId ?? undefined).then(
      ({ items }) => {
        if (!live) return;
        lastClosed = { workspaceId, items };
        setRead(lastClosed);
      },
      (e: unknown) => live && setFailure(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [workspaceId, props.reloads]);
  // another scope's rows are never shown as this one's
  const rows = read?.workspaceId === workspaceId ? read.items : null;
  return <ClosedCard rows={rows} view={view} limit={limit} failure={failure} onMore={() => setMore({ conditions, limit: limit + CLOSED_PAGE })} />;
}
