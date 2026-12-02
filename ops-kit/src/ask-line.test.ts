import { describe, expect, test } from "bun:test";
import { proceedLine } from "./ask-line.ts";

describe("proceedLine", () => {
  const ask = (line: string) => `## 判断待ち\n**問い**: どちらか\n${line}\n**推奨**: A — 理由`;

  test("reads 推奨で進める / 止めて待つ outside fences, and null when there is no line", () => {
    expect(proceedLine(ask("**進め方**: 推奨で進める — 戻せる変更"))?.said).toBe("recommended");
    expect(proceedLine(ask("**進め方**: 推奨で進める（種類: implementation-choice）"))?.said).toBe("recommended");
    expect(proceedLine(ask("**進め方**: 止めて待つ — お金が動く"))?.said).toBe("wait");
    expect(proceedLine(ask("  **進め方**: 止めて待つ — 公開\r"))?.said).toBe("wait");
    expect(proceedLine(ask(""))).toBeNull();
    expect(proceedLine(ask("```\n**進め方**: 推奨で進める\n```"))).toBeNull();
    expect(proceedLine(ask("**進め方**: 推奨で進めるかは未定"))).toBeNull();
  });
});
