import { useEffect, useState } from "react";
import type { BacklogIssueDetail, ChangeDiff } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { changeMarks, changeStateLabel, mergedPair, short } from "../changes.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { jstStamp } from "../time.ts";
import { IssueLink } from "./BacklogOwner.tsx";
import { Markdown } from "./Markdown.tsx";

/** What the page shows of one read: the change, nothing stored under that number (404), or a read that failed. */
export type ChangeRead = { kind: "change"; detail: BacklogIssueDetail } | { kind: "missing" } | { kind: "failed"; error: string };

const stamp = (iso: string): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : jstStamp(at);
};

/** One changed file: its name and `+n −m`; a file over the fold limit starts closed. The patch scrolls inside the file, not the page. */
function ChangeFile(props: { file: ChangeDiff["files"][number] }) {
  const f = props.file;
  return (
    <details className="change-file" open={!f.folded} data-folded={f.folded ? "" : undefined}>
      <summary className="change-file-head">
        <span className="change-path">
          {f.oldPath !== null && <span className="hint">{t(m.changeDiffRenamed, { old: f.oldPath })} </span>}
          {f.path}
        </span>
        <span className="m">
          +{f.additions} −{f.deletions}
        </span>
      </summary>
      {f.folded && <p className="hint">{t(m.changeDiffFolded, { n: String(f.additions + f.deletions) })}</p>}
      <pre className="change-patch">
        {patchLineClasses(f.patch.split("\n")).map(([line, cls], i) => (
          <span key={i} className={cls}>
            {line}
            {"\n"}
          </span>
        ))}
      </pre>
    </details>
  );
}

/**
 * Each patch line with its class: before the first hunk (`@@`) the lines are the file's headers (`diff --git`, `---`, `+++`)
 * and are not coloured; inside a hunk a line is added (`+`), removed (`-`) or context, whatever follows the sign (`--- x`
 * is a removed `-- x`).
 */
export function patchLineClasses(lines: string[]): Array<[string, string]> {
  let inHunk = false;
  return lines.map((line) => {
    if (line.startsWith("@@")) {
      inHunk = true;
      return [line, "dl hunk"];
    }
    if (inHunk && line.startsWith("+")) return [line, "dl add"];
    if (inHunk && line.startsWith("-")) return [line, "dl del"];
    return [line, "dl"];
  });
}

/**
 * The page's content for a read: the head (its number, title, state, head → base and the tips now), the marks merge-gate counts,
 * the Tasks it closes with their PBIs, the body, the diff, and every comment newest first. The text goes through `Markdown` only.
 */
export function ChangeView(props: { read: ChangeRead | null; onBack: () => void }) {
  const { read } = props;
  const nav = (
    <div className="issue-nav">
      <button className="ghost link issue-back" onClick={props.onBack}>
        {t(m.pageBack)}
      </button>
    </div>
  );
  if (!read) return <div className="issue-page change-page">{nav}<p className="hint">{t(m.loading)}</p></div>;
  if (read.kind === "missing") return <div className="issue-page change-page">{nav}<p className="issue-missing">{t(m.changeMissing)}</p></div>;
  if (read.kind === "failed") return <div className="issue-page change-page">{nav}<p className="issue-missing">{t(m.pageReadFailed, { error: read.error })}</p></div>;
  const { issue, workspaceId, comments, changeRefs, changeTasks, diff } = read.detail;
  const change = issue.change;
  if (!change) return <div className="issue-page change-page">{nav}<p className="issue-missing">{t(m.changeMissing)}</p></div>;
  const marks = changeMarks(comments, changeRefs);
  const merged = mergedPair(change);
  const ci = { pass: t(m.ciPass), fail: t(m.ciFail), stale: t(m.ciStale) } as const;
  const newestFirst = comments.map((c, i) => ({ c, i })).sort((a, b) => Date.parse(b.c.createdAt) - Date.parse(a.c.createdAt) || b.i - a.i).map((x) => x.c);
  return (
    <div className="issue-page change-page" data-change={issue.number}>
      {nav}
      <h2 className="issue-title">
        <span className="issue-num">L{issue.number}</span> {issue.title}
      </h2>
      <div className="issue-facts m">
        <span>{changeStateLabel({ state: issue.state, mergeCommit: change.mergeCommit })}</span>
        <span>
          {change.head} → {change.base}
        </span>
        <span>{stamp(issue.updatedAt)}</span>
      </div>
      <div className="hint change-marks">
        head {short(changeRefs?.head)} · base {short(changeRefs?.base)}
        {" · "}
        {marks.review ? t(m.latestReview, { runner: marks.review.runner, at: jstStamp(Date.parse(marks.review.at)) }) : t(m.noReview)}
        {" · "}
        {marks.localCi ? ci[marks.localCi] : t(m.noCi)}
        {marks.rechecks.length > 0 && t(m.rechecks, { list: marks.rechecks.join(", ") })}
        {merged && t(m.mergedPair, { pair: merged, base: change.base })}
      </div>
      {changeTasks.length > 0 && (
        <>
          <h3 className="issue-h">{t(m.changeTasks)}</h3>
          {changeTasks.map((x) => (
            <div key={x.number} className="issue-row change-task">
              <IssueLink workspaceId={workspaceId} number={x.number} url="" className="issue-num-link">
                #{x.number}
              </IssueLink>
              <span className="issue-row-title">{x.title}</span>
              {x.parent !== null && (
                <IssueLink workspaceId={workspaceId} number={x.parent} url="" className="issue-parent">
                  {t(m.pageParent, { n: x.parent })}
                </IssueLink>
              )}
            </div>
          ))}
        </>
      )}
      <h3 className="issue-h">{t(m.pageBody)}</h3>
      {issue.body.trim() ? <Markdown text={issue.body} /> : <p className="hint">{t(m.pageNoBody)}</p>}
      <h3 className="issue-h">{t(m.changeDiff)}</h3>
      {diff?.error && <p className="issue-missing">{t(m.changeDiffError, { error: diff.error })}</p>}
      {diff && !diff.error && diff.files.length === 0 && <p className="hint">{t(m.changeDiffNone)}</p>}
      {diff?.files.map((f, i) => <ChangeFile key={`${i}:${f.path}`} file={f} />)}
      <h3 className="issue-h">{t(m.pageComments)}</h3>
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

/** One local change as a page of its own: `/backlog/<workspace id>/changes/<n>`, read from what Switchboard stores and its checkout. */
export function ChangePage(props: { workspaceId: string; number: number; onBack: () => void }) {
  const [read, setRead] = useState<ChangeRead | null>(null);
  useEffect(() => {
    let live = true;
    setRead(null);
    api.backlogChange(props.workspaceId, props.number).then(
      (detail) => {
        if (live) setRead({ kind: "change", detail });
      },
      (e: { status?: number; message?: string }) => {
        if (live) setRead(e.status === 404 ? { kind: "missing" } : { kind: "failed", error: String(e.message ?? e) });
      },
    );
    return () => {
      live = false;
    };
  }, [props.workspaceId, props.number]);
  return (
    <main className="main issue-main">
      <ChangeView read={read} onBack={props.onBack} />
    </main>
  );
}
