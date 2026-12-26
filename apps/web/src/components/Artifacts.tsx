import { type MouseEvent, useEffect, useRef, useState } from "react";
import type { Artifact } from "@switchboard/protocol";
import { type AppUse } from "../api/artifacts.ts";
import { api } from "../api/index.ts";
import { apiRaw } from "../api/request.ts";
import { appRequestDraft, appRequestOf, copyKind, downloadOf, folderPath, frameUnavailable, isMarkdown, isMarkdownPath, openFileName, openFileOfState, pickArtifact, viewOf } from "../artifacts.ts";
import { requestFeedback } from "./Feedback.tsx";
import { viewPath } from "../route.ts";
import { t } from "../i18n.ts";
import { panels as m } from "../i18n/panels.ts";
import { Markdown, type MdFiles, MdViewToggle } from "./Markdown.tsx";
import { useMdView } from "../mdView.ts";
import { type BridgeRequest, createBridge } from "../scratchBridge.ts";
import { CopyButton } from "./ui.tsx";
import { pathKeepingScope } from "../scope.ts";

export const UNDO_MS = 5000;
/** A fetched view url is used again for this long (the daemon's key lasts an hour). */
const KEY_REUSE_MS = 30 * 60 * 1000;
/** The address of the root of the copy a view url shows: the files of a folder report are under it. */
const rootOf = (url: string) => `/artifacts/${url.split("/")[2]}/`;
/** An open file of a folder report before it is read. */
const unread = (path: string) => ({ path, text: null as string | null, ok: false });

