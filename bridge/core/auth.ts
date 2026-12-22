// OAuth 2.1 + PKCE sign-in against any Erga instance (Erga's own OAuth AS or Cloudflare Access Managed OAuth).
// One shared token store (~/.erga/state/auth.json, mode 0600) serves Yjs room sync, the local MCP proxy, and the
// agent pane bridge so the user approves once per agent & server.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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
  /** OAuth token endpoint recorded at sign-in (Erga's /oauth/token, or Cloudflare Access's team endpoint). */
  tokenEndpoint?: string;
}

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
  const base = clientName.trim() || CLIENT_NAME;
  if (base.includes("·")) return base.slice(0, 80);
  return `${base} · ${shortHostname(opts.host)}`.slice(0, 80);
}

interface AuthFile {
  tokens: Record<string, StoredToken>;
}

/** The bridge's name where a person approves its sign-in. */
export const CLIENT_NAME = "Erga Bridge";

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
  const [cmd, ...args] =
    process.platform == "darwin" ? ["open", url] : process.platform == "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    /* user can open the printed URL manually */
  }
}

export interface AuthServer {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  resource: string;
}

export interface PendingOAuthLoopback {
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
 * Discovers the OAuth 2.1 authorization server for `origin` (RFC 8414 + RFC 9728):
 * - Standard Erga (`bridge` or `oauth` mode): `/.well-known/oauth-authorization-server` returns Erga's AS metadata.
 * - Behind Cloudflare Access: either `/.well-known/oauth-authorization-server` returns Access's AS metadata directly,
 *   or 401/3xx points via RFC 9728 `resource_metadata` to the team AS.
 */
export async function discoverAuth(origin: string, fetchFn: Fetch = globalThis.fetch): Promise<AuthServer> {
  const resolveFromAs = async (asOrigin: string, resource: string): Promise<AuthServer | null> => {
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
      issuer: aj.issuer ?? cleanAs,
      authorization_endpoint: aj.authorization_endpoint,
      token_endpoint: aj.token_endpoint,
      registration_endpoint: aj.registration_endpoint,
      resource,
    };
  };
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
        const found = await resolveFromAs(asOrigin, origin);
        if (found) return found;
      }
    }
    throw new Error(`${origin} has no sign-in for apps (it answered ${r.status}). Is it an Erga server with external agents enabled?`);
  }
  if (!r.ok) {
    throw new Error(`${origin} has no sign-in for apps (it answered ${r.status}). Is it an Erga server with external agents enabled?`);
  }
  const j = (await r.json().catch(() => null)) as {
    issuer?: string;
    authorization_endpoint?: string;
    token_endpoint?: string;
    registration_endpoint?: string;
  } | null;
  if (j?.authorization_endpoint && j.token_endpoint && j.registration_endpoint) {
    return {
      issuer: j.issuer ?? new URL(j.authorization_endpoint).origin,
      authorization_endpoint: j.authorization_endpoint,
      token_endpoint: j.token_endpoint,
      registration_endpoint: j.registration_endpoint,
      resource: origin,
    };
  }
  throw new Error(`${origin} returned incomplete OAuth metadata (status ${r.status}).`);
}

/** Trades a refresh token at `origin`'s (or Access's) token endpoint. Returns `{ status, tokens }` (tokens null when rejected). */
export async function oauthRefresh(
  origin: string,
  clientId: string,
  refreshToken: string,
  opts: { fetch?: Fetch; tokenEndpoint?: string } = {}
): Promise<{ status: number; tokens: OAuthTokens | null }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const endpoint = opts.tokenEndpoint ?? (await discoverAuth(origin, fetchFn)).token_endpoint;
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

/** Dynamically registers a public PKCE client at the authorization server's registration endpoint (RFC 7591). */
export async function registerOAuthClient(
  meta: AuthServer,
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

/** Exchanges an OAuth authorization code + local PKCE verifier for short-lived access + refresh tokens. */
export async function exchangeOAuthCode(
  origin: string,
  clientName: string,
  meta: AuthServer,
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
    expiresAt: Date.now() + Math.max(60, (tok.expires_in ?? 3600) - 30) * 1000,
    tokenEndpoint: meta.token_endpoint,
  };
  if (opts.save !== false) saveToken(entry);
  return entry;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const sendHtml = (res: ServerResponse, title: string, message: string) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)} · Erga</title><style>body{font:15px/1.5 system-ui,-apple-system,sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;color:#1c1c1f}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#555}</style><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`
  );
};

const sendText = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
  res.end(body);
};

/**
 * Starts a local OAuth 2.1 + PKCE sign-in using a short-lived 127.0.0.1 callback server
 * (30 s socket timeouts, 10 s fetch timeouts). Works identically against Erga's OAuth AS and Cloudflare Access.
 */
