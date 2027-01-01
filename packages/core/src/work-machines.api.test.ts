// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, startServer } from "./api-test-harness.ts";
import { statSync, readFileSync } from "node:fs";
import { putWorkMachineBundle, readWorkMachineRecord, recordWorkMachineCheck, recordWorkMachineChecks } from "./work-machine-bundle.ts";
import { WORK_MACHINE_SETUP_OFF, switchWhenIdle, tokenOnly, workMachineTable, type WorkMachineCtx } from "./routes/work-machines.ts";
import type { WorkMachineConnectDeps } from "./server/work-machine-connect.ts";
import { existsSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { RECENT_COOKIE, SESSION_COOKIE } from "./auth.ts";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** A daemon with the given environment, and the base URL of its API. */
async function boot(env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-workmachines-"));
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY, ...env }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
  return {
    home,
    base: `http://127.0.0.1:${c.server.port}`,
    stop: async () => {
      await c.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// The group's table, read for its paths and methods: a route a later Task adds to workMachineTable is covered here too.
const table = workMachineTable({ json: (data: unknown, status?: number) => Response.json(data, { status }), cfg: { home: "" } } as unknown as WorkMachineCtx) as unknown as Record<string, Record<string, unknown>>;
const calls = Object.entries(table).flatMap(([path, handlers]) => Object.keys(handlers).map((method) => ({ path, method })));

describe("work machines: the route group is off unless the environment turns the setup on", () => {
  test("the table has its routes, and each of them answers 404 with the Japanese message by default", async () => {
    expect(calls).toEqual([
      { path: "/api/work-machines", method: "GET" },
      { path: "/api/work-machines", method: "POST" },
      { path: "/api/work-machines/connect", method: "POST" },
      { path: "/api/work-machines/connection", method: "DELETE" },
      { path: "/api/work-machines/:name", method: "DELETE" },
      { path: "/api/work-machines/:name/pair", method: "POST" },
      { path: "/api/work-machines/:name/bundle", method: "PUT" },
      { path: "/api/work-machines/:name/bundle", method: "DELETE" },
      { path: "/api/work-machines/:name/checks", method: "POST" },
      { path: "/api/work-machines/:name/switch", method: "POST" },
      { path: "/api/work-machines/pickup", method: "POST" },
    ]);
    const d = await boot({});
    try {
      for (const { path, method } of calls) {
        const r = await fetch(`${d.base}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
        expect({ path, method, status: r.status, error: (await r.json() as { error: string }).error }).toEqual({ path, method, status: 404, error: WORK_MACHINE_SETUP_OFF });
      }
    } finally {
      await d.stop();
    }
  });

  test("the settings cannot turn it on: PATCH /api/settings with workMachineSetup leaves the routes at 404", async () => {
    const d = await boot({});
    try {
      await fetch(`${d.base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ workMachineSetup: true }) });
      expect((await fetch(`${d.base}/api/work-machines`)).status).toBe(404);
      expect(JSON.stringify(await fetch(`${d.base}/api/settings`).then((r) => r.json()))).not.toContain("workMachine");
    } finally {
      await d.stop();
    }
  });

  test("a candidate daemon stays off even with the value set", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on", SWITCHBOARD_CANDIDATE: "1" });
    try {
      for (const { path, method } of calls) expect((await fetch(`${d.base}${path}`, { method, body: method === "GET" ? undefined : "{}" })).status).toBe(404);
    } finally {
      await d.stop();
    }
  });
});

describe("work machines: with SWITCHBOARD_WORK_MACHINE_SETUP=on the group answers", () => {
  test("GET /api/work-machines lists no machines for now", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      const r = await fetch(`${d.base}/api/work-machines`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ side: "pc", machines: [], connection: { state: "none", instanceUrl: null, machine: null, mark: null, until: null, reason: null } });
    } finally {
      await d.stop();
    }
  });

  test("a value other than exactly on does not turn it on", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "On" });
    try {
      expect((await fetch(`${d.base}/api/work-machines`)).status).toBe(404);
    } finally {
      await d.stop();
    }
  });
});

const SECRET = "fakesecretkeyvaluethatisnotreal000000000000";
const DEPLOY_KEY = "-----BEGIN FAKE TEST KEY-----\nfake-deploy-key-not-a-credential\n-----END FAKE TEST KEY-----\n";
const BUNDLE = {
  repos: "owner/app+owner/tools",
  bucket: "fake-bucket",
  region: "ap-northeast-1",
  accessKeyId: "AKIA" + "FAKEFAKEFAKE0001",
  secretAccessKey: SECRET,
  deployKeys: [
    { repo: "owner/app", privateKey: DEPLOY_KEY },
    { repo: "owner/tools", privateKey: DEPLOY_KEY },
  ],
};

