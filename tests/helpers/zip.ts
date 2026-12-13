// Test-only ZIP reader and stream collector (production code only writes ZIPs via shared/zip.ts).

import { crc32, streamZip, type ZipStreamEntry } from "../../shared/zip.ts";

const DEC = new TextDecoder();
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

/** Collects a `streamZip` archive into a single `Uint8Array` for test assertions. */
export async function collectZip(entries: Iterable<ZipStreamEntry>, now?: Date): Promise<Uint8Array> {
  return new Uint8Array(await new Response(streamZip(entries, now)).arrayBuffer());
}

/** Reads a STORE-compressed ZIP archive and verifies bounds, sizes, and IEEE 802.3 CRC-32 for every member. */
export function unzipEntries(zip: Uint8Array): Map<string, Uint8Array> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 65557); i--) {
    if (v.getUint32(i, true) == EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid ZIP: End of Central Directory not found");
  const count = v.getUint16(eocd + 10, true);
  const cdOffset = v.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > zip.byteLength || v.getUint32(p, true) != CENTRAL_SIG) throw new Error("Invalid ZIP: bad Central Directory entry");
    const method = v.getUint16(p + 10, true);
    if (method != 0) throw new Error(`Unsupported ZIP compression method ${method}`);
    const expectedCrc = v.getUint32(p + 16, true);
    const compSize = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    if (compSize != size) throw new Error(`Invalid ZIP: mismatched STORE sizes (${compSize} != ${size})`);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const localOffset = v.getUint32(p + 42, true);
    if (p + 46 + nameLen + extraLen + commentLen > zip.byteLength) throw new Error("Invalid ZIP: truncated Central Directory entry");
    const name = DEC.decode(zip.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > zip.byteLength || v.getUint32(localOffset, true) != LOCAL_SIG)
      throw new Error(`Invalid ZIP: bad Local File Header for ${name}`);
    const lhNameLen = v.getUint16(localOffset + 26, true);
    const lhExtraLen = v.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + size > zip.byteLength) throw new Error(`Invalid ZIP: truncated entry ${name}`);
    const data = zip.slice(dataStart, dataStart + size);
    const actualCrc = crc32(data);
    if (actualCrc != expectedCrc) throw new Error(`Invalid ZIP: CRC mismatch for ${name}`);
    out.set(name, data);
  }
  return out;
}
