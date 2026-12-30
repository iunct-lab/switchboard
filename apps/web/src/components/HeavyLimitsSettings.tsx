import { useEffect, useState, type ReactNode } from "react";
import type { HeavyLimits, HeavyLimitsPatch } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import type { NumberField } from "./Settings.tsx";

/** Why a value cannot be saved, or null when it can: the slots are a whole number of 1 or more, the memory floor 0 or more (the daemon refuses the rest). */
export function heavyLimitsError(patch: HeavyLimitsPatch): string | null {
  const { max, minFreeMb } = patch;
  if (typeof max === "number" && !(Number.isInteger(max) && max >= 1)) return t(settings.heavyMaxInvalid, { value: String(max) });
  if (typeof minFreeMb === "number" && !(Number.isFinite(minFreeMb) && minFreeMb >= 0)) return t(settings.heavyMinFreeInvalid, { value: String(minFreeMb) });
  return null;
}

type Common = { Field: typeof NumberField; reset: (onClick: () => Promise<void>) => ReactNode };

/** The card's body: the two boxes and 「既定に戻す」, or why the file does not read and nothing to press. */
export function HeavyLimitsFields(props: Common & { limits: HeavyLimits | null; unreadable: string | null; error: string | null; disabled: boolean; onSave: (patch: HeavyLimitsPatch) => Promise<void>; onInvalid: (why: string) => void }) {
  const { Field, limits: v } = props;
  // the text carries the file's path: it breaks anywhere, or a phone's width is run over
  if (props.unreadable) return <div role="alert" className="hint warn" style={{ overflowWrap: "anywhere" }}>{props.unreadable}</div>;
  if (!v) return <div className="muted">{t(settings.loading)}</div>;
  const send = async (patch: HeavyLimitsPatch) => {
    const why = heavyLimitsError(patch);
    if (why) props.onInvalid(why);
    else await props.onSave(patch);
  };
  return (
    <>
      <div className="muted">{t(settings.heavyHint)}</div>
      <Field label={t(settings.heavyMax)} unit={t(settings.unitItems)} min={1} value={v.max} def={v.defaults.max} disabled={props.disabled} onSave={(n) => send({ max: n })} />
      <Field label={t(settings.heavyMinFree)} unit="MB" min={0} value={v.minFreeMb} def={v.defaults.minFreeMb} disabled={props.disabled} onSave={(n) => send({ minFreeMb: n })} />
      {props.error && <div role="alert" className="hint warn">{props.error}</div>}
      {props.reset(() => send({ max: null, minFreeMb: null }))}
    </>
  );
}

/**
 * Settings → 自動で進める → 重い処理の枠: the limits of this machine's heavy-process slots. Its own API, not the daemon's
 * settings: the values are in `heavy.json`, read when the screen opens. A file that does not read is said in the card only.
 */
export function HeavyLimitsSettings(props: Common & { onError: (msg: string) => void }) {
  const [limits, setLimits] = useState<HeavyLimits | null>(null);
  const [unreadable, setUnreadable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.heavyLimits().then(setLimits).catch((e) => setUnreadable(String((e as Error).message ?? e)));
  }, []);
  const save = async (patch: HeavyLimitsPatch) => {
    setError(null);
    setSaving(true);
    try {
      setLimits(await api.updateHeavyLimits(patch));
    } catch (e) {
      props.onError(String((e as Error).message ?? e));
    } finally {
      setSaving(false);
    }
  };
  return <HeavyLimitsFields Field={props.Field} reset={props.reset} limits={limits} unreadable={unreadable} error={error} disabled={saving} onSave={save} onInvalid={setError} />;
}
