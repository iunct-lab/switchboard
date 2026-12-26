import type { ReactNode } from "react";
import type { BacklogItem } from "@switchboard/protocol";
import { derivedRows } from "../backlogView.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";

/**
 * The rows of the requests with PBIs (the list's card and the board's column): the ones to look at always, the others
 * folded under their count. Whether the fold is open is not kept.
 */
export function DerivedRows(props: { items: BacklogItem[]; row: (item: BacklogItem) => ReactNode }) {
  const { look, rest } = derivedRows(props.items);
  return (
    <>
      {look.map(props.row)}
      {rest.length > 0 && (
        <details className="backlog-derived-rest">
          <summary className="hint">{t(m.derivedRest, { n: rest.length })}</summary>
          {rest.map(props.row)}
        </details>
      )}
    </>
  );
}
