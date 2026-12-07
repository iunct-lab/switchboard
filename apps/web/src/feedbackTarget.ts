import type { Workspace } from "@switchboard/protocol";

/** A repository the instruction form can start on: just what the header's scope says, an id and a name. */
export type FeedbackTarget = Pick<Workspace, "id" | "name">;

/**
 * Where the instruction form starts: the header's scope Workspace, else 自動 (""). `extra` is that
 * repository when App's list has not caught up with it: the form offers it too, so what it shows is what is sent.
 */
export function startWorkspace(workspaces: Workspace[], opened?: FeedbackTarget): { initial: string; extra: FeedbackTarget | null } {
  return { initial: opened?.id ?? "", extra: opened && !workspaces.some((w) => w.id === opened.id) ? opened : null };
}

/**
 * What the instruction form offers. `developSelf` off: no 「要望にしてすぐ直す」 for Switchboard itself, and a request for it (the meta
 * workspace, which is also where a form with 自動 chosen files it) goes upstream instead of making a Task. Another repository is
 * unaffected: its fix is offered whatever the setting.
 * A target that does not use the development flow (`devFlow` false) offers neither (`backlog` and `fix` false).
 * One place for the decision, so the render does not branch on the setting.
 */
export function feedbackModes(developSelf: boolean, target: FeedbackTarget | undefined, workspaces: Workspace[]): { fix: boolean; upstream: boolean; backlog: boolean } {
  // 自動 goes to the meta workspace, so its 「使わない」 hides the same entries
  const found = target ? workspaces.find((w) => w.id === target.id) : workspaces.find((w) => w.kind === "meta");
  const kind = target ? found?.kind : "meta";
  // a Workspace that does not use the development flow has no Backlog to file in and no request to fix: the instruction only starts a Task
  if (found?.devFlow === false) return { fix: false, upstream: false, backlog: false };
  return { fix: developSelf || kind !== "meta", upstream: !developSelf && kind === "meta", backlog: true };
}
