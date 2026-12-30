import { expect, test } from "bun:test";
import { copyText, type CopyEnv } from "./clipboard.ts";

const env = (clip: CopyEnv["clipboard"], exec: boolean | Error) => {
  const calls: string[] = [];
  const e: CopyEnv = {
    clipboard: clip,
    execCopy: (t) => {
      calls.push(`exec:${t}`);
      if (exec instanceof Error) throw exec;
      return exec;
    },
  };
  return { e, calls };
};

test("uses clipboard.writeText when present", async () => {
  const written: string[] = [];
  const { e, calls } = env({ writeText: async (t) => void written.push(t) }, true);
  await copyText("a\n  b", e);
  expect(written).toEqual(["a\n  b"]);
  expect(calls).toEqual([]);
});

test("falls back to execCopy when clipboard is missing or rejects", async () => {
  const missing = env(undefined, true);
  await copyText("x", missing.e);
  expect(missing.calls).toEqual(["exec:x"]);
  const rejects = env({ writeText: () => Promise.reject(new Error("NotAllowedError")) }, true);
  await copyText("y", rejects.e);
  expect(rejects.calls).toEqual(["exec:y"]);
});

test("throws when both fail", async () => {
  await expect(copyText("x", env(undefined, false).e)).rejects.toThrow("クリップボードにコピーできませんでした");
  await expect(copyText("x", env({ writeText: () => Promise.reject(new Error("no")) }, new Error("boom")).e)).rejects.toThrow("クリップボードにコピーできませんでした");
});

// a clipboard that takes an item over words still on their way, as the browser does: the write reads it
const later = (refuse: boolean) => {
  const written: string[] = [];
  const e: CopyEnv = {
    clipboard: {
      writeText: async (t) => void written.push(`text:${t}`),
      write: async (items) => {
        if (refuse) throw new Error("NotAllowedError");
        written.push(`item:${await (items[0] as unknown as Promise<string>)}`);
      },
    },
    item: (text) => text as unknown as ClipboardItem,
    execCopy: () => false,
  };
  return { e, written };
};

test("words still being read are handed to the clipboard as they are, at once", async () => {
  let arrive!: (s: string) => void;
  const { e, written } = later(false);
  let asked = 0;
  const write = e.clipboard!.write!;
  e.clipboard!.write = (items) => (asked++, write(items));
  const done = copyText(new Promise<string>((r) => (arrive = r)), e);
  // within the press: before the words are there
  expect(asked).toBe(1);
  arrive("全部");
  await done;
  expect(written).toEqual(["item:全部"]);
});

test("a refused item, or no item, waits for the words and takes the old way", async () => {
  const refused = later(true);
  await copyText(Promise.resolve("a"), refused.e);
  expect(refused.written).toEqual(["text:a"]);
  const none = later(false);
  delete none.e.item;
  await copyText(Promise.resolve("b"), none.e);
  expect(none.written).toEqual(["text:b"]);
});

test("a failed read rejects with its own reason", async () => {
  for (const refuse of [false, true]) {
    const { e, written } = later(refuse);
    await expect(copyText(Promise.reject(new Error("読み込めません")), e)).rejects.toThrow("読み込めません");
    expect(written).toEqual([]);
  }
  await expect(copyText(Promise.reject(new Error("読み込めません")), env(undefined, true).e)).rejects.toThrow("読み込めません");
});
