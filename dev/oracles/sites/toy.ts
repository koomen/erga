// Pure executable toy models for Published Sites, Pages-Origin Isolation, News Hub & Directory (`dev/oracles/sites/`).
// Zero production runtime imports (`import type` only). Encodes the intended security and behavioral laws
// checked lockstep against `server/documents/pages-origin.ts`, `server/sites/{llm-token,publishing,serve}`,
// `server/news/hub.ts`, and `server/directory/{api-keys,deploys,feedback}.ts`.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FeedbackContext } from "../../../shared/feedback-context.ts";
import type { AutoDeployMode, CredentialName, FeedbackStatus } from "../../../server/directory/index.ts";
import type { Said } from "../../../server/news/hub.ts";
import type { Refusal, SiteStatus } from "../../../server/sites/state.ts";

// ============================================================================
// 0. Shared Signed-Token Primitive (matches `server/signed.ts` wire contract)
// ============================================================================

const b64u = (buf: Buffer | Uint8Array | string) => Buffer.from(buf).toString("base64url");
const fromB64u = (s: string) => Buffer.from(s, "base64url");

function toyMac(secret: string, purpose: string, claims: string): string {
  return createHmac("sha256", `erga-signed:${secret}`).update(`${purpose}.${claims}`).digest("base64url");
}

function toySafeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function toySeal(secret: string, purpose: string, value: unknown, until: number): string {
  const claims = b64u(JSON.stringify({ v: value, e: until }));
  return `${claims}.${toyMac(secret, purpose, claims)}`;
}

