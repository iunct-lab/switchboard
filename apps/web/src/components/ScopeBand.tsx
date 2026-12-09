import { useEffect, useRef, type ReactNode } from "react";
import type { Workspace } from "@switchboard/protocol";
import type { Scope, ScopeOption } from "../scope.ts";
import { t } from "../i18n.ts";
import { app } from "../i18n/app.ts";
import { home } from "../i18n/home.ts";
import { settings } from "../i18n/settings.ts";
import { WorkspaceBand } from "./WorkspaceBand.tsx";

/** A chip's title (hover or long press): its name, then the counts and marks that are not on the chip itself. */
function chipTitle(o: ScopeOption, live?: Map<string | null, number>): string {
  const lines = [o.name];
  if (o.count > 0) lines.push(`${t(app.scopeNeedsTitle)} ${o.count}`);
  if (o.id !== null) lines.push(`${t(app.scopeLiveTitle)} ${live?.get(o.id) ?? 0}`);
  if (o.self) lines.push(t(home.selfTag));
  if (o.devFlowOff) lines.push(t(settings.devFlowOffMark));
  return lines.join("\n");
}

/** Brings the picked chip inside the strip when it is off an edge (scrollIntoView would move the page too). Runs when the scope or the chips change, not on every render: a later render must not pull back a strip the user scrolled. */
function keepPickedInView(box: HTMLDivElement | null): void {
  const chip = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
  if (!box || !chip) return;
  const left = chip.offsetLeft;
  const right = left + chip.offsetWidth;
  if (left < box.scrollLeft) box.scrollLeft = left;
  else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth;
}

/** The strip that holds the chips; it keeps the picked one in view (the band around it has no hooks, so a test can call it as a function). */
function ScopeChips(props: { scope: Scope; count: number; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => keepPickedInView(box.current), [props.scope, props.count]);
  return <div className="scope-chips" role="group" aria-label="Workspace" ref={box}>{props.children}</div>;
}

/**
 * The Workspace scope as a row of chips: all, then each shown Workspace in the registration order, one press each. The band is
 * drawn twice by App: `top` under the header (PC) and `bottom` above the lower bar (phone); CSS shows one of them. The top one
 * also shows the picked Workspace's path, 「ターミナル」 and 設定 at its right (`WorkspaceBand` inline).
 */
export function ScopeBand(props: { options: ScopeOption[]; scope: Scope; onScope: (s: Scope) => void; /** live Tasks per Workspace (`liveCountByWorkspace`) */ live?: Map<string | null, number>; /** the picked Workspace; null for all */ workspace: Workspace | null; /** absent = this daemon cannot open a shell */ onOpenTerminal?: (workspaceId: string) => void; onOpenSettings: (workspaceId: string) => void; place: "top" | "bottom" }) {
  return (
    <div className={`scope-band ${props.place}`}>
      <ScopeChips scope={props.scope} count={props.options.length}>
        {props.options.map((o) => (
          <button key={o.id ?? ""} className="scope-chip" data-scope={o.id ?? ""} aria-pressed={o.id === props.scope} title={chipTitle(o, props.live)} onClick={() => props.onScope(o.id)}>
            <span className="n">{o.name}</span>
            {o.count > 0 && <span className="scope-needs">{o.count}</span>}
          </button>
        ))}
      </ScopeChips>
      {props.place === "top" && props.workspace && <WorkspaceBand inline workspace={props.workspace} onOpenTerminal={props.onOpenTerminal} onOpenSettings={props.onOpenSettings} />}
    </div>
  );
}
