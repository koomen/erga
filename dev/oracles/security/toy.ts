// Pure executable toy models for Server Identity, Signing, Security & SSRF (`dev/oracles/security/`).
// Zero production runtime imports (`import type` only). Encodes the intended security and protocol laws
// checked lockstep against `worker/private-address.ts`, `server/security.ts`, `server/signed.ts`, and
// `server/identity/{admit,caller,authorize,device,accounts,domain-pass,setup-link,sign-in,cookies,flash}.ts`.

import { createHmac } from "node:crypto";
import type { Proven } from "../../../gate/core.ts";
import type { Vouched } from "../../../server/directory/index.ts";
import type { Kind } from "../../../server/security.ts";

// ============================================================================
// 1. SSRF Private Address Model (`worker/private-address.ts`)
// ============================================================================

export function toyPrivateV4(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/** Expands any IPv6 literal (with optional `::` and dotted-quad IPv4 tail) into 8 16-bit groups; null if invalid. */
export function toyParseV6(raw: string): number[] | null {
  const s = raw.toLowerCase();
  if (!s) return null;
  let work = s;
  const lastColon = work.lastIndexOf(":");
  if (lastColon >= 0 && work.slice(lastColon + 1).includes(".")) {
    const v4Str = work.slice(lastColon + 1);
    const parts = v4Str.split(".");
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
    const oct = parts.map(Number);
    if (oct.some((n) => n < 0 || n > 255)) return null;
    const hi = ((oct[0]! << 8) | oct[1]!).toString(16);
    const lo = ((oct[2]! << 8) | oct[3]!).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const items = part.split(":");
    const nums: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      nums.push(parseInt(item, 16));
    }
    return nums;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export function toyPrivateV6(host: string): boolean {
  const g = toyParseV6(host);
  if (!g) return true; // Fail closed on malformed IPv6
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const v4 = (hi: number, lo: number) => toyPrivateV4(hi >> 8, hi & 255, lo >> 8, lo & 255);
  // ::/96 (includes ::, ::1, and deprecated IPv4-compatible ::a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return v4(g6, g7);
  // ::ffff:0:0/96 (IPv4-mapped)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return v4(g6, g7);
  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return v4(g6, g7);
  // 64:ff9b::/96 (RFC 6052 well-known NAT64)
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return v4(g6, g7);
  // 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  // 2002::/16 (RFC 3056 6to4 embedding IPv4 in g1:g2)
  if (g0 === 0x2002) return v4(g1, g2);
  // 100::/64 (RFC 6666 discard-only)
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (deprecated site-local), ff00::/8 (multicast)
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00;
}

const PRIVATE_SUFFIX = /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/;

export function toyPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return true;
  if (host.startsWith("[") && host.endsWith("]")) return toyPrivateV6(host.slice(1, -1));
  if (host.includes(":")) return toyPrivateV6(host);
  // Normalize IPv4 shorthand / octal / hex / decimal via WHATWG URL host parser
  try {
    const parsed = new URL(`http://${host}/`).hostname;
    host = parsed.toLowerCase().replace(/\.+$/, "");
  } catch {
    return true;
  }
  if (host.startsWith("[") && host.endsWith("]")) return toyPrivateV6(host.slice(1, -1));
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c, d] = host.split(".").map(Number) as [number, number, number, number];
    return toyPrivateV4(a, b, c, d);
  }
  return !host.includes(".") || PRIVATE_SUFFIX.test(host);
}

export function toyReachable(url: string, allowed: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/^(https?|wss?):$/.test(u.protocol)) return /^(data|blob|about):$/.test(u.protocol);
  const origin = `${u.protocol.replace("ws", "http")}//${u.host}`;
  return allowed.includes(origin) || !toyPrivateHost(u.hostname);
}

// ============================================================================
// 2. Security Headers Model (`server/security.ts`)
// ============================================================================

export const TOY_HSTS = "max-age=31536000; includeSubDomains";
export const TOY_PAGE_POLICY = "frame-ancestors 'self'; object-src 'none'; base-uri 'self'";
export const TOY_FRAME_POLICY = "frame-ancestors 'self'";

export const toyIsLocal = (url: URL) =>
  url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname === "127.0.0.1" || url.hostname === "[::1]";

