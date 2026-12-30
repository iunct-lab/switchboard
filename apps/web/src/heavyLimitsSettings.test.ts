import { expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HeavyLimits, HeavyLimitsPatch } from "@switchboard/protocol";
import { HeavyLimitsFields, heavyLimitsError } from "./components/HeavyLimitsSettings.tsx";
import { NumberField } from "./components/Settings.tsx";

type FieldProps = Parameters<typeof NumberField>[0];
type ViewProps = Parameters<typeof HeavyLimitsFields>[0];

const LIMITS: HeavyLimits = { max: 3, minFreeMb: 768, defaults: { max: 1, minFreeMb: 1536 } };

/** The card's body with the given state; `reset` keeps the press of 「既定に戻す」 so a test can make it. */
function render(over: Partial<ViewProps> = {}, pressed: { reset?: () => Promise<void> } = {}): string {
  const reset = (onClick: () => Promise<void>): ReactNode => {
    pressed.reset = onClick;
    return createElement("button", null, "既定に戻す");
  };
  return renderToStaticMarkup(createElement(HeavyLimitsFields, { limits: LIMITS, unreadable: null, error: null, disabled: false, Field: NumberField, reset, onSave: async () => undefined, onInvalid: () => undefined, ...over }));
}

test("the boxes show the values in force and their defaults", () => {
  const h = render();
  expect(h).toContain("待っている処理にもすぐ効き、動いている処理は止めません");
  expect(h).toMatch(/aria-label="同時に動かす重い処理の上限"[^>]* value="3"/);
  expect(h).toContain("既定 1 件");
  expect(h).toMatch(/aria-label="始めるのに要る空きメモリ"[^>]* value="768"/);
  expect(h).toContain("既定 1536 MB");
  expect(h).toContain("既定に戻す");
});

test("a file that does not read shows its text in the card, with no box and no reset", () => {
  const h = render({ limits: null, unreadable: "/home/dev/.config/ops-kit/heavy.json: JSON として読めません（x）" });
  expect(h).toContain("heavy.json: JSON として読めません");
  expect(h).toContain('role="alert"');
  expect(h).not.toContain("<input");
  expect(h).not.toContain("<button");
});

test("「既定に戻す」 sends null for both limits", async () => {
  const sent: HeavyLimitsPatch[] = [];
  const pressed: { reset?: () => Promise<void> } = {};
  render({ onSave: async (p) => void sent.push(p) }, pressed);
  await pressed.reset!();
  expect(sent).toEqual([{ max: null, minFreeMb: null }]);
});

test("each box sends only its own limit; a value the daemon would refuse is not sent and says why", async () => {
  const sent: HeavyLimitsPatch[] = [];
  const said: string[] = [];
  const fields: FieldProps[] = [];
  const Field = (p: FieldProps): ReactNode => (fields.push(p), null);
  render({ Field: Field as never, onSave: async (p) => void sent.push(p), onInvalid: (m) => said.push(m) });
  const [max, free] = fields;
  for (const bad of [0, 1.5]) await max!.onSave(bad);
  await free!.onSave(-1);
  expect(sent).toEqual([]);
  expect(said).toEqual([heavyLimitsError({ max: 0 })!, heavyLimitsError({ max: 1.5 })!, heavyLimitsError({ minFreeMb: -1 })!]);
  expect(said[0]).toBe("1 以上の整数で入れてください（0 は保存しませんでした）");
  expect(said[2]).toBe("0 以上の数で入れてください（-1 は保存しませんでした）");
  await max!.onSave(2);
  await free!.onSave(0);
  expect(sent).toEqual([{ max: 2 }, { minFreeMb: 0 }]);
});
