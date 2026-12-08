// OAuth 2.1 + PKCE device-code sign-in against any Erga instance
// (gate/core.ts, server/identity/device.ts). One shared token store
// (~/.erga/state/auth.json, mode 0600) serves Yjs room sync, the local MCP proxy,
// and the agent pane bridge so the user approves once per agent & server.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DEVICE_DONE } from "../../gate/core.ts";

export interface StoredToken {
  origin: string;
  clientName: string;
  /** Human-readable grant label registered on the server (`<client> · <host>` or explicit `--name`). */
  grantName?: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds when accessToken expires. */
  expiresAt: number;
  /** OAuth token endpoint recorded at sign-in (Cloudflare Access's team endpoint, or Erga's /oauth/token). */
  tokenEndpoint?: string;
  /** Sign-in mode used when this token was minted ("device" on standard Erga, "access" behind Cloudflare Access, "pasted" from Settings). */
  authKind?: "device" | "access" | "pasted";
}

/** Deprecation notice printed by erga-bridge when falling back to RFC 8628 device flow (kept for one release). */
export const DEVICE_FLOW_DEPRECATION =
  "Note: device-code sign-in is deprecated and will be removed in the next release. Use browser OAuth or paste a token from Settings (`erga-bridge login --token <token>`).";

/** Short, filesystem/URL-safe host label (strips domain suffix, falls back to "local"). */
export function shortHostname(raw = hostname()): string {
  const clean = raw
    .trim()
    .split(".")[0]
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || "local";
}

/** Per-machine grant label registered with the server: `<client> · <host>` unless explicitly overridden or already qualified. */
export function grantLabelFor(clientName: string, opts: { host?: string; grantName?: string } = {}): string {
  const explicit = opts.grantName?.trim();
  if (explicit) return explicit.slice(0, 80);
  const base = clientName.trim() || "Erga Bridge";
  if (base.includes("·")) return base.slice(0, 80);
  return `${base} · ${shortHostname(opts.host)}`.slice(0, 80);
}

/** Encodes a grant label (`<client> · <host>`) into a gate client_id (`<client>~<host>`) that `clientLabel()` restores cleanly. */
export function clientIdFromLabel(label: string): string {
  const seg = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const parts = label.replace(/\s*\(.*$/, "").split("·");
  const head = seg(parts[0]);
  const host = parts.length > 1 ? seg(parts.slice(1).join("-")) : "";
  return (host ? `${head ? `${head.slice(0, 26)}~` : ""}${host.slice(0, 22)}` : head.slice(0, 40)) || "Agent";
}

interface AuthFile {
  tokens: Record<string, StoredToken>;
}

export const DEFAULT_ERGA_DIR = join(homedir(), ".erga");

export function ergaHome(): string {
  return process.env.ERGA_HOME || DEFAULT_ERGA_DIR;
}

/** ~/.erga/state: what the running bridge remembers (sign-ins, open documents and sessions), its socket and its lock. */
export function stateDir(home = ergaHome()): string {
  return join(home, "state");
}

function authPath(): string {
  return join(stateDir(), "auth.json");
}

function tokenKey(origin: string, clientName: string): string {
  return `${normalizeOrigin(origin)}\n${clientName}`;
}

export function normalizeOrigin(urlOrOrigin: string): string {
  const u = new URL(urlOrOrigin);
  return u.origin;
}

function readAuth(): AuthFile {
  const p = authPath();
  if (!existsSync(p)) return { tokens: {} };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as AuthFile;
    return parsed && parsed.tokens && typeof parsed.tokens == "object" && !Array.isArray(parsed.tokens) ? parsed : { tokens: {} };
  } catch {
    return { tokens: {} };
  }
}

/** Default Erga origin: ERGA_SERVER env, else the most recently signed-in server, else local dev. */
export function defaultOrigin(): string {
  if (process.env.ERGA_SERVER?.trim()) return normalizeOrigin(process.env.ERGA_SERVER.trim());
  const latest = Object.values(readAuth().tokens)
    .filter((t): t is StoredToken => Boolean(t && typeof t == "object" && typeof t.origin == "string"))
    .sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0))[0];
  return latest?.origin || "http://localhost:4400";
}

