import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { type Health, type WorkMachineConnection, type WorkMachinesView } from "../api/daemon.ts";
import type { WorkspaceClone } from "../api/workspaces.ts";
import { remaining } from "../deviceAuth.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import { canAdd, checksText, cardOf, repoChoices, reposParam, shouldPoll, workMachinesOn } from "../workMachines.ts";

/** How often a connect that waits is read again (the instance's pickup answers within the wait). */
const POLL_MS = 5_000;

/**
 * The 「作業マシン」 card of Settings (docs/design/work-machine.md, section 10). On the instance: the machines, the add
 * (starts one Task that runs `work-machine add`, and the Task's screen shows the SSO code) and the remove (confirmed). On a
 * PC: the connect to an instance, the wait with its mark and the time left, and leaving the instance (confirmed). Drawn
 * only while the environment turns the setup on; nothing is read then. Keys never reach the screen.
 */
export function WorkMachineSettings(props: { health: Health | null; clones: WorkspaceClone[]; onTaskStarted: (task: Task) => void; onError: (msg: string) => void; Card: (p: { title: string; id?: string; children: ReactNode }) => ReactNode }) {
  const on = workMachinesOn(props.health);
  const [view, setView] = useState<WorkMachinesView | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // the PC's pair URL from this visit's connect (not kept after a reload: the wait's own page is then 「やめる」 and connect again)
  const [pairUrl, setPairUrl] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [instanceUrl, setInstanceUrl] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.workMachines().then(setView).catch((e: unknown) => props.onError(String((e as Error).message ?? e)));
  }, [props.onError]);

  useEffect(() => {
    if (on) load();
  }, [on, load]);

  const polling = shouldPoll(view);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => { setNow(Date.now()); load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [polling, load]);

  if (!on || !view) return null;
  const repos = repoChoices(props.clones);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      props.onError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };
  const remove = (machine: string) => run(async () => {
    setRemoving(null);
    props.onTaskStarted(await api.removeWorkMachine(machine));
  });
  const leave = () => run(async () => {
    setLeaving(false);
    setPairUrl(null);
    await api.disconnectWorkMachine();
    load();
  });
  const connect = () => run(async () => {
    const r = await api.connectWorkMachine(instanceUrl.trim());
    setPairUrl(r.pairUrl);
    window.open(r.pairUrl, "_blank", "noopener");
    load();
  });

  return (
    <props.Card title={t(settings.wmTitle)} id="work-machines">
      <p className="hint">{t(settings.wmHint)}</p>
      {cardOf(view) === "instance" ? (
        <InstanceCard view={view} repos={repos} name={name} picked={picked} busy={busy} removing={removing} setName={setName} setPicked={setPicked} setRemoving={setRemoving} onAdd={() => run(async () => { props.onTaskStarted(await api.addWorkMachine(name.trim(), reposParam(picked))); })} onRemove={remove} />
      ) : (
        <PcCard connection={view.connection} now={now} pairUrl={pairUrl} instanceUrl={instanceUrl} busy={busy} leaving={leaving} setInstanceUrl={setInstanceUrl} setLeaving={setLeaving} onConnect={connect} onLeave={leave} onReopen={() => pairUrl && window.open(pairUrl, "_blank", "noopener")} />
      )}
    </props.Card>
  );
}

