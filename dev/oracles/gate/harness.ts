// Shared test harness for Gate & Sign-in oracles (`real` vs `toy`).
// Provides deterministic `GateEngine` adapters, cookie jar parsing/matching, and canonical observation helpers.

import {
  after,
  type Answer,
  type Caller,
  type Config,
  gate,
  type Identity,
  open,
  type Req,
  seal,
  signedIn,
  signInCookies,
} from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { toyAfter, toyGate, toyHash, toyOpen, toySeal, toySignedIn, toySignInCookies } from "./toy.ts";

export interface GateEngine {
  readonly name: "real" | "toy";
  readonly kind: "real" | "toy";
  gate(q: Req, c: Config): Promise<Answer>;
  signedIn(q: Req, c: Config, id: Identity, next?: string): Promise<Answer>;
  signInCookies(nowMs: number, c: Config, id: Identity): Promise<string[]>;
  after(
    q: Req,
    c: Config,
    ask: string | null | undefined,
    who: Caller
  ): Promise<{ status?: number; headers: Record<string, string>; cookies: string[] } | null>;
  sha256(text: string): Promise<string>;
  seal(key: string, kind: string, claims: object, e: number): Promise<string>;
  open<T = Record<string, unknown>>(key: string, kind: string, text: string | undefined, now: number): Promise<(T & { e: number }) | null>;
}

export const realEngine: GateEngine = {
  name: "real",
  kind: "real",
  gate: (q, c) => gate(q, c, webPort),
  signedIn: (q, c, id, next) => signedIn(q, c, webPort, id, next),
  signInCookies: (nowMs, c, id) => signInCookies(nowMs, c, webPort, id),
  after: (q, c, ask, who) => after(q, c, webPort, ask, who),
  sha256: (text) => Promise.resolve(webPort.sha256(text)),
  seal: (key, kind, claims, e) => seal(webPort, key, kind, claims, e),
  open: (key, kind, text, now) => open(webPort, key, kind, text, now),
};

export const toyEngine: GateEngine = {
  name: "toy",
  kind: "toy",
  gate: async (q, c) => toyGate(q, c),
  signedIn: async (q, c, id, next) => toySignedIn(q, c, id, next),
  signInCookies: async (nowMs, c, id) => toySignInCookies(nowMs, c, id),
  after: async (q, c, ask, who) => toyAfter(q, c, ask, who),
  sha256: async (text) => toyHash(text),
  seal: async (key, kind, claims, e) => toySeal(key, kind, claims, e),
  open: async <T = Record<string, unknown>>(key: string, kind: string, text: string | undefined, now: number) =>
    toyOpen<T>(key, kind, text, now),
};

export interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  readonly maxAgeRaw: string | null;
  readonly maxAge: number | null;
  readonly path: string | null;
  readonly domain: string | null;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: string | null;
  readonly partitioned: boolean;
}

export function parseSetCookie(raw: string): ParsedCookie {
  const parts = raw.split(";").map((s) => s.trim());
  const first = parts[0] ?? "";
  const eq = first.indexOf("=");
  const name = eq >= 0 ? first.slice(0, eq) : first;
  const value = eq >= 0 ? first.slice(eq + 1) : "";
  let maxAgeRaw: string | null = null;
  let path: string | null = null;
  let domain: string | null = null;
  let httpOnly = false;
  let secure = false;
  let sameSite: string | null = null;
  let partitioned = false;
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]!;
    const aEq = p.indexOf("=");
    const k = (aEq >= 0 ? p.slice(0, aEq) : p).toLowerCase();
    const v = aEq >= 0 ? p.slice(aEq + 1) : "";
    if (k === "max-age") maxAgeRaw = v;
    else if (k === "path") path = v;
    else if (k === "domain") domain = v;
    else if (k === "httponly") httpOnly = true;
    else if (k === "secure") secure = true;
    else if (k === "samesite") sameSite = v;
    else if (k === "partitioned") partitioned = true;
  }
  const maxAge = maxAgeRaw !== null && maxAgeRaw !== "" ? Number(maxAgeRaw) : null;
  return { name, value, maxAgeRaw, maxAge, path, domain, httpOnly, secure, sameSite, partitioned };
}

export interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly host: string;
  readonly domain: string | null;
  readonly sameSite: string | null;
  readonly partitioned: boolean;
}

/** Simple host/domain-scoped cookie jar matching browser rules (including Max-Age=0 deletion). */
export class CookieJar {
  private readonly items: StoredCookie[] = [];

  apply(originHost: string, setCookies: readonly string[]): void {
    const bareOrigin = originHost.replace(/:\d+$/, "");
    for (const raw of setCookies) {
      const p = parseSetCookie(raw);
      const targetDomain = p.domain ? p.domain.replace(/^\./, "") : null;
      // Remove existing cookie with same name + scope
      for (let i = this.items.length - 1; i >= 0; i--) {
        const it = this.items[i]!;
        if (it.name === p.name && it.domain === targetDomain && (targetDomain !== null || it.host === bareOrigin)) {
          this.items.splice(i, 1);
        }
      }
      if (p.maxAge !== null && p.maxAge <= 0) continue;
      this.items.push({
        name: p.name,
        value: p.value,
        host: bareOrigin,
        domain: targetDomain,
        sameSite: p.sameSite,
        partitioned: p.partitioned,
      });
    }
  }

  /** Inject an extra cookie (e.g. a document script setting a bogus/duplicate cookie on content domain). */
  inject(name: string, value: string, host: string, domain: string | null = null): void {
    this.items.push({
      name,
      value,
      host: host.replace(/:\d+$/, ""),
      domain,
      sameSite: "None",
      partitioned: false,
    });
  }

  forHost(reqHost: string): Record<string, string[]> {
    const bare = reqHost.replace(/:\d+$/, "");
    const out: Record<string, string[]> = {};
    for (const it of this.items) {
      const matches = it.domain ? bare === it.domain || bare.endsWith(`.${it.domain}`) : bare === it.host;
      if (!matches) continue;
      if (!out[it.name]) out[it.name] = [];
      out[it.name]!.push(it.value);
    }
    return out;
  }

  namesFor(reqHost: string): string[] {
    return Object.keys(this.forHost(reqHost)).sort();
  }
}

export function extractHopUrl(body: string): string | null {
  const m = /content="0;url=([^"]+)"/i.exec(body);
  if (!m) return null;
  return m[1]!
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<");
}

export function parseUrlParts(raw: string, fallbackOrigin: string): { host: string; path: string; query: Record<string, string> } {
  const u = new URL(raw, fallbackOrigin);
  const query: Record<string, string> = {};
  for (const [k, v] of u.searchParams.entries()) {
    if (!(k in query)) query[k] = v;
  }
  return { host: u.host, path: u.pathname, query };
}

export function cookieMetaList(setCookies: readonly string[]) {
  return setCookies.map((raw) => {
    const p = parseSetCookie(raw);
    return {
      name: p.name,
      cleared: p.value === "" && p.maxAge === 0,
      maxAge: p.maxAge,
      domain: p.domain,
      httpOnly: p.httpOnly,
      secure: p.secure,
      sameSite: p.sameSite,
      partitioned: p.partitioned,
      maxAgeInt: p.maxAgeRaw !== null && /^\d+$/.test(p.maxAgeRaw),
    };
  });
}

export const BASE_NOW_MS = 1_760_000_000_000;
export const TEST_KEY = "edge-secret-key-0123456789abcdef0123456789abcdef";

export function makeReq(overrides: Partial<Req> & { host: string; path: string }): Req {
  return {
    method: "GET",
    query: {},
    headers: {},
    cookies: {},
    id: "req-1",
    now: BASE_NOW_MS,
    ...overrides,
  };
}

export function canonicalCaller(caller: Caller): Record<string, unknown> {
  if (caller.kind === "none") return { kind: "none" };
  if (caller.kind === "agent") {
    return {
      kind: "agent",
      p: caller.p,
      sub: caller.sub,
      g: caller.g,
      hasX: caller.x !== undefined && caller.x.length > 0,
      c: caller.c ?? null,
    };
  }
  return {
    kind: "person",
    p: caller.p,
    sub: caller.sub,
    hasSession: caller.i !== undefined,
  };
}