function toyOpen(secret: string, purpose: string, token: string | null | undefined, now: number): unknown | null {
  const parts = (token ?? "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [claims, sig] = parts as [string, string];
  if (!toySafeEq(sig, toyMac(secret, purpose, claims))) return null;
  try {
    const parsed = JSON.parse(fromB64u(claims).toString("utf8")) as { v?: unknown; e?: unknown };
    if (typeof parsed.e !== "number" || !Number.isFinite(parsed.e)) return null;
    if (!(parsed.e > now / 1000)) return null;
    return parsed.v ?? null;
  } catch {
    return null;
  }
}

// ============================================================================
// 1. Pages-Origin Isolation Toy Model (`server/documents/pages-origin.ts`)
// ============================================================================

const TOY_ID = /^[a-z0-9]{8}$/;
const TOY_OWNER = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const TOY_PAGES_LABEL = /^([a-z0-9]{8})-([a-z0-9-]{1,39})$/;

export interface ToyPagesPlatform {
  readonly pagesDomain: string;
}

export function toyIsPagesSite(url: URL, p: ToyPagesPlatform): boolean {
  return url.hostname.endsWith(`.${p.pagesDomain}`);
}

export function toyPagesOrigin(owner: string, id: string, url: URL, p: ToyPagesPlatform): string {
  if (p.pagesDomain === "localhost") {
    return `${url.protocol}//${id}-${owner.toLowerCase()}.localhost${url.port ? `:${url.port}` : ""}`;
  }
  return `https://${id}-${owner.toLowerCase()}.${p.pagesDomain}`;
}

export function toyPagesHost(url: URL, p: ToyPagesPlatform): { owner: string; id: string } | null {
  if (!url.hostname.endsWith(`.${p.pagesDomain}`)) return null;
  const m = TOY_PAGES_LABEL.exec(url.hostname.slice(0, -p.pagesDomain.length - 1));
  return m && TOY_OWNER.test(m[2]!) && TOY_ID.test(m[1]!) ? { owner: m[2]!, id: m[1]! } : null;
}

// ============================================================================
// 3. Published Site LLM Token Toy Model (`server/sites/llm-token.ts`)
// ============================================================================

export const TOY_PAGE_TOKEN_MS = 3_600_000;

export function toyPageToken(secret: string, doc: string, now: number): string {
  return toySeal(secret, "page-llm", { doc }, Math.floor(now / 1000) + TOY_PAGE_TOKEN_MS / 1000);
}

export function toyTokenOk(secret: string, token: string | undefined, doc: string, now: number): boolean {
  const v = toyOpen(secret, "page-llm", token, now) as { doc?: unknown } | null;
  return v !== null && typeof v.doc === "string" && v.doc === doc;
}

// ============================================================================
// 4. Publishing State & Snapshot Toy Model (`server/sites/publishing.ts`)
// ============================================================================

export class ToyPublishing {
  state: SiteStatus["state"] = "free";
  doc: string | null = null;
  bars = false;
  live: { doc: string; version: number | null; gen: string } | null = null;
  error: string | null = null;
  by: string | null = null;
  linkedBy: string | null = null;
  alarmSet = false;
  private genSeq = 0;
  private gens = new Map<string, Record<string, string>>();

  status() {
    return {
      state: this.state,
      doc: this.doc,
      bars: this.state === "free" ? false : this.bars,
      liveDoc: this.live?.doc ?? null,
      liveVersion: this.live?.version ?? null,
      error: this.state === "failed" ? this.error : null,
      by: this.state === "free" ? null : this.by,
      linkedBy: this.state === "free" ? null : this.linkedBy,
      alarmSet: this.alarmSet,
      hasServed: this.live !== null,
    };
  }

  link(doc: string, bars: boolean, replace: boolean, by: string): Refusal | null {
    if (this.state !== "free" && this.doc === doc) {
      this.bars = bars;
      return null;
    }
    if (this.state !== "free" && !replace) return { claimed: this.doc! };
    this.state = "linked";
    this.doc = doc;
    this.bars = bars;
    this.linkedBy = by;
    this.by = null;
    this.error = null;
    this.alarmSet = false;
    return null;
  }

  publish(doc: string, by: string): Refusal | null {
    if (this.state === "free") return { unlinked: true };
    if (this.doc !== doc) return { claimed: this.doc! };
    this.by = by;
    if (this.state !== "publishing") {
      this.state = "publishing";
      this.alarmSet = true;
    }
    return null;
  }

  unlink(doc: string): void {
    if (this.state === "free" || this.doc !== doc) return;
    this.state = "free";
    this.doc = null;
    this.bars = false;
    this.live = null;
    this.error = null;
    this.by = null;
    this.linkedBy = null;
    this.alarmSet = false;
    this.gens.clear();
  }

  forget(doc: string): void {
    if (this.doc === doc) {
      this.unlink(doc);
      return;
    }
    if (this.live?.doc === doc) {
      this.live = null;
      this.gens.clear();
    }
  }

  alarm(docs: Record<string, { files: Record<string, string>; version: number | null; fail?: string }>): void {
    if (this.state !== "publishing" || !this.doc) return;
    this.alarmSet = false;
    const d = docs[this.doc];
    if (!d) {
      this.state = "failed";
      this.error = "The document has no files.";
      return;
    }
    if (d.fail) {
      this.state = "failed";
      this.error = d.fail;
      return;
    }
    const gen = `g${++this.genSeq}`;
    this.gens.set(gen, { ...d.files });
    this.live = { doc: this.doc, version: d.version, gen };
    this.state = "published";
    this.error = null;
  }
}

// ============================================================================
// 5. News Hub Toy Model (`server/news/hub.ts`)
// ============================================================================

export const TOY_KEEP_MS = 30 * 24 * 3600_000;

export interface ToyListener {
  id: string;
  login: string;
  admin: boolean;
  throws?: boolean;
}

export class ToyHub {
  private last = 0;
  // Separate maps so user "admins" can NEVER collide with admin scope.
  private userRows = new Map<string, Map<string, number>>();
  private adminRows = new Map<string, number>();

  publish(
    news: readonly { key: string; to: readonly string[] | "admins" }[],
    listeners: readonly ToyListener[],
    now: number
  ): { v: number; delivered: Record<string, Said[]> } {
    const v = (this.last = Math.max(this.last + 1, now));
    const userKeys = new Map<string, Set<string>>();
    const adminKeys = new Set<string>();

    for (const n of news) {
      if (n.to === "admins") {
        this.adminRows.set(n.key, v);
        adminKeys.add(n.key);
      } else {
        for (const raw of n.to) {
          const login = raw.toLowerCase();
          let m = this.userRows.get(login);
          if (!m) this.userRows.set(login, (m = new Map()));
          m.set(n.key, v);
          let set = userKeys.get(login);
          if (!set) userKeys.set(login, (set = new Set()));
          set.add(n.key);
        }
      }
    }

    // Prune older than KEEP_MS
    const cutoff = now - TOY_KEEP_MS;
    for (const [k, ver] of this.adminRows) if (ver < cutoff) this.adminRows.delete(k);
    for (const [, m] of this.userRows) {
      for (const [k, ver] of m) if (ver < cutoff) m.delete(k);
    }

    const delivered: Record<string, Said[]> = {};
    for (const l of listeners) {
      const login = l.login.toLowerCase();
      const mine = [...(userKeys.get(login) ?? []), ...(l.admin ? [...adminKeys] : [])];
      if (mine.length && !l.throws) {
        delivered[l.id] = [{ changed: [...new Set(mine)].map((key) => ({ key, v })) }];
      }
    }
    return { v, delivered };
  }

  since(l: { login: string; admin: boolean }, since: number, now: number): Said {
    if (!(since > now - TOY_KEEP_MS)) return { reset: true };
    const login = l.login.toLowerCase();
    const combined = new Map<string, number>();
    const mine = this.userRows.get(login);
    if (mine) for (const [k, v] of mine) if (v > since) combined.set(k, v);
    if (l.admin) {
      for (const [k, v] of this.adminRows) {
        if (v > since) combined.set(k, Math.max(combined.get(k) ?? -Infinity, v));
      }
    }
    const changed = [...combined.entries()]
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([key, v]) => ({ key, v }));
    return { changed };
  }
}

