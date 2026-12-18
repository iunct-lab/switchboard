import { expect, test } from "bun:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutoInvestigateToggle } from "./components/SettingsToggles.tsx";

// 「エラーが出たら自動で調査を始める」: the toggle as Settings draws it, and what a click hands on
const noop = () => undefined;

// the tree the component returns (it is a plain function of its props): the first <input> and its props
function inputOf(node: ReactNode): ReactElement<{ onChange: (e: { target: { checked: boolean } }) => void }> | undefined {
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = inputOf(n);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode; onChange?: unknown }>(node)) return undefined;
  if (node.type === "input") return node as ReactElement<{ onChange: (e: { target: { checked: boolean } }) => void }>;
  return inputOf(node.props.children);
}

test("AutoInvestigateToggle: a click hands the new state on, and the hint shows the time since which errors count", () => {
  const since = Date.parse("2026-12-18T10:00:00+09:00");
  const onChange: boolean[] = [];
  const off = AutoInvestigateToggle({ checked: false, since: null, disabled: false, onChange: (on) => onChange.push(on) });
  inputOf(off)!.props.onChange({ target: { checked: true } });
  expect(onChange).toEqual([true]);
  inputOf(AutoInvestigateToggle({ checked: true, since, disabled: false, onChange: (on) => onChange.push(on) }))!.props.onChange({ target: { checked: false } });
  expect(onChange).toEqual([true, false]);

  const on = renderToStaticMarkup(createElement(AutoInvestigateToggle, { checked: true, since, disabled: false, onChange: noop }));
  expect(on).toContain('type="checkbox" checked=""');
  expect(on).toContain("エラーが出たら自動で調査を始める");
  expect(on).toContain("2026/12/18 10:00:00");
  expect(on).toContain("入れた");
  expect(on).toContain("より後に出た失敗だけ");

  const off2 = renderToStaticMarkup(createElement(AutoInvestigateToggle, { checked: false, since: null, disabled: false, onChange: noop }));
  expect(off2).not.toContain('checked=""');
  expect(off2).toContain("「調査を頼む」のボタンだけ");
  expect(off2).not.toContain("より後に出た失敗だけ");
});
