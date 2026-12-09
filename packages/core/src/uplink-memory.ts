import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The memory check of docs/design/work-machine.md section 8, item 5: the growth of the daemon's largest resident memory
 * over one first intake of a work machine's deltas, against the memory the machine had free before it. Read from the
 * Linux `/proc` files (`meminfo` for the free memory, `self/status` for the daemon's own resident size and its peak).
 */

/** The growth may be at most this share of the memory free before the intake (inclusive: exactly the share passes). */
export const FIRST_INTAKE_SHARE = 0.75;

/** The readings, in kB as `/proc` gives them: the free memory, the resident size now (VmRSS), the peak since start (VmHWM). */
export interface MemoryReading {
  availableKb: number;
  rssKb: number;
  hwmKb: number;
}

/** Reads the readings from `procRoot` (`/proc` in the daemon; a fake folder in tests). Throws when a file is missing or has no such field. */
export function readMemory(procRoot = "/proc"): MemoryReading {
  const meminfo = readFileSync(join(procRoot, "meminfo"), "utf8");
  const status = readFileSync(join(procRoot, "self", "status"), "utf8");
  return { availableKb: kbField(meminfo, "MemAvailable"), rssKb: kbField(status, "VmRSS"), hwmKb: kbField(status, "VmHWM") };
}

/** The number of a `Name:   <n> kB` line of a `/proc` file. */
function kbField(text: string, name: string): number {
  const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
  if (!m) throw new Error(`${name} is not in the file`);
  return Number(m[1]);
}

export interface FirstIntakeJudgement {
  pass: boolean;
  /** The growth: the peak after the intake minus the resident size before it, in MiB (never below 0). */
  growthMib: number;
  /** The free memory before the intake, in MiB. */
  availableMib: number;
}

/**
 * Judges one first intake: the growth (`after.hwmKb` − `before.rssKb`) passes when it is at most the share of the memory
 * free before (`before.availableKb`). The peak counts from the daemon's start, so the growth can include what was used
 * before the intake; the daemon is restarted before the first send (section 8).
 */
export function judgeFirstIntake(before: MemoryReading, after: MemoryReading): FirstIntakeJudgement {
  const growthKb = Math.max(0, after.hwmKb - before.rssKb);
  return {
    pass: growthKb <= FIRST_INTAKE_SHARE * before.availableKb,
    growthMib: Math.round(growthKb / 1024),
    availableMib: Math.round(before.availableKb / 1024),
  };
}

/** The one log line of a first intake (the text section 8 and the Task name). */
export function firstIntakeLine(machine: string, j: FirstIntakeJudgement): string {
  return `[uplink] first intake of ${machine}: +${j.growthMib} MiB of ${j.availableMib} MiB available (${j.pass ? "pass" : "fail"})`;
}
