import { useEffect, useRef, useState } from "react";
import type { ReportRow } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { artifactMeta, reportMeta, type AcrossQuery } from "../reports.ts";
import { ArtifactBody, UNDO_MS } from "./Artifacts.tsx";
import { t } from "../i18n.ts";
import { insights as m } from "../i18n/insights.ts";

/** Rows read at a time; a full page offers さらに表示. */
const PAGE = 50;
/** How many rows show before 残り N 件: the newest; a list of 50 pushed Insights' other sections seven screens down on a phone. */
const SHOWN = 5;

/**
 * The レポート section of Insights: every task's HTML artifacts — or, switched to すべての成果物, every artifact
 * — newest first, opened in place with the same sandboxed body as a Task's 成果物 tab; × removes with 元に戻す,
 * and a row leads to its Task's 成果物 tab. The words typed filter on the daemon, so rows not read yet are found too.
 */
export function Reports(props: { /** The header's Workspace scope (null = all). The band of pinned reports is not scoped, so a report pinned here appears in the band whatever the scope. */ workspaceScope: string | null; scope: "reports" | "all"; onScope: (scope: "reports" | "all") => void; openId?: string; onOpenTask: (taskId: string, artifactId: string) => void; onError: (msg: string) => void; /** a report was pinned, unpinned or removed here: Insights' band is read again */ onPinsChanged?: () => void }) {
  const [rows, setRows] = useState<ReportRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [shown, setShown] = useState(SHOWN);
  const [q, setQ] = useState("");
  const [term, setTerm] = useState(""); // q, once typing pauses
  const seq = useRef(0); // a read from the top that a newer one replaced is dropped, its failure too
  const [moreBusy, setMoreBusy] = useState(false);
  const moreBusyRef = useRef(false); // two presses before a render both see the state false
  const [sel, setSel] = useState<string | null>(props.openId ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [undo, setUndo] = useState<ReportRow | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const all = props.scope === "all";
  const workspaceId = props.workspaceScope ?? undefined;
  // other words, the other scope or another Workspace: a new list, folded again to its first rows
  useEffect(() => setShown(SHOWN), [term, all, workspaceId]);
  // what is on screen now: a read that a × or 元に戻す starts after the scope or the words changed uses these, not its render's
  const now = useRef({ all, term, workspaceId });
  now.current = { all, term, workspaceId };
  const read = (o: AcrossQuery) => {
    const scoped = { ...o, workspaceId: now.current.workspaceId };
    return now.current.all ? api.allArtifacts(scoped) : api.reports(scoped);
  };
  /** Read from the top with the current words and scope; null when a newer read replaced this one (also when it failed). */
  const load = async () => {
    const n = ++seq.current;
    let list: ReportRow[];
    try {
      list = await read({ limit: PAGE, q: now.current.term });
    } catch (e) {
      if (n !== seq.current) return null;
      throw e;
    }
    if (n !== seq.current) return null;
    setRows(list);
    setMore(list.length === PAGE);
    return list;
  };
  /** One page after the last row; one at a time, so a second press cannot add the same page twice. */
  const loadMore = async () => {
    const last = rows?.[rows.length - 1];
    if (!last || moreBusyRef.current) return;
    const n = seq.current;
    moreBusyRef.current = true;
    setMoreBusy(true);
    try {
      const list = await read({ limit: PAGE, q: now.current.term, before: last.id });
      if (n !== seq.current) return;
      setRows((r) => [...(r ?? []), ...list]);
      setShown(Number.MAX_SAFE_INTEGER); // さらに表示 is pressed with every row shown: the next page shows too
      setMore(list.length === PAGE);
    } catch (e) {
      if (n === seq.current) setErr(t(m.moreFailed, { error: String((e as Error).message ?? e) }));
    } finally {
      moreBusyRef.current = false;
      setMoreBusy(false);
    }
  };
  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    setErr(null);
    load().then(
      (list) => list && setSel((s) => (s && list.some((r) => r.id === s) ? s : (list[0]?.id ?? null))),
      (e) => {
        setRows([]);
        setMore(false);
        setErr(t(all ? m.readArtifactsFailed : m.readReportsFailed, { error: String((e as Error).message ?? e) }));
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again when the scope, the Workspace or the words change; openId changes select below
  }, [props.scope, term, workspaceId]);
  useEffect(
    () => () => {
      seq.current++;
      clearTimeout(undoTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (props.openId) setSel(props.openId);
  }, [props.openId]);

  /** 留める / 外す on a report (not in すべての成果物): the list is read again, then the band; a failure stays on the line below the list. */
  const pin = async (r: ReportRow) => {
    setErr(null);
    try {
      if (r.pinnedAt === null) await api.pinArtifact(r.id);
      else await api.unpinArtifact(r.id);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
      return;
    }
    try {
      await load();
    } catch (e) {
      setErr(t(m.reloadFailed, { error: String((e as Error).message ?? e) }));
    }
    props.onPinsChanged?.();
  };
  const remove = async (r: ReportRow) => {
    setErr(null);
    try {
      await api.removeArtifact(r.id);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
      return;
    }
    props.onPinsChanged?.();
    // removed: 元に戻す is on offer from here, even if the list cannot be read again
    setUndo(r);
    clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
    try {
      const list = await load();
      if (list && sel === r.id) setSel(list[0]?.id ?? null);
    } catch (e) {
      setErr(t(m.reloadFailed, { error: String((e as Error).message ?? e) }));
    }
  };
  const restore = async () => {
    if (!undo) return;
    const r = undo;
    setUndo(null);
    clearTimeout(undoTimer.current);
    try {
      await api.restoreArtifact(r.id);
      props.onPinsChanged?.();
      await load();
      setSel(r.id);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };

  const current = rows?.find((r) => r.id === sel) ?? null;
  return (
    <section className="card reports">
      <div className="row head">
        <h5>{t(m.reports)}</h5>
        <div className="reports-scope">
          <button className="ghost" aria-pressed={!all} onClick={() => props.onScope("reports")}>
            {t(m.reportsHtml)}
          </button>
          <button className="ghost" aria-pressed={all} onClick={() => props.onScope("all")}>
            {t(m.allArtifacts)}
          </button>
        </div>
      </div>
      <input className="reports-q" type="search" aria-label={t(m.filterLabel)} placeholder={t(m.filterPlaceholder)} value={q} onChange={(e) => setQ(e.target.value)} />
      {rows === null && !err && <div className="muted">{t(m.loading)}</div>}
      {rows && rows.length === 0 && !err && <div className="muted">{term ? t(m.noMatchArtifacts, { term }) : all ? t(m.emptyAll) : t(m.emptyReports)}</div>}
      {rows && rows.length > 0 && (
        <div role="tablist" aria-label={all ? t(m.allArtifacts) : t(m.reports)}>
          {rows.slice(0, shown).map((r) => (
            <div key={r.id} className={`row${r.id === sel ? " on" : ""}`}>
              <button role="tab" aria-selected={r.id === sel} className="ghost t" onClick={() => setSel(r.id)} title={r.source}>
                {r.title}
              </button>
              <span className="m">{all ? artifactMeta(r) : reportMeta(r)}</span>
              {!all && (
                <button className="ghost" data-pin={r.pinnedAt === null ? "pin" : "unpin"} onClick={() => void pin(r)}>
                  {t(r.pinnedAt === null ? m.pin : m.unpin)}
                </button>
              )}
              <button className="ghost" onClick={() => props.onOpenTask(r.taskId, r.id)} title={t(m.openOnTabTitle, { title: r.taskTitle })}>
                {t(m.openTask)}
              </button>
              <button className="art-x" aria-label={t(m.removeLabel, { title: r.title })} title={t(m.remove)} onClick={() => remove(r)}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {rows && rows.length > shown && (
        <button className="ghost" onClick={() => setShown(rows.length)}>
          {t(m.showRest, { n: rows.length - shown })}
        </button>
      )}
      {more && rows && shown >= rows.length && (
        <button className="ghost" disabled={moreBusy} onClick={() => void loadMore()}>
          {t(m.showMore)}
        </button>
      )}
      {err && (
        <div className="warn" role="alert">
          {err}
        </div>
      )}
      {undo && (
        <div className="hint art-undo" role="status">
          {t(m.removed, { title: undo.title })}
          <button className="ghost" onClick={restore}>
            {t(m.undo)}
          </button>
        </div>
      )}
      {current && <ArtifactBody key={`${current.id}:${current.updatedAt}`} a={current} shown onRefreshed={() => load().catch((e) => setErr(t(m.reloadFailed, { error: String((e as Error).message ?? e) })))} />}
    </section>
  );
}
