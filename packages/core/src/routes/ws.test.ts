// test-reads: none
// The terminal socket's entrance, called with a context made by hand: no daemon or shell. The event socket's idle
// count runs over a real loopback server (Bun.serve on a free port) with the real /ws route and socket handlers, and
// sb-rescue's checkDaemon as the probe; the stop command and the clock are the only stand-ins.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDaemon } from "../../../../rescue/src/promote.ts";
import { HostIdle } from "../hostidle.ts";
import { PtyManager } from "../pty.ts";
import { socketHandlers } from "../server/serve.ts";
import { ptyTarget, socketGate, wsRoutes } from "./ws.ts";

const dir = mkdtempSync(join(tmpdir(), "switchboard-test-ws-route-"));
const file = join(dir, "a-file");
writeFileSync(file, "");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bad = (message: string, status = 400) => Response.json({ error: message }, { status });
type Row = { id: string; cwd?: string; path?: string; machine?: string | null };
/** A store with these Tasks and Workspaces; `asked` is every id looked up. */
const store = (tasks: Row[], workspaces: Row[]) => {
  const asked: string[] = [];
  return { asked, db: { getTask: (id: string) => (asked.push(id), tasks.find((t) => t.id === id) ?? null), getWorkspace: (id: string) => (asked.push(id), workspaces.find((w) => w.id === id) ?? null) } as never };
};
const target = (q: string, s = store([{ id: "tsk_here", cwd: dir }, { id: "tsk_pc", cwd: dir, machine: "pc" }, { id: "tsk_gone", cwd: join(dir, "missing") }], [{ id: "ws_here", path: dir }, { id: "ws_gone", path: join(dir, "missing") }, { id: "ws_file", path: file }]), mode: "send" | "receive" | null = null) => {
  const r = ptyTarget({ db: s.db, bad, cfg: { uplink: { mode } } as never }, new URLSearchParams(q));
  return r instanceof Response ? r.status : r;
};

describe("whose shell /ws/pty opens", () => {
  test("a Task's shell starts in the Task's stored cwd; a Workspace's in the Workspace's stored path, whatever else the query carries", () => {
    expect(target("task=tsk_here")).toEqual({ key: "tsk_here", cwd: dir, task: "tsk_here", teleport: false });
    expect(target("task=tsk_here&teleport=1")).toMatchObject({ teleport: true });
    expect(target("workspace=ws_here")).toEqual({ key: "ws_here", cwd: dir, teleport: false });
    expect(target("workspace=ws_here&cwd=/&path=/etc")).toEqual({ key: "ws_here", cwd: dir, teleport: false });
  });

  test("a Workspace id that is not an id (a path, dots, empty) is not looked up; an unknown one is 404", () => {
    const s = store([], [{ id: "/etc", path: "/etc" }, { id: "ws_../x", path: "/" }, { id: "", path: "/" }]);
    for (const id of ["/etc", "ws_../x", "", "ws_", `ws_${"a".repeat(65)}`]) expect(target(`workspace=${encodeURIComponent(id)}`, s)).toBe(404);
    expect(s.asked).toEqual([]);
    expect(target("workspace=ws_nope")).toBe(404);
  });

  test("a Workspace whose path is not on this machine, or is a file, is refused with 409", () => {
    expect(target("workspace=ws_gone")).toBe(409);
    expect(target("workspace=ws_file")).toBe(409);
  });

  test("a Task that ran on another machine gets no shell here, nor a Teleport; neither does a Task whose cwd is not on this machine", () => {
    expect(target("task=tsk_pc")).toBe(409);
    expect(target("task=tsk_pc&teleport=1")).toBe(409);
    expect(target("task=tsk_gone")).toBe(409);
    expect(target("task=nope")).toBe(404);
  });

  test("on a work machine the Workspace terminal is refused with 409 before any lookup; a Task's shell still opens; the instance and a machine alone open both", () => {
    const s = store([{ id: "tsk_here", cwd: dir }], [{ id: "ws_here", path: dir }]);
    expect(target("workspace=ws_here", s, "send")).toBe(409);
    expect(s.asked).toEqual([]);
    expect(target("task=tsk_here", s, "send")).toMatchObject({ key: "tsk_here" });
    expect(target("workspace=ws_here", s, "receive")).toMatchObject({ key: "ws_here" });
    expect(target("workspace=ws_here", s, null)).toMatchObject({ key: "ws_here" });
  });

  test("Teleport is a Task's: with a Workspace it is 400", () => {
    expect(target("workspace=ws_here&teleport=1")).toBe(400);
  });
});