// ============================================================================
// 6. API Keys Toy Model (`server/directory/api-keys.ts`)
// ============================================================================

const TOY_CREDS: readonly CredentialName[] = ["anthropic", "openai", "google", "openrouter"];

export function toyCheckKey(name: string, value: string): { ok: true; key: string } | { ok: false; kind: "unknown" | "empty" | "shape" } {
  if (!TOY_CREDS.includes(name as CredentialName)) return { ok: false, kind: "unknown" };
  const key = value.trim();
  if (!key) return { ok: false, kind: "empty" };
  if (!/^[\x21-\x7e]{1,400}$/.test(key)) return { ok: false, kind: "shape" };
  return { ok: true, key };
}

export class ToyKeyBox {
  private key: Buffer;
  constructor(secret: string, purpose: "erga-credentials" | "erga-auth-apps") {
    this.key = createHash("sha256").update(`${purpose}:${secret}`).digest();
  }
  seal(label: string, value: string): { iv: string; data: string } {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(label));
    const ct = Buffer.concat([cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { iv: iv.toString("base64"), data: ct.toString("base64") };
  }
  open(label: string, r: { iv: string; data: string }): string | null {
    try {
      const iv = Buffer.from(r.iv, "base64");
      const raw = Buffer.from(r.data, "base64");
      if (iv.length !== 12 || raw.length < 16) return null;
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(Buffer.from(label));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }
}

export class ToyCredentials {
  private serverKeys = new Map<CredentialName, { value: string; secret: string; last4: string; by: string }>();
  private personKeys = new Map<string, Map<CredentialName, { value: string; secret: string; last4: string }>>();
  readonly changelog: { env: string; action: "set" | "replaced" | "cleared"; by: string }[] = [];

  constructor(private secret: string | null) {}

  setServer(by: { login: string; admin?: boolean }, name: string, raw: string, providerRejects = false): string {
    if (!by.admin) return "not-admin";
    const chk = toyCheckKey(name, raw);
    if (!chk.ok) return `err:${chk.kind}`;
    if (!this.secret) return "err:no-secret";
    if (providerRejects) return "err:provider";
    const n = name as CredentialName;
    const had = this.serverKeys.has(n);
    this.serverKeys.set(n, { value: chk.key, secret: this.secret, last4: chk.key.slice(-4), by: by.login.toLowerCase() });
    const envMap: Record<CredentialName, string> = {
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      google: "GEMINI_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
    };
    this.changelog.unshift({ env: envMap[n], action: had ? "replaced" : "set", by: by.login.toLowerCase() });
    return `ok:${chk.key.slice(-4)}`;
  }

  clearServer(by: { login: string; admin?: boolean }, name: string): string {
    if (!by.admin) return "not-admin";
    if (!TOY_CREDS.includes(name as CredentialName)) return "err:unknown";
    const n = name as CredentialName;
    const envMap: Record<CredentialName, string> = {
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      google: "GEMINI_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
    };
    if (this.serverKeys.delete(n)) {
      this.changelog.unshift({ env: envMap[n], action: "cleared", by: by.login.toLowerCase() });
    }
    return "ok";
  }

  readServer(name: CredentialName, secret = this.secret): { key: string | null; unreadable: boolean } {
    const r = this.serverKeys.get(name);
    if (!r) return { key: null, unreadable: false };
    if (!secret || r.secret !== secret) return { key: null, unreadable: true };
    return { key: r.value, unreadable: false };
  }

  setPerson(login: string, name: string, raw: string): string {
    const chk = toyCheckKey(name, raw);
    if (!chk.ok) return `err:${chk.kind}`;
    if (!this.secret) return "err:no-secret";
    const l = login.toLowerCase();
    let m = this.personKeys.get(l);
    if (!m) this.personKeys.set(l, (m = new Map()));
    m.set(name as CredentialName, { value: chk.key, secret: this.secret, last4: chk.key.slice(-4) });
    return `ok:${chk.key.slice(-4)}`;
  }

  clearPerson(login: string, name: string): string {
    if (!TOY_CREDS.includes(name as CredentialName)) return "err:unknown";
    this.personKeys.get(login.toLowerCase())?.delete(name as CredentialName);
    return "ok";
  }

  openedPerson(login: string, secret = this.secret): Partial<Record<CredentialName, string>> {
    if (!secret) return {};
    const m = this.personKeys.get(login.toLowerCase());
    if (!m) return {};
    const out: Partial<Record<CredentialName, string>> = {};
    for (const [n, r] of m) if (r.secret === secret) out[n] = r.value;
    return out;
  }
}

// ============================================================================
// 7. Deploys Toy Model (`server/directory/deploys.ts`)
// ============================================================================

export const TOY_DEPLOYER_MS = 5 * 60_000;
export const TOY_LEASE_MS = 30 * 60_000;
export const TOY_LOG_CHARS = 200_000;
const TOY_SHA = /^[0-9a-f]{40}$/;

export class ToyDeploys {
  spec: { repo: string; branch: string } | null = null;
  auto = 0;
  autoMode: string | null = null;
  ask: { raw: string; by: string; at: number } | null = null;
  looked: { at: number; head: string | null; error: string | null } | null = null;
  jobs: {
    id: number;
    kind: "deploy" | "rollback";
    command: string;
    source: string;
    sha: string | null;
    started: number;
    alive: number;
    state: string;
    log: string;
  }[] = [];

  hasDeployer(now: number): boolean {
    return this.looked !== null && this.looked.at > now - TOY_DEPLOYER_MS;
  }

  setAuto(admin: boolean, mode: AutoDeployMode): string {
    if (!admin) return "not-admin";
    if (mode === "off") {
      this.auto = 0;
    } else {
      this.auto = 1;
      this.autoMode = mode;
    }
    return "ok";
  }

  setAsk(
    by: { login: string; admin?: boolean; via?: string },
    ask: { kind: "deploy"; sha: string } | { kind: "rollback" },
    now: number
  ): string {
    if (!by.admin) return "not-admin";
    if (ask.kind === "deploy" && !TOY_SHA.test(ask.sha)) return "bad-sha";
    const who = `${by.login.toLowerCase()}${by.via ? `, via ${by.via}` : ""}`.replace(/\s+/g, " ").slice(0, 100);
    this.ask = { raw: ask.kind === "deploy" ? `deploy ${ask.sha}` : "rollback", by: who, at: now };
    return "ok";
  }

  log(admin: boolean, id: number): string | null | "not-admin" {
    if (!admin) return "not-admin";
    const j = this.jobs.find((x) => x.id === id);
    return j ? j.log.slice(-TOY_LOG_CHARS) : null;
  }

  state(now: number) {
    const there = this.hasDeployer(now);
    const deploy = this.ask?.raw.startsWith("deploy ") ? this.ask.raw.slice("deploy ".length) : null;
    const auto: AutoDeployMode = !this.auto ? "off" : this.autoMode === "releases" ? "releases" : "commits";
    return {
      tracks: this.spec,
      auto,
      ask:
        this.ask && (deploy || this.ask.raw === "rollback")
          ? { kind: deploy ? "deploy" : "rollback", sha: deploy, by: this.ask.by, at: this.ask.at }
          : null,
      look: there && this.looked ? { at: this.looked.at, head: this.looked.head, error: this.looked.error } : null,
      looked: this.looked ? { at: this.looked.at, error: this.looked.error } : null,
      jobs: [...this.jobs]
        .sort((a, b) => b.id - a.id)
        .slice(0, 30)
        .map((j) => {
          const phase =
            j.state === "running" ? (j.alive > now - TOY_LEASE_MS ? "running" : "stopped") : j.state === "done" ? "ok" : "failed";
          return {
            id: j.id,
            kind: j.kind,
            phase,
            error: phase === "failed" ? j.state.replace(/^failed: ?/, "") : null,
          };
        }),
    };
  }
}

// ============================================================================
// 8. Feedback Toy Model (`server/directory/feedback.ts`)
// ============================================================================

const TOY_CTX_MAX = { page: 300, file: 300, html: 4000, keys: 1500, view: 60, problems: 8, problem: 500 } as const;

export function toyContextOf(sent: unknown): FeedbackContext | null {
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return null;
  const o = sent as Record<string, unknown>;
  const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
  if (
    typeof o.page !== "string" ||
    typeof o.file !== "string" ||
    !isInt(o.line) ||
    !isInt(o.column) ||
    typeof o.html !== "string" ||
    !isInt(o.htmlFrom) ||
    typeof o.keys !== "string" ||
    typeof o.view !== "string" ||
    !Array.isArray(o.problems) ||
    o.problems.some((p) => typeof p !== "string")
  ) {
    return null;
  }
  return {
    page: o.page.slice(0, TOY_CTX_MAX.page),
    file: o.file.slice(0, TOY_CTX_MAX.file),
    line: o.line,
    column: o.column,
    html: o.html.slice(0, TOY_CTX_MAX.html + 10),
    htmlFrom: o.htmlFrom,
    keys: o.keys.slice(-TOY_CTX_MAX.keys),
    view: o.view.slice(0, TOY_CTX_MAX.view),
    problems: (o.problems as string[]).slice(0, TOY_CTX_MAX.problems).map((p) => p.slice(0, TOY_CTX_MAX.problem)),
  };
}

export class ToyFeedback {
  rows: {
    id: string;
    text: string;
    login: string;
    via: string | null;
    page: string | null;
    at: number;
    status: FeedbackStatus;
    context: FeedbackContext | null;
  }[] = [];

  add(
    id: string,
    by: { login: string; via?: string },
    f: { text: string; page?: string | null; at: number; context?: FeedbackContext | null }
  ) {
    this.rows.push({
      id,
      text: f.text,
      login: by.login.toLowerCase(),
      via: by.via ?? null,
      page: f.page ?? null,
      at: f.at,
      status: "unresolved",
      context: f.context ?? null,
    });
  }

  setStatus(admin: boolean, id: string, status: FeedbackStatus): "not-admin" | "not-found" | FeedbackStatus {
    if (!admin) return "not-admin";
    const r = this.rows.find((x) => x.id === id);
    if (!r) return "not-found";
    r.status = status;
    return r.status;
  }

  list(
    admin: boolean,
    status: FeedbackStatus,
    limit: number
  ): "not-admin" | { id: string; text: string; login: string; status: FeedbackStatus; at: number }[] {
    if (!admin) return "not-admin";
    const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.min(1000, Math.trunc(limit))) : 100;
    return this.rows
      .filter((r) => r.status === status)
      .sort((a, b) => b.at - a.at)
      .slice(0, safeLimit)
      .map(({ id, text, login, status: s, at }) => ({ id, text, login, status: s, at }));
  }
}
