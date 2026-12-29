import { useCallback, useEffect, useRef, useState } from "react";
import type { BacklogIssueDetail, FlowOutlier, Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { issueHref } from "../backlogSync.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { issuePageSections, type IssueRow, outlierOf } from "../issuePage.ts";
import { jstStamp } from "../time.ts";
import { AnsweredLines, Decision, useAnswered } from "./Backlog.tsx";
import { ChildTasks } from "./ChildTasks.tsx";
import { pullLinks } from "../childTasks.ts";
import { GithubLink, IssueLink } from "./BacklogOwner.tsx";
import { CommentBox, EditToggle, KeptHere } from "./IssueEditor.tsx";
import { Markdown } from "./Markdown.tsx";

/** What the page shows of one read: the Issue, nothing stored under that number (404), or a read that failed. */
export type IssueRead = { kind: "issue"; detail: BacklogIssueDetail } | { kind: "missing" } | { kind: "failed"; error: string };

const stamp = (iso: string): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : jstStamp(at);
};

/** The page's content for a read; the text of the Issue and its comments goes through `Markdown` only. */
export function IssueView(props: {
  read: IssueRead | null;
  /** The PBI's row of the backlog list: undefined = not read yet, null = the list has none, "failed" = the list could not be read. */
  row?: IssueRow;
  /** The flow's record of this PBI when it is an outlier (null otherwise, or when the flow does not hold it). */
  outlier?: FlowOutlier | null;
  onBack: () => void;
  onOpenTask?: (id: string) => void;
  onOpenIssue?: (workspaceId: string, number: number) => void;
  onOpenChange?: (workspaceId: string, number: number) => void;
  /** Something was written from the page: read it again. */
  onChanged?: () => void;
  onError?: (msg: string) => void;
  /** What the answer given from the page permits: held by the page, since the answer box goes away. */
  said?: ReturnType<typeof useAnswered>;
}) {
  const { read } = props;
  // the way back, and the link out beside it when there is one: the head under it stays a title and a line of facts
  const nav = (href: string | null) => (
    <div className="issue-nav">
      <button className="ghost link issue-back" onClick={props.onBack}>
        {t(m.pageBack)}
      </button>
      {href && (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {t(m.pageOpenGithub)}
        </a>
      )}
    </div>
  );
  if (!read) return <div className="issue-page">{nav(null)}<p className="hint">{t(m.loading)}</p></div>;
  if (read.kind === "missing") return <div className="issue-page">{nav(null)}<p className="issue-missing">{t(m.pageMissing)}</p></div>;
  if (read.kind === "failed") return <div className="issue-page">{nav(null)}<p className="issue-missing">{t(m.pageReadFailed, { error: read.error })}</p></div>;
  const { issue, fields, comments, fetchedAt } = read.detail;
  const href = issueHref(issue.url);
  const type = issue.labels.find((l) => l.startsWith("type:"))?.slice("type:".length);
  const labels = issue.labels.filter((l) => !l.startsWith("type:"));
  const status = fields?.Status;
  const priority = fields?.Priority;
  const points = fields?.["Story Points"];
  const sections = issuePageSections(read.detail, props.row, Date.now(), props.outlier ?? null);
  const pulls = pullLinks(read.detail.page?.pulls ?? [], issue.url);
  const onChanged = props.onChanged ?? (() => undefined);
  const onError = props.onError ?? (() => undefined);
  const target = { workspaceId: read.detail.workspaceId, number: issue.number, url: issue.url };
  const asked = typeof props.row === "object" && props.row?.decision ? props.row : null;
  const newestFirst = comments.map((c, i) => ({ c, i })).sort((a, b) => Date.parse(b.c.createdAt) - Date.parse(a.c.createdAt) || b.i - a.i).map((x) => x.c);
  return (
    <div className="issue-page">
      {nav(href)}
      <h2 className="issue-title">
        <span className="issue-num">#{issue.number}</span> {issue.title}
      </h2>
      <div className="issue-facts m">
        {type && <span className="tag issue-type">{type}</span>}
        {status != null && status !== "" && <span>{status}</span>}
        {priority != null && priority !== "" && <span>{priority}</span>}
        {points != null && points !== "" && <span>{t(m.pageSp, { n: String(points) })}</span>}
        {sections.estimate && <span>{sections.estimate}</span>}
        <span>{fetchedAt === null ? t(m.pageNotFetched) : t(m.pageFetched, { time: jstStamp(fetchedAt) })}</span>
      </div>
      {(issue.parent !== null || pulls.length > 0) && (
        <div className="issue-up m">
          {issue.parent !== null && (
            <IssueLink workspaceId={read.detail.workspaceId} number={issue.parent} url="" className="issue-parent">
              {t(m.pageParent, { n: issue.parent })}
            </IssueLink>
          )}
          {pulls.length > 0 && <span>{t(m.pagePulls)}</span>}
          {pulls.map((p) => (
            <GithubLink key={p.number} url={p.href ?? ""}>{t(m.childPull, { n: p.number, state: p.state })}</GithubLink>
          ))}
        </div>
      )}
      {labels.length > 0 && <div className="issue-labels">{labels.map((l) => <span key={l} className="tag">{l}</span>)}</div>}
      <EditToggle target={target} comment={false} onChanged={onChanged} onError={onError} />
      <h3 className="issue-h">{t(m.pageState)}</h3>
      <div className="issue-state">{sections.state.map((line, i) => <div key={i}>{line}</div>)}</div>
      {asked && <Decision item={asked} onAnswered={(item, grantHeads) => { props.said?.add(item, grantHeads); onChanged(); }} onError={onError} />}
      <AnsweredLines lines={props.said?.lines ?? []} />
      {sections.changes.map((c) => (
        <button key={c.number} className="ghost issue-row" data-change={c.number} onClick={() => props.onOpenChange?.(read.detail.workspaceId, c.number)}>
          <span className="issue-row-title">L{c.number}</span>
          <span className="m">{c.state}</span>
        </button>
      ))}
      {sections.judgement && (
        <div className="hint" data-judgement>
          {sections.judgement.outlier && <span className="warn">{t(m.pageOutlier)}</span>}
          {sections.judgement.outlier && " "}
          {sections.judgement.line}
          {sections.judgement.diffs && <div>{sections.judgement.diffs}</div>}
        </div>
      )}
      <h3 className="issue-h">{t(m.pageStageTasks)}</h3>
      {sections.stageTasks.length === 0 && <p className="hint">{t(m.pageNone)}</p>}
      {sections.stageTasks.map((x) => (
        <button key={x.id} className="ghost issue-row" onClick={() => props.onOpenTask?.(x.id)}>
          <span className="issue-row-title">{x.label}</span>
          {x.time && <span className="m">{x.time}</span>}
          <span className="m">{x.status}</span>
        </button>
      ))}
      <h3 className="issue-h">{t(m.pageChildren)}</h3>
      {sections.children.length === 0 && <p className="hint">{t(m.pageNone)}</p>}
      <ChildTasks workspaceId={read.detail.workspaceId} pbiUrl={issue.url} children={sections.children} onOpenChange={props.onOpenChange} />
      <h3 className="issue-h">{t(m.pageBody)}</h3>
      {issue.body.trim() ? <Markdown text={issue.body} /> : <p className="hint">{t(m.pageNoBody)}</p>}
      <h3 className="issue-h">{t(m.pageComments)}</h3>
      <div className="backlog-edit issue-comment-box">
        <CommentBox target={target} onChanged={onChanged} />
      </div>
      {newestFirst.length === 0 && <p className="hint">{t(m.pageNoComments)}</p>}
      {newestFirst.map((c) => (
        <div key={c.id} className="issue-comment">
          <div className="m">{stamp(c.createdAt)}</div>
          <Markdown text={c.body} />
        </div>
      ))}
    </div>
  );
}