function writeAuth(data: AuthFile): void {
  const p = authPath();
  const dir = dirname(p);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  const tmp = `${p}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, p);
}

/** Reads a cached token entry without prompting the user. */
export function cachedToken(origin: string, clientName: string): StoredToken | null {
  return readAuth().tokens[tokenKey(origin, clientName)] ?? null;
}

/** Removes a cached token (e.g. after revoke or logout). */
export function clearToken(origin: string, clientName: string): void {
  const data = readAuth();
  delete data.tokens[tokenKey(origin, clientName)];
  writeAuth(data);
}

/** Saves an explicit token entry (also useful in tests). */
export function saveToken(entry: StoredToken): void {
  const data = readAuth();
  data.tokens[tokenKey(entry.origin, entry.clientName)] = entry;
  writeAuth(data);
}

const b64url = (buf: Uint8Array) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Opens `url` in the system browser (best effort; callers always print the URL too). */
export async function openBrowser(url: string): Promise<void> {
  const cmd =
    process.platform == "darwin" ? ["open", url] : process.platform == "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    /* user can open the printed URL manually */
  }
}

interface OAuthMeta {
  authorization_endpoint: string;
  device_authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
}

export type AuthServer =
  | ({ kind: "device" } & OAuthMeta)
  | {
      kind: "access";
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      resource: string;
    };

export interface PendingAccessLoopback {
  origin: string;
  clientName: string;
  grantName?: string;
  clientId: string;
  authUrl: string;
  redirectUri: string;
  expiresAt: number;
  wait(): Promise<StoredToken>;
  close(): void;
}

export interface PendingDeviceAuth {
  origin: string;
  clientName: string;
  grantName?: string;
  clientId: string;
  verifier: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: number;
  intervalMs: number;
  deviceEndpoint: string;
  tokenEndpoint: string;
}

/** True when running over SSH, under ERGA_REMOTE=1, or without a desktop display (headless Linux). */
export function isRemoteSession(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (env.ERGA_REMOTE == "1") return true;
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return true;
  if (platform == "darwin" || platform == "win32") return false;
  return !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** Whether sign-in should open the approval URL in the local browser (`open: false` always prints only). */
export function shouldOpenBrowser(
  opts: { open?: boolean; env?: Record<string, string | undefined>; platform?: NodeJS.Platform } = {}
): boolean {
  if (opts.open === false) return false;
  return !isRemoteSession(opts.env, opts.platform);
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface OAuthTokens {
  clientId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
}

/** Thrown when interactive sign-in is cancelled with Ctrl-C (SIGINT). */
export class LoginCancelledError extends Error {
  constructor() {
    super("Sign-in cancelled. Close the browser tab.");
    this.name = "LoginCancelledError";
  }
}

/** Extracts RFC 9728 `resource_metadata="..."` from a 401 WWW-Authenticate header, if present. */
function resourceMetadataUrl(res: Response, origin: string): string {
  const hdr = res.headers.get("www-authenticate") ?? "";
  const m = /resource_metadata="([^"]+)"/i.exec(hdr);
  return m?.[1] || `${origin}/.well-known/oauth-protected-resource`;
}

/**
 * Discovers how `origin` signs in outside apps:
 * - Standard Erga host (RFC 8628 device flow): `/.well-known/oauth-authorization-server` exposes `device_authorization_endpoint`.
 * - Behind Cloudflare Access (Managed OAuth PKCE): either `/.well-known/oauth-authorization-server` directly returns Access's
 *   AS metadata (no `device_authorization_endpoint`), or returns 401 pointing via RFC 9728 `resource_metadata` to the team AS.
 */
export async function discoverAuth(origin: string, fetchFn: Fetch = globalThis.fetch, strict = false): Promise<AuthServer> {
  const fallback: AuthServer = {
    kind: "device",
    authorization_endpoint: `${origin}/oauth/authorize`,
    device_authorization_endpoint: `${origin}/oauth/device_authorization`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
  };
  const resolveAccessFromAs = async (asOrigin: string, resource: string): Promise<Extract<AuthServer, { kind: "access" }> | null> => {
    const cleanAs = asOrigin.replace(/\/+$/, "");
    const ar = await fetchFn(`${cleanAs}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(8_000) });
    if (!ar.ok) return null;
    const aj = (await ar.json().catch(() => null)) as {
      issuer?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
    } | null;
    if (!aj?.authorization_endpoint || !aj.token_endpoint || !aj.registration_endpoint) return null;
    return {
      kind: "access",
      issuer: aj.issuer ?? cleanAs,
      authorization_endpoint: aj.authorization_endpoint,
      token_endpoint: aj.token_endpoint,
      registration_endpoint: aj.registration_endpoint,
      resource,
    };
  };
  try {
    const r = await fetchFn(`${origin}/.well-known/oauth-authorization-server`, {
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (r.status == 401 || (r.status >= 300 && r.status < 400)) {
      const prUrl = resourceMetadataUrl(r, origin);
      const pr = await fetchFn(prUrl, { signal: AbortSignal.timeout(8_000) });
      if (pr.ok) {
        const pj = (await pr.json().catch(() => null)) as { resource?: string; authorization_servers?: string[] } | null;
        const asOrigin = pj?.authorization_servers?.[0];
        if (asOrigin) {
          const found = await resolveAccessFromAs(asOrigin, origin);
          if (found) return found;
        }
      }
      if (strict) throw new Error(`${origin} has no sign-in for apps (it answered ${r.status}). Is it an Erga server?`);
      return fallback;
    }
    if (!r.ok) {
      if (strict) throw new Error(`${origin} has no sign-in for apps (it answered ${r.status}). Is it an Erga server?`);
      return fallback;
    }
    const j = (await r.json().catch(() => null)) as (Partial<OAuthMeta> & { issuer?: string }) | null;
    if (j?.device_authorization_endpoint) {
      return {
        kind: "device",
        authorization_endpoint: j.authorization_endpoint ?? fallback.authorization_endpoint,
        device_authorization_endpoint: j.device_authorization_endpoint,
        token_endpoint: j.token_endpoint ?? fallback.token_endpoint,
        registration_endpoint: j.registration_endpoint ?? fallback.registration_endpoint,
      };
    }
    if (j?.authorization_endpoint && j.token_endpoint && j.registration_endpoint) {
      return {
        kind: "access",
        issuer: j.issuer ?? new URL(j.authorization_endpoint).origin,
        authorization_endpoint: j.authorization_endpoint,
        token_endpoint: j.token_endpoint,
        registration_endpoint: j.registration_endpoint,
        resource: origin,
      };
    }
    if (strict) throw new Error(`${origin} has no sign-in for apps (it answered ${r.status}). Is it an Erga server?`);
    return fallback;
  } catch (e) {
    if (strict) throw e;
    return fallback;
  }
}

async function discover(origin: string, fetchFn: Fetch = globalThis.fetch, strict = false): Promise<OAuthMeta> {
  const found = await discoverAuth(origin, fetchFn, strict);
  if (found.kind == "device") return found;
  return {
    authorization_endpoint: found.authorization_endpoint,
    device_authorization_endpoint: `${origin}/oauth/device_authorization`,
    token_endpoint: found.token_endpoint,
    registration_endpoint: found.registration_endpoint,
  };
}

/** Trades a refresh token at `origin`'s (or Access's) token endpoint. Returns `{ status, tokens }` (tokens null when rejected). */
export async function oauthRefresh(
  origin: string,
  clientId: string,
  refreshToken: string,
  opts: { fetch?: Fetch; strictDiscovery?: boolean; tokenEndpoint?: string } = {}
): Promise<{ status: number; tokens: OAuthTokens | null }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const endpoint = opts.tokenEndpoint ?? (await discoverAuth(origin, fetchFn, opts.strictDiscovery)).token_endpoint;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  const r = await fetchFn(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return { status: r.status, tokens: null };
  const tok = (await r.json().catch(() => null)) as { access_token?: string; refresh_token?: string; expires_in?: number } | null;
  if (!tok?.access_token) return { status: r.status, tokens: null };
  return {
    status: r.status,
    tokens: {
      clientId,
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token ?? null,
      expiresIn: tok.expires_in ?? 3600,
    },
  };
}

async function refresh(entry: StoredToken, fetchFn?: Fetch): Promise<StoredToken | null> {
  if (!entry.refreshToken) return null;
  const res = await oauthRefresh(entry.origin, entry.clientId, entry.refreshToken, {
    fetch: fetchFn,
    tokenEndpoint: entry.tokenEndpoint,
  }).catch(() => null);
  if (!res?.tokens) return null;
  const updated: StoredToken = {
    ...entry,
    accessToken: res.tokens.accessToken,
    refreshToken: res.tokens.refreshToken ?? entry.refreshToken,
    expiresAt: Date.now() + Math.max(60, res.tokens.expiresIn - 30) * 1000,
  };
  saveToken(updated);
  return updated;
}

/** Starts an RFC 8628 device-code sign-in (deprecated; kept for one release). */
export async function startDeviceLogin(
  rawOrigin: string,
  clientName: string,
  opts: { fetch?: Fetch; strictDiscovery?: boolean; grantName?: string; host?: string } = {}
): Promise<PendingDeviceAuth> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const origin = normalizeOrigin(rawOrigin);
  const meta = await discover(origin, fetchFn, opts.strictDiscovery);
  const deviceEndpoint = meta.device_authorization_endpoint;
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const grantName = grantLabelFor(clientName, opts);
  const clientId = clientIdFromLabel(grantName);

  const res = await fetchFn(deviceEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, code_challenge: challenge, code_challenge_method: "S256" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Device authorization failed (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };
  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error("Server returned an incomplete device authorization response.");
  }
  return {
    origin,
    clientName,
    grantName,
    clientId,
    verifier,
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete: data.verification_uri_complete || `${data.verification_uri}?user_code=${encodeURIComponent(data.user_code)}`,
    expiresAt: Date.now() + (data.expires_in ?? 600) * 1000,
    intervalMs: Math.max(1000, (data.interval ?? 2) * 1000),
    deviceEndpoint,
    tokenEndpoint: meta.token_endpoint,
  };
}