export async function startOAuthLoopback(
  rawOrigin: string,
  clientName: string,
  meta: AuthServer,
  opts: {
    fetch?: Fetch;
    timeoutMs?: number;
    save?: boolean;
    signal?: AbortSignal;
    handleSignals?: boolean;
    grantName?: string;
    host?: string;
  } = {}
): Promise<PendingOAuthLoopback> {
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
  let server: Server | null = null;

  const cleanup = (force = false) => {
    if (timer) clearTimeout(timer);
    timer = null;
    opts.signal?.removeEventListener("abort", onAbort);
    process.off("SIGINT", onSigInt);
    try {
      server?.close();
      if (force) server?.closeAllConnections?.();
      server?.unref();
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

  server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname != "/callback") return sendText(res, 404, "Not found");
      if (done) return sendHtml(res, "Already handled", "You can close this tab.");
      const gotState = u.searchParams.get("state") ?? "";
      if (gotState != state) return sendText(res, 400, "Invalid state");
      const err = u.searchParams.get("error");
      if (err) {
        sendHtml(res, "Denied", `${grantName} was not signed in. You can close this tab.`);
        finishErr(new Error("Denied on the page: not signed in."));
        return;
      }
      const code = u.searchParams.get("code")?.trim();
      if (!code) return sendText(res, 400, "Missing code");
      if (handling) return sendHtml(res, "Already handled", "You can close this tab.");
      handling = true;
      try {
        const entry = await exchangeOAuthCode(
          origin,
          clientName,
          meta,
          { clientId, redirectUri, code, verifier, grantName },
          { fetch: fetchFn, save: opts.save }
        );
        sendHtml(res, "Connected", `${grantName} is signed in. You can close this tab.`);
        finishOk(entry);
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        sendHtml(res, "Sign-in failed", `${error.message}. Run erga-bridge login to try again.`);
        finishErr(error);
      }
    })();
  });
  server.keepAliveTimeout = 30_000;
  server.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(0, "127.0.0.1", () => {
      server!.off("error", reject);
      resolve();
    });
  });

  try {
    redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
    clientId = await registerOAuthClient(meta, grantName, redirectUri, fetchFn);
  } catch (e) {
    cleanup(true);
    throw e;
  }

  const expiresAt = Date.now() + timeoutMs;
  timer = setTimeout(() => finishErr(new Error("Sign-in timed out."), true), timeoutMs);
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.handleSignals) process.once("SIGINT", onSigInt);

  const authParams: Record<string, string> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: meta.resource,
  };
  if (new URL(meta.authorization_endpoint).origin == origin) {
    authParams.expires = String(Math.floor(expiresAt / 1000));
  }
  const authUrl = `${meta.authorization_endpoint}?${new URLSearchParams(authParams).toString()}`;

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
 * Remote/SSH OAuth 2.1 + PKCE sign-in: redirects browser to `${origin}/oauth/device/done` after approval,
 * then exchanges the pasted one-time authorization code with the local PKCE verifier (which never leaves this machine).
 */
export async function oauthRemote(
  rawOrigin: string,
  clientName: string,
  meta: AuthServer,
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
  const clientId = await registerOAuthClient(meta, grantName, redirectUri, fetchFn);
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
    return await exchangeOAuthCode(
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
 * Signs in to `rawOrigin` using OAuth 2.1 + PKCE (one flow for both Erga's OAuth AS and Cloudflare Access):
 * local 127.0.0.1 callback on desktops; `/oauth/device/done` one-time code paste on remote/SSH machines.
 */
export async function login(
  rawOrigin: string,
  clientName: string,
  opts: {
    open?: boolean;
    remote?: boolean;
    timeoutMs?: number;
    log?: (line: string) => void;
    fetch?: Fetch;
    openBrowser?: (url: string) => void | Promise<void>;
    readCode?: (signal: AbortSignal) => Promise<string>;
    handleSignals?: boolean;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    grantName?: string;
    host?: string;
  } = {}
): Promise<StoredToken> {
  const origin = normalizeOrigin(rawOrigin);
  const log = opts.log ?? ((s) => console.error(s));
  const grantName = grantLabelFor(clientName, opts);
  const remote = opts.remote === true || isRemoteSession(opts.env, opts.platform);
  const willOpen = !remote && shouldOpenBrowser({ open: opts.open, env: opts.env, platform: opts.platform });
  const browser = opts.openBrowser ?? openBrowser;
  const auth = await discoverAuth(origin, opts.fetch);

  if (remote) {
    return oauthRemote(origin, clientName, auth, {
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
  const pending = await startOAuthLoopback(origin, clientName, auth, {
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
    handleSignals: opts.handleSignals ?? true,
    grantName,
  });
  log(`${willOpen ? "Opening browser to sign in" : "Open this URL to sign in"} to ${origin}:\n  ${pending.authUrl}`);
  if (willOpen) await browser(pending.authUrl);
  return await pending.wait();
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