/** One Issue of a Workspace's backlog as a page: `/backlog/<workspace id>/<number>`, read from what Switchboard stores. */
export function IssuePage(props: { workspaceId: string; number: number; workspaces: Workspace[]; onBack: () => void; onOpenTask: (id: string) => void; onOpenIssue: (workspaceId: string, number: number) => void; onOpenChange: (workspaceId: string, number: number) => void; onError: (msg: string) => void }) {
  const [read, setRead] = useState<IssueRead | null>(null);
  const [row, setRow] = useState<IssueRow>(undefined);
  const [outlier, setOutlier] = useState<FlowOutlier | null>(null);
  // the read that counts: an answer to an earlier one, or to another number's, is dropped
  const latest = useRef(0);
  const said = useAnswered();
  const { workspaceId, number, onError } = props;
  /** `again`: after a write — what is on screen stays until the new read arrives, and a read that fails leaves it. */
  const load = useCallback(
    (again: boolean) => {
      const mine = ++latest.current;
      const live = () => latest.current === mine;
      const failed = (e: { message?: string }) => onError(t(m.readIssueFailed, { n: number, error: String(e.message ?? e) }));
      api
        .backlogIssuePage(workspaceId, number)
        .then((detail) => {
          if (!live()) return;
          setRead({ kind: "issue", detail });
          // only an outlier's difference line needs the flow (its one-hour hold); a read that fails or misses leaves the line out
          const j = detail.page?.judgement;
          if (j?.kind === "judged" && j.outlier)
            api
              .flow(false)
              .then((v) => live() && setOutlier(outlierOf(v, workspaceId, number, detail.issue.url)))
              .catch(() => undefined);
        })
        .catch((e: { status?: number; message?: string }) => {
          if (!live()) return;
          if (again) failed(e);
          else setRead(e.status === 404 ? { kind: "missing" } : { kind: "failed", error: String(e.message ?? e) });
        });
      // the row is the list's own (computing one needs the whole list), so it comes after the page and fills the state in
      api
        .backlog()
        .then((b) => live() && setRow(b.items.find((i) => i.workspaceId === workspaceId && i.number === number) ?? null))
        .catch((e: { message?: string }) => {
          if (!live()) return;
          // a row read before stays; with none yet (the write came first) the state says the list could not be read
          setRow((r) => (r === undefined ? "failed" : r));
          if (again) failed(e);
        });
    },
    [workspaceId, number, onError],
  );
  useEffect(() => {
    setRead(null);
    setRow(undefined);
    setOutlier(null);
    load(false);
    return () => {
      latest.current++;
    };
    // another number only: `load` also changes with `onError`, which must not empty the page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, number]);
  const keptHere = (id: string) => props.workspaces.find((w) => w.id === id)?.backlog === "switchboard";
  return (
    <KeptHere.Provider value={keptHere}>
      <main className="main issue-main">
        <IssueView read={read} row={row} outlier={outlier} onBack={props.onBack} onOpenTask={props.onOpenTask} onOpenIssue={props.onOpenIssue} onOpenChange={props.onOpenChange} onChanged={() => load(true)} onError={onError} said={said} />
      </main>
    </KeptHere.Provider>
  );
}
