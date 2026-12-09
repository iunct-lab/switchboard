import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMachineName } from "./machine.ts";

/**
 * What the daemon keeps of a work machine that `work-machine add` has handed over (docs/design/work-machine.md, "Setting a
 * machine up from the screen"): the record (name, repositories, bucket, region, when) in `<home>/work-machines/<name>.json`,
 * and the keys (the access key and one deploy key per repository) in `<name>.secret.json` (0600). The keys leave the daemon
 * only once, by `pickupBundle`, to a PC that holds the one-time secret whose hash a passkey-logged-in person bound.
 */
export interface WorkMachineRecord {
  name: string;
  repos: string[];
  bucket: string;
  region: string;
  /** "bundled": the keys wait for their pickup; "picked": the keys were handed over and the file is gone. */
  state: "bundled" | "picked";
  at: number;
  /** The result of the checks `work-machine add` ran (one per item); none until they ran. */
  checks?: WorkMachineCheck[];
  /** The binding of the pickup (`bindPairing`): the sha256 of the one-time secret, and when the binding ends. */
  pairing?: { hash: string; until: number };
}

/** What `pickupBundle` hands the PC: the machine's record and its keys, once. */
export interface PickedBundle {
  machine: string;
  repos: string[];
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  deployKeys: { repo: string; privateKey: string }[];
}

/** The one-time secret S: 32 random bytes as 64 lowercase hex characters. Its hash (sha256 of this text) is what is bound. */
export const PAIRING_SECRET = /^[0-9a-f]{64}$/;

/** How long a binding stays open: the PC asks for the bundle within this. */
export const PAIRING_MS = 10 * 60_000;

export const pairingHashOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");

/** One check's result: the item of docs/design/work-machine.md section 8, whether it passed, and when. */
export interface WorkMachineCheck {
  item: number;
  ok: boolean;
  at: number;
}

/** What the screen and a Task see of the checks: how many passed, and the items that failed. */
export interface WorkMachineCheckSummary {
  passed: number;
  total: number;
  failed: number[];
}

export interface WorkMachineBundle {
  repos: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  deployKeys: { repo: string; privateKey: string }[];
}

const dirOf = (home: string) => join(home, "work-machines");
const recordPath = (home: string, name: string) => join(dirOf(home), `${name}.json`);
const secretPath = (home: string, name: string) => join(dirOf(home), `${name}.secret.json`);

/** The one write of a file that holds a secret: a temporary 0600 file, then renamed over the old one. */
function writeSecretFile(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Every machine's record, without the key. A file that does not read as a record is left out. */
export function listWorkMachines(home: string): WorkMachineRecord[] {
  if (!existsSync(dirOf(home))) return [];
  const out: WorkMachineRecord[] = [];
  for (const f of readdirSync(dirOf(home)).sort()) {
    if (!f.endsWith(".json") || f.endsWith(".secret.json")) continue;
    const r = readRecordFile(join(dirOf(home), f));
    if (r) out.push(r);
  }
  return out;
}

/** The summary of a record's checks; a machine whose checks have not run has none passed and none failed. */
export function checksSummary(checks: { item: number; ok: boolean }[] = []): WorkMachineCheckSummary {
  return { passed: checks.filter((c) => c.ok).length, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.item) };
}

/**
 * Keeps the results of the checks in the machine's record (replacing the last run's), and returns the record. Null when the
 * machine has no bundle (`work-machine add` hands it over before it checks).
 */
export function recordWorkMachineChecks(home: string, name: string, checks: { item: number; ok: boolean }[], now = Date.now()): WorkMachineRecord | null {
  const r = readWorkMachineRecord(home, name);
  if (!r) return null;
  // the daemon's own item 5 (the first intake's memory) is measured once and stays: the add's run does not repeat it
  const measured = (r.checks ?? []).filter((c) => c.item === 5 && !checks.some((n) => n.item === 5));
  const next: WorkMachineRecord = { ...r, checks: [...checks.map((c) => ({ item: c.item, ok: c.ok, at: now })), ...measured] };
  writeSecretFile(recordPath(home, name), JSON.stringify(next));
  return next;
}

/**
 * Keeps one item's result in the machine's record, replacing that item's last result and keeping the other items' (the
 * item 5 check runs later than the ones `work-machine add` ran). Null when the machine has no bundle.
 */
export function recordWorkMachineCheck(home: string, name: string, check: { item: number; ok: boolean }, now = Date.now()): WorkMachineRecord | null {
  const r = readWorkMachineRecord(home, name);
  if (!r) return null;
  const checks = [...(r.checks ?? []).filter((c) => c.item !== check.item), { item: check.item, ok: check.ok, at: now }].sort((a, b) => a.item - b.item);
  const next: WorkMachineRecord = { ...r, checks };
  writeSecretFile(recordPath(home, name), JSON.stringify(next));
  return next;
}

export function readWorkMachineRecord(home: string, name: string): WorkMachineRecord | null {
  if (!isMachineName(name)) return null;
  return readRecordFile(recordPath(home, name));
}

