// Bytes as text and back (base64, base64url, hex), their SHA-256, and random tokens: Web Crypto, in the browser and
// in the Workers alike.

const utf8 = new TextEncoder();

type Native = { toBase64?: () => string };
const NativeArray = Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> };

/** Bytes as base64, with its padding: natively where the runtime can (Bun, the Workers, new browsers). */
export function base64(bytes: Uint8Array | ArrayBuffer): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof (b as Native).toBase64 == "function") return (b as Native).toBase64!();
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Base64 (padded or not) as bytes, natively where the runtime can. Throws on a character that isn't base64. */
export function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  if (typeof NativeArray.fromBase64 == "function") return NativeArray.fromBase64(s);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Bytes as base64url: "-" and "_" for "+" and "/", no padding. */
export const base64url = (bytes: Uint8Array | ArrayBuffer) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Base64url as bytes. */
export const fromBase64url = (s: string) => fromBase64(s.replace(/-/g, "+").replace(/_/g, "/"));

/** Bytes as lowercase hex, two digits each. */
export const hex = (bytes: Uint8Array | ArrayBuffer) =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** The SHA-256 of bytes, or of a string as UTF-8. */
export async function sha256(data: string | Uint8Array | ArrayBuffer): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", (typeof data == "string" ? utf8.encode(data) : data) as BufferSource));
}

/** The SHA-256 of bytes or a string, as hex. */
export const sha256Hex = async (data: string | Uint8Array | ArrayBuffer) => hex(await sha256(data));

/** `n` random bytes. */
export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** `n` random bytes as base64url: a nonce, a secret, a token. */
export const randomToken = (n = 32) => base64url(randomBytes(n));

/** `n` random characters of `alphabet`, one random byte each. */
export const randomString = (n: number, alphabet: string) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join("");

/** A byte count as people read it: "820 B", "12 KB", "3.4 MB" (one decimal under 10 of a unit). */
export function readableSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1000) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1000,
    u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** Whether two strings (MACs, tokens) are the same, in a time that doesn't say where they differ. */
export function sameText(a: string, b: string): boolean {
  if (a.length != b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d == 0;
}

/** A body's bytes, if it has at most `max` of them: it reads no more than that. */
export async function atMost(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | null> {
  const parts: Uint8Array[] = [];
  let n = 0;
  const reader = body?.getReader();
  if (!reader) return new Uint8Array();
  const cancel = () => void reader.cancel().catch(() => {});
  if (signal?.aborted) return (cancel(), null);
  signal?.addEventListener("abort", cancel);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((n += value.length) > max) return (cancel(), null);
      parts.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (signal?.aborted) return null;
  const out = new Uint8Array(n);
  for (let i = 0, at = 0; i < parts.length; at += parts[i++].length) out.set(parts[i], at);
  return out;
}
