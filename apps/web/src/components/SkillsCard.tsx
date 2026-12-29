import { useEffect, useState } from "react";
import type { SkillSampleInfo, Workspace, WorkspaceSkill } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { loadScope, scopeFromSearch } from "../scope.ts";
import { renameSkill, skillBlocker, skillDraft, skillInput, skillOrigin, type SkillDraft } from "../skillForm.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";

/** The open form, shown only while `ws` is the workspace on the card: `editing` = the name of the skill being edited (null = a new one); `base` = the sample as it was when the form opened. */
interface Form {
  ws: string;
  editing: string | null;
  draft: SkillDraft;
  base: SkillSampleInfo | undefined;
  file: string;
  error: string | null;
}

const newForm = (ws: string, base: SkillSampleInfo | undefined): Form => ({ ws, editing: null, draft: skillDraft(base ?? null), base, file: "SKILL.md", error: null });
const message = (e: unknown) => String((e as Error).message ?? e);

/**
 * Settings → スキル: the skills added to one workspace (of any kind, Switchboard's own too), added from a sample or from
 * nothing, edited and removed. Drawn when the card is first opened.
 */
export function SkillsCard(props: { workspaces: Workspace[]; onError: (msg: string) => void }) {
  const { workspaces, onError } = props;
  // starts on the screen's scope; all (or one that is not registered) starts on the first
  const [picked, setPicked] = useState<string | null>(() => {
    const named = scopeFromSearch(location.search);
    return named === undefined ? loadScope(localStorage) : named;
  });
  const ws = workspaces.find((w) => w.id === picked)?.id ?? workspaces[0]?.id;
  const [read, setRead] = useState<{ ws: string; samples: SkillSampleInfo[]; skills: WorkspaceSkill[] } | null>(null);
  const [saved, setSaved] = useState(0);
  const [opened, setForm] = useState<Form | null>(null);
  const form = opened?.ws === ws ? opened : null;
  const [busy, setBusy] = useState(false);
  // read again after a save here, and with the Workspaces' list (the daemon sends workspaces.updated on every save), so a
  // name added elsewhere holds 追加 back here too (a PUT would replace it)
  useEffect(() => {
    if (!ws) return;
    let live = true;
    Promise.all([api.skillSamples(), api.workspaceSkills(ws)]).then(
      ([samples, skills]) => live && setRead({ ws, samples, skills }),
      (e) => live && onError(t(settings.skillsUnreadable, { error: message(e) })),
    );
    return () => {
      live = false;
    };
  }, [ws, workspaces, saved, onError]);
  if (!ws) return null;
  if (read?.ws !== ws) return <div className="muted">{t(settings.loading)}</div>;
  const { samples, skills } = read;

  const pick = (id: string) => {
    setPicked(id);
    // an edit belongs to the workspace it was opened in; a new skill's text stays for the other one
    if (form?.editing) setForm(null);
    else if (form) setForm({ ...form, ws: id, error: null });
  };
  // the choice is held from here on: a workspace registered now may come first in the list
  const openForm = (next: Form) => {
    setPicked(next.ws);
    setForm(next);
  };
  const edit = (skill: WorkspaceSkill) =>
    openForm({ ws, editing: skill.name, draft: { sample: skill.sample, name: skill.name, files: skill.files }, base: samples.find((s) => s.name === skill.sample), file: "SKILL.md", error: null });
  const blocker = form ? skillBlocker(form.draft, form.editing ? [] : skills.map((s) => s.name)) : null;

  const save = async () => {
    if (!form) return;
    const { draft, base, editing } = form;
    setBusy(true);
    try {
      await api.putWorkspaceSkill(ws, draft.name, skillInput(draft, base));
      setForm(null);
      setSaved((n) => n + 1);
    } catch (e) {
      setForm((cur) => cur && { ...cur, error: message(e) });
    } finally {
      setBusy(false);
    }
  };
  const remove = async (skill: WorkspaceSkill) => {
    if (!confirm(t(skill.follows ? settings.skillRemoveConfirm : settings.skillRemoveOwnConfirm, { name: skill.name }))) return;
    setBusy(true);
    try {
      await api.deleteWorkspaceSkill(ws, skill.name);
      setForm((cur) => (cur?.editing === skill.name ? null : cur));
      setSaved((n) => n + 1);
    } catch (e) {
      onError(t(settings.skillRemoveFailed, { error: message(e) }));
    } finally {
      setBusy(false);
    }
  };

  const fields = form && (
    <div className="policy-edit skill-form">
      {!form.editing && (
        <label className="ask-policy-field">
          {t(settings.skillFromSample)}
          <select value={form.draft.sample ?? ""} disabled={busy} onChange={(e) => setForm(newForm(ws, samples.find((s) => s.name === e.target.value)))}>
            <option value="">{t(settings.skillNoSample)}</option>
            {samples.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="ask-policy-field">
        {t(settings.name)}
        <input value={form.draft.name} readOnly={busy || !!form.editing} spellCheck={false} onChange={(e) => setForm({ ...form, draft: renameSkill(form.draft, e.target.value), error: null })} />
      </label>
      {Object.keys(form.draft.files).length > 1 && (
        <label className="ask-policy-field">
          {t(settings.skillFile)}
          <select value={form.file} onChange={(e) => setForm({ ...form, file: e.target.value })}>
            {Object.keys(form.draft.files).map((path) => (
              <option key={path} value={path}>
                {path}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="ask-policy-field">
        {t(settings.skillBody)}
        <textarea
          rows={12}
          readOnly={busy}
          spellCheck={false}
          style={{ boxSizing: "border-box", fontFamily: "ui-monospace, monospace", fontSize: 12 }}
          value={form.draft.files[form.file] ?? ""}
          onChange={(e) => setForm({ ...form, draft: { ...form.draft, files: { ...form.draft.files, [form.file]: e.target.value } }, error: null })}
        />
      </label>
      {form.error && (
        <div role="alert" className="hint warn" style={{ overflowWrap: "anywhere" }}>
          {form.error}
        </div>
      )}
      <div className="policy-actions" style={{ alignItems: "center" }}>
        <button className="pri" disabled={busy || !!blocker} onClick={() => void save()}>
          {t(form.editing ? settings.save : settings.skillAdd)}
        </button>
        {form.editing && (
          <button className="ghost" disabled={busy} onClick={() => setForm(null)}>
            {t(settings.cancel)}
          </button>
        )}
        {blocker ? <span className="hint">{blocker}</span> : skillInput(form.draft, form.base).files === null && <span className="hint">{t(settings.skillFollows)}</span>}
      </div>
    </div>
  );

  return (
    <>
      <div className="muted">{t(settings.skillsHint)}</div>
      <div className="row" style={{ justifyContent: "flex-start" }}>
        <select aria-label="Workspace" value={ws} disabled={busy} style={{ minWidth: 0, flex: "0 1 20em" }} onChange={(e) => pick(e.target.value)}>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
        <button className="ghost" disabled={busy} onClick={() => (form && !form.editing ? setForm(null) : openForm(newForm(ws, undefined)))}>
          {t(form && !form.editing ? settings.cancel : settings.skillOpenAdd)}
        </button>
      </div>
      {form && !form.editing && fields}
      {skills.length === 0 && <div className="muted">{t(settings.skillsNone)}</div>}
      {skills.map((skill) => (
        <div key={skill.name} className="row skill-row" data-skill={skill.name} style={{ flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
            <div className="skill-name">{skill.name}</div>
            <div className="hint skill-origin">{skillOrigin(skill)}</div>
          </div>
          {form?.editing === skill.name ? (
            <div style={{ flexBasis: "100%", minWidth: 0 }}>{fields}</div>
          ) : (
            <div className="policy-actions">
              {/* a following one whose sample is gone has no files left to edit */}
              {skill.files["SKILL.md"] !== undefined && (
                <button className="ghost" disabled={busy} onClick={() => edit(skill)}>
                  {t(settings.edit)}
                </button>
              )}
              <button className="ghost" disabled={busy} onClick={() => void remove(skill)}>
                {t(settings.skillRemove)}
              </button>
            </div>
          )}
        </div>
      ))}
    </>
  );
}
