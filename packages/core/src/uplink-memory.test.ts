// test-reads: none
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstIntakeLine, judgeFirstIntake, readMemory } from "./uplink-memory.ts";

const tmp = mkdtempSync(join(tmpdir(), "sb-uplink-memory-test-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
/** A fake `/proc` folder: the two files the check reads, with the values given (kB). */
function fakeProc(availableKb: number, rssKb: number, hwmKb: number): string {
  const dir = join(tmp, `proc${n++}`);
  mkdirSync(join(dir, "self"), { recursive: true });
  writeFileSync(join(dir, "meminfo"), `MemTotal:       2000000 kB\nMemFree:          100 kB\nMemAvailable:   ${availableKb} kB\n`);
  writeFileSync(join(dir, "self", "status"), `Name:\tbun\nVmPeak:\t400000 kB\nVmRSS:\t${rssKb} kB\nVmHWM:\t${hwmKb} kB\n`);
  return dir;
}

describe("readMemory", () => {
  test("reads MemAvailable from meminfo and VmRSS and VmHWM from self/status, in kB", () => {
    expect(readMemory(fakeProc(1_000_000, 100_000, 300_000))).toEqual({ availableKb: 1_000_000, rssKb: 100_000, hwmKb: 300_000 });
  });

  test("a folder without the fields throws, so the caller can say the check was not made", () => {
    const dir = join(tmp, "empty");
    mkdirSync(join(dir, "self"), { recursive: true });
    writeFileSync(join(dir, "meminfo"), "MemTotal: 1 kB\n");
    writeFileSync(join(dir, "self", "status"), "VmRSS:\t1 kB\n");
    expect(() => readMemory(dir)).toThrow("MemAvailable is not in the file");
  });
});

describe("judgeFirstIntake", () => {
  test("the growth (hwm after minus rss before) is judged against 75% of the memory free before", () => {
    // 750000 kB is exactly 75% of 1000000 kB: the limit passes (inclusive)
    expect(judgeFirstIntake({ availableKb: 1_000_000, rssKb: 100_000, hwmKb: 0 }, { availableKb: 1, rssKb: 1, hwmKb: 850_000 })).toEqual({ pass: true, growthMib: 732, availableMib: 977 });
    // one kB over the limit fails
    expect(judgeFirstIntake({ availableKb: 1_000_000, rssKb: 100_000, hwmKb: 0 }, { availableKb: 1, rssKb: 1, hwmKb: 850_001 }).pass).toBe(false);
  });

  test("a growth that is negative (a peak under the RSS before) counts as none", () => {
    expect(judgeFirstIntake({ availableKb: 1_000, rssKb: 500, hwmKb: 0 }, { availableKb: 1, rssKb: 1, hwmKb: 100 })).toEqual({ pass: true, growthMib: 0, availableMib: 1 });
  });

  test("the line says the growth and the free memory, and pass or fail", () => {
    expect(firstIntakeLine("pc1", { pass: true, growthMib: 195, availableMib: 977 })).toBe("[uplink] first intake of pc1: +195 MiB of 977 MiB available (pass)");
    expect(firstIntakeLine("pc1", { pass: false, growthMib: 195, availableMib: 195 })).toBe("[uplink] first intake of pc1: +195 MiB of 195 MiB available (fail)");
  });
});
