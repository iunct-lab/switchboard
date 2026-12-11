import { useEffect, useState, type ComponentProps } from "react";
import type { ReportRow } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { bandOf, writeLastPage } from "../insightsPages.ts";
import { ArtifactBody } from "./Artifacts.tsx";
import { Evals } from "./Evals.tsx";
import { t } from "../i18n.ts";
import { insights as m } from "../i18n/insights.ts";

type EvalsProps = ComponentProps<typeof Evals>;

/**
 * Insights with its band of pinned reports on top (no band when none is pinned in the header's Workspace). A pinned
 * report opened from the band is the whole screen below the band, in the same body as a Task's 成果物; otherwise the
 * Insights screen as it was, with the band above it.
 */
export function Insights(props: Omit<EvalsProps, "lead" | "onPinsChanged"> & { page: string | null; onPage: (id: string | null) => void; onPageGone: () => void }) {
  const { page, onPage, onPageGone, workspaceScope, ...evals } = props;
  // null while the first read is out; a failed read is an empty list (the list is still there)
  const [pins, setPins] = useState<ReportRow[] | null>(null);
  const [pinsRev, setPinsRev] = useState(0);
  useEffect(() => {
    let live = true;
    api.pinnedReports(workspaceScope ?? undefined).then(
      (r) => live && setPins(r),
      () => live && setPins([]),
    );
    return () => {
      live = false;
    };
  }, [workspaceScope, pinsRev]);

  const pageRow = page !== null && pins !== null ? (pins.find((r) => r.id === page) ?? null) : null;
  // a page that is not pinned in this scope (unpinned, removed, another Workspace) is the list: the view itself goes back to
  // the list without a history entry, so back does not stop on it and the address never names a screen other than the one shown
  const pageMissing = page !== null && pins !== null && pageRow === null;
  useEffect(() => {
    if (pageMissing) onPageGone();
  }, [pageMissing]);
  // the page shown is the one Insights' header button opens next; the list is remembered only when 一覧 is pressed, so a page
  // the scope hides is opened again once the scope shows it
  const shownId = pageRow?.id ?? null;
  useEffect(() => {
    if (shownId !== null) writeLastPage(shownId);
  }, [shownId]);
  const open = (id: string | null) => {
    if (id === null) writeLastPage(null);
    onPage(id);
  };

  const band = bandOf(pins ?? [], shownId, t(m.bandList));
  const bandNode =
    band.length > 0 ? (
      <nav className="insights-band" aria-label={t(m.bandLabel)}>
        {band.map((b) => (
          <button key={b.id ?? "list"} className={`ghost insights-band-item${b.current ? " on" : ""}`} aria-current={b.current ? "page" : undefined} title={b.title} onClick={() => open(b.id)}>
            {b.title}
          </button>
        ))}
      </nav>
    ) : null;

  if (page !== null && (pins === null || pageRow !== null)) {
    return (
      <main className="main insights-paged">
        {bandNode}
        {pageRow ? (
          <ArtifactBody key={`${pageRow.id}:${pageRow.updatedAt}`} a={pageRow} shown page onRefreshed={() => setPinsRev((n) => n + 1)} />
        ) : (
          <div className="muted">{t(m.loading)}</div>
        )}
      </main>
    );
  }
  return <Evals {...evals} workspaceScope={workspaceScope} lead={bandNode} onPinsChanged={() => setPinsRev((n) => n + 1)} />;
}
