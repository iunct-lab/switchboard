import { type AwsLoginView } from "../api/daemon.ts";
import { t } from "../i18n.ts";
import { common as m } from "../i18n/common.ts";
import { settings } from "../i18n/settings.ts";

/** What the box shows of a login: the daemon's view of it (the card's `awsLogin` has the same three fields without the runner). */
export type AwsLoginShown = Omit<AwsLoginView, "runner">;

/**
 * The AWS login of a Bedrock runner, on the Settings row and on the 「AWS セッションの切れ」 card: the one button; while the
 * login waits, the approval page's link and the code (copied from here), and a way to cancel; what went wrong, and the
 * button again. The parent reads the state again (Settings polls it, the card re-reads the asks); this draws it and sends
 * the start and the cancel only.
 */
export function AwsLoginBox(props: { view: AwsLoginShown | null; busy: boolean; onStart: () => void; onCancel: () => void }) {
  const v = props.view;
  if (v?.state === "waiting")
    return (
      <span className="runner-login aws-login">
        {v.url && (
          <a className="button pri" href={v.url} target="_blank" rel="noreferrer">
            {t(m.awsLoginOpenPage)}
          </a>
        )}
        {v.code && (
          <span>
            {t(m.awsLoginCodeLabel)}
            <code className="device-code">{v.code}</code>{" "}
            <button className="ghost" onClick={() => void navigator.clipboard?.writeText(v.code!)}>
              {t(settings.copy)}
            </button>
          </span>
        )}
        <span className="hint">{t(m.awsLoginWaiting)}</span>
        <button className="ghost" disabled={props.busy} onClick={props.onCancel}>
          {t(m.awsLoginCancel)}
        </button>
      </span>
    );
  return (
    <span className="runner-login aws-login">
      {v?.state === "failed" && <span className="hint warn">{v.error ? t(m.awsLoginFailedWhy, { error: v.error }) : t(m.awsLoginFailed)}</span>}
      {v?.state === "done" && <span className="hint">{t(m.awsLoginDone)}</span>}
      <button className="pri" disabled={props.busy} onClick={props.onStart}>
        {t(m.awsLoginButton)}
      </button>
    </span>
  );
}
