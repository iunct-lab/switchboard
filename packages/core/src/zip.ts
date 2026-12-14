import { crc32, deflateRawSync } from "node:zlib";

/**
 * A zip archive of the given files, in the order given. Each entry is deflated (stored when deflate does not make it
 * smaller). Names are UTF-8 with the language bit set, written with `/` separators. A `\` inside a name becomes `_`
 * (extractors read it as a separator, so `..\x` could leave the folder), with `~2`, `~3`… added when that collides. Only what a folder copy needs:
 * no ZIP64, no encryption, no streaming, no extra fields; a folder copy is capped well below the 4 GB limits.
 */
export function zipFiles(files: Array<{ name: string; data: Uint8Array; mtime: Date }>): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const names = entryNames(files.map((f) => f.name));
  for (const [i, f] of files.entries()) {
    const name = Buffer.from(names[i]!, "utf8");
    const raw = Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength);
    const deflated = deflateRawSync(raw);
    const stored = deflated.length >= raw.length;
    const body = stored ? raw : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(raw);
    const { time, date } = dosTime(f.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract: 2.0
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // no extra field
    parts.push(local, name, body);

    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(MADE_BY_UNIX, 4); // version made by: Unix, 2.0 (a DOS host makes unzip read the names as a DOS code page)
    head.writeUInt16LE(20, 6); // version needed
    head.writeUInt16LE(UTF8_FLAG, 8);
    head.writeUInt16LE(method, 10);
    head.writeUInt16LE(time, 12);
    head.writeUInt16LE(date, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt16LE(0, 30); // extra
    head.writeUInt16LE(0, 32); // comment
    head.writeUInt16LE(0, 34); // disk
    head.writeUInt16LE(0, 36); // internal attributes
    head.writeUInt32LE(FILE_MODE, 38); // external attributes: a regular file, rw-r--r--
    head.writeUInt32LE(offset, 42);
    central.push(head, name);

    offset += local.length + name.length + body.length;
  }

  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // this disk
  end.writeUInt16LE(0, 6); // disk with the central directory
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment
  // copied into an ArrayBuffer-backed array: a Response body takes that type, not the Buffer pool's
  const chunks = [...parts, ...central, end];
  const out = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of chunks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

/**
 * The entry names: `\` replaced by `_`. A replaced name must not land on a path already used as a file or a folder
 * (a zip with `a_b` as both cannot extract), so a clashing segment gets `~2`, `~3`… before its extension.
 */
function entryNames(names: string[]): string[] {
  const kind = new Map<string, "file" | "dir">();
  const add = (name: string) => {
    const segs = name.split("/");
    for (let i = 1; i < segs.length; i++) kind.set(segs.slice(0, i).join("/"), "dir");
    kind.set(name, "file");
  };
  for (const n of names) if (!n.includes("\\")) add(n);
  return names.map((n) => {
    if (!n.includes("\\")) return n;
    const segs = n.replaceAll("\\", "_").split("/");
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      const at = (seg: string) => [...segs.slice(0, i), seg].join("/");
      // a folder may join an existing folder; a file may join nothing, and nothing may go under a file
      const clashes = (seg: string) => (last ? kind.has(at(seg)) : kind.get(at(seg)) === "file");
      const seg = segs[i]!;
      const dot = seg.lastIndexOf(".");
      const [stem, ext] = last && dot > 0 ? [seg.slice(0, dot), seg.slice(dot)] : [seg, ""];
      for (let k = 2; clashes(segs[i]!); k++) segs[i] = `${stem}~${k}${ext}`;
    }
    const name = segs.join("/");
    add(name);
    return name;
  });
}

/** General purpose bit 11: the names are UTF-8. */
const UTF8_FLAG = 0x0800;

/** "Version made by": host 3 (Unix) in the high byte, spec 2.0 in the low byte. */
const MADE_BY_UNIX = (3 << 8) | 20;

/** External attributes on a Unix host: the file mode in the high 16 bits. */
const FILE_MODE = (0o100644 << 16) >>> 0;

/** MS-DOS time and date of a moment (local time, as zip readers show it); years before 1980 are 1980. */
function dosTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}
