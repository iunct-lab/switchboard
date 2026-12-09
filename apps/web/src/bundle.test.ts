// test-reads: apps/web/src/i18n.ts apps/web/src/i18n/bundle.ts apps/web/src/i18n/backlog.ts apps/web/src/time.ts
import { describe, expect, test } from "bun:test";
import type { BacklogItem, BundleHold } from "@switchboard/protocol";
import { bundleClosedReason, bundleGate, bundleWarning, bundleReasonLine, holdBody, holdsIn, latestRead, releaseConfirmText, unreadableHold, UNREAD } from "./bundle.ts";
import { backlog } from "./i18n/backlog.ts";
import { bundle as bm } from "./i18n/bundle.ts";
import { jstClock } from "./time.ts";

const hold = (over: Partial<BundleHold> = {}): BundleHold => ({ taskId: "task_x", workspaceId: "ws_meta", since: Date.UTC(2026, 10, 18, 11, 40), schedules: ["a", "b", "c"], base: "v1.529.4", promotion: true, ...over });

const META = "ws_meta";
const pbi = (number: number, workspaceId = META, workspaceName = "Switchboard"): BacklogItem => ({ workspaceId, workspaceName, number, title: `t${number}`, type: "pbi", stage: "ready" }) as BacklogItem;

describe("bundle gate and line", () => {
  test("bundleGate: 同じリポジトリの PBI が 2 件で止めが無ければ押せて、その workspace と選んだ順の番号を返す（Switchboard 以外でも）", () => {
    expect(bundleGate([pbi(9), pbi(4)], META, [])).toEqual({ ok: true, workspaceId: META, pbis: [9, 4] });
    expect(bundleGate([pbi(3, "ws_other", "Other"), pbi(1, "ws_other", "Other")], META, [])).toEqual({ ok: true, workspaceId: "ws_other", pbis: [3, 1] });
  });

  test("bundleGate: 別々のリポジトリの PBI が混ざると押せず、理由に 2 つの名前が出る", () => {
    const g = bundleGate([pbi(1), pbi(2, "ws_other", "Other")], META, []);
    expect(g.ok).toBe(false);
    if (!g.ok) {
      expect(g.reason).toContain("Switchboard と Other が混ざっています");
      expect(g.reason).toContain("同じリポジトリの PBI を 2 件以上");
    }
    expect(bundleGate([pbi(1, "ws_other", "Other"), pbi(2, "ws_third", "Third")], META, []).ok).toBe(false);
  });

  test("bundleGate: 要望が混ざると押せず、理由にその番号が出る", () => {
    const g = bundleGate([pbi(1), { ...pbi(2), type: "request", stage: "request" } as BacklogItem], META, []);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toContain("#2 は PBI ではありません");
  });

  test("bundleGate: 1 件だけでは押せない", () => {
    const g = bundleGate([pbi(1)], META, []);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toContain("同じリポジトリの PBI を 2 件以上選んだときだけ使えます（1 件だけ選んでいます）");
    expect(bundleGate([], META, []).ok).toBe(false);
  });

  test("bundleGate: 選んだ行の workspace に止めがあれば押せず、その名前を言う。ほかの workspace の止めは見ない", () => {
    const other = (n: number) => pbi(n, "ws_other", "Other");
    const holds = [hold({ workspaceId: "ws_other" })];
    expect(bundleGate([pbi(1), pbi(2)], META, holds)).toEqual({ ok: true, workspaceId: META, pbis: [1, 2] });
    expect(bundleGate([other(1), other(2)], META, holds)).toEqual({ ok: false, held: true, reason: "Other の束の作業中は、Other の束を始められません" });
    // 2 つの workspace に止めがあっても、選んだ行の側だけで決まる
    const both = [...holds, hold({ taskId: "task_y" })];
    expect(bundleGate([other(1), other(2)], META, both).ok).toBe(false);
    expect(bundleGate([pbi(1), pbi(2)], META, both).ok).toBe(false);
    expect(bundleGate([pbi(1, "ws_third", "Third"), pbi(2, "ws_third", "Third")], META, both).ok).toBe(true);
  });

  test("bundleGate: 止めの記録が読めないときは、どの workspace の行でも押せない", () => {
    const unreadable = hold({ taskId: "不明", workspaceId: "不明", since: 0, schedules: [], base: null });
    expect(bundleGate([pbi(1), pbi(2)], META, [unreadable])).toEqual({ ok: false, held: true, reason: "束の作業中は始められません" });
    expect(bundleGate([pbi(1, "ws_other", "Other"), pbi(2, "ws_other", "Other")], META, [unreadable]).ok).toBe(false);
    expect(holdsIn([unreadable], "ws_any")).toBe(true);
    expect(holdsIn([hold()], "ws_any")).toBe(false);
  });

  test("bundleGate: 読める止めでも workspace が「不明」（Task が無いまま移った止め）なら、デーモンと同じくどの workspace の行でも押せない", () => {
    const moved = hold({ taskId: "task_gone", workspaceId: "不明" });
    expect(bundleGate([pbi(1), pbi(2)], META, [moved])).toEqual({ ok: false, held: true, reason: "束の作業中は始められません" });
    expect(bundleGate([pbi(1, "ws_other", "Other"), pbi(2, "ws_other", "Other")], META, [moved]).ok).toBe(false);
    expect(holdsIn([moved], "ws_any")).toBe(true);
  });

  test("bundleGate: 英語の文に日本語が入らず、workspace の名前が入る", () => {
    expect(bm.gateHeldHere.en).not.toMatch(/[぀-ヿ㐀-鿿]/);
    expect(bm.gateHeldHere.en.replaceAll("{workspace}", "Other")).toBe("Cannot start a bundle in Other while a bundle of Other is under way");
  });

  test("bundleGate: 別のリポジトリの同じ番号の PBI が混ざっても押せない", () => {
    expect(bundleGate([pbi(1), pbi(1, "ws_other", "Other")], META, []).ok).toBe(false);
  });

  test("bundleGate: workspace の一覧を読めていない間は押せず、理由も出さない", () => {
    expect(bundleGate([pbi(1), pbi(2)], null, null)).toEqual({ ok: false, reason: "" });
  });

  test("bundleGate: 止めをまだ読めていない間は押せず、理由も出さない", () => {
    expect(bundleGate([pbi(1), pbi(2)], META, undefined)).toEqual({ ok: false, reason: "" });
  });

  test("bundleGate: 止めを読めなかったときは押せず、読み直す理由を出す", () => {
    const g = bundleGate([pbi(1), pbi(2)], META, UNREAD);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toContain("束の作業中かどうかを読めなかった");
  });

  test("bundleGate: リポジトリの一覧を読めなかったときは押せず、読み直す理由を出す（止めが読めていても先に言う）", () => {
    const g = bundleGate([pbi(1), pbi(2)], UNREAD, UNREAD);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toContain("リポジトリの一覧を読めなかった");
  });

  test("bundleWarning: Switchboard 自身は定期実行を全部と昇格、ほかのリポジトリはその名前の定期実行だけで昇格を止めないと言う", () => {
    expect(bundleWarning(META, "Switchboard", META)).toBe("始めると、有効な定期実行を全部止め、入れ切るまで昇格を止めます。");
    const other = bundleWarning("ws_other", "Other", META);
    expect(other).toBe("始めると、Other の有効な定期実行を止めます（Switchboard の昇格と、ほかのリポジトリの定期実行は止めません）。");
    expect(bundleWarning("ws_other", "Other", null)).toBe(other);
  });

  test("holdBody: 昇格を止めていない止めは昇格と言わない", () => {
    const h = hold({ promotion: false, schedules: ["a", "b"] });
    expect(holdBody(h, h.since)).toBe(`束の作業中: 定期実行 2 件を止めています（${jstClock(h.since, h.since)} から。昇格は止めていません）`);
    expect(releaseConfirmText(h)).toBe("止めた定期実行 2 件を有効に戻します。");
    expect(releaseConfirmText(hold())).toContain("昇格を通常に戻します");
  });

  test("holdBody names the schedules, the time and the version", () => {
    const h = hold();
    expect(holdBody(h, h.since)).toBe(`束の作業中: 定期実行 3 件と昇格を止めています（${jstClock(h.since, h.since)} から、戻す先 v1.529.4）`);
    expect(holdBody(hold({ schedules: [], base: null }), h.since)).toContain("定期実行 0 件");
    expect(holdBody(hold({ base: null }), h.since)).toContain("戻す先 なし");
  });

  test("an unreadable hold shows no 1970 time and no Task", () => {
    const h = hold({ taskId: "不明", workspaceId: "不明", since: 0, schedules: [], base: null });
    expect(unreadableHold(h)).toBe(true);
    expect(unreadableHold(hold())).toBe(false);
    expect(holdBody(h, Date.UTC(2026, 10, 21))).toBe("束の作業中: 止めの記録が読めないため、定期実行と昇格を止めたものとして扱っています");
  });

  test("bundleClosedReason: 選んだ workspace に止めがあるときと無いとき（ほかの workspace の止め・空・未読）で別の文を返し、止めを読めなかったときは閉じた理由を言わない", () => {
    const held = bundleClosedReason([hold()], META);
    expect(held).toBe("束の作業中になったため確認を閉じました");
    for (const h of [[], undefined, [hold({ workspaceId: "ws_other" })]] as const) expect(bundleClosedReason(h as BundleHold[] | undefined, META)).toBe("選んだ行が変わったため確認を閉じました");
    expect(bundleClosedReason([hold()], undefined)).toBe("選んだ行が変わったため確認を閉じました");
    expect(bundleClosedReason(UNREAD, META)).toBeNull();
    expect(bundleReasonLine(bundleClosedReason(UNREAD, META), bundleGate([pbi(1), pbi(2)], META, UNREAD))).not.toContain("選んだ行が変わった");
    expect(held).not.toBe(bundleClosedReason([], META));
  });

  test("bundleReasonLine: 閉じた理由なし・押せる・止めで閉じた・1 件に減った", () => {
    const ok = bundleGate([pbi(1), pbi(2)], META, []);
    const held = bundleGate([pbi(1), pbi(2)], META, [hold()]);
    const one = bundleGate([pbi(1)], META, []);
    expect(bundleReasonLine(null, ok)).toBe("");
    expect(bundleReasonLine(null, one)).toContain("1 件だけ");
    const changed = bundleClosedReason([], META);
    expect(bundleReasonLine(changed, ok)).toBe("選んだ行が変わったため確認を閉じました。選び直した行で開き直してください");
    expect(bundleReasonLine(bundleClosedReason([hold()], META), held)).toBe("束の作業中になったため確認を閉じました");
    expect(bundleReasonLine(changed, one)).toContain("選んだ行が変わったため確認を閉じました。");
    expect(bundleReasonLine(changed, one)).toContain("1 件だけ");
    // 行が変わって閉じた後に止めが読めた: ボタンは押せないので、止めの理由も言う
    expect(bundleReasonLine(changed, held)).toBe("選んだ行が変わったため確認を閉じました。Switchboard の束の作業中は、Switchboard の束を始められません");
  });

  test("閉じた理由とほかの文のつなぎは辞書の文で、英語に日本語の句点が入らない", () => {
    expect(bm.closedThen.en).not.toContain("。");
    expect(bm.closedThen.en.replace("{closed}", "A").replace("{next}", "B")).toBe("A. B");
  });
});

