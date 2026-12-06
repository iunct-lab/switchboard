import { useCallback, useEffect, useMemo, useState } from "react";
import { taskLane, type Ask, type PendingApproval, type TaskStopMark, type TaskSummary } from "@switchboard/protocol";
import { api } from "./api/index.ts";
import { asksReadKey } from "./asks.ts";
import { heldKey } from "./attention.ts";
import { readStall, stallAskOf } from "./queueStall.ts";

/**
 * The questions (`GET /api/asks`) 要対応 is drawn from, and the stalled queue's one notice among them. The app reads them once and
 * Home and the rail share the list. Read on arriving, when a tool approval comes or goes, on each stop record, when a Task's
 * state changes (its status, its judged outcome, 確認済み — not each `updatedAt`), when the screen changes (an answer given on
 * the approvals screen sends no event Home would see), after an answer or 確認済み (`reread`), and when a stall reaches its limit
 * (Settings): that raises its notice with no event, so the queue is read again at that time (`stallTick` moves the effect; the
 * limit is read only then, so a changed limit is seen).
 */
export function useAsksRead(input: { tasks: TaskSummary[]; approvals: PendingApproval[]; stopMarks: Record<string, TaskStopMark> | null; stopRev: number; view: string }): { asks: Ask[] | null; stall: Ask | null; reread: () => void } {
  const { tasks, approvals, stopMarks, stopRev, view } = input;
  const [asks, setAsks] = useState<Ask[] | null>(null);
  const [stallTick, setStallTick] = useState(0);
  const [asksRev, setAsksRev] = useState(0);
  const statesKey = useMemo(() => asksReadKey(tasks), [tasks]);
  const approvalKeys = approvals.map((a) => `${a.taskId}/${a.id}`).join(" ");
  // a wait passing its limit sends no event: its question is read when the Tasks past their limit change
  const held = heldKey(tasks, stopMarks, Math.floor(Date.now() / 60_000) * 60_000);
  // …which this sees only when the app draws again: while a Task waits, draw each minute (a read follows only when `held` moves)
  const [, setMinute] = useState(0);
  const waits = tasks.some((t) => taskLane(t) === "waits");
  useEffect(() => {
    if (!waits) return;
    const id = setInterval(() => setMinute((n) => n + 1), 60_000);
    return () => clearInterval(id);
  }, [waits]);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // the time before the request: the daemon judges the notice when it takes it, so a read that crosses the limit on its
    // way back still sets a clock
    const at = Date.now();
    api.asks().then(
      (l) => {
        if (!alive) return;
        setAsks(l.asks);
        readStall(api, at, l.asks).then(({ wait }) => {
          if (alive && wait !== null) timer = setTimeout(() => setStallTick((n) => n + 1), wait);
        }, () => undefined);
      },
      // a read that failed leaves no older list in view (it would lack what changed): back to the Tasks' own rows
      () => alive && setAsks(null),
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [statesKey, approvalKeys, stopRev, stallTick, asksRev, held, view]);
  const stall = useMemo(() => (asks ? stallAskOf(asks) : null), [asks]);
  const reread = useCallback(() => setAsksRev((n) => n + 1), []);
  return { asks, stall, reread };
}
