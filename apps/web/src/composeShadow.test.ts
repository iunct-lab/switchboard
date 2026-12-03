import { expect, test } from "bun:test";
import type { RunnerId } from "@switchboard/protocol";
import { afterFailedRead, composeShadow } from "./composeShadow.ts";

const ok = new Set<string>(["claude", "codex"]);

test("composeShadow: a saved codex default on a claude primary shows the row checked and names codex", () => {
  expect(composeShadow({ runner: "claude", shadowDefault: "codex", touched: null, runnerOk: ok })).toMatchObject({ show: true, runner: "codex", checked: true, disabled: false, note: null, field: "codex" });
  expect(composeShadow({ runner: "claude", shadowDefault: "codex", touched: false, runnerOk: ok })).toMatchObject({ checked: false, field: null });
});

test("composeShadow: the primary is the default runner, the default is not detected, nothing is saved, not loaded", () => {
  expect(composeShadow({ runner: "codex", shadowDefault: "codex", touched: true, runnerOk: ok })).toMatchObject({ show: true, checked: false, disabled: true, note: "same", field: null });
  expect(composeShadow({ runner: "claude", shadowDefault: "codex", touched: null, runnerOk: new Set<string>(["claude"]) })).toMatchObject({ show: true, checked: false, disabled: true, note: "missing", field: null });
  expect(composeShadow({ runner: "claude", shadowDefault: null, touched: null, runnerOk: ok })).toMatchObject({ show: false, field: null });
  expect(composeShadow({ runner: "claude", shadowDefault: undefined, touched: null, runnerOk: ok })).toMatchObject({ show: true, disabled: true, note: "loading", field: null });
  expect(composeShadow({ runner: "claude", shadowDefault: "unread", touched: true, runnerOk: ok })).toMatchObject({ show: true, checked: false, disabled: true, note: "unread", field: null });
});

test("composeShadow: a connection added in Settings is a runner like the others, as the primary and as the saved default", () => {
  const withSample = new Set<string>(["claude", "codex", "custom:sample"]);
  expect(composeShadow({ runner: "custom:sample", shadowDefault: "codex", touched: null, runnerOk: withSample })).toMatchObject({ show: true, runner: "codex", checked: true, field: "codex" });
  expect(composeShadow({ runner: "claude", shadowDefault: "custom:sample", touched: null, runnerOk: withSample })).toMatchObject({ show: true, runner: "custom:sample", checked: true, field: "custom:sample" });
  expect(composeShadow({ runner: "custom:sample", shadowDefault: "custom:sample", touched: null, runnerOk: withSample })).toMatchObject({ show: true, disabled: true, note: "same", field: null });
  expect(composeShadow({ runner: "claude", shadowDefault: "custom:sample", touched: null, runnerOk: ok })).toMatchObject({ show: true, disabled: true, note: "missing", field: null });
});

test("composeShadow: no saved default: no row and null, on any runner", () => {
  const withSample = new Set<string>(["claude", "codex", "custom:sample"]);
  for (const runner of ["claude", "codex", "custom:sample"]) for (const touched of [null, true, false]) for (const runnerOk of [ok, withSample, new Set<string>()]) {
    expect(composeShadow({ runner, shadowDefault: null, touched, runnerOk })).toMatchObject({ show: false, runner: null, checked: false, field: null });
  }
});

test("composeShadow: a saved default: the row names that runner", () => {
  expect(composeShadow({ runner: "claude", shadowDefault: "codex", touched: null, runnerOk: ok })).toMatchObject({ show: true, runner: "codex", saved: true, checked: true, field: "codex" });
  expect(composeShadow({ runner: "codex", shadowDefault: "claude", touched: null, runnerOk: ok })).toMatchObject({ show: true, runner: "claude", saved: true, checked: true, field: "claude" });
});

test("composeShadow: checked iff the request names the shadow runner", () => {
  const runners: string[] = ["claude", "codex", "custom:sample"];
  const defaults: Array<RunnerId | null | undefined | "unread"> = [undefined, "unread", null, "claude", "codex", "custom:sample"];
  for (const runner of runners) for (const shadowDefault of defaults) for (const touched of [null, true, false]) for (const runnerOk of [ok, new Set<string>(["claude", "codex", "custom:sample"]), new Set<string>()]) {
    const r = composeShadow({ runner, shadowDefault, touched, runnerOk });
    const label = JSON.stringify({ runner, shadowDefault, touched, ok: [...runnerOk] });
    expect({ label, same: r.checked === (r.field !== null && r.field === r.runner) }).toEqual({ label, same: true });
    if (!r.checked) expect({ label, field: r.field }).toEqual({ label, field: null });
  }
});

test("afterFailedRead: a failed first read is unread; a failed re-read keeps the default already read", () => {
  expect(afterFailedRead(undefined)).toBe("unread");
  expect(afterFailedRead("codex")).toBe("codex");
  expect(afterFailedRead(null)).toBeNull();
  expect(afterFailedRead("unread")).toBe("unread");
});
