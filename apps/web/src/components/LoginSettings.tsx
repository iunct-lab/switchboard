import { Fragment, useEffect, useState } from "react";
import type { RunnerInfo, Settings, TaskSummary } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { type AwsLoginView, type GithubStatus, type Health } from "../api/daemon.ts";
import { awsLoginAfterReadError, githubRowView, loginRowView, logoutConfirmText, switchboardRowView, type LoginRow } from "../loginRow.ts";
import { logoutPath } from "../login.ts";
import { t } from "../i18n.ts";
import { common as m } from "../i18n/common.ts";
import { settings } from "../i18n/settings.ts";
import { RunnerLogin } from "./RunnerLogin.tsx";
import { AwsLoginBox } from "./AwsLoginBox.tsx";

/**
 * The login group of Settings: Switchboard, Claude Code, Codex and GitHub on rows of one shape (who, the state, the one
 * button), and under them the switch to Amazon Bedrock of each runner that can run on it. Not folded: the state is what
 * one comes here to read. Logout asks once (it cuts the login of the Tasks that are running), then asks the daemon.
 * The GitHub state is read when the group mounts and again after a login or logout, not on a timer.
 */
export function LoginSettings(props: { health: Health | null; tasks: TaskSummary[]; bedrock: Settings["bedrock"]; onBedrock: (runner: string, next: { region: string } | null) => void; bedrockLogin: Settings["bedrockLogin"]; onBedrockLogin: (runner: string, text: string | null) => void; onChanged: () => Promise<unknown>; onError: (msg: string) => void }) {
  const [gh, setGh] = useState<GithubStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const readGh = () => {
    api.githubStatus().then(setGh).catch(() => setGh(null));
  };
  useEffect(readGh, []);
  const runners = (props.health?.runners ?? []).filter((r) => loginRowView(r) !== null);
  const rows: Array<{ view: LoginRow; runner?: RunnerInfo }> = [
    // until the health is read the configuration is not known: no row rather than a wrong "no login needed"
    ...(props.health ? [{ view: switchboardRowView(props.health.login) }] : []),
    ...runners.map((r) => ({ view: loginRowView(r)!, runner: r })),
    ...(gh ? [{ view: githubRowView(gh) }] : []),
  ];
  const failed = (e: unknown) => props.onError(t(m.logoutFailed, { error: String((e as Error).message ?? e) }));
  const logout = (row: LoginRow) => {
    if (row.id === "switchboard") {
      const path = logoutPath(props.health?.login);
      if (!path) return;
      setBusy(true);
      fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" })
        .then((r) => (r.ok ? location.assign("/_auth/") : props.onError(t(settings.logoutFailed, { detail: r.status }))))
        .catch(failed)
        .finally(() => setBusy(false));
      return;
    }
    if (!confirm(logoutConfirmText(row.id, props.tasks))) return;
    setBusy(true);
    (row.id === "gh" ? api.githubLogout().then(readGh) : api.runnerLogout(row.id).then(props.onChanged))
      .catch(failed)
      .finally(() => setBusy(false));
  };
  return (
    <>
      {rows.map(({ view, runner }) => (
        <Fragment key={view.id}>
        <div className="login-row">
          <b className="login-who">{view.label}</b>
          <span className="hint login-state">{view.text}</span>
          {view.action === "logout" ? (
            <button className="ghost" disabled={busy} onClick={() => logout(view)}>
              {t(m.logout)}
            </button>
          ) : view.action === "login" && view.id !== "switchboard" ? (
            <RunnerLogin runner={view.id} onDone={() => void (view.id === "gh" ? readGh() : props.onChanged())} onError={props.onError} />
          ) : null}
        </div>
        {view.bedrock === "cli" ? <div className="hint">{t(m.loginBedrockCliWhere, { where: t(view.id === "claude" ? m.loginBedrockCliWhereClaude : m.loginBedrockCliWhereCodex) })}</div> : null}
        {runner && !runner.bedrockFrom && (runner.bedrockRunning ?? 0) >= 1 ? (
          <div className="hint">{t(m.bedrockStillRunning, { n: runner.bedrockRunning!, login: t(runner.id === "claude" ? m.bedrockNextClaude : m.bedrockNextPlan) })}</div>
        ) : null}
        </Fragment>
      ))}
      {runners.filter((r) => r.bedrockAvailable && r.bedrockFrom !== "cli").map((r) => (
        <BedrockSwitch key={r.id} runner={r} label={loginRowView(r)!.label} busy={busy} region={props.bedrock?.[r.id]?.region} onBedrock={(next) => props.onBedrock(r.id, next)} />
      ))}
      {runners.filter((r) => r.bedrockFrom).map((r) => (
        <AwsLoginCommand key={r.id} runner={r.id} label={loginRowView(r)!.label} saved={props.bedrockLogin?.[r.id]} busy={busy} onSave={(text) => props.onBedrockLogin(r.id, text)} />
      ))}
    </>
  );
}