/** Polls once for approval of `pending`; exchanges the PKCE code for tokens and saves to auth.json when approved (unless `save: false`). */
export async function pollDeviceOnce(
  pending: PendingDeviceAuth,
  opts: { fetch?: Fetch; save?: boolean } = {}
): Promise<{ status: "pending" } | { status: "approved"; token: StoredToken } | { status: "denied" | "expired" }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  if (Date.now() >= pending.expiresAt) return { status: "expired" };
  const res = await fetchFn(`${pending.deviceEndpoint}/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_code: pending.deviceCode, client_id: pending.clientId }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (body.error == "authorization_pending" || body.error == "slow_down") return { status: "pending" };
    if (body.error == "access_denied") return { status: "denied" };
    if (res.status >= 500 || res.status == 429) return { status: "pending" };
    return { status: "expired" };
  }
  const got = (await res.json()) as { code?: string; redirect_uri?: string };
  if (!got.code || !got.redirect_uri) return { status: "expired" };
  const tokBody = new URLSearchParams({
    grant_type: "authorization_code",
    code: got.code,
    redirect_uri: got.redirect_uri,
    client_id: pending.clientId,
    code_verifier: pending.verifier,
  });
  const tokRes = await fetchFn(pending.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokBody.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokRes.ok) throw new Error(`Token exchange failed (${tokRes.status}): ${await tokRes.text()}`);
  const tok = (await tokRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!tok.access_token) throw new Error("Token exchange returned no access_token.");
  const entry: StoredToken = {
    origin: pending.origin,
    clientName: pending.clientName,
    ...(pending.grantName ? { grantName: pending.grantName } : {}),
    clientId: pending.clientId,
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresAt: Date.now() + Math.max(60, (tok.expires_in ?? 3600) - 30) * 1000,
    tokenEndpoint: pending.tokenEndpoint,
    authKind: "device",
  };
  if (opts.save !== false) saveToken(entry);
  return { status: "approved", token: entry };
}

/** Polls until a pending device-code sign-in is approved, denied, expired, or aborted. */
export async function waitForDeviceLogin(
  pending: PendingDeviceAuth,
  opts: { signal?: AbortSignal; timeoutMs?: number; fetch?: Fetch; save?: boolean; pollMs?: number } = {}
): Promise<StoredToken> {
  const deadline = Math.min(pending.expiresAt, Date.now() + (opts.timeoutMs ?? 600_000));
  const interval = opts.pollMs ?? pending.intervalMs;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new LoginCancelledError();
    }
    const step = await pollDeviceOnce(pending, { fetch: opts.fetch, save: opts.save });
    if (step.status == "approved") return step.token;
    if (step.status == "denied") throw new Error("Denied on the page: not signed in.");
    if (step.status == "expired") throw new Error("Sign-in timed out.");
    await new Promise<void>((resolve) => {
      const wait = Math.max(1, Math.min(interval, deadline - Date.now()));
      const t = setTimeout(resolve, wait);
      opts.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true }
      );
    });
  }
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new LoginCancelledError();
  }
  throw new Error("Sign-in timed out.");
}

/** Runs a full device-code sign-in, calling `show(url, code)` once ready, and returns the exchanged token. */
export async function oauthDevice(
  rawOrigin: string,
  clientName: string,
  opts: {
    fetch?: Fetch;
    strictDiscovery?: boolean;
    timeoutMs?: number;
    pollMs?: number;
    save?: boolean;
    signal?: AbortSignal;
    handleSignals?: boolean;
    grantName?: string;
    host?: string;
    show: (url: string, code: string) => void | Promise<void>;
  }
): Promise<StoredToken> {
  const pending = await startDeviceLogin(rawOrigin, clientName, {
    fetch: opts.fetch,
    strictDiscovery: opts.strictDiscovery,
    grantName: opts.grantName,
    host: opts.host,
  });

  const ac = new AbortController();
  const onAbort = () => ac.abort(opts.signal?.reason ?? new LoginCancelledError());
  const onSigInt = () => ac.abort(new LoginCancelledError());
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.handleSignals) process.once("SIGINT", onSigInt);

  try {
    await opts.show(pending.verificationUriComplete, pending.userCode);
    return await waitForDeviceLogin(pending, {
      signal: ac.signal,
      timeoutMs: opts.timeoutMs,
      fetch: opts.fetch,
      save: opts.save,
      pollMs: opts.pollMs,
    });
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    process.off("SIGINT", onSigInt);
  }
}

/** Dynamically registers a public PKCE client at Cloudflare Access's registration endpoint (RFC 7591). */
export async function registerAccessClient(
  meta: Extract<AuthServer, { kind: "access" }>,
  clientName: string,
  redirectUri: string,
  fetchFn: Fetch = globalThis.fetch
): Promise<string> {
  const res = await fetchFn(meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Client registration failed (${res.status}): ${await res.text()}`);
  const data = (await res.json().catch(() => null)) as { client_id?: string } | null;
  if (!data?.client_id) throw new Error("Client registration returned no client_id.");
  return data.client_id;
}

