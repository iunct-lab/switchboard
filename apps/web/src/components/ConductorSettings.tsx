import { useState } from "react";
import type { ConductorSettings as ConductorValues } from "@switchboard/protocol";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import type { NumberField } from "./Settings.tsx";

/** Settings → ランナー → 指揮の会話: when the conversation goes on in a new session, how much its turns are given, and when the conductor looks around. */
export function ConductorSettings(props: { value: ConductorValues; def: ConductorValues; disabled: boolean; Field: typeof NumberField; onSave: (patch: Partial<ConductorValues>) => Promise<unknown> }) {
  const { Field, value: v, def: d } = props;
  const save = async (patch: Partial<ConductorValues>) => void (await props.onSave(patch));
  return (
    <>
      <div className="muted">{t(settings.conductorHint)}</div>
      <Field label={t(settings.conductorRotateTokens)} step={1000} min={1000} max={1_000_000} value={v.rotateTokens} def={d.rotateTokens} disabled={props.disabled} onSave={(n) => save({ rotateTokens: n })} />
      <Field label={t(settings.conductorRotateIdle)} unit={t(settings.unitMinutes)} scale={60_000} min={1} max={43_200} value={v.rotateIdleMs} def={d.rotateIdleMs} disabled={props.disabled} onSave={(n) => save({ rotateIdleMs: n })} />
      <Field label={t(settings.conductorSituationBytes)} step={1000} min={2000} max={100_000} value={v.situationBytes} def={d.situationBytes} disabled={props.disabled} onSave={(n) => save({ situationBytes: n })} />
      <Field label={t(settings.conductorRecentExchanges)} min={1} max={50} value={v.recentExchanges} def={d.recentExchanges} disabled={props.disabled} onSave={(n) => save({ recentExchanges: n })} />
      <Field label={t(settings.conductorPatrolEvery)} unit={t(settings.unitHours)} scale={3_600_000} step={0.5} min={0.5} max={24} value={v.patrolEveryMs} def={d.patrolEveryMs} disabled={props.disabled} onSave={(n) => save({ patrolEveryMs: n })} />
      <TimeField label={t(settings.conductorMorningAt)} value={v.morningAt} def={d.morningAt} disabled={props.disabled} onSave={(at) => save({ morningAt: at })} />
      <Field label={t(settings.conductorQuiet)} unit={t(settings.unitHours)} scale={3_600_000} min={1} max={168} value={v.quietMs} def={d.quietMs} disabled={props.disabled} onSave={(n) => save({ quietMs: n })} />
    </>
  );
}

/** A time of day (`HH:MM`), saved on leaving the box or Enter; an emptied box saves nothing. */
function TimeField(props: { label: string; value: string; def: string; disabled: boolean; onSave: (v: string) => Promise<void> }) {
  const [text, setText] = useState<string | null>(null);
  // reads the box itself, not `text`, as the number fields do
  const commit = (typed: string) => {
    setText(null);
    if (typed && typed !== props.value) void props.onSave(typed);
  };
  return (
    <label className="num-field time-field">
      <span className="hint">{props.label}</span>
      <input type="time" aria-label={props.label} value={text ?? props.value} disabled={props.disabled} onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.currentTarget.value)} onKeyDown={(e) => e.key === "Enter" && commit(e.currentTarget.value)} />
      <span className="hint" />
      <span className="muted">{t(settings.defaultValue, { value: props.def })}</span>
    </label>
  );
}
