import { WorkMachineAddInput, WorkMachineBundleInput, WorkMachineChecksInput } from "@switchboard/protocol";
import { buildWorkMachineAddPrompt, buildWorkMachineRemovePrompt, workMachineAddTitle, workMachineRemoveTitle } from "../feedback.ts";
import { isMachineName } from "../machine.ts";
import type { Peer, Routes, ServerContext } from "../server/context.ts";
import { callingTask } from "../server/guards.ts";
import { connectionView, disconnect, parseInstanceUrl, startConnect } from "../server/work-machine-connect.ts";
import { PAIRING_SECRET, bindPairing, checksSummary, deleteWorkMachineBundle, listWorkMachines, pickupBundle, putWorkMachineBundle, readWorkMachineRecord, recordWorkMachineChecks } from "../work-machine-bundle.ts";
import { fitsIamUser } from "../work-machine-iam.ts";

/** The 404 of every route under /api/work-machines while the environment does not set SWITCHBOARD_WORK_MACHINE_SETUP=on. */
export const WORK_MACHINE_SETUP_OFF = "作業マシンの追加・つなぐ・外すは、この環境では有効になっていません（SWITCHBOARD_WORK_MACHINE_SETUP）";

/** How often the switch looks whether the other Tasks are idle, and how long it waits for them before it gives the hold up. */
const SWITCH_POLL_MS = 5_000;
const SWITCH_WAIT_MS = 60 * 60_000;

/** The switch that waits, per daemon. */
const switchWaits = new WeakMap<object, ReturnType<typeof setInterval>>();

export type WorkMachineCtx = Pick<ServerContext, "selfdev" | "cfg" | "bad" | "json" | "authorize" | "recentCheck" | "recentRefusal" | "startMetaTask" | "db" | "askRescue" | "holdForRestart" | "stopped" | "tokenCounts" | "mcp" | "scheduler" | "opts" | "restarting" | "broadcast" | "performRestart" | "deviceAuths" | "screenLook">;

/**
 * Waits until `busy()` is 0, then holds new starts and asks sb-rescue for the restart (counted and held with no await in
 * between, the way /api/daemon/promote does; no hold while waiting, since the restart hold lifts itself after a while).
 * One wait per daemon: a second ask while one waits joins it. Giving up, or a restart sb-rescue does not take, is noted
 * on the schedules' notes so a person sees it.
 */
export function switchWhenIdle(sc: Pick<ServerContext, "stopped" | "holdForRestart" | "askRescue" | "scheduler">, name: string, busy: () => number, timing = { pollMs: SWITCH_POLL_MS, waitMs: SWITCH_WAIT_MS }): void {
  if (switchWaits.has(sc)) return;
  const since = Date.now();
  const stop = () => { clearInterval(timer); switchWaits.delete(sc); };
  const timer = setInterval(async () => {
    if (sc.stopped) return stop();
    if (Date.now() - since > timing.waitMs) {
      stop();
      sc.scheduler.note(`作業マシン ${name} への切り替えをやめた: ${Math.round(timing.waitMs / 60_000)} 分たってもほかの Task が空かない。空いてから work-machine add（外すなら remove）をもう一度回す`);
      return;
    }
    if (busy() > 0) return;
    clearInterval(timer); // the marker stays until the ask is answered, so an ask meanwhile still joins this one
    const release = sc.holdForRestart(`作業マシン ${name} への切り替え`);
    const r = await sc.askRescue("/api/restart", { method: "POST" }).catch(() => null);
    release(r?.ok === true);
    switchWaits.delete(sc);
    if (r?.ok !== true) sc.scheduler.note(`作業マシン ${name} への切り替えの再起動を sb-rescue が受けなかった（${r?.status ?? "届かない"}）。work-machine add（外すなら remove）をもう一度回す`);
  }, timing.pollMs);
  switchWaits.set(sc, timer);
}

/**
 * The bundle and the switch come from a Task (its loopback token) only: a request on the passkey cookie is refused with 403,
 * so the screen cannot hand a key to the daemon or ask for the restart by itself.
 */
export const tokenOnly = async (sc: Pick<ServerContext, "authorize" | "json">, req: Request, srv: Peer): Promise<Response | null> => {
  const auth = await sc.authorize(req, srv);
  if (!auth.ok) return sc.json({ error: "unauthorized" }, 401);
  return auth.session === undefined ? null : sc.json({ error: "作業マシンの束と切り替えは、この環境の Task（トークン）からだけ送れる" }, 403);
};

/** Fixed paths under /api/work-machines/: a machine of one of these names could not be removed from the screen (DELETE /:name). */
const RESERVED = new Set(["connect", "connection", "pickup"]);

/**
 * The routes under /api/work-machines, before the gate. A later Task adds its route here: the gate and the test that iterates
 * this table cover it without a change to either.
 */