/** Exchanges an Access OAuth authorization code + local PKCE verifier for short-lived access + refresh tokens. */
export async function exchangeAccessCode(
  origin: string,
  clientName: string,
  meta: Extract<AuthServer, { kind: "access" }>,
  params: { clientId: string; redirectUri: string; code: string; verifier: string; grantName?: string },
  opts: { fetch?: Fetch; save?: boolean } = {}
): Promise<StoredToken> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const tokBody = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.verifier,
  });
  const tokRes = await fetchFn(meta.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokBody.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokRes.ok) throw new Error(`Token exchange failed (${tokRes.status}): ${await tokRes.text()}`);
  const tok = (await tokRes.json().catch(() => null)) as { access_token?: string; refresh_token?: string; expires_in?: number } | null;
  if (!tok?.access_token) throw new Error("Token exchange returned no access_token.");
  const entry: StoredToken = {
    origin,
    clientName,
    ...(params.grantName ? { grantName: params.grantName } : {}),
    clientId: params.clientId,
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresAt: Date.now() + Math.max(60, (tok.expires_in ?? 900) - 30) * 1000,
    tokenEndpoint: meta.token_endpoint,
    authKind: "access",
  };
  if (opts.save !== false) saveToken(entry);
  return entry;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const loopbackPage = (title: string, message: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)} · Erga</title><style>body{font:15px/1.5 system-ui,-apple-system,sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;color:#1c1c1f}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#555}</style><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );

/**
 * Starts a local Cloudflare Access Managed OAuth PKCE sign-in using a short-lived 127.0.0.1 callback server
 * (`idleTimeout: 30`, 10 s fetch timeouts). Only used for hosts behind Cloudflare Access on local machines.
 */
export async function startAccessLoopback(
  rawOrigin: string,
  clientName: string,
  meta: Extract<AuthServer, { kind: "access" }>,
  opts: {
    fetch?: Fetch;
    timeoutMs?: number;
    save?: boolean;
    signal?: AbortSignal;
    handleSignals?: boolean;
    grantName?: string;
    host?: string;
  } = {}
): Promise<PendingAccessLoopback> {
  const origin = normalizeOrigin(rawOrigin);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const grantName = grantLabelFor(clientName, opts);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(24));

  let resolveWait!: (t: StoredToken) => void;
  let rejectWait!: (e: Error) => void;
  const waitPromise = new Promise<StoredToken>((res, rej) => {
    resolveWait = res;
    rejectWait = rej;
  });
  // Guard against unhandled rejection if close()/deny fires before wait() attaches a handler.
  waitPromise.catch(() => {});
  let done = false;
  let handling = false;
  let clientId = "";
  let redirectUri = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = (force = false) => {
    if (timer) clearTimeout(timer);
    timer = null;
    opts.signal?.removeEventListener("abort", onAbort);
    process.off("SIGINT", onSigInt);
    try {
      server.stop(force);
    } catch {
      /* already stopped */
    }
  };
  const finishOk = (token: StoredToken) => {
    if (done) return;
    done = true;
    cleanup(false);
    resolveWait(token);
  };
  const finishErr = (err: Error, force = false) => {
    if (done) return;
    done = true;
    cleanup(force);
    rejectWait(err);
  };
  const onAbort = () => finishErr(opts.signal?.reason instanceof Error ? opts.signal.reason : new LoginCancelledError(), true);
  const onSigInt = () => finishErr(new LoginCancelledError(), true);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname != "/callback") return new Response("Not found", { status: 404 });
      if (done) return loopbackPage("Already handled", "You can close this tab.");
      const gotState = u.searchParams.get("state") ?? "";
      if (gotState != state) return new Response("Invalid state", { status: 400 });
      const err = u.searchParams.get("error");
      if (err) {
        finishErr(new Error("Denied on the page: not signed in."));
        return loopbackPage("Denied", `${clientName} was not signed in. You can close this tab.`);
      }
      const code = u.searchParams.get("code")?.trim();
      if (!code) return new Response("Missing code", { status: 400 });
      if (handling) return loopbackPage("Already handled", "You can close this tab.");
      handling = true;
      try {
        const entry = await exchangeAccessCode(
          origin,
          clientName,
          meta,
          { clientId, redirectUri, code, verifier, grantName },
          { fetch: fetchFn, save: opts.save }
        );
        finishOk(entry);
        return loopbackPage("Connected", `${grantName} is signed in. You can close this tab.`);
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        finishErr(error);
        return loopbackPage("Sign-in failed", `${error.message}. Run erga-bridge login to try again.`);
      }
    },
  });

  try {
    redirectUri = `http://127.0.0.1:${server.port}/callback`;
    clientId = await registerAccessClient(meta, grantName, redirectUri, fetchFn);
  } catch (e) {
    cleanup();
    throw e;
  }

  const expiresAt = Date.now() + timeoutMs;
  timer = setTimeout(() => finishErr(new Error("Sign-in timed out."), true), timeoutMs);
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.handleSignals) process.once("SIGINT", onSigInt);

  const authUrl = `${meta.authorization_endpoint}?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: meta.resource,
  }).toString()}`;

  return {
    origin,
    clientName,
    grantName,
    clientId,
    authUrl,
    redirectUri,
    expiresAt,
    wait: () => waitPromise,
    close: () => finishErr(new LoginCancelledError(), true),
  };
}

