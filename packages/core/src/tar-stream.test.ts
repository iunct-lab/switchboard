import { describe, expect, test } from "bun:test";
import { readTarStream } from "./tar-stream.ts";

const NO_LIMITS = { expandedBytes: Number.POSITIVE_INFINITY, entries: Number.POSITIVE_INFINITY, fileBytes: Number.POSITIVE_INFINITY };

function header(name: string, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, "utf8");
  h.write("0000644\0", 100, "latin1");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  h[156] = "0".charCodeAt(0);
  h.write("ustar\0", 257, "latin1");
  return h;
}

/** One file, `end` (the end-of-archive blocks unless given), and then `after` (bytes, or an error the source throws). */
async function* source(after: Buffer | Error, end: Buffer = Buffer.alloc(1024)): AsyncGenerator<Buffer> {
  const body = Buffer.from("hello");
  yield Buffer.concat([header("a.txt", body.length), body, Buffer.alloc(512 - body.length), end]);
  if (after instanceof Error) throw after;
  yield after;
}

describe("readTarStream", () => {
  test("reads the stream out past the end of the archive, so an error in its tail still throws", async () => {
    const names: string[] = [];
    await expect(readTarStream(source(new Error("damaged tail")), async (name) => void names.push(name), NO_LIMITS)).rejects.toThrow("damaged tail");
    expect(names).toEqual(["a.txt"]);
  });

  test("what follows the end of the archive counts toward the expanded limit", async () => {
    await expect(readTarStream(source(Buffer.alloc(4096)), async () => undefined, { ...NO_LIMITS, expandedBytes: 3000 })).rejects.toThrow("more than 3000 bytes");
    await readTarStream(source(Buffer.alloc(4096)), async () => undefined, NO_LIMITS);
  });
  test("the end must be two zero blocks with only zeros after them", async () => {
    const run = (after: Buffer, end?: Buffer) => readTarStream(source(after, end), async () => undefined, NO_LIMITS);
    await expect(run(Buffer.alloc(0), Buffer.alloc(0))).rejects.toThrow("cut short");
    await expect(run(Buffer.alloc(0), Buffer.alloc(512))).rejects.toThrow("not two zero blocks");
    await expect(run(Buffer.alloc(0), Buffer.concat([Buffer.alloc(512), Buffer.from("x"), Buffer.alloc(511)]))).rejects.toThrow("not two zero blocks");
    await expect(run(Buffer.from("trailer"))).rejects.toThrow("bytes after its end");
    await expect(run(Buffer.alloc(0), Buffer.concat([Buffer.alloc(1024), Buffer.from("x")]))).rejects.toThrow("bytes after its end");
    await run(Buffer.alloc(9216)); // a writer's padding to a 10 KiB record
  });
});