describe("the upgrade check is one for both kinds of shell", () => {
  // a store that fails the test when anything is read from it: a refused request must not get as far as its target
  const untouched = new Proxy({}, { get: (_t, k) => () => { throw new Error(`db.${String(k)} was read before the upgrade check passed`); } }) as never;
  const pty = {} as never;
  const req = (q: string, headers: Record<string, string> = {}) => new Request(`http://127.0.0.1:47831/ws/pty?${q}`, { headers: { host: "127.0.0.1:47831", ...headers } });
  const context = (over: object) => ({ refused: (_q: Request, _s: unknown, res: Response) => res, bad, authorize: async () => ({ ok: true, session: "cookie" }), recentRefusal: () => null, pty, db: untouched, cfg: { uplink: { mode: null } } as never, clientOf: () => "", logOp: () => undefined, ...over }) as never;
  const answer = async (sc: never, q: string, headers?: Record<string, string>) => {
    const r = await (wsRoutes(sc)["/ws/pty"] as (req: Request, srv: unknown) => Promise<Response>)(req(q, headers), undefined);
    return { status: r.status, body: await r.json() };
  };
  const KINDS = ["task=tsk_x", "workspace=ws_x", "task=tsk_x&teleport=1", "workspace=ws_x&shell=abc"];

  test("a foreign Origin, no login, a cookie session with no recent passkey check and a daemon with no PTY refuse a Task's shell and a Workspace's shell with the same answer, before the target is read", async () => {
    const cases: [string, never, Record<string, string> | undefined, number][] = [
      ["cross-origin", context({ authorize: async () => { throw new Error("asked for the login of a cross-origin request"); } }), { origin: "http://evil.example" }, 403],
      ["unauthorized", context({ authorize: async () => ({ ok: false }) }), undefined, 401],
      ["no recent check", context({ recentRefusal: (_r: Request, session: string | undefined) => (session === "cookie" ? Response.json({ error: "recent check needed", reason: "recent" }, { status: 401 }) : null) }), undefined, 401],
      ["no PTY", context({ pty: null }), undefined, 404],
    ];
    for (const [name, sc, headers, status] of cases) {
      const answers = await Promise.all(KINDS.map((q) => answer(sc, q, headers)));
      for (const a of answers) expect({ name, ...a }).toEqual({ name, ...answers[0]! });
      expect({ name, status: answers[0]!.status }).toEqual({ name, status });
    }
  });

  test("the login is asked for fresh and with the query token allowed, for both sockets; only the shell asks for the recent check and the PTY", async () => {
    const seen: unknown[] = [];
    const sc = context({ authorize: async (_r: Request, _s: unknown, allowQuery: boolean, fresh: boolean) => (seen.push([allowQuery, fresh]), { ok: true }), recentRefusal: () => (seen.push("recent"), null), pty: null });
    expect(await socketGate(sc, req("x"), undefined, false)).toEqual({ session: undefined });
    expect(seen).toEqual([[true, true]]);
    expect(((await socketGate(sc, req("x"), undefined, true)) as Response).status).toBe(404);
    expect(seen).toEqual([[true, true], [true, true], "recent"]);
  });
});

describe("the close message", () => {
  const manager = async () => {
    const kills: number[] = [];
    let n = 0;
    const spawn = () => {
      const pid = 4_194_500 + n++;
      const exits: (() => void)[] = [];
      return { pid, onData: () => undefined, onExit: (f: () => void) => void exits.push(f), write: () => undefined, resize: () => undefined, kill: () => { kills.push(pid); for (const f of exits) f(); } };
    };
    const m = (await PtyManager.load(async () => ({ spawn: spawn as never })))!;
    kills.length = 0;
    return { m, kills };
  };
  const send = (m: PtyManager, data: object, message: object) => socketHandlers({ pty: m } as never).message!({ data } as never, JSON.stringify(message));

  test("ends a Workspace's shell; on a Task's shell and on a Teleport it does nothing, whatever the socket says it is", async () => {
    const { m, kills } = await manager();
    m.open("tsk_1", "/", "/bin/sh");
    m.open("ws_1", "/", "/bin/sh", undefined, "workspace");
    m.prepareTeleport("tsk_2");
    // a socket of a Task's shell, and one that claims to be a Workspace's
    send(m, { ptyKey: "tsk_1", cwd: "/", ofTask: true }, { type: "close" });
    send(m, { ptyKey: "tsk_1", cwd: "/", ofTask: false }, { type: "close" });
    send(m, { ptyKey: "tsk_2", cwd: "/", ofTask: true, teleport: true }, { type: "close" });
    expect(kills).toEqual([]);
    expect([m.has("tsk_1"), m.has("tsk_2"), m.has("ws_1")]).toEqual([true, true, true]);
    send(m, { ptyKey: "ws_1", cwd: "/", ofTask: false }, { type: "close" });
    expect(kills.length).toBe(1);
    expect([m.has("tsk_1"), m.has("tsk_2"), m.has("ws_1")]).toEqual([true, true, false]);
    m.closeAll();
  });
});