describe("reading the hold again", () => {
  test("latestRead: 古い読み取りが新しい答えの後で失敗しても、新しい答えが残る", async () => {
    const calls: Array<{ resolve: (v: BundleHold[]) => void; reject: (e: Error) => void }> = [];
    let value: BundleHold[] | typeof UNREAD | undefined;
    const read = latestRead(
      () => new Promise<BundleHold[]>((resolve, reject) => calls.push({ resolve, reject })),
      (v) => (value = v),
    );
    const older = read();
    const newer = read();
    calls[1]!.resolve([hold()]);
    await newer;
    calls[0]!.reject(new Error("network"));
    await older;
    expect(value).toEqual([hold()]);
  });

  test("latestRead: 最後の読み取りが失敗したら UNREAD", async () => {
    let value: BundleHold[] | typeof UNREAD | undefined = [hold()];
    await latestRead(() => Promise.reject(new Error("network")), (v) => (value = v))();
    expect(value).toBe(UNREAD);
  });

  test("読めなかった理由の英語は日本語を含まず、英語の画面のボタンの名前（Reload）を言う", () => {
    for (const msg of [bm.gateHoldUnread, bm.gateWorkspacesUnread]) {
      expect(msg.en).not.toMatch(/[぀-ヿ㐀-鿿]/);
      expect(msg.en).toContain(backlog.reload.en);
    }
  });
});