function promptLine(prompt: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const onAbort = () => {
      rl.close();
      reject(signal?.reason instanceof Error ? signal.reason : new LoginCancelledError());
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    rl.question(prompt, (answer) => {
      signal?.removeEventListener("abort", onAbort);
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Remote Cloudflare Access PKCE sign-in: redirects browser to `${origin}/oauth/device/done` after Access's consent
 * screen, then exchanges the pasted one-time code with the local PKCE verifier (which never leaves this machine).
 */
export async function oauthAccessRemote(
  rawOrigin: string,
  clientName: string,
  meta: Extract<AuthServer, { kind: "access" }>,
  opts: {
    fetch?: Fetch;
    save?: boolean;
    signal?: AbortSignal;
    handleSignals?: boolean;
    grantName?: string;
    host?: string;
    show: (url: string) => void | Promise<void>;
    readCode?: (signal: AbortSignal) => Promise<string>;
  }
): Promise<StoredToken> {
  const origin = normalizeOrigin(rawOrigin);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const grantName = grantLabelFor(clientName, opts);
  const redirectUri = `${origin}${DEVICE_DONE}`;
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(24));
  const clientId = await registerAccessClient(meta, grantName, redirectUri, fetchFn);
  const authUrl = `${meta.authorization_endpoint}?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: meta.resource,
  }).toString()}`;

  await opts.show(authUrl);

  const ac = new AbortController();
  const onAbort = () => ac.abort(opts.signal?.reason ?? new LoginCancelledError());
  const onSigInt = () => ac.abort(new LoginCancelledError());
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.handleSignals) process.once("SIGINT", onSigInt);

  try {
    const code = (
      opts.readCode ? await opts.readCode(ac.signal) : await promptLine("Paste the code shown in your browser: ", ac.signal)
    ).trim();
    if (!code) throw new Error("No authorization code entered.");
    return await exchangeAccessCode(
      origin,
      clientName,
      meta,
      { clientId, redirectUri, code, verifier, grantName },
      { fetch: fetchFn, save: opts.save }
    );
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    process.off("SIGINT", onSigInt);
  }
}

/**
 * Signs in to `rawOrigin`:
 * - Explicit pasted token (`opts.token`): saves the token directly (for `agents: "bridge"` servers).
 * - Behind Cloudflare Access: Managed OAuth PKCE (local 127.0.0.1 callback on desktops; /oauth/device/done code paste on remote machines).
 * - Outside Access: RFC 8628 device-code sign-in (deprecated — kept for one release with a deprecation notice).
 */
export async function login(
  rawOrigin: string,
  clientName: string,
  opts: {
    open?: boolean;
    remote?: boolean;
    timeoutMs?: number;
    pollMs?: number;
    log?: (line: string) => void;
    fetch?: Fetch;
    openBrowser?: (url: string) => void | Promise<void>;
    readCode?: (signal: AbortSignal) => Promise<string>;
    handleSignals?: boolean;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    grantName?: string;
    host?: string;
    token?: string;
  } = {}
): Promise<StoredToken> {
  const origin = normalizeOrigin(rawOrigin);
  const log = opts.log ?? ((s) => console.error(s));
  const grantName = grantLabelFor(clientName, opts);
  if (opts.token?.trim()) {
    const entry: StoredToken = {
      origin,
      clientName,
      grantName,
      clientId: clientIdFromLabel(grantName),
      accessToken: opts.token.trim(),
      expiresAt: Date.now() + 30 * 86_400_000,
      authKind: "pasted",
    };
    saveToken(entry);
    return entry;
  }
  const remote = opts.remote === true || isRemoteSession(opts.env, opts.platform);
  const willOpen = !remote && shouldOpenBrowser({ open: opts.open, env: opts.env, platform: opts.platform });
  const browser = opts.openBrowser ?? openBrowser;
  const auth = await discoverAuth(origin, opts.fetch);

  if (auth.kind == "access") {
    if (remote) {
      return oauthAccessRemote(origin, clientName, auth, {
        fetch: opts.fetch,
        handleSignals: opts.handleSignals ?? true,
        readCode: opts.readCode,
        grantName,
        show: async (url) => {
          log(
            `Open this URL in your browser to sign in to ${origin}:\n  ${url}\nApprove access, then paste the one-time code shown on the page.`
          );
        },
      });
    }
    const pending = await startAccessLoopback(origin, clientName, auth, {
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
      handleSignals: opts.handleSignals ?? true,
      grantName,
    });
    log(`${willOpen ? "Opening browser to sign in" : "Open this URL to sign in"} to ${origin}:\n  ${pending.authUrl}`);
    if (willOpen) await browser(pending.authUrl);
    return await pending.wait();
  }

  log(DEVICE_FLOW_DEPRECATION);
  return oauthDevice(origin, clientName, {
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
    pollMs: opts.pollMs,
    handleSignals: opts.handleSignals ?? true,
    grantName,
    show: async (url, code) => {
      log(`${willOpen ? "Opening browser to sign in" : "Open this URL to sign in"} to ${origin}:\n  ${url}\nCode: ${code}`);
      if (willOpen) await browser(url);
    },
  });
}

/**
 * Returns a valid Bearer token for `(origin, clientName)`: checks `ERGA_TOKEN`,
 * then cached token, refreshes if near expiry, and optionally runs browser login.
 */
export async function getAccessToken(
  rawOrigin: string,
  clientName: string,
  opts: { interactive?: boolean; log?: (line: string) => void; fetch?: Fetch } = {}
): Promise<string | null> {
  if (process.env.ERGA_TOKEN) return process.env.ERGA_TOKEN;
  const origin = normalizeOrigin(rawOrigin);
  const cached = cachedToken(origin, clientName);
  if (cached) {
    if (cached.expiresAt > Date.now() + 30_000) return cached.accessToken;
    const refreshed = await refresh(cached, opts.fetch);
    if (refreshed) return refreshed.accessToken;
  }
  if (!opts.interactive) return null;
  const loggedIn = await login(origin, clientName, { log: opts.log, fetch: opts.fetch });
  return loggedIn.accessToken;
}

/** Authenticated fetch against Erga with automatic refresh retry (and fresh login on persistent 401 when interactive). */
export async function ergaFetch(
  rawOrigin: string,
  clientName: string,
  path: string,
  init: RequestInit = {},
  opts: { interactive?: boolean; log?: (line: string) => void; fetch?: Fetch } = {}
): Promise<Response> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const origin = normalizeOrigin(rawOrigin);
  const token = await getAccessToken(origin, clientName, opts);
  if (!token) throw new Error(`Not signed in to ${origin}. Run erga-bridge login or erga-bridge open.`);
  const go = (bearer: string) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${bearer}`);
    if (!headers.has("User-Agent")) headers.set("User-Agent", "erga-bridge");
    return fetchFn(`${origin}${path}`, { ...init, headers });
  };
  let res = await go(token);
  if (res.status == 401 && !process.env.ERGA_TOKEN) {
    const cached = cachedToken(origin, clientName);
    const refreshed = cached ? await refresh(cached, fetchFn) : null;
    if (refreshed) res = await go(refreshed.accessToken);
    if (res.status == 401) {
      clearToken(origin, clientName);
      if (opts.interactive) {
        const fresh = await login(origin, clientName, { log: opts.log, fetch: fetchFn });
        res = await go(fresh.accessToken);
      }
    }
  }
  return res;
}