describe("work machines: the bundle, the list and the switch with the setup on", () => {
  test("PUT bundle keeps the key in a 0600 file; the answer and GET /api/work-machines carry no key", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      expect((await fetch(`${d.base}/api/work-machines`)).status).toBe(200);
      const put = await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) });
      const putText = await put.text();
      expect(put.status).toBe(200);
      expect(putText).not.toContain(SECRET);
      expect(putText).not.toContain("fake-deploy-key-not-a-credential");
      expect(JSON.parse(putText)).toMatchObject({ name: "pc1", repos: ["owner/app", "owner/tools"], state: "bundled" });
      const list = await (await fetch(`${d.base}/api/work-machines`)).text();
      expect(list).not.toContain(SECRET);
      expect(list).not.toContain("fake-deploy-key-not-a-credential");
      expect(JSON.parse(list).machines.map((m: { name: string }) => m.name)).toEqual(["pc1"]);
      const file = `${d.home}/work-machines/pc1.secret.json`;
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ accessKeyId: BUNDLE.accessKeyId, secretAccessKey: SECRET, deployKeys: BUNDLE.deployKeys });
    } finally {
      await d.stop();
    }
  });

  test("POST checks keeps the results in the record; GET carries the summary only, and a machine without a bundle is 409", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    const post = (body: unknown) => fetch(`${d.base}/api/work-machines/pc1/checks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await post({ checks: [{ item: 1, ok: true }] })).status).toBe(409);
      expect((await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) })).status).toBe(200);
      expect((await post({ checks: [{ item: 5, ok: true }] })).status).toBe(400);
      const saved = await post({ checks: [{ item: 1, ok: true }, { item: 2, ok: false }, { item: 6, ok: true }] });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ passed: 2, total: 3, failed: [2] });
      const list = await (await fetch(`${d.base}/api/work-machines`)).text();
      expect(JSON.parse(list).machines[0].checks).toEqual({ passed: 2, total: 3, failed: [2] });
      expect(list).not.toContain(SECRET);
      const record = JSON.parse(readFileSync(`${d.home}/work-machines/pc1.json`, "utf8"));
      expect(record.checks.map((c: { item: number; ok: boolean }) => [c.item, c.ok])).toEqual([[1, true], [2, false], [6, true]]);
      // the switch is refused while a check failed, whoever asks; taken once they all pass
      expect((await fetch(`${d.base}/api/work-machines/pc1/switch`, { method: "POST" })).status).toBe(409);
      await post({ checks: [{ item: 1, ok: true }, { item: 2, ok: true }, { item: 6, ok: true }] });
      expect((await fetch(`${d.base}/api/work-machines/pc1/switch`, { method: "POST" })).status).toBe(202);
    } finally {
      await d.stop();
    }
  });

  test("PUT bundle refuses a name that is not a machine name and a body of the wrong shape, without echoing the body", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      const bad = await fetch(`${d.base}/api/work-machines/..%2Fx/bundle`, { method: "PUT", body: JSON.stringify(BUNDLE) });
      expect(bad.status).toBe(400);
      const shape = await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", body: JSON.stringify({ ...BUNDLE, region: "nowhere" }) });
      expect(shape.status).toBe(400);
      expect(await shape.text()).not.toContain(SECRET);
    } finally {
      await d.stop();
    }
  });

  test("the switch needs a bundle first (409), and POST /api/work-machines refuses a machine name that is not one (400)", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      expect((await fetch(`${d.base}/api/work-machines/pc1/switch`, { method: "POST" })).status).toBe(409);
      const r = await fetch(`${d.base}/api/work-machines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine: "../x", repos: "owner/app" }) });
      expect(r.status).toBe(400);
    } finally {
      await d.stop();
    }
  });
});

describe("work machines: the bundle and the switch take the token only", () => {
  const sc = (authorize: () => Promise<{ ok: boolean; session?: string }>) => ({ authorize, json: (data: unknown, status = 200) => Response.json(data, { status }) }) as unknown as Parameters<typeof tokenOnly>[0];
  const req = new Request("http://127.0.0.1/api/work-machines/pc1/bundle", { method: "PUT" });

  test("a cookie session is refused with 403; a token passes; no proof is 401", async () => {
    expect((await tokenOnly(sc(async () => ({ ok: true, session: "s" })), req, undefined))?.status).toBe(403);
    expect(await tokenOnly(sc(async () => ({ ok: true })), req, undefined)).toBeNull();
    expect((await tokenOnly(sc(async () => ({ ok: false })), req, undefined))?.status).toBe(401);
  });
});

