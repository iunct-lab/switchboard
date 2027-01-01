// test-reads: none
// Two daemons in one process: the instance (passkey cookies, the bundle of `work-machine add`) and a PC (connect, pickup,
// the switch to a work machine). Git and gh are fakes; the restart is a fake that only records the ask.
import { describe, expect, test } from "bun:test";
import type { BacklogSource } from "@switchboard/protocol";
import { Database } from "bun:sqlite";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, startServer } from "./api-test-harness.ts";
import { RECENT_COOKIE, SESSION_COOKIE } from "./auth.ts";
import type { WorkMachineConnectDeps } from "./server/work-machine-connect.ts";
import type { CmdResult } from "./work-machine-forge.ts";

/** The fake keys carry this marker: any output, row or file with it is a leak of a key. */
const MARK = "MARKER-7563-KEY-NOT-FOR-LOGS";
const BUNDLE = {
  repos: "owner/app",
  bucket: "fake-bucket",
  region: "ap-northeast-1",
  accessKeyId: "AKIA" + "FAKE7563MARKER01",
  secretAccessKey: `${MARK}-aws-secret`,
  deployKeys: [{ repo: "owner/app", privateKey: `-----BEGIN FAKE TEST KEY-----\n${MARK}-deploy\n-----END FAKE TEST KEY-----\n` }],
};
const SRC: BacklogSource = { service: "github", host: "github.com", repository: "owner/app", project: { owner: "owner", number: 1 } };
const json = { "content-type": "application/json" };

// The passkey cookie is made the way the api test makes it (an Ed25519 seed signs; the daemon holds only the public key).
const SEED = "c".repeat(64);
const priv = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(SEED, "hex")]), format: "der", type: "pkcs8" });
const PUBLIC_KEY = createPublicKey(priv).export({ format: "jwk" }).x!;
const sessionCookie = (expires: number) => {
  const body = Buffer.from(`pk1.${expires}.${expires}`).toString("base64url");
  return `${SESSION_COOKIE}=${body}.${sign(null, Buffer.from(body), priv).toString("base64url")}`;
};
const recentCookie = (expires: number) => {
  const body = Buffer.from(`pk1.${expires}`).toString("base64url");
  return `${RECENT_COOKIE}=${body}.${sign(null, Buffer.from(`recent:${body}`), priv).toString("base64url")}`;
};

/** The instance: a daemon reachable through the cloud's passkey cookies, with the starter's "logged in" answer. */
async function bootInstance() {
  const home = mkdtempSync(join(tmpdir(), "switchboard-e2e-instance-"));
  const peer = { address: "127.0.0.1" };
  const starter = Bun.serve({ port: 0, fetch: () => Response.json({ state: "running", registered: true, loggedIn: true }) });
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_HOST: "0.0.0.0", SWITCHBOARD_SESSION_PUBLIC_KEY: PUBLIC_KEY, SWITCHBOARD_STARTER_URL: `http://127.0.0.1:${starter.port}/`, SWITCHBOARD_WORK_MACHINE_SETUP: "on", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH, peerAddress: () => peer.address });
  return {
    home,
    token: c.token,
    base: `http://127.0.0.1:${c.server.port}`,
    peer,
    stop: async () => {
      await c.stop();
      void starter.stop(true);
    },
  };
}

/** The PC: the same setup without passkeys (it is the screen's own daemon on loopback), with the connect's fakes. */
async function bootPc(deps: Partial<WorkMachineConnectDeps>) {
  const home = mkdtempSync(join(tmpdir(), "switchboard-e2e-pc-"));
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY, SWITCHBOARD_WORK_MACHINE_SETUP: "on" }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH, workMachineConnect: deps });
  return {
    home,
    db: c.db,
    token: c.token,
    base: `http://127.0.0.1:${c.server.port}`,
    stop: async () => {
      await c.stop();
    },
  };
}

/** The text of a file, latin1 (a byte-level search); "" for one that cannot be read. */
function textOf(path: string): string {
  try {
    return readFileSync(path).toString("latin1");
  } catch {
    return "";
  }
}

