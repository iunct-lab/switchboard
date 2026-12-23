import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { BacklogIssueDetail, BacklogItem, BacklogSyncInfo } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { draftKey, editOf, formAfterRead, GUARANTEE_A, heldEditName, loadDraft, savedWords, syncLine, textDraftKey, valueText, type EditForm } from "../backlogSync.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { WorkspaceTag } from "./ui.tsx";

/** A row's or a workspace's sync state: the word, when it was last read in full, what waits and why; the promise on hover. */
export function SyncLine(props: { sync: BacklogSyncInfo; scope?: { id: string; name: string }; line?: ReturnType<typeof syncLine> }) {
  const l = props.line ?? syncLine(props.sync);
  return (
    <span className="m sync" data-sync={l.state} title={GUARANTEE_A}>
      {props.scope && <><WorkspaceTag ws={props.scope} />{" "}</>}
      {[l.label, ...l.parts].join(" · ")}
    </span>
  );
}

/** Whether a workspace's backlog is kept here, with no GitHub to send it to: the words of what is saved depend on it. */
export const KeptHere = createContext<(workspaceId: string) => boolean>(() => false);

/** A form's "a write is under way" and its one line of what came of the last: the edit form shares its own with its comment box. */
function useSaveState() {
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return { saving, setSaving, note, setNote };
}

/**
 * The comment field of an Issue: what was typed is kept (localStorage) until it is saved. Inside the edit form `form` is the
 * form's state, so a save disables the form too and its words go to the form's line; alone it has a line of its own.
 */
export function CommentBox(props: { target: EditTarget; onChanged: () => unknown; form?: ReturnType<typeof useSaveState> }) {
  const item = props.target;
  const words = savedWords(useContext(KeptHere)(item.workspaceId));
  const own = useSaveState();
  const { saving, setSaving, note, setNote } = props.form ?? own;
  const commentKey = textDraftKey(`${item.workspaceId}:${item.number}:comment`);
  // no storage where the page is rendered without a browser (the tests)
  const [comment, setComment] = useState(() => globalThis.localStorage?.getItem(commentKey) ?? "");
  const send = (text: string) => {
    setSaving(true);
    api
      .commentBacklog(item.workspaceId, item.number, text)
      .then(async () => {
        setComment("");
        localStorage.removeItem(commentKey);
        setNote(words.comment);
        await props.onChanged();
      })
      .catch((e) => setNote(t(m.commentFailed, { error: String(e.message ?? e) })))
      .finally(() => setSaving(false));
  };
  return (
    <>
      {props.form && <label className="hint">{t(m.comment)}</label>}
      <textarea rows={3} value={comment} disabled={saving} onChange={(e) => (localStorage.setItem(commentKey, e.target.value), setComment(e.target.value))} placeholder={words.commentHint} />
      <button className="ghost" disabled={saving || !comment.trim()} onClick={() => send(comment)}>
        {t(m.saveComment)}
      </button>
      {!props.form && note && <div className="hint backlog-note">{note}</div>}
    </>
  );
}

/**
 * An Issue's edit form under its row: the values as the daemon shows them (stored edits over GitHub's), saved
 * here at once and sent later — the two are told apart. What was typed is kept while the save fails (and across a reload,
 * localStorage) until it is saved; a held conflict shows both sides and takes an explicit choice.
 */