describe("work machines: the switch waits without holding, then holds and asks for the restart", () => {
  const fake = (rescueOk = true) => {
    const seen: string[] = [];
    const sc = {
      stopped: false,
      holdForRestart: (label: string) => { seen.push(`hold ${label}`); return (taken: boolean) => seen.push(`release ${taken}`); },
      askRescue: async (path: string) => { seen.push(`ask ${path}`); return new Response(null, { status: rescueOk ? 200 : 503 }); },
      scheduler: { note: (text: string) => seen.push(`note ${text}`) },
    };
    return { sc: sc as unknown as Parameters<typeof switchWhenIdle>[0], seen };
  };

  test("while another Task runs nothing is held; once it is idle the hold comes right before the ask", async () => {
    const { sc, seen } = fake();
    let others = 1;
    switchWhenIdle(sc, "pc1", () => others, { pollMs: 5, waitMs: 10_000 });
    switchWhenIdle(sc, "pc1", () => others, { pollMs: 5, waitMs: 10_000 }); // a second ask joins the first wait
    await Bun.sleep(40);
    expect(seen).toEqual([]);
    others = 0;
    await Bun.sleep(40);
    expect(seen).toEqual(["hold 作業マシン pc1 への切り替え", "ask /api/restart", "release true"]);
  });

  test("a wait that runs out holds nothing, asks nothing and leaves a note", async () => {
    const { sc, seen } = fake();
    switchWhenIdle(sc, "pc1", () => 1, { pollMs: 5, waitMs: 20 });
    await Bun.sleep(80);
    expect(seen.length).toBe(1);
    expect(seen[0]).toStartWith("note 作業マシン pc1 への切り替えをやめた");
  });

  test("an ask that comes while sb-rescue is being asked joins it: one hold, one ask", async () => {
    const { sc, seen } = fake();
    let answer: (r: Response) => void = () => {};
    (sc as unknown as { askRescue: () => Promise<Response> }).askRescue = () => { seen.push("ask /api/restart"); return new Promise((r) => { answer = r; }); };
    switchWhenIdle(sc, "pc1", () => 0, { pollMs: 5, waitMs: 10_000 });
    await Bun.sleep(30);
    switchWhenIdle(sc, "pc1", () => 0, { pollMs: 5, waitMs: 10_000 });
    await Bun.sleep(30);
    answer(new Response(null, { status: 200 }));
    await Bun.sleep(10);
    expect(seen).toEqual(["hold 作業マシン pc1 への切り替え", "ask /api/restart", "release true"]);
  });

  test("a restart sb-rescue does not take lifts the hold and leaves a note", async () => {
    const { sc, seen } = fake(false);
    switchWhenIdle(sc, "pc1", () => 0, { pollMs: 5, waitMs: 10_000 });
    await Bun.sleep(40);
    expect(seen.slice(0, 3)).toEqual(["hold 作業マシン pc1 への切り替え", "ask /api/restart", "release false"]);
    expect(seen[3]).toStartWith("note 作業マシン pc1 への切り替えの再起動を sb-rescue が受けなかった");
  });
});

describe("work machines: a name whose IAM user would be too long", () => {
  test("POST /api/work-machines refuses it before a Task starts (400)", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      const r = await fetch(`${d.base}/api/work-machines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine: "a".repeat(45), repos: "owner/app" }) });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toContain("長すぎる");
    } finally {
      await d.stop();
    }
  });
});

describe("work machines: remove (`work-machine remove`'s routes)", () => {
  test("DELETE /api/work-machines/:name refuses a name that is not a machine name, and starts a removal Task for one that is", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      expect((await fetch(`${d.base}/api/work-machines/..%2Fx`, { method: "DELETE" })).status).toBe(400);
      const r = await fetch(`${d.base}/api/work-machines/pc1`, { method: "DELETE" });
      expect(r.status).toBe(201);
      expect(await r.json()).toMatchObject({ title: "作業マシンを外す: pc1" });
    } finally {
      await d.stop();
    }
  });

  test("DELETE bundle removes the key file and the record; a second DELETE is not an error and says nothing was there", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) });
      const file = `${d.home}/work-machines/pc1.secret.json`;
      expect(existsSync(file)).toBe(true);
      const first = await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "DELETE" });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ name: "pc1", removed: true });
      expect(existsSync(file)).toBe(false);
      expect((await (await fetch(`${d.base}/api/work-machines`)).json() as { machines: unknown[] }).machines).toEqual([]);
      const second = await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "DELETE" });
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ name: "pc1", removed: false });
    } finally {
      await d.stop();
    }
  });

  test("the switch without a bundle is 409, and with ?removed=1 (the removal's own ask) it is taken (202)", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      expect((await fetch(`${d.base}/api/work-machines/pc1/switch`, { method: "POST" })).status).toBe(409);
      expect((await fetch(`${d.base}/api/work-machines/pc1/switch?removed=1`, { method: "POST" })).status).toBe(202);
      expect((await fetch(`${d.base}/api/work-machines/..%2Fx/switch?removed=1`, { method: "POST" })).status).toBe(409);
    } finally {
      await d.stop();
    }
  });
});

describe("work machines: the daemon's item 5 outlives a re-add", () => {
  test("a re-run of add (the bundle, then items 1-4 and 6) keeps the first intake's item 5", async () => {
    const home = mkdtempSync(join(tmpdir(), "switchboard-test-readd-"));
    try {
      const B = { repos: "o/r", bucket: "b", region: "ap-northeast-1", accessKeyId: "a", secretAccessKey: "s", deployKeys: [] };
      const added = [1, 2, 3, 4, 6].map((item) => ({ item, ok: true }));
      putWorkMachineBundle(home, "pc1", B, 1);
      recordWorkMachineChecks(home, "pc1", added, 2);
      recordWorkMachineCheck(home, "pc1", { item: 5, ok: false }, 3);
      putWorkMachineBundle(home, "pc1", B, 4);
      recordWorkMachineChecks(home, "pc1", added, 5);
      expect(readWorkMachineRecord(home, "pc1")?.checks?.find((c) => c.item === 5)).toEqual({ item: 5, ok: false, at: 3 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the switch does not count the daemon's item 5: a kept failed item 5 with items 1-4 and 6 passing is taken (202)", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      expect((await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) })).status).toBe(200);
      recordWorkMachineCheck(d.home, "pc1", { item: 5, ok: false }, 1);
      const checks = [1, 2, 3, 4, 6].map((item) => ({ item, ok: true }));
      expect((await fetch(`${d.base}/api/work-machines/pc1/checks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ checks }) })).status).toBe(200);
      expect(readWorkMachineRecord(d.home, "pc1")?.checks?.find((c) => c.item === 5)?.ok).toBe(false);
      expect((await fetch(`${d.base}/api/work-machines/pc1/switch`, { method: "POST" })).status).toBe(202);
    } finally {
      await d.stop();
    }
  });
});