export function toyHasFrameAncestors(csp: string): boolean {
  return /(?:^|[;,])\s*frame-ancestors(?:\s|$|[;,])/i.test(csp);
}

export interface ToySecurityObs {
  readonly status: number;
  readonly hsts: string | null;
  readonly xfo: string | null;
  readonly csp: string | null;
  readonly hasNonce: boolean;
  readonly scriptNonceMatched: boolean;
}

export function toyWithSecurity(input: {
  status: number;
  contentType: string | null;
  ownCsp: string | null;
  hasBody: boolean;
  url: string;
  kind: Kind;
  scripts: boolean;
}): ToySecurityObs {
  if (input.status === 101) {
    return { status: 101, hsts: null, xfo: null, csp: input.ownCsp, hasNonce: false, scriptNonceMatched: false };
  }
  const url = new URL(input.url);
  const hsts = url.protocol === "https:" && !toyIsLocal(url) ? TOY_HSTS : null;
  let xfo: string | null = null;
  let csp: string | null = input.ownCsp;
  let hasNonce = false;
  if (input.kind === "site" && input.status !== 304) {
    xfo = "SAMEORIGIN";
    if (input.ownCsp != null) {
      csp = toyHasFrameAncestors(input.ownCsp) ? input.ownCsp : `${input.ownCsp}, ${TOY_FRAME_POLICY}`;
    } else if (!/^text\/html\b/i.test(input.contentType ?? "")) {
      csp = TOY_FRAME_POLICY;
    } else if (!input.scripts || !input.hasBody) {
      csp = TOY_PAGE_POLICY;
    } else {
      hasNonce = true;
      csp = `${TOY_PAGE_POLICY}; script-src 'nonce-<NONCE>' 'strict-dynamic'`;
    }
  }
  return { status: input.status, hsts, xfo, csp, hasNonce, scriptNonceMatched: hasNonce };
}

// ============================================================================
// 3. HMAC Signing Model (`server/signed.ts`)
// ============================================================================

export function toyMac(key: string, value: string): string {
  return createHmac("sha256", key).update(value).digest("base64url");
}

export function toySigned<A>(purpose: string, validate: (v: unknown) => v is A, seconds: number | null) {
  const keyOf = (secret: string) => `erga-signed:${secret}`;
  const read = (secret: string, text: string | null | undefined, now: number): { value: A; expired: boolean } | null => {
    const parts = (text ?? "").split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [claims, given] = parts as [string, string];
    if (given !== toyMac(keyOf(secret), `${purpose}.${claims}`)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (!("v" in obj)) return null;
    const hasE = "e" in obj && obj.e !== undefined;
    if (hasE && (typeof obj.e !== "number" || !Number.isFinite(obj.e))) return null;
    if (seconds != null && !hasE) return null;
    if (!validate(obj.v)) return null;
    const e = hasE ? (obj.e as number) : undefined;
    return { value: obj.v, expired: e != null && !(e > now / 1000) };
  };
  return {
    seal(secret: string, value: A, o: { now?: number; seconds?: number; until?: number } = {}): string {
      const life = o.seconds ?? seconds;
      const e = o.until ?? (life == null ? undefined : Math.floor((o.now ?? 0) / 1000) + life);
      const claims = Buffer.from(JSON.stringify(e == null ? { v: value } : { v: value, e })).toString("base64url");
      return `${claims}.${toyMac(keyOf(secret), `${purpose}.${claims}`)}`;
    },
    read,
    open(secret: string, text: string | null | undefined, now: number): A | null {
      const r = read(secret, text, now);
      return r && !r.expired ? r.value : null;
    },
  };
}

// ============================================================================
// 4. Admit & Caller Model (`server/identity/admit.ts`, `server/identity/caller.ts`)
// ============================================================================

export const toySafeNext = (next: string | null) =>
  next && next.startsWith("/") && !/[\\\x00-\x1f\x7f]/.test(next) && !next.startsWith("//") ? next : "/";

export function toyAccessAgentLabel(ua: string, clientId: string): string {
  if (/\berga-bridge\b/i.test(ua)) return "Erga Bridge";
  if (/\bclaude[- ]?code\b/i.test(ua)) return "Claude Code";
  if (/\bclaude\b|\banthropic\b/i.test(ua)) return "Claude";
  if (/\bcodex\b/i.test(ua)) return "Codex";
  if (/\bchatgpt\b|\bopenai\b/i.test(ua)) return "ChatGPT";
  const short = clientId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8);
  return short ? `Access agent (${short})` : "Access agent";
}

