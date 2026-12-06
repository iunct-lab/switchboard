import { expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EventsArchiveCard, eventsArchiveDaysError } from "./components/EventsArchiveCard.tsx";
import { NumberField } from "./components/Settings.tsx";

type FieldProps = Parameters<typeof import("./components/Settings.tsx").NumberField>[0];

/** A stand-in for NumberField that keeps the props the card gave it, so a test can press its save. */
function render(onSave: (n: number) => Promise<void>, shown: { field?: FieldProps } = {}, real = false) {
  const Field = real ? NumberField : (p: FieldProps): ReactNode => {
    shown.field = p;
    return createElement("label", { className: "num-field" }, createElement("input", { type: "number", "aria-label": p.label, value: p.value, min: p.min, readOnly: true }), createElement("span", null, p.unit), createElement("span", null, `既定 ${p.def} ${p.unit}`));
  };
  const Card = (p: { title: string; children: ReactNode }): ReactNode => createElement("section", { "aria-label": p.title }, p.children);
  return renderToStaticMarkup(createElement(EventsArchiveCard, { value: 14, def: 30, disabled: false, Field: Field as never, Card, onSave, reset: createElement("button", null, "既定に戻す") }));
}

test("the card shows the current days in a box named by its title, the default, and that a longer value does not bring back moved bodies", () => {
  const h = render(async () => undefined, {}, true); // the real NumberField, as the screen draws it
  expect(h).toContain('aria-label="会話の本文を手元に置く日数"');
  expect(h).toContain('value="14"');
  expect(h).toContain('min="1"');
  expect(h).toContain("既定 30 日");
  expect(h).toContain("この日数を過ぎると S3 に移り");
  expect(h).toContain("利用者の言葉など）が残ります");
  expect(h).toContain("既に移した本文は戻りません");
  expect(h).toContain("既定に戻す");
});

test("0, 1.5 and negative days are stopped with their reason and never sent; a whole number of 1 or more is sent", async () => {
  const sent: number[] = [];
  const shown: { field?: FieldProps } = {};
  render(async (n) => void sent.push(n), shown);
  for (const bad of [0, 1.5, -3]) await shown.field!.onSave(bad);
  expect(sent).toEqual([]);
  await shown.field!.onSave(7);
  expect(sent).toEqual([7]);
  expect(eventsArchiveDaysError(0)).toBe("1 以上の整数で入れてください（0 は保存しませんでした）");
  expect(eventsArchiveDaysError(1.5)).toContain("1.5 は保存しませんでした");
  expect(eventsArchiveDaysError(1)).toBeNull();
});