export function Editor(props: { target: EditTarget; comment?: boolean; onChanged: () => void; onError: (msg: string) => void }) {
  const item = props.target;
  const words = savedWords(useContext(KeptHere)(item.workspaceId));
  const [detail, setDetail] = useState<BacklogIssueDetail | null>(null);
  const [form, setForm] = useState<EditForm | null>(null);
  const key = draftKey(item.workspaceId, item.number);
  const state = useSaveState();
  const { saving, setSaving, note, setNote } = state;
  const [readFailed, setReadFailed] = useState(false);
  const last = useRef<BacklogIssueDetail | null>(null);
  const read = () =>
    api
      .backlogIssue(item.workspaceId, item.number)
      .then((d) => {
        const before = last.current;
        last.current = d;
        setReadFailed(false);
        setDetail(d);
        // what was typed and not saved comes back, over the Issue as read now; an untouched field follows the new read,
        // in the kept draft too
        setForm((f) => {
          const { form: next, keep } = formAfterRead(f && before ? { form: f, base: before } : null, loadDraft(localStorage, key), d);
          if (keep) localStorage.setItem(key, JSON.stringify(keep));
          return next;
        });
      })
      .catch((e) => (setReadFailed(true), props.onError(t(m.readIssueFailed, { n: item.number, error: String(e.message ?? e) }))));
  useEffect(() => {
    void read();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const change = (patch: Partial<EditForm>) =>
    setForm((f) => {
      const next = { ...f!, ...patch };
      if (last.current) localStorage.setItem(key, JSON.stringify({ form: next, base: { issue: last.current.issue, fields: last.current.fields, projectFields: last.current.projectFields } }));
      return next;
    });
  const save = () => {
    if (!detail || !form) return;
    const { edit, error } = editOf(detail, form);
    if (error) return setNote(error);
    if (!edit) return setNote(t(m.noChanges));
    setSaving(true);
    api
      .editBacklog(item.workspaceId, item.number, edit)
      .then(async () => {
        // only the draft that was saved: one typed since (in an editor opened again while this save was under way) stays
        if (JSON.stringify(loadDraft(localStorage, key)?.form) === JSON.stringify(form)) localStorage.removeItem(key);
        setNote(words.edit);
        // the form stays while it is read again (a failed read leaves it, not an empty editor)
        await read();
        props.onChanged();
      })
      // refused (409) or unreachable: the form keeps what was typed and is rebased on the Issue read again, so a retry
      // sends what changed against the newest value
      .catch((e) => {
        setNote(t(m.saveFailed, { error: String(e.message ?? e) }));
        void read();
      })
      .finally(() => setSaving(false));
  };
  // one choice at a time: a second click would carry the same revision and be told to choose again
  const resolve = (field: string, choice: "local" | "remote", expectedRevision: string) => {
    setSaving(true);
    return api
      .editBacklog(item.workspaceId, item.number, { resolve: { field, choice, expectedRevision } })
      .then(async () => {
        setNote(choice === "local" ? t(m.sendingLocal) : t(m.usingRemote));
        await read();
        props.onChanged();
      })
      .catch(async (e) => {
        // an old choice (409): GitHub or the edit moved since it was read — read again, choose again
        setNote(e.status === 409 ? t(m.conflictMoved) : t(m.chooseFailed, { error: String(e.message ?? e) }));
        await read();
      })
      .finally(() => setSaving(false));
  };
  // a refused send, its cause put right: back in the queue, sent with the next run
  const retry = (operation: string) => {
    setSaving(true);
    return api
      .editBacklog(item.workspaceId, item.number, { retry: { operation } })
      .then(async () => {
        setNote(t(m.retrying));
        await read();
        props.onChanged();
      })
      .catch(async (e) => {
        setNote(e.status === 409 ? t(m.stateMoved) : t(m.retryFailed, { error: String(e.message ?? e) }));
        await read();
      })
      .finally(() => setSaving(false));
  };
  if (!detail || !form)
    return readFailed ? (
      <div className="hint">
        {t(m.readFailed)}{" "}
        <button className="ghost link" onClick={() => void read()}>
          {t(m.reread)}
        </button>
      </div>
    ) : (
      <div className="hint">{t(m.loading)}</div>
    );
  const writable = detail.fetchState === "fetched";
  const set = (k: keyof EditForm) => (e: { target: { value: string } }) => change({ [k]: e.target.value } as Partial<EditForm>);
  return (
    <div className="backlog-edit" data-issue={item.url}>
      <SyncLine sync={detail.sync} />
      {/* the daemon's own words for what a send catches (the row's hover keeps the short form) */}
      <div className="hint">{detail.limits}</div>
      {detail.held.map((h) => (
        <div key={h.operation} className="backlog-held warn" data-field={h.field ?? ""}>
          <div>
            {heldEditName(h)}: {h.status === "conflict" ? t(m.heldConflict) : h.status === "failed" ? t(m.heldFailed) : t(m.heldUnknown)}
            {h.reason ? t(m.paren, { text: h.reason }) : ""}
          </div>
          {h.status === "failed" && (
            <button className="ghost" disabled={saving} onClick={() => retry(h.operation)}>
              {t(m.sendAgain)}
            </button>
          )}
          {h.conflict && (
            <>
              <div className="backlog-sides">
                <div>
                  <div className="hint">{t(m.sideLocal)}</div>
                  <pre className="wrap">{valueText(h.conflict.local)}</pre>
                </div>
                <div>
                  <div className="hint">{t(m.sideRemote)}</div>
                  <pre className="wrap">{valueText(h.conflict.remote, h.conflict.remoteRead)}</pre>
                </div>
              </div>
              <button className="ghost" disabled={saving || h.field === null} onClick={() => resolve(h.field!, "local", h.conflict!.revision)}>
                {t(m.sendLocal)}
              </button>{" "}
              <button className="ghost" disabled={saving || h.field === null} onClick={() => resolve(h.field!, "remote", h.conflict!.revision)}>
                {t(m.useRemote)}
              </button>
            </>
          )}
        </div>
      ))}
      {!writable && <div className="muted">{t(m.notWritable, { state: detail.fetchState })}</div>}
      <label className="hint">{t(m.fieldTitle)}</label>
      <input value={form.title} disabled={!writable || saving} onChange={set("title")} />
      <label className="hint">{t(m.fieldBody)}</label>
      <textarea rows={6} value={form.body} disabled={!writable || saving} onChange={set("body")} />
      <div className="row">
        <label className="hint" title={t(m.labelsTitle)}>{t(m.fieldLabels)}</label>
        <input value={form.labels} disabled={!writable || saving} onChange={set("labels")} />
        <label className="hint">{t(m.fieldState)}</label>
        <select value={form.state} disabled={!writable || saving} onChange={set("state")}>
          <option value="OPEN">{t(m.stateOpen)}</option>
          <option value="CLOSED">{t(m.stateClosed)}</option>
        </select>
      </div>
      <div className="row">
        <label className="hint">Milestone</label>
        <input value={form.milestone} disabled={!writable || saving} onChange={set("milestone")} />
        <label className="hint">{t(m.fieldParent)}</label>
        <input value={form.parent} disabled={!writable || saving} inputMode="numeric" onChange={set("parent")} />
      </div>
      {detail.projectFields.length === 0 ? (
        <div className="hint">{t(m.projectFieldsUnread)}</div>
      ) : (
        <>
          {detail.fields === null && <div className="hint">{t(m.notInProject)}</div>}
          {detail.projectFields.map((pf) => {
            const value = form.fields[pf.name] ?? "";
            const onChange = (e: { target: { value: string } }) => change({ fields: { ...form.fields, [pf.name]: e.target.value } });
            return (
              <div className="row" key={pf.name}>
                <label className="hint">{pf.name}</label>
                {pf.dataType === "SINGLE_SELECT" ? (
                  <select value={value} disabled={!writable || saving} onChange={onChange}>
                    <option value="">{t(m.fieldNone)}</option>
                    {[...(value && !pf.options.includes(value) ? [value] : []), ...pf.options].map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </select>
                ) : (
                  <input value={value} disabled={!writable || saving} inputMode={pf.dataType === "NUMBER" ? "numeric" : undefined} onChange={onChange} />
                )}
              </div>
            );
          })}
        </>
      )}
      <button className="pri" disabled={saving || !writable} onClick={save}>
        {t(m.save)}
      </button>
      {props.comment !== false && <CommentBox target={item} form={state} onChanged={async () => { await read(); props.onChanged(); }} />}
      {note && <div className="hint backlog-note">{note}</div>}
    </div>
  );
}

/** The Issue an edit form opens on: a row's, or one the sync line holds operations for (Closed ones too). */
export type EditTarget = Pick<BacklogItem, "workspaceId" | "number" | "url">;

/**
 * The edit form opens on demand: nothing is read for a row until it is opened. `summary`: what it is opened by (else 編集);
 * `held`: one on the sync line, an Issue that may have no row; `comment={false}`: no comment field.
 */
export function EditToggle(props: { target: EditTarget; summary?: string; held?: boolean; comment?: boolean; onChanged: () => void; onError: (msg: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="backlog-editor" data-issue={props.target.url} data-held={props.held ? "" : undefined} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{props.summary ?? t(m.edit)}</summary>
      {open && <Editor target={props.target} comment={props.comment} onChanged={props.onChanged} onError={props.onError} />}
    </details>
  );
}
