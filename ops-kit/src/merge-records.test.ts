import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appLocation, mergeRecords, tagCiHistory, tagCiRecords } from "./merge-records.ts";

test("the app is found by MERGE_RECORDS_*, else by the Task's BACKLOG_*, and with neither it throws", () => {
  expect(appLocation({ BACKLOG_URL: "http://127.0.0.1:1234/api/backlog", BACKLOG_TOKEN_FILE: "/b" })).toEqual({ url: "http://127.0.0.1:1234", tokenFile: "/b" });
  expect(appLocation({ MERGE_RECORDS_URL: "http://127.0.0.1:5", MERGE_RECORDS_TOKEN_FILE: "/m", BACKLOG_URL: "http://127.0.0.1:1234/api/backlog", BACKLOG_TOKEN_FILE: "/b" })).toEqual({ url: "http://127.0.0.1:5", tokenFile: "/m" });
  expect(() => appLocation({})).toThrow();
  // an address is never used with the key of another source
  expect(() => appLocation({ MERGE_RECORDS_URL: "http://127.0.0.1:5" })).toThrow();
  expect(() => appLocation({ MERGE_RECORDS_URL: "http://127.0.0.1:5", BACKLOG_TOKEN_FILE: "/b" })).toThrow();
  expect(() => appLocation({ BACKLOG_URL: "http://127.0.0.1:1234/api/backlog" })).toThrow();
});

test("mergeRecords sends the repository, every PR, the Task and the head with the key, and throws when the app cannot answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-records-"));
  try {
    writeFileSync(join(dir, "token"), "k1\n");
    const env = { MERGE_RECORDS_URL: "http://127.0.0.1:47900", MERGE_RECORDS_TOKEN_FILE: join(dir, "token") };
    const seen: Array<{ url: string; auth: string | null }> = [];
    const ok = async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ jobs: [], granted: null, direct: false });
    };
    expect(await mergeRecords(env, { repo: "o/a", prs: [3, 4], taskId: "t1", head: "c".repeat(40) }, ok)).toEqual({ jobs: [], granted: null, direct: false });
    expect(seen).toEqual([{ url: `http://127.0.0.1:47900/api/merge-records?repo=o%2Fa&pr=3&pr=4&taskId=t1&head=${"c".repeat(40)}`, auth: "Bearer k1" }]);
    await expect(mergeRecords({}, { repo: "o/a", prs: [3] }, ok)).rejects.toThrow();
    await expect(mergeRecords(env, { repo: "o/a", prs: [3] }, async () => Response.json({ error: "x" }, { status: 500 }))).rejects.toThrow();
    await expect(mergeRecords(env, { repo: "o/a", prs: [3] }, async () => Response.json({ error: "x" }, { status: 400 }))).rejects.toThrow();
    await expect(mergeRecords(env, { repo: "o/a", prs: [3] }, async () => { throw new Error("refused"); })).rejects.toThrow();
    await expect(mergeRecords(env, { repo: "o/a", prs: [3] }, async () => Response.json({ nothing: 1 }))).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tagCiRecords asks for every commit and answers each one's last result; no answer is not an empty answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-records-"));
  try {
    writeFileSync(join(dir, "token"), "k1\n");
    const env = { MERGE_RECORDS_URL: "http://127.0.0.1:47900", MERGE_RECORDS_TOKEN_FILE: join(dir, "token") };
    const [A, B] = ["a".repeat(40), "b".repeat(40)];
    const seen: Array<{ url: string; auth: string | null }> = [];
    const ok = async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ results: [{ sha: A, ok: true }, { sha: B, ok: false }] });
    };
    expect([...(await tagCiRecords(env, { repo: "o/a", shas: [A, B] }, ok))]).toEqual([[A, "pass"], [B, "fail"]]);
    expect(seen).toEqual([{ url: `http://127.0.0.1:47900/api/merge-records/tag-ci?repo=o%2Fa&sha=${A}&sha=${B}`, auth: "Bearer k1" }]);
    // nothing to ask is no call
    expect((await tagCiRecords(env, { repo: "o/a", shas: [] }, async () => { throw new Error("not called"); })).size).toBe(0);
    await expect(tagCiRecords({}, { repo: "o/a", shas: [A] }, ok)).rejects.toThrow();
    await expect(tagCiRecords(env, { repo: "o/a", shas: [A] }, async () => Response.json({ error: "x" }, { status: 500 }))).rejects.toThrow();
    await expect(tagCiRecords(env, { repo: "o/a", shas: [A] }, async () => { throw new Error("refused"); })).rejects.toThrow();
    await expect(tagCiRecords(env, { repo: "o/a", shas: [A] }, async () => Response.json({ nothing: 1 }))).rejects.toThrow();
    await expect(tagCiRecords(env, { repo: "o/a", shas: [A] }, async () => Response.json({ results: [{ sha: A }] }))).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tagCiHistory answers a commit's last result and the one before; an answer without it is no answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-records-"));
  try {
    writeFileSync(join(dir, "token"), "k1\n");
    const env = { MERGE_RECORDS_URL: "http://127.0.0.1:47900", MERGE_RECORDS_TOKEN_FILE: join(dir, "token") };
    const A = "a".repeat(40);
    const answer = (results: unknown[]) => async () => Response.json({ results });
    const seen: string[] = [];
    expect(await tagCiHistory(env, { repo: "o/a", sha: A }, async (url) => (seen.push(url), Response.json({ results: [{ sha: A, ok: false, before: true }] })))).toEqual({ last: "fail", before: "pass" });
    expect(seen).toEqual([`http://127.0.0.1:47900/api/merge-records/tag-ci?repo=o%2Fa&sha=${A}`]);
    expect(await tagCiHistory(env, { repo: "o/a", sha: A }, answer([{ sha: A, ok: true, before: false }]))).toEqual({ last: "pass", before: "fail" });
    const [failed, beforeFailed] = ["a", "b"].map((l) => ({ step: "bun test", fails: [`(fail) ${l}`] }));
    expect(await tagCiHistory(env, { repo: "o/a", sha: A }, answer([{ sha: A, ok: false, before: false, failed, beforeFailed }]))).toEqual({ last: "fail", before: "fail", lastFailed: failed, beforeFailed });
    expect(await tagCiHistory(env, { repo: "o/a", sha: A }, answer([{ sha: A, ok: true, before: null }]))).toEqual({ last: "pass", before: null });
    expect(await tagCiHistory(env, { repo: "o/a", sha: A }, answer([]))).toEqual({ last: null, before: null });
    await expect(tagCiHistory(env, { repo: "o/a", sha: A }, answer([{ sha: A, ok: true }]))).rejects.toThrow();
    await expect(tagCiHistory(env, { repo: "o/a", sha: A }, async () => Response.json({ error: "x" }, { status: 500 }))).rejects.toThrow();
    await expect(tagCiHistory(env, { repo: "o/a", sha: A }, async () => { throw new Error("refused"); })).rejects.toThrow();
    await expect(tagCiHistory({}, { repo: "o/a", sha: A }, answer([]))).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
