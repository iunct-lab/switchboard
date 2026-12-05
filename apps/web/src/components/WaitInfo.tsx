import type { Ask, TaskStopMark, TaskSummary } from "@switchboard/protocol";
import { waitOwnerLine } from "../attention.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { waitParts, waitSpan } from "../taskList.ts";
import { SHOW_ALL_NEEDS } from "./NeedsList.tsx";

const rowOf = (id: string) => Array.from(document.querySelectorAll("[data-ask]")).find((e) => (e.getAttribute("data-ask") ?? "").split(" ").includes(id));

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
 * Under a 待機中 row: the owner of each PR / Issue it waits on (whether that PBI's stage Task is running or stopped, or a link to the
 * question of it that is Home's 要対応), and what such a wait usually takes. The wait itself (what, since when, the time left) is the row's own line.
 */
export function WaitInfo(props: { task: TaskSummary; mark: TaskStopMark | undefined; tasks: TaskSummary[]; asks: Ask[]; now: number }) {
  const parts = waitParts(props.task, props.mark, props.now);
  const lines = parts.map((p) => ({ p, owner: p.condition ? waitOwnerLine(p.condition, props.tasks, props.asks, props.task.workspaceId) : null }));
  if (!lines.some((l) => l.owner || l.p.usual !== null)) return null;
  return (
    <div className="wait-info">
      {lines.map(({ p, owner }) => (
        <div key={p.key} className="wait-owner m">
          {owner && <span>{owner.text}</span>}
          {owner?.askId && (
            <button className="ghost link" onClick={() => jumpToAsk(owner.askId!)}>
              {t(home.ownerAskLink)}
            </button>
          )}
          {p.usual !== null && <span>{t(home.waitUsual, { span: waitSpan(p.usual) })}</span>}
        </div>
      ))}
    </div>
  );
}