function readRecordFile(path: string): WorkMachineRecord | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as Partial<WorkMachineRecord>;
    if (!isMachineName(v.name) || !Array.isArray(v.repos) || typeof v.bucket !== "string" || typeof v.region !== "string" || (v.state !== "bundled" && v.state !== "picked") || typeof v.at !== "number") return null;
    const checks = Array.isArray(v.checks) ? v.checks.filter((c): c is WorkMachineCheck => typeof c?.item === "number" && typeof c.ok === "boolean" && typeof c.at === "number") : undefined;
    const p = v.pairing;
    const pairing = p && typeof p.hash === "string" && PAIRING_SECRET.test(p.hash) && typeof p.until === "number" ? { hash: p.hash, until: p.until } : undefined;
    return { name: v.name, repos: v.repos.map(String), bucket: v.bucket, region: v.region, state: v.state, at: v.at, ...(checks ? { checks } : {}), ...(pairing ? { pairing } : {}) };
  } catch {
    return null;
  }
}

/**
 * Removes a machine's bundle (`work-machine remove`): the key file first, then the record. A bundle that is not there is not
 * an error, so a second run of the removal gives the same answer. `removed` says whether either file was there.
 */
export function deleteWorkMachineBundle(home: string, name: string): { name: string; removed: boolean } {
  if (!isMachineName(name)) throw new Error("machine name");
  const removed = existsSync(secretPath(home, name)) || existsSync(recordPath(home, name));
  rmSync(secretPath(home, name), { force: true });
  rmSync(recordPath(home, name), { force: true });
  return { name, removed };
}

/**
 * Keeps a handed-over bundle: the keys in their own 0600 file, the record beside it. The caller has checked the name
 * (`isMachineName`) and the shapes; a second hand-over for the same name replaces both (the same result, as a re-run wants).
 */
export function putWorkMachineBundle(home: string, name: string, b: WorkMachineBundle, now = Date.now()): WorkMachineRecord {
  if (!isMachineName(name)) throw new Error("machine name");
  mkdirSync(dirOf(home), { recursive: true, mode: 0o700 });
  // a re-add keeps the daemon's item 5 of the earlier record: the first intake is not measured again
  const kept = (readWorkMachineRecord(home, name)?.checks ?? []).filter((c) => c.item === 5);
  const record: WorkMachineRecord = { name, repos: b.repos.split("+"), bucket: b.bucket, region: b.region, state: "bundled", at: now, ...(kept.length ? { checks: kept } : {}) };
  writeSecretFile(secretPath(home, name), JSON.stringify({ accessKeyId: b.accessKeyId, secretAccessKey: b.secretAccessKey, deployKeys: b.deployKeys }));
  writeSecretFile(recordPath(home, name), JSON.stringify(record));
  return record;
}

/**
 * Binds the hash of a one-time secret to a machine whose keys still wait (the passkey-logged-in person's step). A new binding
 * replaces the old one. Null when the machine has no bundle waiting for its pickup.
 */
export function bindPairing(home: string, name: string, hash: string, now = Date.now()): { until: number } | null {
  if (!PAIRING_SECRET.test(hash)) throw new Error("pairing hash");
  const r = readWorkMachineRecord(home, name);
  if (!r || r.state !== "bundled" || !existsSync(secretPath(home, name))) return null;
  const until = now + PAIRING_MS;
  writeSecretFile(recordPath(home, name), JSON.stringify({ ...r, pairing: { hash, until } }));
  return { until };
}

/**
 * The PC's pickup: the machine whose binding is the hash of `secret` gets its keys back, once. The read, the removal of the
 * key file and the record's change to "picked" run in one synchronous step (no await between them), so a second pickup
 * finds nothing. Null for a secret that is not bound, a binding past its time, or a machine whose keys are already gone.
 */
export function pickupBundle(home: string, secret: string, now = Date.now()): PickedBundle | null {
  if (!PAIRING_SECRET.test(secret)) return null;
  const want = Buffer.from(pairingHashOf(secret), "hex");
  for (const r of listWorkMachines(home)) {
    if (!r.pairing || r.state !== "bundled") continue;
    const got = Buffer.from(r.pairing.hash, "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) continue;
    if (r.pairing.until <= now) return null;
    let keys: Partial<Pick<PickedBundle, "accessKeyId" | "secretAccessKey" | "deployKeys">>;
    try {
      keys = JSON.parse(readFileSync(secretPath(home, r.name), "utf8"));
    } catch {
      return null;
    }
    if (typeof keys.accessKeyId !== "string" || typeof keys.secretAccessKey !== "string" || !Array.isArray(keys.deployKeys)) return null;
    rmSync(secretPath(home, r.name), { force: true });
    const { pairing: _spent, ...rest } = r;
    writeSecretFile(recordPath(home, r.name), JSON.stringify({ ...rest, state: "picked" }));
    return { machine: r.name, repos: r.repos, bucket: r.bucket, region: r.region, accessKeyId: keys.accessKeyId, secretAccessKey: keys.secretAccessKey, deployKeys: keys.deployKeys };
  }
  return null;
}
