import type { Backlog } from "@switchboard/protocol";
import { unsentLine } from "../changes.ts";

/** The 「変更」 section's lines of the workspaces in view that keep their changes in the app: one line each, led by its name, only where something is unsent or origin moved on. */
export function UnsentLines(props: { syncs: Backlog["syncs"]; nameOf: (workspaceId: string) => string }) {
  return (
    <>
      {props.syncs.map((s) => {
        const line = unsentLine(s.unsent);
        return line ? <div key={s.workspaceId} className="hint" data-unsent={s.workspaceId}>{props.nameOf(s.workspaceId)}: {line}</div> : null;
      })}
    </>
  );
}
