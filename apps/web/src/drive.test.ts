// test-reads: apps/web/src/i18n.ts apps/web/src/i18n/drive.ts
import { describe, expect, test } from "bun:test";
import type { BacklogItem } from "@switchboard/protocol";
import { driveGate } from "./drive.ts";

const row = (number: number, over: Partial<BacklogItem> = {}): BacklogItem =>
  ({ workspaceId: "ws_a", workspaceName: "A", number, title: `t${number}`, type: "pbi", stage: "ready", tasks: { total: 1, done: 0, doneAt: null }, ...over }) as BacklogItem;

describe("driveGate", () => {
  test("Task が 1 件の PBI を 1 件選ぶと押せる", () => {
    const item = row(5);
    expect(driveGate([item])).toEqual({ ok: true, item });
  });

  test("Task が 2 件以上の PBI は押せず、理由に番号と件数が出る", () => {
    const g = driveGate([row(6, { tasks: { total: 3, done: 0, doneAt: null } })]);
    expect(g).toEqual({ ok: false, reason: "PR の後をデーモンに任せるのは、Task が 1 件の PBI だけです（#6 は Task 3 件）" });
  });

  test("Task がまだ無い PBI は 0 件として押せない", () => {
    const g = driveGate([row(7, { tasks: null })]);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toContain("Task 0 件");
  });

  test("2 件以上・0 件の選択は押せない", () => {
    expect(driveGate([row(1), row(2)]).ok).toBe(false);
    expect(driveGate([]).ok).toBe(false);
  });

  test("PBI でない行は押せない", () => {
    const g = driveGate([row(8, { type: "request" })]);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toContain("PBI だけです");
  });
});