export function workMachineTable(sc: WorkMachineCtx): Routes {
  return {
    "/api/work-machines": {
      // the machines the instance has a record of (never a key; the checks as a summary)
      // (the pairing is left out: its hash is the one-time secret's, and only the pickup's own answer is for the PC)
      // the PC's own connection (none on an instance): its state, the instance it is connected to, and the mark while it waits
      // side: which card the screen shows ("pc" or "instance")
      GET: () => {
        const connection = connectionView(sc);
        // the instance is the daemon with the passkey login (the pair route needs it) or one that receives; a PC that never
        // connected has neither, so it is shown the PC's card from the start
        const side = sc.cfg.uplink.mode === "send" || connection.state !== "none" || (!sc.cfg.sessionPublicKey && sc.cfg.uplink.mode !== "receive") ? "pc" : "instance";
        return sc.json({ side, machines: listWorkMachines(sc.cfg.home).map(({ checks, pairing: _pairing, ...r }) => ({ ...r, checks: checksSummary(checks) })), connection });
      },
      // 作業マシンを足す from the screen: a passkey within the recent window, then one meta Task that runs `work-machine add`
      POST: async (req, srv) => {
        const refused = await sc.recentCheck(req, srv);
        if (refused) return refused;
        const parsed = WorkMachineAddInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad("machine と repos の形が違う");
        if (!isMachineName(parsed.data.machine)) return sc.bad("作業マシンの名前は英数字で始まり、英数字・_・- のみ");
        if (RESERVED.has(parsed.data.machine)) return sc.bad(`「${parsed.data.machine}」は作業マシンの経路の名前なので使えない`);
        if (!fitsIamUser(parsed.data.machine)) return sc.bad("作業マシンの名前が長すぎる（IAM のユーザー名が 64 字を超える）");
        const { machine, repos } = parsed.data;
        const r = await sc.startMetaTask({ kind: "work-machine-add", title: workMachineAddTitle(machine), prompt: buildWorkMachineAddPrompt({ machine, repos, when: new Date() }) });
        // started from the screen: its login may show its code
        if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
        return "task" in r ? sc.json(r.task, 201) : sc.bad(r.error, r.status);
      },
    },
    // the PC's "インスタンスにつなぐ": makes the one-time secret and the pair URL, and starts the pickup in the background.
    // Only a PC that is neither connected nor waiting may start it. No key or secret passes through here.
    "/api/work-machines/connect": {
      // a passkey within the recent window, as the restart it ends in asks (loopback has no login, so it passes there)
      POST: async (req, srv) => {
        const refused = await sc.recentCheck(req, srv);
        if (refused) return refused;
        const body = (await req.json().catch(() => null)) as { instanceUrl?: unknown } | null;
        const instanceUrl = typeof body?.instanceUrl === "string" ? parseInstanceUrl(body.instanceUrl) : null;
        if (!instanceUrl) return sc.bad("インスタンスの URL の形が違う（https:// か http:// で始まり、パスの無い URL）");
        const state = connectionView(sc).state;
        if (state === "waiting" || state === "connected") return sc.bad("この PC はすでに作業マシンとして結ばれている、または受け取り中。外してから結び直す", 409);
        return sc.json(startConnect(sc, instanceUrl));
      },
    },
    // "外れる": the PC's folder goes and it starts again alone (the instance's own removal is `work-machine remove`)
    "/api/work-machines/connection": {
      DELETE: async (req, srv) => (await sc.recentCheck(req, srv)) ?? sc.json(await disconnect(sc)),
    },
    "/api/work-machines/:name": {
      // 作業マシンを外す from the screen: a passkey within the recent window, then one meta Task that runs `work-machine remove`
      DELETE: async (req, srv) => {
        const refused = await sc.recentCheck(req, srv);
        if (refused) return refused;
        const name = String(req.params.name);
        if (!isMachineName(name)) return sc.bad("作業マシンの名前は英数字で始まり、英数字・_・- のみ");
        const r = await sc.startMetaTask({ kind: "work-machine-remove", title: workMachineRemoveTitle(name), prompt: buildWorkMachineRemovePrompt({ machine: name, when: new Date() }) });
        if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
        return "task" in r ? sc.json(r.task, 201) : sc.bad(r.error, r.status);
      },
    },
    "/api/work-machines/:name/pair": {
      // the binding of a PC's pickup: the hash of its one-time secret, from a passkey-logged-in person only (the cookie and a
      // recent passkey check; a Task's token is not that). The answer is when the binding ends.
      POST: async (req, srv) => {
        const auth = await sc.authorize(req, srv);
        if (!auth.ok || auth.session === undefined) return sc.json({ error: "unauthorized" }, 401);
        const recent = sc.recentRefusal(req, auth.session);
        if (recent) return recent;
        const name = String(req.params.name);
        if (!isMachineName(name)) return sc.bad("作業マシンの名前が要件外");
        const body = (await req.json().catch(() => null)) as { hash?: unknown } | null;
        if (typeof body?.hash !== "string" || !PAIRING_SECRET.test(body.hash)) return sc.bad("hash の形が違う（one-time secret の sha256 の 64 字の 16 進）");
        const bound = bindPairing(sc.cfg.home, name, body.hash);
        return bound ? sc.json(bound) : sc.bad("この作業マシンは受け渡し前の束が無い（先に work-machine add を回す）", 409);
      },
    },
    "/api/work-machines/:name/bundle": {
      // the hand-over of `work-machine add`: the key goes to the daemon's 0600 file and the answer is the key-free record
      PUT: async (req, srv) => {
        const refused = await tokenOnly(sc, req, srv);
        if (refused) return refused;
        const name = String(req.params.name);
        if (!isMachineName(name) || RESERVED.has(name)) return sc.bad("作業マシンの名前が要件外");
        // no zod message in the answer: it could echo a value
        const parsed = WorkMachineBundleInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad("束の形が違う");
        return sc.json(putWorkMachineBundle(sc.cfg.home, name, parsed.data));
      },
      // the removal of `work-machine remove`: the key file and the record go; a bundle that is not there is not an error
      DELETE: async (req, srv) => {
        const refused = await tokenOnly(sc, req, srv);
        if (refused) return refused;
        const name = String(req.params.name);
        if (!isMachineName(name)) return sc.bad("作業マシンの名前が要件外");
        return sc.json(deleteWorkMachineBundle(sc.cfg.home, name));
      },
    },
    "/api/work-machines/:name/checks": {
      // the results of the checks `work-machine add` ran (their item and pass or fail; the answer is the summary)
      POST: async (req, srv) => {
        const refused = await tokenOnly(sc, req, srv);
        if (refused) return refused;
        const name = String(req.params.name);
        if (!isMachineName(name)) return sc.bad("作業マシンの名前が要件外");
        const parsed = WorkMachineChecksInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad("検査の結果の形が違う");
        const saved = recordWorkMachineChecks(sc.cfg.home, name, parsed.data.checks);
        if (!saved) return sc.bad("この作業マシンの束が無い（先に work-machine add を回す）", 409);
        return sc.json(checksSummary(saved.checks));
      },
    },
    "/api/work-machines/:name/switch": {
      // the switch: once no other Task runs, a hold on new starts and sb-rescue's restart (the caller is not counted).
      // After `work-machine remove` the bundle is gone, so that run asks with `?removed=1`; the restart reads the registry again.
      POST: async (req, srv) => {
        const refused = await tokenOnly(sc, req, srv);
        if (refused) return refused;
        const name = String(req.params.name);
        const removed = new URL(req.url).searchParams.get("removed") === "1";
        const record = isMachineName(name) && !removed ? readWorkMachineRecord(sc.cfg.home, name) : null;
        if (!isMachineName(name) || (!removed && !record)) return sc.bad("この作業マシンの束が無い（先に work-machine add を回す）", 409);
        // a machine whose checks have not all passed is not switched to, whoever asks
        // item 5 is the daemon's own measure of a first intake after a switch, not one of the add's checks
        const added = (record?.checks ?? []).filter((c) => c.item !== 5);
        if (record && (!added.length || added.some((c) => !c.ok))) return sc.bad("この作業マシンの検査が通っていない（work-machine add をもう一度回す）", 409);
        const caller = callingTask(sc, req, srv);
        const busy = () => sc.db.listActiveTasks().filter((t) => t.id !== caller).length;
        switchWhenIdle(sc, name, busy);
        return sc.json({ state: "waiting", busy: busy() }, 202);
      },
    },
    // the PC's pickup of its bundle, with the one-time secret. Not on the cookie guard (the PC has no cookie; guards.ts's open
    // list), but gated like the rest: off, it answers 404. Only a secret whose hash a passkey-logged-in person bound, once.
    "/api/work-machines/pickup": {
      POST: async (req) => {
        const body = (await req.json().catch(() => null)) as { secret?: unknown } | null;
        if (typeof body?.secret !== "string" || !PAIRING_SECRET.test(body.secret)) return sc.bad("secret の形が違う");
        const picked = pickupBundle(sc.cfg.home, body.secret);
        // no detail in the refusal: the same answer for an unbound secret, a late one and a second pickup
        return picked ? sc.json(picked) : sc.json({ error: "not paired" }, 404);
      },
    },
  };
}

/**
 * Wraps a route group so that, unless the environment turns work-machine setup on, every method of every path answers
 * 404 with WORK_MACHINE_SETUP_OFF. The one place that decides; the routes themselves never read the setting.
 */
export function workMachineGate(sc: Pick<ServerContext, "cfg" | "bad">, routes: Routes): Routes {
  if (sc.cfg.workMachineSetup) return routes;
  return Object.fromEntries(Object.keys(routes).map((path) => [path, () => sc.bad(WORK_MACHINE_SETUP_OFF, 404)])) as Routes;
}

/** The routes under /api/work-machines, gated. */
export function workMachinesRoutes(sc: WorkMachineCtx): Routes {
  return workMachineGate(sc, workMachineTable(sc));
}