// The pairing: a passkey-logged-in person binds the hash of a one-time secret S, and the PC picks the bundle up with S once.
// The cookie is made the way auth.test.ts makes it (an Ed25519 seed signs; the daemon holds only the public key).
const PAIR_SEED = "c".repeat(64);
const pairPrivate = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(PAIR_SEED, "hex")]), format: "der", type: "pkcs8" });
const PAIR_KEY = createPublicKey(pairPrivate).export({ format: "jwk" }).x!;
const sessionCookie = (expires: number) => {
  const body = Buffer.from(`pk1.${expires}.${expires}`).toString("base64url");
  return `${SESSION_COOKIE}=${body}.${sign(null, Buffer.from(body), pairPrivate).toString("base64url")}`;
};
const recentCookie = (expires: number) => {
  const body = Buffer.from(`pk1.${expires}`).toString("base64url");
  return `${RECENT_COOKIE}=${body}.${sign(null, Buffer.from(`recent:${body}`), pairPrivate).toString("base64url")}`;
};
const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** A daemon that is reachable from the cloud side (passkey cookies count), and a peer the test can switch between loopback and the CDN. */
async function bootPairing() {
  const home = mkdtempSync(join(tmpdir(), "switchboard-test-pairing-"));
  const peer = { address: "127.0.0.1" };
  // the Starter's "logged in" answer for the cookie (the daemon asks it for each session)
  const starter = Bun.serve({ port: 0, fetch: () => Response.json({ state: "running", registered: true, loggedIn: true }) });
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_HOST: "0.0.0.0", SWITCHBOARD_SESSION_PUBLIC_KEY: PAIR_KEY, SWITCHBOARD_STARTER_URL: `http://127.0.0.1:${starter.port}/`, SWITCHBOARD_WORK_MACHINE_SETUP: "on", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH, peerAddress: () => peer.address });
  return {
    home,
    token: c.token,
    base: `http://127.0.0.1:${c.server.port}`,
    peer,
    stop: async () => {
      await c.stop();
      void starter.stop(true);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const json = { "content-type": "application/json" };

describe("work machines: the pairing hands the bundle to the PC once", () => {
  test("pair needs a passkey cookie and a recent check: no cookie, a cookie without recent, and a Task's token are 401", async () => {
    const d = await bootPairing();
    try {
      d.peer.address = "10.0.1.5"; // CloudFront's origin: only the cookie counts
      const body = JSON.stringify({ hash: sha256Hex("x") });
      const path = `${d.base}/api/work-machines/pc1/pair`;
      expect((await fetch(path, { method: "POST", headers: json, body })).status).toBe(401);
      const noRecent = await fetch(path, { method: "POST", headers: { ...json, cookie: sessionCookie(Date.now() + 3600_000) }, body });
      expect([noRecent.status, await noRecent.json()]).toEqual([401, { error: "操作の前にパスキーで確かめてください", reason: "recent" }]);
      d.peer.address = "127.0.0.1";
      expect((await fetch(path, { method: "POST", headers: { ...json, authorization: `Bearer ${d.token}` }, body })).status).toBe(401);
    } finally {
      await d.stop();
    }
  });

  test("the side: a daemon with the passkey login is the instance; one without it, never connected, is a PC", async () => {
    const d = await bootPairing();
    try {
      expect(((await (await fetch(`${d.base}/api/work-machines`, { headers: { authorization: `Bearer ${d.token}` } })).json()) as { side: string }).side).toBe("instance");
    } finally {
      await d.stop();
    }
  });

  test("connect and 外れる (both end in a restart) need the recent passkey check of a cookie, as the restart route does", async () => {
    const d = await bootPairing();
    try {
      d.peer.address = "10.0.1.5";
      const cookie = sessionCookie(Date.now() + 3600_000);
      const connect = await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ instanceUrl: "https://example.invalid" }) });
      expect([connect.status, ((await connect.json()) as { reason?: string }).reason]).toEqual([401, "recent"]);
      const leave = await fetch(`${d.base}/api/work-machines/connection`, { method: "DELETE", headers: { cookie } });
      expect([leave.status, ((await leave.json()) as { reason?: string }).reason]).toEqual([401, "recent"]);
    } finally {
      await d.stop();
    }
  });

  test("the hash of S binds once; S picks the bundle up once and the second pickup is 404; no log has the keys", async () => {
    const d = await bootPairing();
    const logs: string[] = [];
    const log = console.log;
    try {
      d.peer.address = "127.0.0.1";
      expect((await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { ...json, authorization: `Bearer ${d.token}` }, body: JSON.stringify(BUNDLE) })).status).toBe(200);
      const S = "a1".repeat(32); // a fixed test secret: 64 hex characters
      const H = sha256Hex(S);
      d.peer.address = "10.0.1.5";
      const cookie = `${sessionCookie(Date.now() + 3600_000)}; ${recentCookie(Date.now() + 60_000)}`;
      const bound = await fetch(`${d.base}/api/work-machines/pc1/pair`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ hash: H }) });
      expect(bound.status).toBe(200);
      console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
      const picked = await fetch(`${d.base}/api/work-machines/pickup`, { method: "POST", headers: json, body: JSON.stringify({ secret: S }) });
      const pickedText = await picked.text();
      const again = await fetch(`${d.base}/api/work-machines/pickup`, { method: "POST", headers: json, body: JSON.stringify({ secret: S }) });
      const againText = await again.text();
      console.log = log;
      expect(picked.status).toBe(200);
      expect(JSON.parse(pickedText)).toMatchObject({ machine: "pc1", repos: ["owner/app", "owner/tools"], bucket: "fake-bucket", region: "ap-northeast-1", accessKeyId: BUNDLE.accessKeyId, secretAccessKey: SECRET, deployKeys: BUNDLE.deployKeys });
      expect([again.status, JSON.parse(againText)]).toEqual([404, { error: "not paired" }]);
      const all = logs.join("\n");
      for (const secret of [SECRET, S, "fake-deploy-key-not-a-credential"]) expect(all).not.toContain(secret);
      expect(readFileSync(join(d.home, "work-machines", "pc1.json"), "utf8")).toContain('"state":"picked"');
      expect(existsSync(join(d.home, "work-machines", "pc1.secret.json"))).toBe(false);
      // the screen's list never carries the hash or the pairing
      const list = await (await fetch(`${d.base}/api/work-machines`, { headers: { cookie } })).text();
      expect(list).not.toContain(H);
      expect(list).not.toContain(SECRET);
    } finally {
      console.log = log;
      await d.stop();
    }
  });

  test("an S that is not bound, a wrong-length S, and a pairing past its 10 minutes are 404 (the expiry is checked at the pickup's time)", async () => {
    const d = await bootPairing();
    try {
      d.peer.address = "127.0.0.1";
      await fetch(`${d.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { ...json, authorization: `Bearer ${d.token}` }, body: JSON.stringify(BUNDLE) });
      const S = "d".repeat(64);
      d.peer.address = "10.0.1.5";
      const cookie = `${sessionCookie(Date.now() + 3600_000)}; ${recentCookie(Date.now() + 60_000)}`;
      await fetch(`${d.base}/api/work-machines/pc1/pair`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ hash: sha256Hex(S) }) });
      const pickup = (secret: string) => fetch(`${d.base}/api/work-machines/pickup`, { method: "POST", headers: json, body: JSON.stringify({ secret }) });
      expect((await pickup("e".repeat(64))).status).toBe(404); // not bound
      expect((await pickup("d".repeat(63))).status).toBe(400); // not the shape of S
      // after the 10 minutes: the same S, read at a later time
      const { pickupBundle } = await import("./work-machine-bundle.ts");
      expect(pickupBundle(d.home, S, Date.now() + 11 * 60_000)).toBeNull();
      expect(pickupBundle(d.home, S, Date.now())).toMatchObject({ machine: "pc1" });
    } finally {
      await d.stop();
    }
  });
});

// The PC's connect (`POST /api/work-machines/connect`, `DELETE /api/work-machines/connection`): the poll's timing and the
// restart are fakes; the instance URL is one nothing listens on, so the pickup is never answered.
describe("work machines: the PC's connect waits for the pickup and gives up at its limit", () => {
  async function bootConnect(deps: Partial<WorkMachineConnectDeps>) {
    const home = mkdtempSync(join(tmpdir(), "switchboard-test-connect-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY, SWITCHBOARD_WORK_MACHINE_SETUP: "on" }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH, workMachineConnect: deps });
    return { home, db: c.db, base: `http://127.0.0.1:${c.server.port}`, stop: async () => { await c.stop(); rmSync(home, { recursive: true, force: true }); } };
  }

  /** The PC's two HTTPS reads: GitHub's host keys (`meta`), and the instance's pickup (`picked`). */
  const answering = (picked: unknown, meta: () => Response = () => Response.json({ ssh_keys: ["ssh-ed25519 FAKEHOSTKEY"] })) =>
    async (url: string) => (url === "https://api.github.com/meta" ? meta() : Response.json(picked));

  test("a connect answers the pair URL and the mark, a second one is 409, a URL with a path is 400, and the connection shows waiting, then failed at the limit", async () => {
    const restarts: string[] = [];
    const d = await bootConnect({ pollMs: 5, limitMs: 60, fetch: async (url) => (url === "https://api.github.com/meta" ? answering(null)(url) : Promise.reject(new Error("no answer"))), restart: () => { restarts.push("restart"); return true; } });
    const connection = async () => (await (await fetch(`${d.base}/api/work-machines`)).json() as { connection: Record<string, unknown> }).connection;
    try {
      const path = await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9/x" }) });
      expect(path.status).toBe(400);
      // plain http only to this machine: S and the keys would cross the network in the clear
      expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://10.0.1.5:8080" }) })).status).toBe(400);
      const r = await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) });
      expect(r.status).toBe(200);
      const made = (await r.json()) as { pairUrl: string; mark: string; until: number };
      expect(made.pairUrl).toMatch(/^http:\/\/127\.0\.0\.1:9\/#\/work-machines\/pair\/[0-9a-f]{64}$/);
      expect(made.mark).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}$/);
      expect(made.pairUrl.split("/").pop()!.slice(0, 8)).toBe(made.mark.replace("-", "")); // the mark is the first 8 hex of the hash in the URL
      expect((await connection()).state).toBe("waiting");
      expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) })).status).toBe(409);
      await Bun.sleep(150);
      expect(await connection()).toMatchObject({ state: "failed", instanceUrl: "http://127.0.0.1:9", reason: expect.stringContaining("10 分") });
      // 外れる: the folder goes (none was made), and the daemon starts again alone
      const gone = await fetch(`${d.base}/api/work-machines/connection`, { method: "DELETE" });
      expect(await gone.json()).toEqual({ state: "none" });
      expect(restarts).toEqual(["restart"]);
      expect(await connection()).toMatchObject({ state: "none", reason: null });
    } finally {
      await d.stop();
    }
  });
  test("a connect that fails after the clones changed, and 外れる after one that went through, put each clone's origin and core.sshCommand back and remove the folder", async () => {
    const picked = { machine: "pc1", repos: ["owner/app"], bucket: "fake-bucket", region: "ap-northeast-1", accessKeyId: "AKIA" + "FAKEFAKEFAKE0000", secretAccessKey: "fake-secret", deployKeys: [{ repo: "owner/app", privateKey: "FAKE PRIVATE KEY" }] };
    let loggedIn = true;
    const done = async () => ({ ok: true, stdout: "", stderr: "" });
    const d = await bootConnect({ pollMs: 5, limitMs: 10_000, fetch: answering(picked), gh: done, ghStatus: async () => ({ ok: loggedIn, stdout: "", stderr: "" }), restart: () => true });
    const clone = join(d.home, "clones", "app");
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", clone, ...args]).stdout.toString().trim();
    const work = join(d.home, "work-machine");
    const connectionState = async () => ((await (await fetch(`${d.base}/api/work-machines`)).json()) as { connection: { state: string } }).connection.state;
    const until = async (state: string) => {
      for (let i = 0; i < 200 && (await connectionState()) !== state; i++) await Bun.sleep(10);
      expect(await connectionState()).toBe(state);
    };
    const connect = () => fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) });
    try {
      mkdirSync(clone, { recursive: true });
      Bun.spawnSync(["git", "init", "-q", clone]);
      git("remote", "add", "origin", "https://github.com/owner/app.git");
      const ws = d.db.upsertWorkspace({ id: "ws_app", name: "app", path: clone, kind: "repo" });
      d.db.setWorkspaceBacklogSource(ws.id, { service: "github", host: "github.com", repository: "owner/app", project: { owner: "owner", number: 1 } });

      // gh still has a login after the logout (a token in the environment): the connect fails after the clone was changed
      expect((await connect()).status).toBe(200);
      await until("failed");
      expect(git("remote", "get-url", "origin")).toBe("https://github.com/owner/app.git");
      expect(git("config", "--get", "core.sshCommand")).toBe("");
      expect(existsSync(work)).toBe(false);

      // a connect that goes through points the clone at the key; 外れる puts it back
      loggedIn = false;
      expect((await connect()).status).toBe(200);
      await until("connected");
      expect(git("remote", "get-url", "origin")).toBe("git@github.com:owner/app.git");
      expect(git("config", "--get", "core.sshCommand")).toContain(`UserKnownHostsFile="${join(work, "known_hosts")}"`);
      expect(readFileSync(join(work, "known_hosts"), "utf8")).toBe("github.com ssh-ed25519 FAKEHOSTKEY\n");
      expect(await (await fetch(`${d.base}/api/work-machines/connection`, { method: "DELETE" })).json()).toEqual({ state: "none" });
      expect(git("remote", "get-url", "origin")).toBe("https://github.com/owner/app.git");
      expect(git("config", "--get", "core.sshCommand")).toBe("");
      expect(existsSync(work)).toBe(false);
    } finally {
      await d.stop();
    }
  });

  test("外れる pressed while the install runs waits for it: when its answer comes, the clone is back and the folder gone", async () => {
    const picked = { machine: "pc1", repos: ["owner/app"], bucket: "fake-bucket", region: "ap-northeast-1", accessKeyId: "AKIA" + "FAKEFAKEFAKE0000", secretAccessKey: "fake-secret", deployKeys: [{ repo: "owner/app", privateKey: "FAKE PRIVATE KEY" }] };
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    let logoutStarted = false;
    const d = await bootConnect({
      pollMs: 5,
      limitMs: 10_000,
      fetch: answering(picked),
      // the logout (the last step of the forge, after the clone changed) waits until the test lets it go
      gh: async () => ((logoutStarted = true), await held, { ok: true, stdout: "", stderr: "" }),
      ghStatus: async () => ({ ok: false, stdout: "", stderr: "" }),
      restart: () => true,
    });
    const clone = join(d.home, "clones", "app");
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", clone, ...args]).stdout.toString().trim();
    try {
      mkdirSync(clone, { recursive: true });
      Bun.spawnSync(["git", "init", "-q", clone]);
      git("remote", "add", "origin", "https://github.com/owner/app.git");
      const ws = d.db.upsertWorkspace({ id: "ws_app", name: "app", path: clone, kind: "repo" });
      d.db.setWorkspaceBacklogSource(ws.id, { service: "github", host: "github.com", repository: "owner/app", project: { owner: "owner", number: 1 } });
      expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) })).status).toBe(200);
      for (let i = 0; i < 200 && !logoutStarted; i++) await Bun.sleep(10);
      expect(git("config", "--get", "core.sshCommand")).toContain("IdentitiesOnly=yes");
      let answered = false;
      const leaving = fetch(`${d.base}/api/work-machines/connection`, { method: "DELETE" }).then((r) => ((answered = true), r));
      await Bun.sleep(100);
      expect(answered).toBe(false); // 外れる waits for the install that is still changing the clone
      release();
      expect((await leaving).status).toBe(200);
      expect(git("remote", "get-url", "origin")).toBe("https://github.com/owner/app.git");
      expect(git("config", "--get", "core.sshCommand")).toBe("");
      expect(existsSync(join(d.home, "work-machine"))).toBe(false);
    } finally {
      release();
      await d.stop();
    }
  });

  test("a connect that cannot read GitHub's host keys fails before it asks for the keys, touches a clone or logs gh out", async () => {
    const picked = { machine: "pc1", repos: ["owner/app"], bucket: "fake-bucket", region: "ap-northeast-1", accessKeyId: "AKIA" + "FAKEFAKEFAKE0000", secretAccessKey: "fake-secret", deployKeys: [{ repo: "owner/app", privateKey: "FAKE PRIVATE KEY" }] };
    for (const meta of [() => new Response("rate limited", { status: 403 }), () => Response.json({ ssh_keys: [] })]) {
      const calls: string[] = [];
      const record = async (args: string[]) => (calls.push(args.join(" ")), { ok: true, stdout: "", stderr: "" });
      const d = await bootConnect({ pollMs: 5, limitMs: 10_000, fetch: async (url) => (url.endsWith("/pickup") && calls.push("pickup"), answering(picked, meta)(url)), git: record, gh: record, restart: () => (calls.push("restart"), true) });
      try {
        expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) })).status).toBe(200);
        const connection = async () => ((await (await fetch(`${d.base}/api/work-machines`)).json()) as { connection: { state: string; reason: string | null } }).connection;
        for (let i = 0; i < 200 && (await connection()).state === "waiting"; i++) await Bun.sleep(10);
        expect(await connection()).toMatchObject({ state: "failed", reason: expect.stringContaining("host key") });
        expect(calls).toEqual([]);
        expect(existsSync(join(d.home, "work-machine"))).toBe(false);
      } finally {
        await d.stop();
      }
    }
  });

  test("a restart that waits from before is not made while 外れる waits for an install to stop", async () => {
    const picked = { machine: "pc1", repos: ["owner/app"], bucket: "fake-bucket", region: "ap-northeast-1", accessKeyId: "AKIA" + "FAKEFAKEFAKE0000", secretAccessKey: "fake-secret", deployKeys: [{ repo: "owner/app", privateKey: "FAKE PRIVATE KEY" }] };
    const done = { ok: true, stdout: "", stderr: "" };
    let release = () => {};
    const held = new Promise<void>((go) => (release = go));
    let logoutStarted = false;
    let busy = true;
    let restarted = 0;
    const d = await bootConnect({ pollMs: 5, limitMs: 10_000, fetch: answering(picked), git: async () => done, gh: async () => ((logoutStarted = true), await held, done), ghStatus: async () => ({ ok: false, stdout: "", stderr: "" }), restart: () => (busy ? false : (restarted++, true)) });
    const leave = () => fetch(`${d.base}/api/work-machines/connection`, { method: "DELETE" });
    try {
      expect((await leave()).status).toBe(200); // a Task runs: the restart waits
      expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) })).status).toBe(200);
      for (let i = 0; i < 200 && !logoutStarted; i++) await Bun.sleep(10);
      expect(logoutStarted).toBe(true);
      const leaving = leave();
      await Bun.sleep(30);
      busy = false;
      await Bun.sleep(100);
      expect(restarted).toBe(0); // the keys and the changed clones are still there
      release();
      expect((await leaving).status).toBe(200);
      await Bun.sleep(50);
      expect(restarted).toBe(1);
      expect(existsSync(join(d.home, "work-machine"))).toBe(false);
    } finally {
      release();
      await d.stop();
    }
  });

  test("while a Task runs, the connect and 外れる do not restart; once it can, one restart is made for both", async () => {
    const picked = { machine: "pc1", repos: ["owner/app"], bucket: "fake-bucket", region: "ap-northeast-1", accessKeyId: "AKIA" + "FAKEFAKEFAKE0000", secretAccessKey: "fake-secret", deployKeys: [{ repo: "owner/app", privateKey: "FAKE PRIVATE KEY" }] };
    const done = async () => ({ ok: true, stdout: "", stderr: "" });
    for (const then of ["stay", "leave", "leave and connect again"]) {
      let bound = true; // false: the pickup answers 404, so the connect stays waiting
      const answer = answering(picked);
      let busy = true; // the real restart answers false while a Task runs
      let asked = 0;
      let restarted = 0;
      const d = await bootConnect({ pollMs: 5, limitMs: 10_000, fetch: async (url) => (bound || url === "https://api.github.com/meta" ? answer(url) : new Response(null, { status: 404 })), git: done, gh: done, ghStatus: async () => ({ ok: false, stdout: "", stderr: "" }), restart: () => (asked++, busy ? false : (restarted++, true)) });
      try {
        expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) })).status).toBe(200);
        for (let i = 0; i < 200 && asked < 3; i++) await Bun.sleep(10);
        expect(asked).toBeGreaterThanOrEqual(3); // it keeps asking
        if (then !== "stay") expect((await fetch(`${d.base}/api/work-machines/connection`, { method: "DELETE" })).status).toBe(200);
        await Bun.sleep(30);
        expect(restarted).toBe(0);
        if (then === "leave and connect again") {
          // a restart now would lose the new connect's one-time secret, so the wait holds until its pickup
          bound = false;
          expect((await fetch(`${d.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: "http://127.0.0.1:9" }) })).status).toBe(200);
          busy = false;
          await Bun.sleep(50);
          expect(restarted).toBe(0);
          bound = true;
        }
        busy = false;
        for (let i = 0; i < 200 && restarted === 0; i++) await Bun.sleep(10);
        await Bun.sleep(50);
        expect(restarted).toBe(1);
      } finally {
        await d.stop();
      }
    }
  });

  test("a machine named as one of the fixed paths (connection) is refused, so 外す for it cannot reach 外れる", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      const put = await fetch(`${d.base}/api/work-machines/connection/bundle`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) });
      expect(put.status).toBe(400);
    } finally {
      await d.stop();
    }
  });
});

describe("work machines: the health answer says whether the setup is on in this environment", () => {
  const health = async (base: string) => (await (await fetch(`${base}/api/health`)).json() as { features: { workMachines: boolean } }).features.workMachines;

  test("by default features.workMachines is false", async () => {
    const d = await boot({});
    try {
      expect(await health(d.base)).toBe(false);
    } finally {
      await d.stop();
    }
  });

  test("PATCH /api/settings with workMachineSetup does not turn it on: the health stays false", async () => {
    const d = await boot({});
    try {
      await fetch(`${d.base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ workMachineSetup: true }) });
      expect(await health(d.base)).toBe(false);
    } finally {
      await d.stop();
    }
  });

  test("SWITCHBOARD_WORK_MACHINE_SETUP=on makes it true", async () => {
    const d = await boot({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" });
    try {
      expect(await health(d.base)).toBe(true);
    } finally {
      await d.stop();
    }
  });
});
