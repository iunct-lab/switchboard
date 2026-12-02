import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compareHostTools, hostToolDeps, type HostToolRow } from "../host-tools.ts";
import type { RescueStatus, ServerContext } from "./context.ts";

/** aws/host/devtools.sh of the version this daemon runs from. */
const DEVTOOLS = join(import.meta.dir, "..", "..", "..", "..", "aws", "host", "devtools.sh");

/** One comparison per daemon: the tools change with a rebuild and the pins with a release, and both start a new daemon. */
const read = new WeakMap<object, { rows: HostToolRow[] | null; pending: boolean }>();

/**
 * The pinned tools against what the host holds, for `GET /api/daemon/release`: `hostTools` is null where there is no 作り直す
 * (sb-rescue's status says `rebuild`), and until the one comparison of this daemon has ended. The first call starts it and does
 * not wait; `hostToolsPending` says it is still running, so a reader that asks once knows to ask again.
 */
export function hostToolsOf(sc: Pick<ServerContext, "opts">, s: Pick<RescueStatus, "rebuild">): { hostTools: HostToolRow[] | null; hostToolsPending: boolean } {
  if (!s.rebuild) return { hostTools: null, hostToolsPending: false };
  const known = read.get(sc);
  if (known) return { hostTools: known.rows, hostToolsPending: known.pending };
  const slot: { rows: HostToolRow[] | null; pending: boolean } = { rows: null, pending: true };
  read.set(sc, slot);
  const text = sc.opts.hostTools?.devtoolsSh ?? (existsSync(DEVTOOLS) ? readFileSync(DEVTOOLS, "utf8") : "");
  // a comparison that threw leaves no rows and is not pending: nothing is shown, and the next daemon compares again
  void compareHostTools(text, sc.opts.hostTools?.deps ?? hostToolDeps()).then((rows) => (slot.rows = rows), () => undefined).finally(() => (slot.pending = false));
  return { hostTools: null, hostToolsPending: true };
}
