export interface TarLimits {
  /** Everything the stream may carry (the tar, as it comes out of the decompressor). */
  expandedBytes: number;
  /** Header blocks the stream may hold, `entries` files counted twice over for the PAX headers between them. */
  entries: number;
  /** One file's size; checked from the header, before a byte of the file is read. */
  fileBytes: number;
}

const octal = (b: Buffer) => {
  const s = b.toString("latin1").replace(/\0.*$/, "").trim();
  if (!/^[0-7]*$/.test(s)) throw new Error("a tar header's size is not a number");
  return s === "" ? 0 : Number.parseInt(s, 8);
};
const text = (b: Buffer) => b.toString("utf8").replace(/\0.*$/s, "");

/**
 * Reads a tar stream (ustar with PAX name and size headers) one file at a time, holding one chunk and one header at a
 * time, never the whole tar. Only plain files are accepted: any other entry type throws, so nothing is created that a
 * name could point out of the place the caller writes to. `onFile` gets the name as the tar gives it (it is the
 * caller's to judge) and the file's bytes as a stream that must be read in order; what it leaves unread is skipped.
 * Throws for a stream that is cut short, for an error anywhere in it (after the end of the archive too, which is read
 * out), and for anything over a limit.
 */
export async function readTarStream(
  stream: AsyncIterable<Buffer>,
  onFile: (name: string, size: number, body: AsyncIterable<Buffer>) => Promise<void>,
  limits: TarLimits,
): Promise<void> {
  const chunks = stream[Symbol.asyncIterator]();
  let held: Buffer = Buffer.alloc(0);
  let expanded = 0;
  try {
    /** The next `n` bytes; fewer only at the end of the stream. */
    const read = async (n: number): Promise<Buffer> => {
      while (held.length < n) {
        const next = await chunks.next();
        if (next.done) break;
        const chunk = next.value as Buffer;
        expanded += chunk.length;
        if (expanded > limits.expandedBytes) throw new Error(`the tar unpacks to more than ${limits.expandedBytes} bytes`);
        held = held.length ? Buffer.concat([held, chunk]) : chunk;
      }
      const out = held.subarray(0, n);
      held = held.subarray(out.length);
      return out;
    };
    const skip = async (n: number) => {
      for (let left = n; left > 0; ) {
        const part = await read(Math.min(left, 1 << 20));
        if (part.length === 0) throw new Error("the tar is cut short");
        left -= part.length;
      }
    };
    const pad = (size: number) => skip((512 - (size % 512)) % 512);
    /** A small entry held whole (a PAX header). */
    const small = async (size: number, what: string): Promise<Buffer> => {
      if (size > 64 * 1024) throw new Error(`${what} is ${size} bytes: over the limit of ${64 * 1024}`);
      const b = await read(size);
      if (b.length !== size) throw new Error(`${what} is cut short`);
      await pad(size);
      return Buffer.from(b);
    };
    let entries = 0;
    let pax: { path?: string; size?: number } = {};
    for (;;) {
      const head = await read(512);
      if (head.length === 0 || head.every((x) => x === 0)) {
        // the end of the archive is two zero blocks, and what follows (a writer's padding to its record size) is zeros
        // too. Read the stream out: a decompressor's error in its tail still throws (and counts toward the limit), and a
        // process writing it is not left blocked on a full pipe.
        if (head.length !== 512) throw new Error("the tar is cut short");
        const second = await read(512);
        if (second.length !== 512 || !second.every((x) => x === 0)) throw new Error("the tar's end is not two zero blocks");
        const isZeros = (b: Buffer) => b.every((x) => x === 0);
        if (!isZeros(held)) throw new Error("the tar has bytes after its end");
        held = Buffer.alloc(0);
        for (;;) {
          const next = await chunks.next();
          if (next.done) break;
          expanded += (next.value as Buffer).length;
          if (expanded > limits.expandedBytes) throw new Error(`the tar unpacks to more than ${limits.expandedBytes} bytes`);
          if (!isZeros(next.value as Buffer)) throw new Error("the tar has bytes after its end");
        }
        break;
      }
      if (head.length !== 512) throw new Error("the tar is cut short");
      if (++entries > limits.entries * 2) throw new Error(`the tar holds more than ${limits.entries} entries`);
      const type = String.fromCharCode(head[156]!);
      const size = octal(head.subarray(124, 136));
      if (type === "x") {
        // a PAX header for the entry after it: a long or non-ASCII name, a size past the header's field
        const records = await small(size, "a tar name header");
        pax = {};
        // `<length in bytes> <key>=<value>\n`, the length counting the whole record
        for (let at = 0; at < records.length; ) {
          const space = records.indexOf(0x20, at);
          const len = space < 0 ? Number.NaN : Number(records.subarray(at, space).toString("latin1"));
          if (!Number.isInteger(len) || len <= space - at + 1 || at + len > records.length) throw new Error("a tar name header cannot be read");
          const [key, value] = records.subarray(space + 1, at + len - 1).toString("utf8").split(/=(.*)/s);
          if (key === "path") pax.path = value;
          else if (key === "size") pax.size = Number(value);
          at += len;
        }
        continue;
      }
      if (type !== "0" && type !== "\0") throw new Error(`the tar holds an entry that is not a plain file (type ${JSON.stringify(type)})`);
      const prefix = text(head.subarray(345, 500));
      const name = pax.path ?? (prefix ? `${prefix}/${text(head.subarray(0, 100))}` : text(head.subarray(0, 100)));
      const length = pax.size ?? size;
      pax = {};
      if (!Number.isSafeInteger(length) || length < 0) throw new Error("a tar entry's size cannot be read");
      if (length > limits.fileBytes) throw new Error(`${name.slice(0, 200)} is ${length} bytes: over the limit of ${limits.fileBytes}`);
      let left = length;
      const body = (async function* () {
        while (left > 0) {
          const part = await read(Math.min(left, 1 << 20));
          if (part.length === 0) throw new Error(`${name.slice(0, 200)} is cut short`);
          left -= part.length;
          yield part; // a view of what was read: use it before asking for the next
        }
      })();
      await onFile(name, length, body);
      await skip(left);
      await pad(length);
    }
  } finally {
    await chunks.return?.();
  }
}