/** Every file under a folder, recursively. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

/** Every row of every table of every database file in the home, as text (the columns all read). */
function databaseText(home: string): string {
  const out: string[] = [];
  for (const f of readdirSync(home).filter((n) => n.endsWith(".db"))) {
    const db = new Database(join(home, f), { readonly: true });
    try {
      for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
        out.push(JSON.stringify(db.query(`SELECT * FROM "${name}"`).all()));
      }
    } finally {
      db.close();
    }
  }
  return out.join("\n");
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("work machines: the pickup hands the keys to the PC once, and no output carries them", () => {
  test("connect, pair, pickup, the restart asked, and the mode of the PC's next start is send; the marker and the one-time secret are in neither daemon", async () => {
    const started = Date.now();
    const logs: string[] = [];
    const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    const capture = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    const restarts: string[] = [];
    const gitCalls: string[] = [];
    const ghCalls: string[] = [];
    const sent: string[] = []; // the one-time secret S as the PC sent it (the test sees the request, not the daemon)
    const fetchRecording = async (url: string, init: RequestInit) => {
      if (url === "https://api.github.com/meta") return Response.json({ ssh_keys: ["ssh-ed25519 FAKEHOSTKEY"] });
      sent.push(JSON.parse(String(init.body)).secret as string);
      return fetch(url, init);
    };
    const ok = async (): Promise<CmdResult> => ({ ok: true, stdout: "", stderr: "" });
    const pc = await bootPc({
      pollMs: 20,
      limitMs: 20_000,
      fetch: fetchRecording,
      git: async (args) => (gitCalls.push(args.join(" ")), ok()),
      gh: async (args) => (ghCalls.push(args.join(" ")), ok()),
      ghStatus: async () => ({ ok: false, stdout: "", stderr: "You are not logged into any GitHub hosts." }),
      restart: () => (restarts.push("restart"), true),
    });
    const inst = await bootInstance();
    const sockets: WebSocket[] = [];
    const socketText: string[] = [];
    try {
      console.log = capture;
      console.error = capture;
      console.warn = capture;
      console.info = capture;

      // the PC has a clone of the repository (a registered workspace whose folder is there)
      const clone = join(pc.home, "clones", "app");
      mkdirSync(clone, { recursive: true });
      const ws = pc.db.upsertWorkspace({ id: "ws_app", name: "app", path: clone, kind: "repo" });
      pc.db.setWorkspaceBacklogSource(ws.id, SRC);

      // the instance holds the bundle of `work-machine add` (a Task's token)
      const put = await fetch(`${inst.base}/api/work-machines/pc1/bundle`, { method: "PUT", headers: { ...json, authorization: `Bearer ${inst.token}` }, body: JSON.stringify({ ...BUNDLE, deployKeys: BUNDLE.deployKeys }) });
      expect(put.status).toBe(200);

      // the sockets of both daemons, open before the flow starts
      for (const base of [pc.base, inst.base]) {
        const ws2 = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { authorization: `Bearer ${base === pc.base ? pc.token : inst.token}` } });
        ws2.onmessage = (ev) => socketText.push(String(ev.data));
        sockets.push(ws2);
        await new Promise((done, fail) => { ws2.onopen = () => done(null); ws2.onerror = () => fail(new Error("socket")); });
      }

      // the PC connects: the pair URL carries H, the answer never carries S
      const made = await fetch(`${pc.base}/api/work-machines/connect`, { method: "POST", headers: json, body: JSON.stringify({ instanceUrl: inst.base }) });
      expect(made.status).toBe(200);
      const madeText = await made.text();
      const { pairUrl, mark } = JSON.parse(madeText) as { pairUrl: string; mark: string };
      const H = pairUrl.split("/").pop()!;
      expect(H).toMatch(/^[0-9a-f]{64}$/);
      expect(mark).toBe(`${H.slice(0, 4)}-${H.slice(4, 8)}`);
      expect((await (await fetch(`${pc.base}/api/work-machines`)).json() as { connection: { state: string } }).connection.state).toBe("waiting");

      // a person logs in with a passkey on the instance and binds H (the screen's step; the cookie and a recent check)
      inst.peer.address = "10.0.1.5";
      const cookie = `${sessionCookie(Date.now() + 3600_000)}; ${recentCookie(Date.now() + 60_000)}`;
      const bound = await fetch(`${inst.base}/api/work-machines/pc1/pair`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ hash: H }) });
      expect(bound.status).toBe(200);
      inst.peer.address = "127.0.0.1";

      // the PC takes the bundle in the background; it is connected once the files are written
      const until = Date.now() + 15_000;
      let view: { state: string; machine: string | null; instanceUrl: string | null } = { state: "waiting", machine: null, instanceUrl: null };
      while (Date.now() < until && view.state !== "connected" && view.state !== "failed") {
        await sleep(20);
        view = (await (await fetch(`${pc.base}/api/work-machines`)).json() as { connection: typeof view }).connection;
      }
      expect(view).toMatchObject({ state: "connected", machine: "pc1", instanceUrl: inst.base });

      // the switch: the restart was asked once, and the PC's files are there with their modes
      expect(restarts).toEqual(["restart"]);
      const work = join(pc.home, "work-machine");
      for (const f of ["uplink.json", "aws-credentials", "deploy/owner__app", "known_hosts"]) {
        expect(statSync(join(work, f)).mode & 0o777).toBe(0o600);
      }
      expect(statSync(work).mode & 0o777).toBe(0o700);
      expect(statSync(join(work, "deploy")).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(work, "aws-credentials"), "utf8")).toContain(BUNDLE.secretAccessKey);
      expect(readFileSync(join(work, "uplink.json"), "utf8")).not.toContain(MARK);
      expect(gitCalls).toContain(`-C ${clone} remote set-url origin git@github.com:owner/app.git`);
      expect(ghCalls).toEqual(["auth logout --hostname github.com"]);
      // the next start reads the uplink: a send, as the work machine
      const next = loadConfig({ SWITCHBOARD_HOME: pc.home, SWITCHBOARD_PORT: "0" });
      expect(next.uplink).toMatchObject({ mode: "send", machine: "pc1" });

      // the one-time secret went once; a second pickup is refused, and the instance's record says picked
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(new Set(sent).size).toBe(1);
      expect(sent[0]).toMatch(/^[0-9a-f]{64}$/);
      expect((await fetch(`${inst.base}/api/work-machines/pickup`, { method: "POST", headers: json, body: JSON.stringify({ secret: sent[0] }) })).status).toBe(404);

      // the outputs of both daemons: the screen's answers, the health, the sockets
      const S = sent[0]!;
      const answers = [
        await (await fetch(`${pc.base}/api/work-machines`)).text(),
        await (await fetch(`${inst.base}/api/work-machines`)).text(),
        await (await fetch(`${pc.base}/api/health`)).text(),
        await (await fetch(`${inst.base}/api/health`)).text(),
      ].join("\n");
      expect(answers).not.toContain(MARK);
      expect(answers).not.toContain(S);
      await sleep(50);
      expect(socketText.join("\n")).not.toContain(MARK);
      expect(socketText.join("\n")).not.toContain(S);
    } finally {
      console.log = saved.log;
      console.error = saved.error;
      console.warn = saved.warn;
      console.info = saved.info;
      for (const s of sockets) s.close();
    }
    // the logs, the databases and every file of both homes, after both daemons stop (their files are complete then)
    const S = sent[0]!;
    const pcHome = pc.home;
    const instHome = inst.home;
    try {
      await pc.stop();
      await inst.stop();
      expect(logs.length).toBeGreaterThan(0); // the capture saw the daemons' lines, so the check below means something
      expect(logs.join("\n")).not.toContain(MARK);
      expect(logs.join("\n")).not.toContain(S);
      // the key marker is in the PC's two 0600 files and nowhere else: not in the instance's files or databases, not in
      // the PC's record or database, and the one-time secret is in no file or database of either daemon
      const homeWith = (home: string, text: string) => filesUnder(home).filter((f) => textOf(f).includes(text)).map((f) => f.slice(home.length + 1)).sort();
      expect(homeWith(pcHome, MARK)).toEqual(["work-machine/aws-credentials", "work-machine/deploy/owner__app"]);
      expect(homeWith(instHome, MARK)).toEqual([]);
      expect(homeWith(pcHome, S)).toEqual([]);
      expect(homeWith(instHome, S)).toEqual([]);
      expect(databaseText(pcHome)).not.toContain(MARK);
      expect(databaseText(instHome)).not.toContain(MARK);
      expect(readFileSync(join(instHome, "work-machines", "pc1.json"), "utf8")).toContain('"state":"picked"');
      expect(Date.now() - started).toBeLessThan(60_000);
    } finally {
      rmSync(pcHome, { recursive: true, force: true });
      rmSync(instHome, { recursive: true, force: true });
    }
  }, 60_000);
});