describe("the event socket and the host's idle count", () => {
  // what the socket's greeting reads of the store: no conversation of the conductor's, no nudge
  const noConductor = { conductorTask: () => null, nudgesSince: () => [], getSetting: (_key: string, fallback: unknown) => fallback };
  /** Opens and closes one /ws socket with this data; how many times the idle count was restarted. */
  const touches = (data: object | undefined) => {
    let n = 0;
    const h = socketHandlers({ hostIdle: { touch: () => void n++ }, cookieSockets: new Set(), wsCount: 0, terminals: new Map(), db: noConductor } as never);
    const ws = { data, subscribe: () => undefined, unsubscribe: () => undefined, send: () => undefined };
    h.open!(ws as never);
    h.close!(ws as never, 1000, "");
    return n;
  };

  test("a health probe (?probe=1) does not restart it; the app's own socket does", () => {
    expect(touches({ probe: true })).toBe(0);
    expect(touches(undefined)).toBe(2);
    expect(touches({ session: "s" })).toBe(2);
  });

  test("the /ws route marks only a socket that asks with probe=1", async () => {
    const seen: unknown[] = [];
    const srv = { upgrade: (_r: Request, o: { data: unknown }) => (seen.push(o.data), true), requestIP: () => ({ address: "127.0.0.1" }) };
    const ctx = { refused: (_q: Request, _s: unknown, res: Response) => res, bad, authorize: async () => ({ ok: true }), recentRefusal: () => null, pty: null, db: null, cfg: { uplink: { mode: null } }, clientOf: () => "", logOp: () => undefined } as never;
    const route = wsRoutes(ctx)["/ws"] as (req: Request, srv: unknown) => Promise<Response | undefined>;
    await route(new Request("http://127.0.0.1/ws?probe=1"), srv);
    await route(new Request("http://127.0.0.1/ws"), srv);
    expect(seen).toEqual([{ probe: true }, undefined]);
  });

  // a real loopback server: /api/health answers ok, /ws goes through the real route and the real socket handlers
  const eventSocketContext = () => ({ cookieSockets: new Set(), pty: null, setTerminal: () => undefined, hostIdle: undefined as HostIdle | undefined, wsCount: 0, terminals: new Map(), catchUpWithShadow: () => undefined, noteMergeGrant: async () => undefined, tasks: {}, db: noConductor });
  const serveEvents = (sc: ReturnType<typeof eventSocketContext>) => {
    const ctx = { refused: (_q: Request, _s: unknown, res: Response) => res, bad, authorize: async () => ({ ok: true }), recentRefusal: () => null, pty: null, db: null, cfg: { uplink: { mode: null } }, clientOf: () => "", logOp: () => undefined } as never;
    const route = wsRoutes(ctx)["/ws"] as (req: Request, srv: unknown) => Promise<Response | undefined>;
    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => {
        const path = new URL(req.url).pathname;
        if (path === "/api/health") return Response.json({ ok: true });
        if (path === "/ws") return route(req, srv) as never;
        return new Response("no", { status: 404 });
      },
      websocket: socketHandlers(sc as never),
    });
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 500 && !cond(); i++) await Bun.sleep(5);
    expect(cond()).toBe(true);
  };
  const holdMs = 60_000;

  test("sb-rescue's health probe does not keep the host from its idle stop, and the stop comes once holdMs has passed", async () => {
    const home = mkdtempSync(join(tmpdir(), "switchboard-test-ws-idle-"));
    const sc = eventSocketContext();
    let clock = 0;
    const stops: unknown[] = [];
    const idle = new HostIdle(() => ({ running: 0, waiting: 0, background: 0, ws: sc.wsCount, pty: 0, nextWakeAt: null }), (w) => void stops.push(w), { holdMs, now: () => clock });
    sc.hostIdle = idle;
    const server = serveEvents(sc);
    try {
      // a probe at each step; the count is read only once the probe's socket has closed (a busy count would restart it)
      const probeAt = async (at: number) => {
        clock = at;
        expect(await checkDaemon(server.port as number, home)).toBeNull();
        await until(() => sc.wsCount === 0);
        idle.tick();
      };
      idle.tick();
      await probeAt(holdMs / 2);
      expect(stops.length).toBe(0);
      await probeAt(holdMs);
      expect(stops.length).toBe(1);
      await probeAt(holdMs * 1.5);
      expect(stops.length).toBe(1);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a plain socket held open keeps the host from its idle stop through 2 holdMs; after it closes the stop comes at holdMs, not before", async () => {
    const sc = eventSocketContext();
    let clock = 0;
    const stops: unknown[] = [];
    const idle = new HostIdle(() => ({ running: 0, waiting: 0, background: 0, ws: sc.wsCount, pty: 0, nextWakeAt: null }), (w) => void stops.push(w), { holdMs, now: () => clock });
    sc.hostIdle = idle;
    const server = serveEvents(sc);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("the socket did not open"));
      });
      await until(() => sc.wsCount === 1);
      for (let t = 0; t <= 2 * holdMs; t += holdMs / 2) {
        clock = t;
        idle.tick();
      }
      expect(stops.length).toBe(0);
      const closedAt = clock;
      ws.close();
      await until(() => sc.wsCount === 0);
      idle.tick();
      clock = closedAt + holdMs - 1;
      idle.tick();
      expect(stops.length).toBe(0);
      clock = closedAt + holdMs;
      idle.tick();
      expect(stops.length).toBe(1);
    } finally {
      ws.close();
      server.stop(true);
    }
  });
});
