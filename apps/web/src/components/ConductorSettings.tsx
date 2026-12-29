import type { ConductorSettings as ConductorValues } from "@switchboard/protocol";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import type { NumberField } from "./Settings.tsx";

/** Settings → ランナー → 指揮の会話: when the conversation goes on in a new session, and how much its turns are given. */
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
    </>
  );
}
