import { useEffect, useRef, useState } from "react";
import type { Scope, ScopeOption } from "../scope.ts";
import { othersNeeds } from "../scope.ts";
import { t } from "../i18n.ts";
import { app } from "../i18n/app.ts";
import { home } from "../i18n/home.ts";
import { settings } from "../i18n/settings.ts";

/**
 * The header's Workspace scope: a button with the picked name that opens the list of choices, and, while one Workspace is
 * picked, how much 要対応 is outside it. A row is its name with the Workspace's 要対応 and live Task counts; with
 * `onOpenTerminal` it also has 「ターミナル」, a button of its own that opens that Workspace's shell and leaves the scope as it is.
 */
export function ScopePicker(props: { options: ScopeOption[]; scope: Scope; onScope: (s: Scope) => void; onOthers: () => void; /** live Tasks per Workspace (`liveCountByWorkspace`) */ live?: Map<string | null, number>; /** absent = this daemon cannot open a shell */ onOpenTerminal?: (workspaceId: string) => void }) {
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
  const others = othersNeeds(props.options, props.scope);
  const picked = props.options.find((o) => o.id === props.scope) ?? props.options[0];
  return (
    <div className="scope" ref={box}>
      <button className="scope-trigger" aria-label="Workspace" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="scope-name">{picked ? (picked.count > 0 ? `${picked.name} ${picked.count}` : picked.name) : ""}</span>
        <span className="scope-caret" aria-hidden="true" />
      </button>
      {open && (
        <ScopeList options={props.options} scope={props.scope} live={props.live} onPick={(id) => { props.onScope(id); setOpen(false); }} onTerminal={props.onOpenTerminal && ((id) => { props.onOpenTerminal!(id); setOpen(false); })} />
      )}
      {others > 0 && (
        <button className="scope-others" onClick={() => { props.onScope(null); props.onOthers(); }}>
          {t(app.scopeOthers, { n: others })}
        </button>
      )}
    </div>
  );
}

/** The open list: a row per choice. Its 「ターミナル」 is a button beside the row's pick, so pressing it never picks the row. */
export function ScopeList(props: { options: ScopeOption[]; scope: Scope; live?: Map<string | null, number>; onPick: (id: Scope) => void; onTerminal?: (workspaceId: string) => void }) {
  return (
    <div className="scope-list" role="group" aria-label="Workspace">
      {props.options.map((o) => (
        <div key={o.id ?? ""} className={`scope-row ${o.id === props.scope ? "on" : ""}`}>
          <button className="scope-pick" data-scope={o.id ?? ""} aria-pressed={o.id === props.scope} onClick={() => props.onPick(o.id)}>
            <span className="t">{o.name}{o.self && <span className="tag">{t(home.selfTag)}</span>}{o.devFlowOff && <span className="tag" data-dev-flow-off>{t(settings.devFlowOffMark)}</span>}</span>
            {o.count > 0 && <span className="scope-needs" title={t(app.scopeNeedsTitle)}>{o.count}</span>}
            {o.id !== null && <span className="m" title={t(app.scopeLiveTitle)}>{props.live?.get(o.id) ?? 0}</span>}
          </button>
          {o.id !== null && props.onTerminal && (
            <button className="ghost scope-term" title={t(home.wsTerminalTitle, { path: o.path ?? o.name })} onClick={() => props.onTerminal!(o.id!)}>
              {t(home.wsTerminal)}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
