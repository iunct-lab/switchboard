import { useEffect, useState } from "react";
import { api } from "../api/index.ts";
import type { WorkMachineRow } from "../api/daemon.ts";
import { t } from "../i18n.ts";
import { settings } from "../i18n/settings.ts";
import { bundledMachines, pairMark } from "../workMachines.ts";

/**
 * The approval screen a PC's 「インスタンスにつなぐ」 opens: `#/work-machines/pair/<H>` on the instance. The person has
 * logged in with a passkey (the screen's own login), compares the mark with the PC's, picks the machine waiting for its
 * pickup and binds H to it (`pair`, 10 minutes). The keys never pass here; the PC picks them up once with its secret.
 */
export function WorkMachinePair(props: { hash: string; onError: (msg: string) => void; onDone: () => void }) {
  const [machines, setMachines] = useState<WorkMachineRow[] | null>(null);
  const [name, setName] = useState("");
  const [until, setUntil] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.workMachines().then((v) => {
      const waiting = bundledMachines(v.machines);
      setMachines(waiting);
      setName((n) => n || waiting[0]?.name || "");
    }).catch((e: unknown) => props.onError(String((e as Error).message ?? e)));
  }, [props.onError]);

  const pair = async () => {
    setBusy(true);
    try {
      setUntil((await api.pairWorkMachine(name, props.hash)).until);
    } catch (e) {
      props.onError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="work-machine-pair">
      <h2>{t(settings.wmPairTitle)}</h2>
      <p>{t(settings.wmPairMark, { mark: pairMark(props.hash) })}</p>
      {machines === null ? null : machines.length === 0 ? (
        <p className="hint">{t(settings.wmPairNone)}</p>
      ) : until === null ? (
        <div>
          <label>
            {t(settings.wmPairPick)}{" "}
            <select value={name} onChange={(e) => setName(e.target.value)}>
              {machines.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
            </select>
          </label>
        </div>
      ) : (
        <p>{t(settings.wmPairDone)}</p>
      )}
      <div>
        {machines && machines.length > 0 && until === null && (
          <button className="btn pri" disabled={busy || name === ""} onClick={pair}>{t(settings.wmPairGo, { machine: name })}</button>
        )}{" "}
        <button className="ghost" onClick={props.onDone}>{t(until === null ? settings.wmPairBack : settings.wmPairClose)}</button>
      </div>
    </div>
  );
}
