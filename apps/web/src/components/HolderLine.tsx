import type { ReactNode } from "react";
import type { HolderOwner } from "@switchboard/protocol";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import type { IssueRef } from "../issueLink.ts";
import { ownerWords } from "../queueStall.ts";
import { IssueLink } from "./BacklogOwner.tsx";

/**
 * What something waits for and who has it: `<what> ← <owner's title>（<state>・<since>）` with the button to that Task.
 * An owner known by its PBI (`pbi`) has its title lead to the PBI's page. With no owner, `what` alone and no button: an owner is never guessed.
 */
export function HolderLine(props: { what: ReactNode; owner: (HolderOwner & { pbi?: IssueRef }) | null; now: number; onOpenTask: (id: string) => void }) {
  const { owner } = props;
  const words = owner && ownerWords(owner, props.now);
  return (
    <div className="holder-line">
      <span className="holder-text">
        {props.what}
        {owner && words && (
          <>
            {" ← "}
            {owner.pbi ? (
              <IssueLink {...owner.pbi} className="holder-title" title={owner.title}>
                {owner.title}
              </IssueLink>
            ) : (
              <span className="holder-title" title={owner.title}>
                {owner.title}
              </span>
            )}
            {t(home.stallOwnerState, { state: words.state, since: words.since })}
          </>
        )}
      </span>
      {owner && words && (
        <button className="ghost link" data-holder={owner.taskId} onClick={() => props.onOpenTask(owner.taskId)}>
          {words.action}
        </button>
      )}
    </div>
  );
}
