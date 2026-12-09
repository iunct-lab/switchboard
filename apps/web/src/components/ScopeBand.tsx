import { useEffect, useRef, useState, type ReactNode } from "react";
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

/** The chips do not fit their strip: the strip scrolls sideways and the 「▾」 is drawn at its right. */
export function chipsOverflow(box: { scrollWidth: number; clientWidth: number }): boolean {
  return box.scrollWidth > box.clientWidth + 1;
}

/** The strip's sideways position after a wheel turn: a vertical turn over chips that do not fit moves them along, clamped to the strip; null leaves the wheel to the page. */
export function wheelScrollLeft(box: { scrollLeft: number; scrollWidth: number; clientWidth: number }, deltaX: number, deltaY: number): number | null {
  if (!chipsOverflow(box) || Math.abs(deltaY) <= Math.abs(deltaX)) return null;
  return Math.min(Math.max(box.scrollLeft + deltaY, 0), box.scrollWidth - box.clientWidth);
}

/** The 「▾」 is drawn on the PC band only, and only while the chips overflow. */
export function scopeMoreShown(place: "top" | "bottom", overflow: boolean): boolean {
  return place === "top" && overflow;
}

/** The open list of every choice: a row per choice, the picked one marked by aria-pressed. Pressing a row picks it. */
export function ScopeList(props: { options: ScopeOption[]; scope: Scope; onPick: (id: Scope) => void }) {
  return (
    <div className="scope-list" role="group" aria-label="Workspace">
      {props.options.map((o) => (
        <button key={o.id ?? ""} className="scope-pick" data-scope={o.id ?? ""} aria-pressed={o.id === props.scope} onClick={() => props.onPick(o.id)}>
          <span className="t">{o.name}</span>
          {o.count > 0 && <span className="scope-needs">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** The 「▾」 beside the chips: it opens the list of every choice; a press outside it or Escape closes the list. */
export function ScopeMore(props: { options: ScopeOption[]; scope: Scope; onScope: (s: Scope) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className="scope-more-box" ref={box}>
      <button className="scope-more" aria-expanded={open} aria-haspopup="true" title={t(app.scopeMoreTitle)} onClick={() => setOpen((o) => !o)}>▾</button>
      {open && <ScopeList options={props.options} scope={props.scope} onPick={(id) => { props.onScope(id); setOpen(false); }} />}
    </div>
  );
}

/** The strip that holds the chips; it keeps the picked one in view, and on the PC band it measures whether the chips overflow (the 「▾」 and the wheel depend on it). The band around it has no hooks, so a test can call it as a function. */
function ScopeChips(props: { scope: Scope; count: number; place: "top" | "bottom"; options: ScopeOption[]; onScope: (s: Scope) => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => keepPickedInView(box.current), [props.scope, props.count]);
  useEffect(() => {
    const el = box.current;
    if (props.place !== "top" || !el) return;
    const measure = () => setOverflow(chipsOverflow(el));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // React's onWheel is passive, so only a native listener can keep the page from scrolling too
    const wheel = (e: WheelEvent) => {
      const left = wheelScrollLeft(el, e.deltaX, e.deltaY);
      if (left === null) return;
      el.scrollLeft = left;
      e.preventDefault();
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener("wheel", wheel); };
  }, [props.place, props.count]);
  return (
    <>
      <div className="scope-chips" role="group" aria-label="Workspace" ref={box}>{props.children}</div>
      {scopeMoreShown(props.place, overflow) && <ScopeMore options={props.options} scope={props.scope} onScope={props.onScope} />}
    </>
  );
}

/**
 * The Workspace scope as a row of chips: all, then each shown Workspace in the registration order, one press each. The band is
 * drawn twice by App: `top` under the header (PC) and `bottom` above the lower bar (phone); CSS shows one of them. The top one
 * also shows the picked Workspace's path, 「ターミナル」 and 設定 at its right (`WorkspaceBand` inline), and, when the chips do
 * not fit, a 「▾」 that lists every choice.
 */
export function ScopeBand(props: { options: ScopeOption[]; scope: Scope; onScope: (s: Scope) => void; /** live Tasks per Workspace (`liveCountByWorkspace`) */ live?: Map<string | null, number>; /** the picked Workspace; null for all */ workspace: Workspace | null; /** absent = this daemon cannot open a shell */ onOpenTerminal?: (workspaceId: string) => void; onOpenSettings: (workspaceId: string) => void; place: "top" | "bottom" }) {
  return (
    <div className={`scope-band ${props.place}`}>
      <ScopeChips scope={props.scope} count={props.options.length} place={props.place} options={props.options} onScope={props.onScope}>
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
