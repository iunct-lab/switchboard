import type { Ask, TaskStopMark, TaskSummary } from "@switchboard/protocol";
import { waitOwnerLine } from "../attention.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { waitPartLine, waitParts } from "../taskList.ts";
import { SHOW_ALL_NEEDS } from "./NeedsList.tsx";

// the conversation above shows the same questions with the same mark: its rows are not the 要対応 ones
const rowOf = (id: string) => Array.from(document.querySelectorAll("[data-ask]")).find((e) => !e.closest(".conductor") && (e.getAttribute("data-ask") ?? "").split(" ").includes(id));

/**
 * Scrolls to the row of Home's 要対応 that holds the question (`data-ask` lists the ids of a row's questions). A row folded
 * under すべて表示 is not drawn: 要対応 is told to show all (`SHOW_ALL_NEEDS`), and the row is looked for once it is drawn.
 */
function jumpToAsk(id: string) {
  const el = rowOf(id);
  if (el) return el.scrollIntoView({ block: "center", behavior: "smooth" });
  window.dispatchEvent(new Event(SHOW_ALL_NEEDS));
  setTimeout(() => rowOf(id)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
}

/**
 * Under a 待機中 row: one line for each wait (`waitPartLine`: what, since when, the time left, who moves it, what such a wait usually
 * takes), and where the owner is a question of Home's 要対応 a link to it. The rail's title makes its lines with the same function.
 */
export function WaitInfo(props: { task: TaskSummary; mark: TaskStopMark | undefined; tasks: TaskSummary[]; asks: Ask[]; now: number }) {
  const parts = waitParts(props.task, props.mark, props.now);
  if (parts.length === 0) return null;
  return (
    <div className="wait-info">
      {parts.map((p) => {
        const owner = p.condition ? waitOwnerLine(p.condition, props.tasks, props.asks, props.task.workspaceId) : null;
        return (
          <div key={p.key} className="wait-part m">
            <span>{waitPartLine(p, props.now, owner?.text ?? null)}</span>
            {owner?.askId && (
              <button className="ghost link" onClick={() => jumpToAsk(owner.askId!)}>
                {t(home.ownerAskLink)}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
