// Minimal zero-dependency streaming ZIP archive writer (PKZIP 2.0, STORE method 0, IEEE 802.3 CRC-32, UTF-8 names).
// Pull-driven with cancellation so large blobs and engines stream with backpressure and abort cleanly on disconnect.

const ENC = new TextEncoder();

const LOCAL_SIG = 0x04034b50;
const DATA_DESC_SIG = 0x08074b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const FLAG_DATA_DESC = 0x0008;

/** IEEE 802.3 CRC-32 lookup table (polynomial 0xedb88320). */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** Updates a running CRC-32 state with `chunk` (start with `0xffffffff`, finish with `(crc ^ 0xffffffff) >>> 0`). */
function updateCrc32(crc: number, chunk: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < chunk.length; i++) c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

/** Standard IEEE 802.3 CRC-32 of `bytes`. */
export function crc32(bytes: Uint8Array): number {
  return (updateCrc32(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

/** Validates an archive member path: relative, forward-slash separated, no `..`, no drive or NUL. */
function validatePath(name: string): string {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0") || /^[a-zA-Z]:/.test(name))
    throw new Error(`Unsafe ZIP entry path: ${JSON.stringify(name)}`);
  if (name.split("/").some((p) => !p || p == "." || p == "..")) throw new Error(`Unsafe ZIP entry path: ${JSON.stringify(name)}`);
  return name;
}

/** Encodes a JS Date into MS-DOS time and date fields (clamped to 1980-01-01 .. 2107-12-31). */
function dosDateTime(date: Date): { time: number; day: number } {
  const y = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const m = date.getUTCMonth() + 1;
  const d = date.getUTCDate();
  const h = date.getUTCHours();
  const min = date.getUTCMinutes();
  const sec = Math.floor(date.getUTCSeconds() / 2);
  return {
    time: ((h & 0x1f) << 11) | ((min & 0x3f) << 5) | (sec & 0x1f),
    day: (((y - 1980) & 0x7f) << 9) | ((m & 0x0f) << 5) | (d & 0x1f),
  };
}

function localHeader(nameBytes: Uint8Array, flags: number, crc: number, size: number, time: number, day: number): Uint8Array {
  const buf = new Uint8Array(30 + nameBytes.length);
  const v = new DataView(buf.buffer);
  v.setUint32(0, LOCAL_SIG, true);
  v.setUint16(4, 20, true);
  v.setUint16(6, flags, true);
  v.setUint16(8, 0, true); // STORE
  v.setUint16(10, time, true);
  v.setUint16(12, day, true);
  v.setUint32(14, crc >>> 0, true);
  v.setUint32(18, size >>> 0, true);
  v.setUint32(22, size >>> 0, true);
  v.setUint16(26, nameBytes.length, true);
  v.setUint16(28, 0, true);
  buf.set(nameBytes, 30);
  return buf;
}

function dataDescriptor(crc: number, size: number): Uint8Array {
  const buf = new Uint8Array(16);
  const v = new DataView(buf.buffer);
  v.setUint32(0, DATA_DESC_SIG, true);
  v.setUint32(4, crc >>> 0, true);
  v.setUint32(8, size >>> 0, true);
  v.setUint32(12, size >>> 0, true);
  return buf;
}

interface CentralRecord {
  nameBytes: Uint8Array;
  flags: number;
  crc: number;
  size: number;
  offset: number;
  time: number;
  day: number;
}

function centralTrailer(records: readonly CentralRecord[], cdOffset: number): Uint8Array {
  let cdSize = 0;
  for (const r of records) cdSize += 46 + r.nameBytes.length;
  const out = new Uint8Array(cdSize + 22);
  const v = new DataView(out.buffer);
  let p = 0;
  for (const r of records) {
    v.setUint32(p, CENTRAL_SIG, true);
    v.setUint16(p + 4, 20, true);
    v.setUint16(p + 6, 20, true);
    v.setUint16(p + 8, r.flags, true);
    v.setUint16(p + 10, 0, true); // STORE
    v.setUint16(p + 12, r.time, true);
    v.setUint16(p + 14, r.day, true);
    v.setUint32(p + 16, r.crc >>> 0, true);
    v.setUint32(p + 20, r.size >>> 0, true);
    v.setUint32(p + 24, r.size >>> 0, true);
    v.setUint16(p + 28, r.nameBytes.length, true);
    v.setUint16(p + 30, 0, true);
    v.setUint16(p + 32, 0, true);
    v.setUint16(p + 34, 0, true);
    v.setUint16(p + 36, 0, true);
    v.setUint32(p + 38, 0, true);
    v.setUint32(p + 42, r.offset >>> 0, true);
    out.set(r.nameBytes, p + 46);
    p += 46 + r.nameBytes.length;
  }
  v.setUint32(p, EOCD_SIG, true);
  v.setUint16(p + 4, 0, true);
  v.setUint16(p + 6, 0, true);
  v.setUint16(p + 8, records.length, true);
  v.setUint16(p + 10, records.length, true);
  v.setUint32(p + 12, cdSize >>> 0, true);
  v.setUint32(p + 16, cdOffset >>> 0, true);
  v.setUint16(p + 20, 0, true);
  return out;
}

export interface ZipStreamEntry {
  readonly name: string;
  readonly data: Uint8Array | string | ReadableStream<Uint8Array> | (() => Promise<Uint8Array | string | ReadableStream<Uint8Array>>);
}

interface ActiveStream {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  nameBytes: Uint8Array;
  flags: number;
  entryOffset: number;
  running: number;
  size: number;
}

/** Streams a ZIP archive with pull-driven backpressure; ReadableStream entries use Data Descriptors to avoid buffering. */
export function streamZip(entries: Iterable<ZipStreamEntry>, now = new Date()): ReadableStream<Uint8Array> {
  const list = [...entries];
  // Validate all member paths up front so callers fail fast on invalid names.
  const validated = list.map((e) => ({ entry: e, nameBytes: ENC.encode(validatePath(e.name)) }));
  const { time, day } = dosDateTime(now);
  const records: CentralRecord[] = [];
  let index = 0;
  let offset = 0;
  let active: ActiveStream | null = null;
  let cancelled = false;
  let cancelReason: unknown;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (active) {
        for (;;) {
          const { done, value } = await active.reader.read();
          if (cancelled) return;
          if (!done) {
            if (!value || !value.length) continue;
            active.running = updateCrc32(active.running, value);
            active.size += value.length;
            offset += value.length;
            controller.enqueue(value);
            return;
          }
          active.reader.releaseLock();
          const crc = (active.running ^ 0xffffffff) >>> 0;
          const desc = dataDescriptor(crc, active.size);
          controller.enqueue(desc);
          offset += desc.length;
          records.push({
            nameBytes: active.nameBytes,
            flags: active.flags,
            crc,
            size: active.size,
            offset: active.entryOffset,
            time,
            day,
          });
          active = null;
          return;
        }
      }

      if (index >= validated.length) {
        controller.enqueue(centralTrailer(records, offset));
        controller.close();
        return;
      }

      const { entry, nameBytes } = validated[index++]!;
      const resolved = typeof entry.data == "function" ? await entry.data() : entry.data;
      if (cancelled) {
        if (typeof resolved != "string" && !(resolved instanceof Uint8Array)) await resolved.cancel(cancelReason).catch(() => {});
        return;
      }
      if (typeof resolved == "string" || resolved instanceof Uint8Array) {
        const bytes = typeof resolved == "string" ? ENC.encode(resolved) : resolved;
        const crc = crc32(bytes);
        const hdr = localHeader(nameBytes, FLAG_UTF8, crc, bytes.length, time, day);
        records.push({ nameBytes, flags: FLAG_UTF8, crc, size: bytes.length, offset, time, day });
        controller.enqueue(hdr);
        if (bytes.length) controller.enqueue(bytes);
        offset += hdr.length + bytes.length;
      } else {
        const flags = FLAG_UTF8 | FLAG_DATA_DESC;
        const hdr = localHeader(nameBytes, flags, 0, 0, time, day);
        const entryOffset = offset;
        controller.enqueue(hdr);
        offset += hdr.length;
        active = {
          reader: resolved.getReader(),
          nameBytes,
          flags,
          entryOffset,
          running: 0xffffffff,
          size: 0,
        };
      }
    },
    async cancel(reason) {
      cancelled = true;
      cancelReason = reason;
      if (active) {
        const r = active.reader;
        active = null;
        await r.cancel(reason).catch(() => {});
      }
    },
  });
}