/** The 成果物 tab of a Task: register a file / folder / URL, switch between them, open, refresh, remove with undo. */
export function Artifacts(props: { taskId: string; openId?: string; /** bumped by each request to open: the same id opens again */ openSeq?: number; hidden?: boolean; onCount: (n: number) => void }) {
  const [items, setItems] = useState<Artifact[]>([]);
  const [sel, setSel] = useState<string | null>(props.openId ?? null);
  const selRef = useRef(sel); // the selection as the list reads below see it
  useEffect(() => {
    selRef.current = sel;
  }, [sel]);
  const [source, setSource] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState<Artifact | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = () =>
    api.listArtifacts(props.taskId).then((list) => {
      setItems(list);
      props.onCount(list.length);
      return list;
    });
  useEffect(() => {
    setUndo(null);
    return () => clearTimeout(undoTimer.current);
  }, [props.taskId]);
  // One read of the list for the mount and for each request to open one (a row of the conversation, Insights'
  // list — also while the tab is already mounted, and again on every press of the same row, by openSeq): the list is read
  // first (the agent may have registered the artifact since the tab was opened), then `pickArtifact` says what is selected;
  // a requested one that is gone since says so.
  useEffect(() => {
    let live = true;
    const want = props.openId;
    load().then(
      (list) => {
        if (!live) return;
        const pick = pickArtifact(list, want, selRef.current);
        setSel(pick.id);
        if (want) setErr(pick.gone ? t(m.artifactGone) : null);
      },
      (e) => live && setErr(String((e as Error).message ?? e)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load reads props.taskId, in the deps
  }, [props.taskId, props.openId, props.openSeq]);

  const add = async () => {
    if (!source.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const a = await api.addArtifact(props.taskId, { source: source.trim() });
      setSource("");
      await load();
      setSel(a.id);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (a: Artifact) => {
    setErr(null);
    try {
      await api.removeArtifact(a.id);
      const list = await load();
      if (sel === a.id) setSel(list[0]?.id ?? null);
      setUndo(a);
      clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };

  const restore = async () => {
    if (!undo) return;
    const a = undo;
    setUndo(null);
    setErr(null);
    clearTimeout(undoTimer.current);
    try {
      await api.restoreArtifact(a.id);
      await load();
      setSel(a.id);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };

  const current = items.find((a) => a.id === sel) ?? null;
  return (
    <div className="artifacts" hidden={props.hidden}>
      <div className="art-strip" role="tablist" aria-label={t(m.artifacts)}>
        {items.map((a) => (
          <span key={a.id} className={`art-tab${a.id === sel ? " on" : ""}`}>
            <button
              role="tab"
              aria-selected={a.id === sel}
              onClick={() => {
                setErr(null); // a choice on the strip ends the message of a row's request too
                setSel(a.id);
              }}
              title={a.source}
            >
              {a.title}
            </button>
            <button className="art-x" aria-label={t(m.removeNamed, { title: a.title })} title={t(m.remove)} onClick={() => remove(a)}>
              ×
            </button>
          </span>
        ))}
        <form
          className="art-add"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input value={source} onChange={(e) => setSource(e.target.value)} placeholder={t(m.sourcePlaceholder)} aria-label={t(m.sourceLabel)} />
          <button type="submit" disabled={busy || !source.trim()}>
            {t(m.add)}
          </button>
        </form>
      </div>
      {err && (
        <div className="warn" role="alert">
          {err}
        </div>
      )}
      {undo && (
        <div className="hint art-undo" role="status">
          {t(m.removed, { title: undo.title })}
          <button className="ghost" onClick={restore}>
            {t(m.undo)}
          </button>
        </div>
      )}
      {current ? <ArtifactBody key={`${current.id}:${current.updatedAt}`} a={current} shown={!props.hidden} onRefreshed={() => load().catch((e) => setErr(t(m.reloadListFailed, { error: String((e as Error).message ?? e) })))} /> : <div className="muted art-empty">{t(m.artifactsEmpty)}</div>}
    </div>
  );
}

/** One artifact opened in place (frame / image / text, 全画面, 取り直す). Also the body of a report on Insights. */
/**
 * `page`: the artifact is a page of its own (a pinned report opened from Insights): no meta row and no frame border, the
 * body takes the rest of the screen. The same body, frame and confirm as everywhere else.
 */
export function ArtifactBody(props: { a: Artifact; shown: boolean; onRefreshed: () => void; page?: boolean }) {
  const { a } = props;
  const how = viewOf(a);
  // A folder report: the file opened from its listing (or from a Markdown file of it), by its encoded path from the
  // folder's root. A Markdown file is drawn as a lone Markdown report is; another file is the frame's page. Which file
  // is open is kept in the history entry, as a link does: back and forward move between the files and the listing, and
  // the body made again (取り直す, another artifact and back) shows the same one.
  const [inner, setInner] = useState(() => {
    const path = openFileOfState(history.state, a.id);
    return path === null ? null : unread(path);
  });
  const innerPath = useRef(inner?.path ?? null); // as the listeners set up once see it
  const mdInner = inner !== null && isMarkdownPath(inner.path) ? inner : null;
  const md = isMarkdown(a) || mdInner !== null;
  // while a file of the folder is open, the bars and the frame name it, as they name a lone file
  const named = inner ? openFileName(a.source, inner.path) : a;
  const copy = copyKind(a);
  const bar = downloadOf(a);
  const read = how === "text" || copy === "content"; // a page or an SVG is read as text too, for コピー; the frame still loads its url
  const [mdView] = useMdView();
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [readOk, setReadOk] = useState(false);
  const [readStatus, setReadStatus] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const keyAt = useRef(0); // when the key in `url` was made
  const [renewing, setRenewing] = useState(false);
  const showInner = (path: string | null) => {
    if (path === innerPath.current) return;
    innerPath.current = path;
    setInner(path === null ? null : unread(path));
    // the key in the url may be old by now (the listing stays on screen): nothing is loaded with it, a new one is asked
    if (keyAt.current === 0 || Date.now() - keyAt.current <= KEY_REUSE_MS) return;
    setRenewing(true);
    api
      .viewArtifact(a.id)
      .then(({ url: u }) => {
        keyAt.current = Date.now();
        setUrl(u);
      })
      .catch((e) => setErr(String((e as Error).message ?? e)))
      .finally(() => setRenewing(false));
  };
  const openInner = (path: string | null) => {
    if (path === innerPath.current) return;
    history.pushState({ ...(history.state ?? {}), sbArtifactFile: { id: a.id, path } }, "");
    showInner(path);
  };
  useEffect(() => {
    const onPop = () => showInner(openFileOfState(history.state, a.id));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  // 全画面: the report over the whole screen, and three ways back to the Task screen — the 戻る button, Esc, and
  // the browser's / phone's back (an entry of its own in the history, so back closes it instead of leaving the app).
  const [full, setFull] = useState(false);
  // The mark of this opening: an entry made while it is open (a file of a folder) carries it too, so back to such an entry
  // stays in 全画面, and back past the opening closes it.
  const fullMark = useRef("");
  const openFull = () => {
    fullMark.current = `${a.id}:${Date.now()}`;
    history.pushState({ ...(history.state ?? {}), sbArtifactFull: fullMark.current }, "");
    setFull(true);
    // the inline url may be older than the key's hour (the tab stays mounted): the frame below loads a fresh one
    if (Date.now() - keyAt.current > KEY_REUSE_MS)
      api.viewArtifact(a.id).then(({ url: u }) => {
        keyAt.current = Date.now();
        setUrl(u);
      }, (e) => setErr(String((e as Error).message ?? e)));
  };
  // Not history.back(): a link inside the report (its table of contents) adds entries of its own, and back would only
  // move inside the report. The entry pushed on open stays; a later back over it changes nothing on screen.
  const closeFull = () => setFull(false);
  useEffect(() => {
    if (!full) return;
    const onPop = () => {
      if (history.state?.sbArtifactFull !== fullMark.current) setFull(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !askRef.current) closeFull(); // an open write confirm takes Esc for itself
    };
    addEventListener("popstate", onPop);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("popstate", onPop);
      removeEventListener("keydown", onKey);
    };
  }, [full]);
  // The artifact bridge (docs/design/scratch-apps.md): the frame stays opaque; a GET /api it posts is read here and
  // answered to that frame only — a message from any other window or another artifact's frame is ignored.
  // A write waits for the person in ScratchConfirm, one at a time (the bridge queues the next until this one closes).
  const inlineFrame = useRef<HTMLIFrameElement>(null);
  const fullFrame = useRef<HTMLIFrameElement>(null);
  const [ask, setAsk] = useState<{ req: BridgeRequest; answer: (yes: boolean) => void } | null>(null);
  const askRef = useRef(ask);
  askRef.current = ask;
  // A throwaway app: the first request through the bridge tells the daemon the page was used today (it counts a
  // day once and starts a request on the 3rd); the answer says whether that request was started.
  const [use, setUse] = useState<AppUse>({ appDays: a.appDays, appRequestTaskId: a.appRequestTaskId });
  const [usedNow, setUsedNow] = useState(false);
  const told = useRef(false);
  // Leaving the artifact (another tab hides it, or it unmounts) declines what is asked and what waits behind it
  const shownRef = useRef(props.shown);
  useEffect(() => {
    shownRef.current = props.shown;
    if (!props.shown) askRef.current?.answer(false);
  }, [props.shown]);
  useEffect(() => {
    let closed = false;
    const bridge = createBridge({
      frames: () => [inlineFrame.current?.contentWindow, fullFrame.current?.contentWindow].filter(Boolean),
      call: (r) => {
        if (!told.current) {
          told.current = true;
          setUsedNow(true);
          api.artifactAppUse(a.id).then((u) => !closed && setUse(u), () => undefined); // not counted: the page reads all the same
        }
        return apiRaw(r.path, r.method === "GET" ? undefined : { method: r.method, ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}) });
      },
      confirm: (req) =>
        closed || !shownRef.current
          ? Promise.resolve(false)
          : new Promise<boolean>((resolve) =>
          setAsk({
            req,
            answer: (yes) => {
              setAsk(null);
              resolve(yes);
            },
          }),
        ),
      reply: (to, result) => (to as Window).postMessage(result, "*"), // an opaque origin can only be named as "*"; the window is fixed to the asker
      // a screen of Switchboard's own (the path is checked): a new history entry, so back returns here; App's popstate
      // handler shows it, as for the browser's own back / forward
      navigate: (path) => {
        if (closed || !shownRef.current || location.pathname === path) return;
        history.pushState(null, "", pathKeepingScope(path, location.search));
        dispatchEvent(new PopStateEvent("popstate"));
      },
      openFile: (path) => {
        if (closed || !shownRef.current || a.kind !== "dir") return; // only a folder report has files to draw
        openInner(path);
      },
    });
    const onMessage = (e: MessageEvent) => void bridge({ source: e.source, data: e.data });
    addEventListener("message", onMessage);
    return () => {
      closed = true;
      removeEventListener("message", onMessage);
      askRef.current?.answer(false);
    };
  }, []);
  // A view key lasts an hour: the tab stays mounted, so ask again when it is shown after a long time away.
  useEffect(() => {
    // a frame's page is checked again when its check did not finish (hidden while it read)
    if (a.kind === "url" || !props.shown || (url !== null && (!read || text !== null) && (how !== "frame" || readStatus !== null) && Date.now() - keyAt.current < KEY_REUSE_MS)) return;
    let live = true;
    api
      .viewArtifact(a.id)
      .then(async ({ url: u }) => {
        if (!live) return;
        keyAt.current = Date.now();
        setUrl(u);
        // a page in a frame is read too (a folder's entry as well): its status tells whether the frame can show it
        if (read || how === "frame") {
          const r = await fetch(u);
          const body = await r.text();
          if (!live) return;
          setReadStatus(r.status);
          if (read) {
            setText(r.ok ? body : t(m.cannotRead, { status: r.status }));
            setReadOk(r.ok); // コピー copies the file, never the error shown in its place
          }
        }
      })
      .catch((e) => live && setErr(String((e as Error).message ?? e)));
    return () => {
      live = false;
    };
  }, [a.id, a.updatedAt, props.shown]);

  // A file of the folder that is open, once there is a url with a usable key: a Markdown file is read as a lone one is,
  // and any other only says whether it is there (the frame shows it).
  const openedPath = inner?.path ?? null;
  const root = url && !renewing ? rootOf(url) : null;
  useEffect(() => {
    if (openedPath === null || root === null) return;
    let live = true;
    const read = async () => {
      const r = await fetch(root + openedPath);
      if (!isMarkdownPath(openedPath) && r.ok) return void r.body?.cancel();
      const body = await r.text();
      if (live) setInner({ path: openedPath, text: r.ok ? body : t(m.cannotRead, { status: r.status }), ok: r.ok });
    };
    read().catch((e) => live && setErr(String((e as Error).message ?? e)));
    return () => {
      live = false;
    };
  }, [openedPath, root === null]);

  // The key in a url lasts an hour and the page may have sat for longer: a new tab or a download asks for a fresh one.
  // a folder's zip is the same copy's root with ?download=zip; the key is the second part of the path
  const openFresh = async (download: false | "file" | "zip") => {
    const w = download ? null : window.open("about:blank", "_blank");
    if (w) w.opener = null;
    try {
      const { url: fresh } = await api.viewArtifact(a.id);
      if (w) w.location.href = inner ? rootOf(fresh) + inner.path : fresh;
      else {
        const link = document.createElement("a");
        if (download === "zip") {
          link.href = `/artifacts/${fresh.split("/")[2]}/?download=zip`;
          link.download = `${a.title}.zip`;
        } else {
          link.href = fresh;
          link.download = a.entry ?? a.title;
        }
        link.click();
      }
    } catch (e) {
      w?.close();
      setErr(String((e as Error).message ?? e));
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    setErr(null);
    try {
      await api.refreshArtifact(a.id);
      props.onRefreshed();
    } catch (e) {
      setErr(t(m.refreshFailed, { error: String((e as Error).message ?? e) }));
    } finally {
      setRefreshing(false);
    }
  };

  const app = appRequestOf(use, usedNow);
  // 要望にする: the dialog names the artifact's Task by its title; a screen that has no title for it (判断待ち's
  // mockups) reads it first, and the id stands in only when that read fails
  const openAppRequest = async () => {
    let taskTitle = "taskTitle" in a && typeof a.taskTitle === "string" ? a.taskTitle : undefined;
    if (taskTitle === undefined) {
      const r = await apiRaw(`/api/tasks/${encodeURIComponent(a.taskId)}?limit=0`).catch(() => null);
      const title = (r?.body as { task?: { title?: unknown } } | undefined)?.task?.title;
      if (r && r.status === 200 && typeof title === "string") taskTitle = title;
    }
    requestFeedback({ text: appRequestDraft(a.title), source: { kind: "artifact", artifactId: a.id }, artifact: { title: a.title, taskId: a.taskId, ...(taskTitle !== undefined ? { taskTitle } : {}) } });
  };
  const openTaskPath = (id: string) => (e: MouseEvent) => {
    e.preventDefault();
    history.pushState(null, "", pathKeepingScope(viewPath({ name: "task", id }), location.search));
    dispatchEvent(new PopStateEvent("popstate"));
  };

  // the links and images of a Markdown file of a folder, read from where that file is
  const files: MdFiles | undefined = mdInner && root
    ? {
        src: (to) => {
          const path = folderPath(to, mdInner.path);
          return path === null ? null : root + path;
        },
        open: (to) => {
          const path = folderPath(to, mdInner.path);
          return path === null ? null : () => openInner(path);
        },
      }
    : undefined;
  // A .md in the preview once its text is read; everything else (and the switch on テキスト) as it was.
  const shownText = mdInner ? mdInner.text : text;
  const textBody = md && mdView === "preview" && shownText !== null
    ? <div className="art-text"><Markdown text={shownText} files={files} /></div>
    : <pre className="art-text">{shownText ?? t(m.loading)}</pre>;
  // the frame's page: the artifact's own, or a file of the folder that is not Markdown; `gone` says such a file cannot be read
  const frameSrc = renewing ? null : url && inner ? rootOf(url) + inner.path : url;
  const gone = mdInner ? null : (inner?.text ?? null);

  return (
    <div className={props.page ? "art-body page" : "art-body"}>
      {!props.page && (
        <div className="art-meta hint">
          <span className="mono" title={named.source}>{named.source}</span>
          {inner && (
            <button className="ghost" onClick={() => openInner(null)}>
              {t(m.backToList)}
            </button>
          )}
          {md && <MdViewToggle />}
          {/* the file's own text even while a .md shows its preview */}
          {(mdInner?.ok || copy === "url" || (copy === "content" && readOk)) && <CopyButton text={() => (copy === "url" ? a.source : (shownText ?? ""))} onError={setErr} />}
          {a.kind !== "url" && how !== "external" && url && !frameUnavailable(readStatus) && (
            <button className="art-full-open" onClick={openFull}>
              {t(m.fullScreen)}
            </button>
          )}
          {bar && (
            <button className="ghost" onClick={() => openFresh(bar)}>
              {t(m.download)}
            </button>
          )}
          {a.kind !== "url" && (
            <button className="ghost" onClick={refresh} disabled={refreshing}>
              {refreshing ? t(m.refreshing) : t(m.refresh)}
            </button>
          )}
          {app.offer && (
            <button className="ghost art-app-request" title={t(m.appRequestTitle)} onClick={openAppRequest}>
              {t(m.appRequest)}
            </button>
          )}
          {app.taskId && (
            <a className="art-app-task" href={viewPath({ name: "task", id: app.taskId })} onClick={openTaskPath(app.taskId)}>
              {t(m.appRequestStarted)}
            </a>
          )}
        </div>
      )}
      {err && (
        <div className="warn" role="alert">
          {err}
        </div>
      )}
      {a.kind === "url" && (
        <div className="art-open">
          <a className="btn" href={a.source} target="_blank" rel="noopener noreferrer">
            {t(m.openNewTab)}
          </a>
          <p className="muted">{t(m.externalNote)}</p>
        </div>
      )}
      {a.kind !== "url" && how === "frame" && !mdInner && gone === null && frameSrc && !full && !frameUnavailable(readStatus) && <iframe key={inner?.path} ref={inlineFrame} className="art-frame" title={named.title} sandbox="allow-scripts" src={frameSrc} />}
      {a.kind !== "url" && how === "frame" && frameUnavailable(readStatus) && <div className="muted">{t(m.cannotRead, { status: readStatus! })}</div>}
      {a.kind !== "url" && gone !== null && <div className="muted">{gone}</div>}
      {a.kind !== "url" && how === "image" && url && <img className="art-image" alt={a.title} src={url} />}
      {a.kind !== "url" && (how === "text" || mdInner) && textBody}
      {full && url && (
        <div className="art-full" role="dialog" aria-modal="true" aria-label={t(m.fullLabel, { title: a.title })}>
          <div className="art-full-bar">
            <button onClick={closeFull} autoFocus>
              {t(m.back)}
            </button>
            <span className="art-full-title" title={named.source}>
              {named.title}
            </span>
            {inner && (
              <button className="ghost" onClick={() => openInner(null)}>
                {t(m.backToList)}
              </button>
            )}
            {md && <MdViewToggle />}
            <button className="ghost" onClick={() => openFresh(false)}>
              {t(m.newTab)}
            </button>
          </div>
          {how === "frame" && frameUnavailable(readStatus) && <div className="muted">{t(m.cannotRead, { status: readStatus! })}</div>}
          {how === "frame" && !mdInner && gone === null && !frameUnavailable(readStatus) && (frameSrc
            ? <iframe key={inner?.path} ref={fullFrame} className="art-frame" title={named.title} sandbox="allow-scripts" src={frameSrc} />
            : <pre className="art-text">{t(m.loading)}</pre>)}
          {gone !== null && <div className="muted">{gone}</div>}
          {how === "image" && (
            <div>
              <img className="art-image" alt={a.title} src={url} />
            </div>
          )}
          {(how === "text" || mdInner) && textBody}
        </div>
      )}
      {ask && <ScratchConfirm title={a.title} req={ask.req} answer={ask.answer} />}
      {a.kind !== "url" && how === "external" && url && (
        <div className="art-open">
          <button className="btn" onClick={() => openFresh(false)}>
            {t(m.openNewTab)}
          </button>
          <button className="btn ghost" onClick={() => openFresh("file")}>
            {t(m.download)}
          </button>
        </div>
      )}
    </div>
  );
}

/** The longest body shown in the confirm; the rest is cut (the request still sends all of it). */
export const CONFIRM_BODY_MAX = 2_000;
/** 実行する takes a press only after this long. */
const CONFIRM_ARM_MS = 500;

/**
 * The confirm before an artifact's write goes to the API (docs/design/scratch-apps.md): what it would do, once. The
 * focus starts on やめる; Esc and a press outside the box are やめる too. No "don't ask again" (ui-layers.md).
 */
function ScratchConfirm(props: { title: string; req: BridgeRequest; answer: (yes: boolean) => void }) {
  const { req, answer } = props;
  // a click meant for the page under the dialog (a double click on its button) must not land on 実行する
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") answer(false);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [answer]);
  const body = req.body === undefined ? "" : JSON.stringify(req.body, null, 2) ?? "";
  const shown = body.length > CONFIRM_BODY_MAX ? `${body.slice(0, CONFIRM_BODY_MAX)}\n${t(m.bodyCut, { n: CONFIRM_BODY_MAX.toLocaleString() })}` : body;
  return (
    <div className="recent-check scratch-confirm" role="alertdialog" aria-modal="true" aria-label={t(m.confirmLabel)} onClick={(e) => e.target === e.currentTarget && answer(false)}>
      <div className="recent-check-box">
        <p>{t(m.confirmText, { title: props.title })}</p>
        <pre className="scratch-confirm-req">{`${req.method} ${req.path}${shown ? `\n\n${shown}` : ""}`}</pre>
        <div className="scratch-confirm-actions">
          <button autoFocus onClick={() => answer(false)}>
            {t(m.cancel)}
          </button>
          <button disabled={!armed} onClick={() => answer(true)}>
            {t(m.run)}
          </button>
        </div>
      </div>
    </div>
  );
}