/** Amazon Bedrock of one runner: only ever switched on by this button (a lapsed login never turns into it); the saved region stays editable, and the way back is there while it is on. */
function BedrockSwitch(props: { runner: RunnerInfo; label: string; busy: boolean; region?: string; onBedrock: (next: { region: string } | null) => void }) {
  const [region, setRegion] = useState(props.region ?? "");
  const on = props.runner.loginKind === "bedrock";
  const saved = props.region ?? "";
  return (
    <div className="login-bedrock bedrock-switch">
      <b className="login-who">{props.label}</b>
      <input aria-label={t(m.bedrockRegionLabel)} placeholder={t(m.bedrockRegionPlaceholder)} value={region} onChange={(e) => setRegion(e.target.value)} />
      {on ? (
        <>
          <button className="ghost" disabled={props.busy || !region.trim() || region.trim() === saved} onClick={() => props.onBedrock({ region: region.trim() })}>
            {t(m.bedrockSaveRegion)}
          </button>
          <button className="ghost" disabled={props.busy} onClick={() => props.onBedrock(null)}>
            {props.runner.id === "claude" ? t(m.bedrockBackClaude) : t(m.bedrockBackPlan)}
          </button>
        </>
      ) : (
        <button className="ghost" disabled={props.busy || !region.trim()} onClick={() => props.onBedrock({ region: region.trim() })}>
          {t(m.bedrockUse)}
        </button>
      )}
      <span className="hint">{t(m.bedrockHint)}</span>
    </div>
  );
}

/**
 * The AWS login command of one Bedrock runner (`Settings.bedrockLogin`): one line, saved or removed here. Once one is saved,
 * the login again is here too; its state is read while it waits, like the runner's own login.
 */
function AwsLoginCommand(props: { runner: string; label: string; saved?: string; busy: boolean; onSave: (text: string | null) => void }) {
  const [text, setText] = useState(props.saved ?? "");
  const [view, setView] = useState<AwsLoginView | null>(null);
  useEffect(() => {
    if (props.saved) api.awsLoginState(props.runner).then(setView).catch(() => undefined);
  }, [props.runner, props.saved]);
  useEffect(() => {
    if (view?.state !== "waiting") return;
    const timer = setInterval(() => {
      api.awsLoginState(props.runner).then(setView).catch((e) => setView((v) => awsLoginAfterReadError(v, e)));
    }, 2000);
    return () => clearInterval(timer);
  }, [view?.state, props.runner]);
  const start = () => {
    api.awsLogin(props.runner).then(setView).catch((e) => setView({ runner: props.runner, state: "failed", error: String(e.message ?? e) }));
  };
  const cancel = () => {
    api.awsLoginCancel(props.runner).then(setView).catch(() => setView(null));
  };
  return (
    <div className="login-bedrock aws-login-command">
      <b className="login-who">{props.label}</b>
      <input aria-label={t(m.awsCommandLabel)} placeholder={t(m.awsCommandPlaceholder)} value={text} onChange={(e) => setText(e.target.value)} />
      <button className="ghost" disabled={props.busy || text.trim() === (props.saved ?? "")} onClick={() => props.onSave(text.trim() || null)}>
        {t(m.awsCommandSave)}
      </button>
      {props.saved && (
        <button className="ghost" disabled={props.busy} onClick={() => { setText(""); props.onSave(null); }}>
          {t(m.awsCommandRemove)}
        </button>
      )}
      {props.saved && <AwsLoginBox view={view} busy={props.busy} onStart={start} onCancel={cancel} />}
      <span className="hint">{t(m.awsCommandHint)}</span>
    </div>
  );
}
