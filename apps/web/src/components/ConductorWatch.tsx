import { useEffect, useRef, useState } from "react";
import type { ConductorWatchReply, NotifyRule, NudgeList, Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { patrolText, watchAsOf, watchLines, type WatchItem, type WatchLine } from "../conductorWatch.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { ago } from "../inProgress.ts";
import { workspaceTag } from "../taskList.ts";
import { IssueLink } from "./BacklogOwner.tsx";
import { WorkspaceTag } from "./ui.tsx";

type Props = {
  /** The list of what moved: a new one says the daemon may have made a new read of what it watches. */
  nudges: NudgeList | null;
  /** The last of the conversation's records of a change of how the person is told. */
  rulesRev: number | undefined;
  workspaces: Workspace[];
  onOpenTask: (id: string) => void;
  onError: (msg: string) => void;
  /** The first read came, or failed: what stands above the conversation has its height. */
  onDrawn: () => void;
};

/** While the daemon has not read the backlog yet, asked again after this long. */
const GATHERING_MS = 5000;

/**
 * 「指揮が見ているもの」 and 「知らせ方」, between what the person does next and the conversation: a line a section, opened by a
 * press. Reading it starts no turn, and nothing here sends anything to a Task or a question; only a way of telling is removed.
 */
export function ConductorWatch(props: Props) {
  const [watch, setWatch] = useState<ConductorWatchReply | null>(null);
  const [rules, setRules] = useState<NotifyRule[] | null>(null);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [removing, setRemoving] = useState<string | null>(null);
  const [, setMinute] = useState(0);
  // only the newest read of each is taken: an older one that comes late would bring a removed line back
  const watchSeq = useRef(0);
  const rulesSeq = useRef(0);
  const failed = (e: unknown) => props.onError(String((e as Error).message ?? e));
  const readWatch = () => {
    const seq = ++watchSeq.current;
    return api.watch().then((w) => void (seq === watchSeq.current && setWatch(w)), failed);
  };
  const readRules = () => {
    const seq = ++rulesSeq.current;
    return api.rules().then((r) => void (seq === rulesSeq.current && setRules(r.rules)), failed);
  };

  useEffect(() => {
    void Promise.all([readWatch(), readRules()]).then(props.onDrawn);
    // coming back to the screen is opening it
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      void readWatch();
      void readRules();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const minute = setInterval(() => setMinute((n) => n + 1), 60_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(minute);
    };
  }, []);
  // the list that was there on opening is not a change
  const nudges = useRef(props.nudges);
  useEffect(() => {
    if (nudges.current && props.nudges !== nudges.current) void readWatch();
    nudges.current = props.nudges;
  }, [props.nudges]);
  useEffect(() => {
    if (props.rulesRev !== undefined) void readRules();
  }, [props.rulesRev]);
  // until there is a kept read: a read that failed is made again too, and none while nobody looks
  const gathering = !watch || watch.at === null;
  useEffect(() => {
    if (!gathering) return;
    let over = false;
    // the next one after the reply: a slow one would be overtaken each time, and none drawn
    const again = async () => {
      await new Promise((r) => setTimeout(r, GATHERING_MS));
      if (over) return;
      if (document.visibilityState === "visible") await readWatch();
      if (!over) void again();
    };
    void again();
    return () => void (over = true);
  }, [gathering]);

  const remove = (id: string) => {
    setRemoving(id);
    const seq = ++rulesSeq.current;
    api
      .deleteRule(id)
      .then((r) => void (seq === rulesSeq.current && setRules(r.rules)))
      .catch((e) => {
        failed(e);
        void readRules();
      })
      .finally(() => setRemoving(null));
  };

  const now = Date.now();
  const tag = (workspaceId: string | null) => <WorkspaceTag ws={workspaceTag(props.workspaces, workspaceId)} />;
  const item = (i: WatchItem) => (
    <li key={i.key} data-item={i.key}>
      {i.pbi ? (
        <IssueLink workspaceId={i.pbi.workspaceId} number={i.pbi.number} url="" className="ghost link">
          {i.text}
        </IssueLink>
      ) : (
        <button className="ghost link" onClick={() => props.onOpenTask(i.taskId!)}>
          {i.text}
        </button>
      )}
      {i.pbi && i.taskId && (
        <button className="ghost link" onClick={() => props.onOpenTask(i.taskId!)}>
          {t(home.conductorOpenTask)}
        </button>
      )}
      {!i.pbi && tag(i.workspaceId)}
      <span>{i.sub}</span>
      {i.at !== null && <span>{ago(i.at, now)}</span>}
    </li>
  );
  const line = (l: WatchLine) => {
    const open = opened.has(l.key);
    const said = (
      <>
        <span className={`dot ${l.dot}`} />
        <span className="watch-said">
          <span className="watch-title">{l.title}</span>
          {l.parts.map((p) => (
            <span key={p.text} className={p.alert ? "watch-alert" : "watch-part"}>
              {p.text}
            </span>
          ))}
        </span>
      </>
    );
    return (
      <div key={l.key} className="watch-line" data-watch={l.key}>
        {l.items.length ? (
          <button className="watch-sum" aria-expanded={open} onClick={() => setOpened((o) => new Set(open ? [...o].filter((k) => k !== l.key) : [...o, l.key]))}>
            {said}
            <span className="watch-open">{t(open ? home.watchClose : home.watchOpen)}</span>
          </button>
        ) : (
          <div className="watch-sum">{said}</div>
        )}
        {open && l.items.length > 0 && (
          <ul className="next-list">
            {l.items.map(item)}
            {l.more > 0 && <li>{t(home.watchMore, { n: l.more })}</li>}
          </ul>
        )}
      </div>
    );
  };

  return (
    <>
      {watch && (
        <div className="card conductor-watch">
          <div className="next-head">
            <b>{t(home.watchHeading)}</b>
            <span className="m watch-at">{watchAsOf(watch.at, now)}</span>
          </div>
          {watchLines(watch).map(line)}
          <div className="watch-patrol">{patrolText(watch.patrol, now)}</div>
          {watch.patrol.error && <div className="note">{t(home.watchPatrolFailed, { why: watch.patrol.error })}</div>}
        </div>
      )}
      {rules && (
        <div className="card conductor-rules">
          <b>{t(home.rulesHeading)}</b>
          {rules.length === 0 ? (
            <div className="hint">{t(home.rulesNone)}</div>
          ) : (
            <ul>
              {rules.map((r) => (
                <li key={r.id} data-rule={r.id}>
                  <span>{r.text}</span>
                  <button disabled={removing !== null} onClick={() => remove(r.id)}>
                    {t(home.rulesDelete)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
