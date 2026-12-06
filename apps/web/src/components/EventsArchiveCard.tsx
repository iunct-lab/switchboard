import { useEffect, useState, type ReactNode } from "react";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import type { NumberField } from "./Settings.tsx";

/** Why a number of days cannot be saved, or null when it can: a whole number of 1 or more (the daemon refuses the rest). */
export function eventsArchiveDaysError(n: number): string | null {
  return Number.isInteger(n) && n >= 1 ? null : t(settings.eventsArchiveInvalid, { value: String(n) });
}

/**
 * Settings → このアプリ → 会話の本文を手元に置く日数: how long a finished Task's conversation bodies stay on this machine before
 * the daily export moves them to S3. A value the daemon would refuse is stopped here with its reason, not sent.
 */
export function EventsArchiveCard(props: { value: number; def: number; disabled: boolean; Field: typeof NumberField; Card: (p: { title: string; children: ReactNode }) => ReactNode; onSave: (days: number) => Promise<void>; reset: ReactNode }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [props.value]); // a saved or reset value clears a refusal from before it
  const { Field, Card } = props;
  return (
    <Card title={t(settings.eventsArchive)}>
      <Field
        label={t(settings.eventsArchive)}
        unit={t(settings.unitDays)}
        value={props.value}
        def={props.def}
        min={1}
        disabled={props.disabled}
        onSave={async (n) => {
          const why = eventsArchiveDaysError(n);
          setError(why);
          if (!why) await props.onSave(n);
        }}
      />
      <div className="hint">{t(settings.eventsArchiveHint)}</div>
      {error && <div role="alert" className="hint warn">{error}</div>}
      {props.reset}
    </Card>
  );
}
