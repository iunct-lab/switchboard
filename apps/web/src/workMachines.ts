import type { Health, WorkMachineRow, WorkMachinesView } from "./api/daemon.ts";

/**
 * The work-machine card and the approval screen (docs/design/work-machine.md, section 10), as decisions: whether they are
 * drawn at all, which card a side gets, the check summary and the pairing mark. Nothing here reads a key; the screen only
 * ever has the machines' names, repositories, states and the summary of their checks.
 */

/** The card and the approval screen are drawn only when the environment turns the setup on (`/api/health` features.workMachines). */
export function workMachinesOn(health: Pick<Health, "features"> | null | undefined): boolean {
  return health?.features?.workMachines === true;
}

/** The approval screen's route: `#/work-machines/pair/<H>` with H the 64 hex characters of the PC's pairing hash; null otherwise. */
export function pairHashAt(hash: string): string | null {
  const m = /^#\/work-machines\/pair\/([0-9a-f]{64})$/.exec(hash);
  return m ? m[1]! : null;
}

/** The approval screen's hash when the setup is on here; null otherwise (the screen is not drawn, the app is). */
export function pairRouteOf(health: Pick<Health, "features"> | null | undefined, hash: string): string | null {
  return workMachinesOn(health) ? pairHashAt(hash) : null;
}

/** The mark the person compares on both screens: the first 8 hex characters of H as `xxxx-xxxx`. */
export function pairMark(hash: string): string {
  return `${hash.slice(0, 4)}-${hash.slice(4, 8)}`;
}

/** `検査 n/m pass` as the summary the record keeps; null while no check ran. */
export function checksText(checks: WorkMachineRow["checks"]): { passed: number; total: number } | null {
  return checks ? { passed: checks.passed, total: checks.total } : null;
}

/** The repositories a machine can be added with: the ones of the registered clones that are there (not still cloning or failed), each once. */
export function repoChoices(clones: ReadonlyArray<{ repo: string; state: string }>): string[] {
  return [...new Set(clones.filter((c) => c.state !== "failed").map((c) => c.repo))];
}

/** The `repos` the add route takes: `owner/name` joined by `+`, in the order picked. */
export function reposParam(picked: readonly string[]): string {
  return picked.join("+");
}

/** The machines a pairing can be bound to: the ones whose keys still wait for their pickup. */
export function bundledMachines(machines: readonly WorkMachineRow[]): WorkMachineRow[] {
  return machines.filter((m) => m.state === "bundled");
}

/** The side's card: the PC's connection on a work machine, the machine list on the instance. */
export function cardOf(view: Pick<WorkMachinesView, "side">): "instance" | "pc" {
  return view.side === "pc" ? "pc" : "instance";
}

/** Whether the screen reads again soon: a connect that waits for the instance's pickup is polled every few seconds. */
export function shouldPoll(view: Pick<WorkMachinesView, "side" | "connection"> | null): boolean {
  return view?.side === "pc" && view.connection.state === "waiting";
}

/** A new add or remove needs both: a name for the machine and at least one repository. */
export function canAdd(name: string, picked: readonly string[]): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name.trim()) && picked.length > 0;
}