export interface ToyAdmitState {
  mode: "oauth" | "gate";
  devHost: boolean;
  users: Record<string, { login: string; name: string; allowed: boolean; admin: boolean; ended: number; avatar?: string }>;
  identities: Record<string, string>; // `${provider}:${sub}` -> login
  grants: Record<string, { id: string; login: string; scope: "documents" | "admin" | "document"; docId?: string | null; active: boolean }>;
  docs: Record<string, string>; // ref -> docId
}

export function toyProviderFor(mode: "oauth" | "gate", p: string): string {
  return mode === "gate" ? "sso" : p;
}

/** When an agent's token ends: its session's end (a grant's own; an approval through Cloudflare Access, made or renewed now). */
export const TOY_GRANT_ENDS = 1_900_000_000_000;
export const TOY_ACCESS_ENDS = 1_900_086_400_000;

export function toyAdmit(
  state: ToyAdmitState,
  req: {
    url: string;
    method: string;
    secFetchDest?: string;
    ua?: string;
    caller: Proven;
    viewMark?: { login: string; doc: string } | null;
  }
): {
  session: {
    login: string;
    name: string;
    admin?: boolean;
    onlyDoc?: string;
    view?: boolean;
    as?: string;
    avatar?: string;
    agentScope?: string;
    agentEnds?: number;
  } | null;
  ended: boolean;
  refusedAgent: boolean;
} {
  const url = new URL(req.url);
  if (req.viewMark) {
    const p = url.pathname;
    let okPath = p.startsWith("/api/tools/");
    if (!okPath) {
      const m = /^\/([^/]+)(?:\/([^/]+))?/.exec(p);
      if (m?.[1]) {
        if (m[1] === "d") okPath = m[2] === req.viewMark.doc;
        else {
          const ref = m[1] === "_home" ? "/_home" : m[2] ? `/${m[1]}/${m[2]}` : null;
          okPath = !!ref && state.docs[ref] === req.viewMark.doc;
        }
      }
    }
    const u = okPath ? state.users[req.viewMark.login] : undefined;
    if (!okPath || !u || !u.allowed) return { session: null, ended: false, refusedAgent: false };
    return {
      session: { login: u.login, name: u.login, onlyDoc: req.viewMark.doc, view: true, ...(u.avatar ? { avatar: u.avatar } : {}) },
      ended: false,
      refusedAgent: false,
    };
  }
  const who = req.caller;
  const ofDev = state.mode === "oauth" && (who.kind === "person" || who.kind === "agent") && who.p === "dev";
  if (who.kind === "agent") {
    if (who.p === "access" && who.c) {
      const login = ofDev
        ? state.devHost
          ? who.sub
          : null
        : (state.identities[`${toyProviderFor(state.mode, who.p)}:${who.sub}`] ?? null);
      const u = login ? state.users[login] : undefined;
      if (!u || !u.allowed) return { session: null, ended: false, refusedAgent: true };
      return {
        session: { login: u.login, name: u.name || u.login, agentScope: "documents", agentEnds: TOY_ACCESS_ENDS },
        ended: false,
        refusedAgent: false,
      };
    }
    const grant = ofDev && !state.devHost ? null : (state.grants[who.g] ?? null);
    const u = grant ? state.users[grant.login] : undefined;
    if (!grant || !grant.active || !(state.devHost || u?.allowed)) {
      return { session: null, ended: false, refusedAgent: true };
    }
    return {
      session: {
        login: grant.login,
        name: u?.name || grant.login,
        agentScope: grant.scope,
        agentEnds: TOY_GRANT_ENDS,
        ...(grant.scope === "admin" ? { admin: true } : {}),
        ...(grant.scope === "document" ? { onlyDoc: grant.docId ?? "-" } : {}),
      },
      ended: false,
      refusedAgent: false,
    };
  }
  if (who.kind === "person") {
    const login = ofDev ? (state.devHost ? who.sub : null) : (state.identities[`${toyProviderFor(state.mode, who.p)}:${who.sub}`] ?? null);
    if (!login) return { session: null, ended: false, refusedAgent: false };
    const name = (ofDev ? who.name : who.name.trim().split(/\s+/)[0]) || login;
    let u = state.users[login];
    if (!u && state.devHost) {
      u = { login, name, allowed: true, admin: false, ended: 0 };
      state.users[login] = u;
    }
    if (!u || !u.allowed) return { session: null, ended: false, refusedAgent: false };
    if (!ofDev && who.i <= u.ended) return { session: null, ended: true, refusedAgent: false };
    const as = state.devHost ? url.searchParams.get("user")?.trim().slice(0, 40) : null;
    return {
      session: {
        login: u.login,
        name,
        admin: true,
        ...(as ? { as } : {}),
        ...(u.avatar ? { avatar: u.avatar } : {}),
      },
      ended: false,
      refusedAgent: false,
    };
  }
  return { session: null, ended: false, refusedAgent: false };
}

