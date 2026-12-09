import { describe, expect, test } from "bun:test";
import type { KernelReportView, Stratum } from "@switchboard/protocol";
import { candidateCell, choiceRows, kbCell, minutesCell, numCell, reasonsCell, strataRows, usdCell } from "./kernelReport.ts";

const stratum = (over: Partial<Stratum> & { title?: string }): Stratum & { title?: string } => ({
  key: "p",
  process: "p",
  skills: "-",
  n: 3,
  reasons: { button: 1, auto: 1, returned: 1, other: 0, none: 0 },
  durationMsMedian: 90_000,
  costUsdMedian: 1.5,
  interventionsMedian: 2,
  instructionBytesMedian: 2048,
  ...over,
});
const view = (strata: Array<Stratum & { title?: string }>, choices: KernelReportView["choices"] = []): KernelReportView => ({ days: 30, workspaceId: null, now: 0, since: 0, tasks: 3, strata, choices });

describe("kernel report cells", () => {
  test("durations are minutes with one decimal, costs dollars with two, sizes whole KB", () => {
    expect(minutesCell(90_000)).toBe("1.5 分");
    expect(usdCell(1.5)).toBe("$1.50");
    expect(kbCell(2048)).toBe("2 KB");
    expect(numCell(2.04)).toBe("2");
  });

  test("a value nothing measured is a dash, never 0", () => {
    expect(minutesCell(null)).toBe("-");
    expect(usdCell(null)).toBe("-");
    expect(numCell(null)).toBe("-");
    expect(kbCell(null)).toBe("-");
  });

  test("the reasons are the three kinds in the script's order, and other only when there are some", () => {
    expect(reasonsCell({ button: 2, auto: 1, returned: 0, other: 0, none: 4 })).toBe("ボタン 2 / 自動 1 / 戻した 0");
    expect(reasonsCell({ button: 0, auto: 0, returned: 1, other: 2, none: 0 })).toBe("ボタン 0 / 自動 0 / 戻した 1 / その他 2");
  });

  test("a candidate with a title shows its id then the title; without one, the id alone", () => {
    expect(candidateCell(stratum({ process: "p0-pipeline", title: "PBI の工程" }))).toBe("p0-pipeline PBI の工程");
    expect(candidateCell(stratum({ process: "候補なし" }))).toBe("候補なし");
  });
});

describe("kernel report rows", () => {
  test("a stratum row has the candidate, n, reasons and the four medians in the script's cells", () => {
    const [row] = strataRows(view([stratum({ process: "p0", title: "T", n: 3 })]));
    expect(row).toEqual(["p0 T", "3", "ボタン 1 / 自動 1 / 戻した 1", "1.5 分", "$1.50", "2", "2 KB"]);
  });

  test("the choice rows are the core's groups with their three counts", () => {
    expect(choiceRows(view([], [{ group: "戻した", chosen: 2, returned: 1, merged: 0 }]))).toEqual([["戻した", "2", "1", "0"]]);
  });
});
