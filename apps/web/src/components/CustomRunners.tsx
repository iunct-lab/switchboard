import { useEffect, useState, type ReactNode } from "react";
import type { CustomRunner } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import { aguiNotices, customRunnerFromDraft, PORT_LABEL, sendsOffHost, type CustomRunnerDraft } from "../runners.ts";

const EMPTY_DRAFT: CustomRunnerDraft = { port: "adk", sendWorkspaceMcp: false, name: "", label: "", url: "", app: "", tokenEnv: "", artifactSkipPrefix: "" };

/** The ADK servers that run as `custom:<name>` (docs/design/custom-adapter.md). No edit: remove and add again. */
export function CustomRunnersSection(props: { onError: (msg: string) => void; Card: (p: { title: string; children: ReactNode }) => ReactNode }) {
  const [list, setList] = useState<CustomRunner[] | null>(null);
  const [draft, setDraft] = useState<CustomRunnerDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [changed, setChanged] = useState(false);
  const { onError, Card } = props;
  useEffect(() => {
    api.customRunners().then(setList).catch((e) => onError(t(settings.adkUnreadable, { error: String(e.message ?? e) })));
  }, [onError]);
  const put = (next: CustomRunner[]) => {
    setSaving(true);
    return api
      .putCustomRunners(next)
      .then((saved) => {
        setList(saved);
        setChanged(true);
        return true;
      })
      .catch((e) => {
        setError(String(e.message ?? e));
        return false;
      })
      .finally(() => setSaving(false));
  };
  const add = () => {
    if (!list) return;
    const r = customRunnerFromDraft(draft, list);
    if ("error" in r) return setError(r.error);
    setError(null);
    void put([...list, r.entry]).then((ok) => ok && setDraft(EMPTY_DRAFT));
  };
  const field = (key: "name" | "label" | "url" | "app" | "tokenEnv" | "artifactSkipPrefix", label: string, placeholder: string, size: number) => (
    <label className="hint">
      {label} <input value={draft[key]} size={size} placeholder={placeholder} disabled={saving} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
    </label>
  );
  const offHost = draft.url.trim() !== "" && sendsOffHost(draft.url.trim());
  return (
    <Card title={t(settings.adk)}>
      <div className="muted">{t(settings.adkHint)}</div>
      {list?.length ? (
        <div>
          {/* ui-strings: value "custom:" "/ app" — the runner id's prefix and ADK's word for the app */}
          {list.map((r) => (
            <div key={r.name} className="row" style={{ flexWrap: "wrap", gap: "2px 12px", padding: "4px 0", alignItems: "baseline" }}>
              <b>custom:{r.name}</b>
              <span>{r.label}</span>
              <span style={{ overflowWrap: "anywhere" }}>
                {PORT_LABEL[r.port]} {r.url}
                {r.port === "adk" ? <> / app {r.app}{r.artifactSkipPrefix && <span className="hint"> {t(settings.adkSkipPrefixShown, { prefix: r.artifactSkipPrefix })}</span>}</> : r.sendWorkspaceMcp && <span className="hint">{t(settings.aguiSendsMcp)}</span>}
                {sendsOffHost(r.url) && <span className="hint">{t(settings.adkSentHere)}</span>}
              </span>
              <span>{r.tokenEnv ? t(settings.adkToken, { name: r.tokenEnv }) : t(settings.adkNoToken)}</span>
              <button className="ghost" disabled={saving} onClick={() => void put(list.filter((x) => x.name !== r.name))}>
                {t(settings.delete)}
              </button>
            </div>
          ))}
        </div>
      ) : (
        list && <div className="hint">{t(settings.nothingYet)}</div>
      )}
      {/* ui-strings: value "name" "label" "url" "app" "tokenEnv" "artifactSkipPrefix" "tool_output_" "research" "Research agent" — the fields' keys and a sample runner */}
      <div className="row" style={{ flexWrap: "wrap", gap: 6, marginTop: 8 }}>
        <label className="hint">
          {t(settings.runnerKind)}{" "}
          <select value={draft.port} disabled={saving} onChange={(e) => setDraft({ ...draft, port: e.target.value as CustomRunnerDraft["port"] })}>
            <option value="adk">{PORT_LABEL.adk}</option>
            <option value="agui">{PORT_LABEL.agui}</option>
          </select>
        </label>
        {field("name", t(settings.name), "research", 10)}
        {field("label", t(settings.displayName), "Research agent", 14)}
        {field("url", "URL", "http://127.0.0.1:8001", 24)}
        {draft.port === "adk" && field("app", t(settings.adkApp), "research_agent", 14)}
        {draft.port === "adk" && field("artifactSkipPrefix", t(settings.adkSkipPrefix), "tool_output_", 14)}
        {field("tokenEnv", t(settings.adkTokenEnv), "RESEARCH_TOKEN", 16)}
        <button disabled={saving || !list} onClick={add}>
          {t(settings.add)}
        </button>
      </div>
      {draft.port === "agui" && (
        <label className="hint">
          <input type="checkbox" checked={draft.sendWorkspaceMcp} disabled={saving} onChange={(e) => setDraft({ ...draft, sendWorkspaceMcp: e.target.checked })} /> {t(settings.aguiSendMcp)}
        </label>
      )}
      {draft.port === "adk" && offHost && <div className="hint">{t(settings.adkOffHost)}</div>}
      {draft.port === "agui" &&
        aguiNotices(draft).map((k) => (
          <div key={k} className="hint">
            {t(k === "request" ? settings.aguiNoticeRequest : k === "token" ? settings.aguiNoticeToken : settings.aguiNoticeConfirm)}
          </div>
        ))}
      {error && <div className="error">{error}</div>}
      {changed && <div className="hint">{t(settings.adkSaved)}</div>}
    </Card>
  );
}