export function toySignedOutAction(
  wasEnded: boolean,
  answerStatus: number,
  method: string,
  secFetchDest: string,
  reqUrl: string
): { status: number; ask: string | null; location: string | null } {
  if (!wasEnded) return { status: answerStatus, ask: null, location: null };
  if (answerStatus < 400) return { status: answerStatus, ask: "out", location: null };
  const isPage = method === "GET" && /^(document|iframe|frame)$/.test(secFetchDest);
  if (!isPage) return { status: answerStatus, ask: null, location: null };
  const u = new URL(reqUrl);
  return { status: 302, ask: "out", location: toySafeNext(u.pathname + u.search) };
}

// ============================================================================
// 5. OAuth Authorize & Device Flow Model (`authorize.ts`, `device.ts`)
// ============================================================================

export function toyParseDeadlineMs(raw: string | null): number | null {
  if (!raw || !/^\d{9,12}$/.test(raw)) return null;
  const ms = Number(raw) * 1000;
  return Number.isFinite(ms) ? ms : null;
}

export function toyFormatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

export interface ToyOAuthModel {
  accessMode: boolean;
  handoffs: Map<string, "approved" | "denied">;
  grantsMade: { login: string; scope: string; label: string }[];
}

export function createToyOAuth(accessMode: boolean): ToyOAuthModel {
  return { accessMode, handoffs: new Map(), grantsMade: [] };
}

// ============================================================================
// 6. Accounts & Domain-Pass Model (`accounts.ts`, `domain-pass.ts`)
// ============================================================================

export interface ToyAccountDir {
  users: Map<string, { login: string; allowed: boolean; admin: boolean }>;
  identities: Map<string, string>; // `${provider}:${sub}` -> login
  keeps: Map<string, string>; // verified email -> login
  takenNames: Set<string>;
}

export function toyResolveAccount(
  dir: ToyAccountDir,
  v: Vouched,
  o: { join: boolean; onlyAdmins?: boolean }
): { kind: "in"; login: string; claimed?: boolean } | { kind: "new" } | { kind: "refused"; login?: string } {
  const key = `${v.provider}:${v.subject}`;
  const known = dir.identities.get(key);
  if (known) {
    const u = dir.users.get(known);
    if (!u || !u.allowed) return { kind: "refused", login: known };
    return { kind: "in", login: u.login };
  }
  const verified = v.emails
    .filter((e) => e.verified)
    .map((e) => e.email.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && !e.endsWith("@users.noreply.github.com"));
  let keptLogin: string | undefined;
  for (const em of verified) {
    const candidate = dir.keeps.get(em);
    if (candidate) {
      keptLogin = candidate;
      break;
    }
  }
  if (keptLogin && dir.users.has(keptLogin)) {
    const alreadyHasProvider = [...dir.identities.entries()].some(([k, l]) => l === keptLogin && k.startsWith(`${v.provider}:`));
    if (!alreadyHasProvider) {
      const u = dir.users.get(keptLogin)!;
      if (o.onlyAdmins && !u.admin) return { kind: "refused" };
      if (!u.allowed) return { kind: "refused", login: keptLogin };
      dir.identities.set(key, keptLogin);
      for (const [em, l] of [...dir.keeps.entries()]) if (l === keptLogin) dir.keeps.delete(em);
      return { kind: "in", login: keptLogin, claimed: true };
    }
  }
  if (!o.join) return { kind: "refused" };
  return { kind: "new" };
}
