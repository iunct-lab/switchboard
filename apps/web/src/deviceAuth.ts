import { isWorkingStatus, type DeviceAuthView, type TaskStatus } from "@switchboard/protocol";

/**
 * A Task's wait for an approval elsewhere (docs/design/device-auth.md): the card's time left and whether it is
 * still shown. The screen hides it at `expiresAt` itself, without waiting for the daemon's message.
 */

/** `m:ss` until `expiresAt`; empty once it has passed. */
export function remaining(expiresAt: number, now: number): string {
  const s = Math.ceil((expiresAt - now) / 1000);
  if (s <= 0) return "";
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function visible(auth: DeviceAuthView | null | undefined, now: number): boolean {
  return !!auth && auth.expiresAt > now;
}

/** The host the person is sent to, so a URL the agent printed is judged by where it leads. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Whether a Task in this status may hold an approval wait: a turn, or a command it left running in the background. */
export function mayHoldWait(status: TaskStatus): boolean {
  return isWorkingStatus(status);
}

/**
 * Whether a send from this page needs no read of the Task's approval wait: the turn it starts is the first thing that can
 * make a wait, the open WebSocket brings it (`task.deviceAuth`), and a Task already working (`mayHoldWait`) may hold one the
 * page has not been told of. A closed socket reads, as a reconnect does.
 */
export function sendStartsWithoutWait(status: TaskStatus, connected: boolean): boolean {
  return connected && !mayHoldWait(status);
}