function InstanceCard(p: { view: WorkMachinesView; repos: string[]; name: string; picked: string[]; busy: boolean; removing: string | null; setName: (v: string) => void; setPicked: (v: string[]) => void; setRemoving: (v: string | null) => void; onAdd: () => void; onRemove: (machine: string) => void }) {
  const toggle = (repo: string) => p.setPicked(p.picked.includes(repo) ? p.picked.filter((r) => r !== repo) : [...p.picked, repo]);
  return (
    <>
      {p.view.machines.length === 0 ? (
        <p className="hint">{t(settings.wmNone)}</p>
      ) : (
        <table className="work-machines">
          <thead>
            <tr>
              <th>{t(settings.wmColName)}</th>
              <th>{t(settings.wmColRepos)}</th>
              <th>{t(settings.wmColState)}</th>
              <th>{t(settings.wmColChecks)}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {p.view.machines.map((m) => {
              const c = checksText(m.checks);
              return (
                <tr key={m.name}>
                  <td><code>{m.name}</code></td>
                  <td>{m.repos.join(", ")}</td>
                  <td>{t(m.state === "bundled" ? settings.wmStateBundled : settings.wmStatePicked)}</td>
                  <td>{c ? t(settings.wmChecks, { passed: c.passed, total: c.total }) : "—"}</td>
                  <td>
                    <button className="ghost" disabled={p.busy} aria-label={t(settings.wmRemoveTitle, { machine: m.name })} onClick={() => p.setRemoving(m.name)}>{t(settings.wmRemove)}</button>
                    {p.removing === m.name && (
                      <div className="perm" role="alertdialog" aria-label={t(settings.wmRemoveTitle, { machine: m.name })}>
                        <span>{t(settings.wmRemoveConfirm, { machine: m.name })}</span>{" "}
                        <button className="btn" disabled={p.busy} onClick={() => p.onRemove(m.name)}>{t(settings.wmRemoveGo)}</button>{" "}
                        <button className="ghost" onClick={() => p.setRemoving(null)}>{t(settings.wmCancel)}</button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="work-machine-add">
        <label className="hint">
          {t(settings.wmName)}{" "}
          <input value={p.name} maxLength={64} aria-describedby="wm-name-hint" onChange={(e) => p.setName(e.target.value)} />
        </label>
        <span id="wm-name-hint" className="hint">{t(settings.wmNameHint)}</span>
        <div className="hint">{t(settings.wmRepos)}</div>
        {p.repos.length === 0 && <span className="hint">{t(settings.wmNoRepos)}</span>}
        {p.repos.map((repo) => (
          <label key={repo} className="hint">
            <input type="checkbox" checked={p.picked.includes(repo)} onChange={() => toggle(repo)} /> <code>{repo}</code>
          </label>
        ))}
        <div>
          <button className="btn" disabled={p.busy || !canAdd(p.name, p.picked)} onClick={p.onAdd}>{t(settings.wmAdd)}</button>{" "}
          <span className="hint">{t(settings.wmAddNote)}</span>
        </div>
      </div>
    </>
  );
}

function PcCard(p: { connection: WorkMachineConnection; now: number; pairUrl: string | null; instanceUrl: string; busy: boolean; leaving: boolean; setInstanceUrl: (v: string) => void; setLeaving: (v: boolean) => void; onConnect: () => void; onLeave: () => void; onReopen: () => void }) {
  const c = p.connection;
  if (c.state === "connected") {
    return (
      <div>
        <p>{t(settings.wmConnected, { machine: c.machine ?? "", url: c.instanceUrl ?? "" })}</p>
        <button className="ghost" disabled={p.busy} onClick={() => p.setLeaving(true)}>{t(settings.wmLeave)}</button>
        {p.leaving && (
          <div className="perm" role="alertdialog" aria-label={t(settings.wmLeave)}>
            <span>{t(settings.wmLeaveConfirm)}</span>{" "}
            <button className="btn" disabled={p.busy} onClick={p.onLeave}>{t(settings.wmLeaveGo)}</button>{" "}
            <button className="ghost" onClick={() => p.setLeaving(false)}>{t(settings.wmCancel)}</button>
          </div>
        )}
      </div>
    );
  }
  if (c.state === "waiting") {
    return (
      <div>
        <p>{t(settings.wmWaiting)} · {t(settings.wmMark, { mark: c.mark ?? "" })}{c.until ? ` · ${t(settings.wmLeft, { left: remaining(c.until, p.now) })}` : ""}</p>
        {p.pairUrl && <button className="ghost" onClick={p.onReopen}>{t(settings.wmReopen)}</button>}{" "}
        <button className="ghost" disabled={p.busy} onClick={p.onLeave}>{t(settings.wmStop)}</button>
      </div>
    );
  }
  return (
    <div>
      {c.state === "failed" && <p className="error">{t(settings.wmFailed, { reason: c.reason ?? "" })}</p>}
      <label className="hint">
        {t(settings.wmUrl)}{" "}
        <input value={p.instanceUrl} placeholder="https://" aria-describedby="wm-url-hint" onChange={(e) => p.setInstanceUrl(e.target.value)} />
      </label>{" "}
      <span id="wm-url-hint" className="hint">{t(settings.wmUrlHint)}</span>
      <div>
        <button className="btn" disabled={p.busy || p.instanceUrl.trim() === ""} onClick={p.onConnect}>{t(settings.wmConnect)}</button>{" "}
        <span className="hint">{t(settings.wmConnectNote)}</span>
      </div>
    </div>
  );
}
