// Live checks for agent grant lifecycle and external agent services (checks.ts):
//   - revoking a grant closes a live bridge WebSocket (/api/agent/bridge);
//   - removing a user (POST /api/admin/remove) stops browser sessions, agent API, refresh tokens, and live sockets at once;
//   - a grant (pasted token and OAuth refresh token) cannot outlive the server's sign_in_days setting;
//   - a deploy-trusted OAuth client (OAUTH_TRUSTED_REDIRECTS) connects silently with strictly documents scope.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext, Page } from "playwright-core";
import { parseRedirectList } from "../../shared/oauth-redirects.ts";
import type { AwsEntry } from "../cli/config.ts";
import { awsCli } from "../hosts/aws/cli.ts";
import { onMachine } from "../hosts/aws/machine.ts";
import { PRIVATE_AGENT_PORT } from "../hosts/aws/template.ts";

export type LiveOk = { ok: boolean | null; note: string };
const pass = (note = ""): LiveOk => ({ ok: true, note });
const fail = (note: string): LiveOk => ({ ok: false, note });

const DAY_MS = 86_400_000;
const CLOCK_SKEW_MS = 120_000;

/** Decodes the `e` (or `u`) epoch-seconds claim from a gate-sealed `<kind>.<b64url>.<mac>` token, or null. */
export function extractTokenExpSec(token: string | null | undefined, claim: "e" | "u" = "e"): number | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length != 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const v = parsed[claim];
    return typeof v == "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/** Pure check that a grant expiry (ms) and its gate-signed token expiry (s) are strictly capped at `capDays`. */
export function verifyGrantCapExpiry(o: {
  beforeMs: number;
  afterMs: number;
  capDays: number;
  grantExpiresMs: number | null;
  tokenExpSec: number | null;
  label: string;
}): string | null {
  const maxMs = o.afterMs + o.capDays * DAY_MS + CLOCK_SKEW_MS;
  const minMs = o.beforeMs + Math.max(0, o.capDays - 1) * DAY_MS - CLOCK_SKEW_MS;
  if (o.grantExpiresMs != null) {
    if (o.grantExpiresMs > maxMs)
      return `${o.label} grant expires in ${((o.grantExpiresMs - o.afterMs) / DAY_MS).toFixed(1)} d, exceeding ${o.capDays} d sign_in_days cap`;
    if (o.grantExpiresMs < minMs)
      return `${o.label} grant expires too soon (${((o.grantExpiresMs - o.beforeMs) / DAY_MS).toFixed(1)} d for ${o.capDays} d cap)`;
  }
  if (o.tokenExpSec != null) {
    const tokMs = o.tokenExpSec * 1000;
    if (tokMs > maxMs)
      return `${o.label} signed token expires in ${((tokMs - o.afterMs) / DAY_MS).toFixed(1)} d, exceeding ${o.capDays} d sign_in_days cap`;
    if (tokMs < minMs)
      return `${o.label} signed token expires too soon (${((tokMs - o.beforeMs) / DAY_MS).toFixed(1)} d for ${o.capDays} d cap)`;
  }
  if (o.grantExpiresMs == null && o.tokenExpSec == null) return `${o.label} returned neither grant expiry nor signed token expiry`;
  return null;
}

/** Parses configured deploy-trusted OAuth redirect URIs from an instance's entry vars (empty when unset). */
export function trustedRedirectsOf(vars: Record<string, string> | null | undefined): string[] {
  const raw = vars?.OAUTH_TRUSTED_REDIRECTS;
  if (!raw?.trim()) return [];
  return parseRedirectList(raw, "OAUTH_TRUSTED_REDIRECTS");
}

/** Pure check: extracts the callback URL from a silent 3xx redirect off `authEndpoint` matching `redirectUri`. */
export function trustedRedirectLocation(o: {
  status: number;
  url: string;
  authEndpoint: string;
  location: string | undefined;
  redirectUri: string;
}): URL | null {
  if (o.status < 300 || o.status >= 400 || !o.url.startsWith(o.authEndpoint) || !o.location?.startsWith(o.redirectUri)) return null;
  try {
    return new URL(o.location);
  } catch {
    return null;
  }
}

export interface LiveBridgeSocket {
  /** Resolves when the server closes the socket (or `{ closed: false }` after `ms`). */
  waitClosed(ms?: number): Promise<{ closed: true; code: number; reason: string } | { closed: false }>;
  close(): void;
}

/**
 * Opens a real WebSocket to `/api/agent/bridge` with `Authorization: Bearer <token>`, sends a `hello` + `ping`,
 * and waits for `pong` so the bridge socket is proven live and authenticated in the PersonAgent DO.
 */
export async function openBridgeSocket(origin: string, token: string, id: string, timeoutMs = 15_000): Promise<LiveBridgeSocket> {
  const wsUrl = `${origin.replace(/^http/, "ws")}/api/agent/bridge`;
  const ws = new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(wsUrl, {
    headers: { Authorization: `Bearer ${token}`, "User-Agent": "erga-live-check/0.0.0" },
  });

  let closedInfo: { closed: true; code: number; reason: string } | null = null;
  let resolveClosed: ((v: { closed: true; code: number; reason: string }) => void) | null = null;
  const closedPromise = new Promise<{ closed: true; code: number; reason: string }>((r) => {
    resolveClosed = r;
  });

  ws.addEventListener("close", (ev) => {
    const e = ev as CloseEvent;
    closedInfo = { closed: true, code: e.code ?? 0, reason: e.reason ?? "" };
    resolveClosed?.(closedInfo);
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => done(new Error(`bridge socket ${wsUrl} did not answer pong within ${timeoutMs} ms`)), timeoutMs);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "hello", id, agent: "claude", label: "Erga live check", version: "0.0.0" }));
      ws.send("ping");
    });
    ws.addEventListener("message", (ev) => {
      if (String((ev as MessageEvent).data) == "pong") done();
    });
    ws.addEventListener("error", () => done(new Error(`bridge socket ${wsUrl} errored before opening`)));
    ws.addEventListener("close", (ev) => {
      const e = ev as CloseEvent;
      done(new Error(`bridge socket ${wsUrl} closed before pong (${e.code} ${e.reason || ""})`.trim()));
    });
  });

  return {
    async waitClosed(ms = 10_000) {
      if (closedInfo) return closedInfo;
      return Promise.race([closedPromise, new Promise<{ closed: false }>((r) => setTimeout(() => r({ closed: false }), ms))]);
    },
    close() {
      try {
        ws.close(1000, "live-check-done");
      } catch {
        /* already closed */
      }
    },
  };
}

/** POST /api/tools/whoami with a Bearer token: HTTP status, grant id, and adminPower. */
export async function bearerWhoami(
  origin: string,
  token: string
): Promise<{ status: number; id: string | null; adminPower: boolean | null }> {
  const r = await fetch(`${origin}/api/tools/whoami`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const body = (await r.json().catch(() => ({}))) as { result?: { adminPower?: boolean; token?: { id?: string } } };
  return {
    status: r.status,
    id: body.result?.token?.id ?? null,
    adminPower: typeof body.result?.adminPower == "boolean" ? body.result.adminPower : null,
  };
}

/** Runs a loopback OAuth 2.1 PKCE approval in `page` and returns the minted tokens + metadata, or null if public OAuth is off. */
export async function approveLoopbackOAuth(o: {
  origin: string;
  page: Page;
  clientName: string;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
}): Promise<{
  accessToken: string;
  refreshToken: string | null;
  tokenId: string;
  clientId: string;
  tokenEndpoint: string;
  issuer: string;
} | null> {
  const metaRes = await fetch(`${o.origin}/.well-known/oauth-authorization-server`, { redirect: "manual" });
  if (!metaRes.ok) return null;
  const meta = (await metaRes.json()) as Record<string, string>;
  const heard: URLSearchParams[] = [];
  const srv = createServer((req, res) => {
    if (req.url?.startsWith("/callback")) heard.push(new URL(req.url, "http://127.0.0.1").searchParams);
    res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Signed in</h1>");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const redirect = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/callback`;
    const reg = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: o.clientName, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    });
    const clientId = ((await reg.json()) as { client_id?: string }).client_id;
    if (!clientId) throw new Error(`OAuth DCR failed (${reg.status})`);
    const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "live",
      resource: `${o.origin}/mcp`,
    });
    await o.page.goto(`${meta.authorization_endpoint}?${q}`);
    await o.page.click("button[value=approve]");
    const back = await o.until(() => heard[0]);
    if (!back?.get("code")) throw new Error("OAuth approval returned no code");
    const tokRes = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.get("code")!,
        client_id: clientId,
        redirect_uri: redirect,
        code_verifier: verifier,
      }),
    });
    const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string };
    if (!tok.access_token) throw new Error(`OAuth token exchange failed (${tokRes.status})`);
    const who = await bearerWhoami(o.origin, tok.access_token);
    if (!who.id) throw new Error(`whoami with OAuth token returned ${who.status}`);
    return {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token ?? null,
      tokenId: who.id,
      clientId,
      tokenEndpoint: meta.token_endpoint,
      issuer: meta.issuer,
    };
  } finally {
    srv.close();
  }
}

/**
 * Fallback live check when public OAuth is off (e.g. AWS bridge mode): mints a pasted token, opens a live
 * `/api/agent/bridge` WebSocket, revokes the grant, and confirms both 401 and immediate WebSocket closure.
 */
export async function checkBridgeRevokeFallback(o: {
  origin: string;
  page: Page;
  stamp: string;
  tokens: string[];
  tool: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
}): Promise<LiveOk> {
  const minted = await o.page.request.post(`${o.origin}/tokens/new`, {
    headers: { Origin: o.origin },
    data: { label: "Live check bridge revoke", scope: "documents" },
  });
  if (minted.status() == 403 || minted.status() == 404)
    return { ok: null, note: `public OAuth and pasted tokens are both off (${minted.status()})` };
  const token = minted.headers()["x-erga-token"] ?? "";
  const body = (await minted.json().catch(() => ({}))) as { info?: { id?: string } };
  const id = body.info?.id;
  if (!minted.ok() || !token || !id) return fail(`POST /tokens/new gave ${minted.status()} without a token`);
  o.tokens.push(id);
  let sock: LiveBridgeSocket | null = null;
  try {
    sock = await openBridgeSocket(o.origin, token, `live-revoke-${o.stamp}`);
    await o.tool("revoke", { token: id });
    const [closed, stopped] = await Promise.all([
      sock.waitClosed(10_000),
      o.until(async () => ((await bearerWhoami(o.origin, token)).status == 401 ? true : null), 10_000),
    ]);
    if (stopped) {
      const idx = o.tokens.indexOf(id);
      if (idx >= 0) o.tokens.splice(idx, 1);
    }
    if (!closed.closed) return fail("revoking grant did not close live bridge socket within 10 s");
    if (!stopped) return fail(`revoked token still accepted (${(await bearerWhoami(o.origin, token)).status})`);
    return pass(`pasted token revoked: API 401, live bridge socket closed (code ${closed.code})`);
  } finally {
    sock?.close();
    if (o.tokens.includes(id)) {
      await o.tool("revoke", { token: id }).catch(() => null);
      const idx = o.tokens.indexOf(id);
      if (idx >= 0) o.tokens.splice(idx, 1);
    }
  }
}

/**
 * Unified Remove step for `bob` inside `removal`: creates a live grant + bridge WebSocket as `bob`,
 * calls `POST /api/admin/remove` by email as `ada`, and verifies session, open document, agent API,
 * refresh token, and live bridge socket all stop at once. Always restores `bob` in `finally`.
 */
export async function checkRemoveLive(o: {
  origin: string;
  stamp: string;
  adaPage: Page;
  bobContext: BrowserContext;
  bobDocPage: Page;
  docUrl: string;
  docMarker: string;
  bobEmail: string;
  tokens: string[];
  tool: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
  loadsUntil: (page: Page, url: string, done: () => Promise<boolean>, ms?: number) => Promise<number | null>;
  docFrame: (page: Page, text: string, ms?: number) => Promise<unknown>;
  asksSignIn: (page: Page) => Promise<boolean>;
}): Promise<{ ok: boolean; note: string }> {
  let bobToken: string | null = null;
  let bobTokenId: string | null = null;
  let bobRefresh: { refreshToken: string; clientId: string; tokenEndpoint: string } | null = null;
  let sock: LiveBridgeSocket | null = null;
  const authPage = await o.bobContext.newPage();
  try {
    // Prefer a real OAuth grant so refresh-token invalidation is checked too; fall back to a pasted token in bridge mode.
    const oauth = await approveLoopbackOAuth({
      origin: o.origin,
      page: authPage,
      clientName: "Erga live remove",
      until: o.until,
    }).catch(() => null);
    if (oauth) {
      bobToken = oauth.accessToken;
      bobTokenId = oauth.tokenId;
      if (oauth.refreshToken)
        bobRefresh = { refreshToken: oauth.refreshToken, clientId: oauth.clientId, tokenEndpoint: oauth.tokenEndpoint };
    } else {
      const minted = await authPage.request.post(`${o.origin}/tokens/new`, {
        headers: { Origin: o.origin },
        data: { label: "Erga live remove", scope: "documents" },
      });
      if (minted.ok()) {
        const t = minted.headers()["x-erga-token"] ?? "";
        const body = (await minted.json().catch(() => ({}))) as { info?: { id?: string } };
        if (t && body.info?.id) {
          bobToken = t;
          bobTokenId = body.info.id;
        }
      }
    }
    if (bobTokenId) o.tokens.push(bobTokenId);
    if (bobToken) sock = await openBridgeSocket(o.origin, bobToken, `live-remove-${o.stamp}`);

    const rem = await o.adaPage.request.post(`${o.origin}/api/admin/remove`, {
      headers: { Origin: o.origin, "Content-Type": "application/json" },
      data: { email: o.bobEmail },
    });
    if (rem.status() != 200) return { ok: false, note: `POST /api/admin/remove answered ${rem.status()}` };

    const problems: string[] = [];
    const sockClosed = sock ? await sock.waitClosed(10_000) : null;
    if (sockClosed && !sockClosed.closed) problems.push("live bridge socket stayed open after removal");

    const stopped = await o.loadsUntil(
      o.bobDocPage,
      o.docUrl,
      async () =>
        !(await o.docFrame(o.bobDocPage, o.docMarker, 2000)) &&
        ((await o.asksSignIn(o.bobDocPage)) ||
          /The sign-in was refused|Your access to this server was removed/.test(await o.bobDocPage.innerText("body").catch(() => "")))
    );
    const said = (await o.bobDocPage.innerText("body").catch(() => "")).replace(/\s+/g, " ").slice(0, 60);
    if (stopped == null) problems.push(`20 s after removal, bob still sees the document: ${said}`);

    const browserApi = await o.bobDocPage.request.post(`${o.origin}/api/tools/whoami`, {
      headers: { Origin: o.origin },
      data: {},
    });
    if (browserApi.ok()) problems.push(`removed bob's browser API answered ${browserApi.status()}`);

    let agentApiStatus: number | null = null;
    if (bobToken) {
      const a = await o.until(async () => {
        const r = await bearerWhoami(o.origin, bobToken!);
        return r.status == 401 ? r.status : null;
      }, 10_000);
      agentApiStatus = a ?? (await bearerWhoami(o.origin, bobToken)).status;
      if (agentApiStatus != 401) problems.push(`removed bob's agent token answered ${agentApiStatus}`);
      else if (bobTokenId) {
        const idx = o.tokens.indexOf(bobTokenId);
        if (idx >= 0) o.tokens.splice(idx, 1);
      }
    }

    let refreshStatus: number | null = null;
    if (bobRefresh) {
      const refRes = await fetch(bobRefresh.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: bobRefresh.refreshToken,
          client_id: bobRefresh.clientId,
        }),
      });
      refreshStatus = refRes.status;
      if (refreshStatus != 400) problems.push(`removed bob's refresh_token answered ${refreshStatus}, expected 400`);
    }

    if (problems.length) return { ok: false, note: problems.join("; ") };
    const bits = [
      `doc stopped (${stopped} s, "${said}")`,
      `browser API ${browserApi.status()}`,
      ...(agentApiStatus != null ? [`agent API ${agentApiStatus}`] : []),
      ...(refreshStatus != null ? [`refresh ${refreshStatus}`] : []),
      ...(sockClosed?.closed ? [`bridge socket closed (${sockClosed.code})`] : []),
    ];
    return { ok: true, note: `removed by email (${bits.join(", ")})` };
  } finally {
    sock?.close();
    await authPage.close().catch(() => null);
    // Always restore bob's write role so subsequent live runs find bob clean.
    await o.tool("set_user", { action: "role", login: "bob", role: "write" }).catch(() => null);
    if (bobTokenId && o.tokens.includes(bobTokenId)) {
      await o.tool("revoke", { token: bobTokenId }).catch(() => null);
      const idx = o.tokens.indexOf(bobTokenId);
      if (idx >= 0) o.tokens.splice(idx, 1);
    }
  }
}

/** Live check: a new grant (pasted token and OAuth refresh token) cannot outlive the server's `sign_in_days` setting. */
export async function checkGrantCap(o: {
  origin: string;
  adaPage: Page;
  isAws: boolean;
  tokens: string[];
  tool: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
}): Promise<LiveOk> {
  const listed = await o.tool<{ settings: { key: string; value: unknown; default: unknown; locked?: boolean }[] }>("settings", {});
  const entry = listed.settings.find((s) => s.key == "sign_in_days");
  if (!entry || typeof entry.value != "number") return fail("settings tool did not return sign_in_days");
  const origValue = entry.value;
  const origDefault = entry.default;
  const canLower = !entry.locked && !o.isAws;
  const capDays = canLower ? (origValue == 2 ? 3 : 2) : Math.min(30, origValue);
  let changedSetting = false;
  const createdIds: string[] = [];
  const tempPage = await o.adaPage.context().newPage();
  try {
    if (canLower) {
      await o.tool("set_setting", { key: "sign_in_days", value: capDays });
      changedSetting = true;
    }
    const problems: string[] = [];
    const notes: string[] = [`sign_in_days=${capDays}${canLower ? ` (lowered from ${origValue})` : " (fixed)"}`];

    // 1. Pasted token requesting 29 days must be capped at capDays (both DB grant expiry and gate-signed token `e`).
    const beforePasted = Date.now();
    const askExpires = new Date(beforePasted + 29 * DAY_MS).toISOString();
    const minted = await o.adaPage.request.post(`${o.origin}/tokens/new`, {
      headers: { Origin: o.origin },
      data: { label: "Live check cap", scope: "documents", expires: askExpires },
    });
    const afterPasted = Date.now();
    if (minted.ok()) {
      const tok = minted.headers()["x-erga-token"] ?? "";
      const body = (await minted.json().catch(() => ({}))) as { info?: { id?: string; expires?: number } };
      if (body.info?.id) {
        createdIds.push(body.info.id);
        o.tokens.push(body.info.id);
      }
      const err = verifyGrantCapExpiry({
        beforeMs: beforePasted,
        afterMs: afterPasted,
        capDays,
        grantExpiresMs: body.info?.expires ?? null,
        tokenExpSec: extractTokenExpSec(tok, "e"),
        label: "pasted token",
      });
      if (err) problems.push(err);
      else notes.push(`pasted capped at ${(((body.info?.expires ?? afterPasted) - afterPasted) / DAY_MS).toFixed(2)} d`);
    } else if (minted.status() != 403 && minted.status() != 404) {
      problems.push(`POST /tokens/new answered ${minted.status()}`);
    }

    // 2. OAuth grant (when public OAuth is on): refresh token `u` / `e` must also be capped at capDays.
    const beforeOAuth = Date.now();
    const oauth = await approveLoopbackOAuth({
      origin: o.origin,
      page: tempPage,
      clientName: "Erga live cap",
      until: o.until,
    });
    const afterOAuth = Date.now();
    if (oauth) {
      createdIds.push(oauth.tokenId);
      o.tokens.push(oauth.tokenId);
      const refExp = extractTokenExpSec(oauth.refreshToken, "u") ?? extractTokenExpSec(oauth.refreshToken, "e");
      const err = verifyGrantCapExpiry({
        beforeMs: beforeOAuth,
        afterMs: afterOAuth,
        capDays,
        grantExpiresMs: null,
        tokenExpSec: refExp,
        label: "OAuth refresh token",
      });
      if (err) problems.push(err);
      else if (refExp != null) notes.push(`OAuth refresh capped at ${((refExp * 1000 - afterOAuth) / DAY_MS).toFixed(2)} d`);
    }

    if (!createdIds.length) return { ok: null, note: "neither pasted tokens nor public OAuth are active on this instance" };
    return problems.length ? fail(problems.join("; ")) : pass(notes.join("; "));
  } finally {
    await tempPage.close().catch(() => null);
    for (const id of createdIds) {
      await o.tool("revoke", { token: id }).catch(() => null);
      const idx = o.tokens.indexOf(id);
      if (idx >= 0) o.tokens.splice(idx, 1);
    }
    if (changedSetting) {
      await o
        .tool("set_setting", origValue == origDefault ? { key: "sign_in_days", reset: true } : { key: "sign_in_days", value: origValue })
        .catch(() => null);
    }
  }
}

/** Exchanges a CloudFront-sealed PKCE code on an AWS instance's EC2 private listener via SSM and calls MCP whoami. */
async function exchangePrivateCodeOnAws(
  entry: AwsEntry,
  o: { privateHost: string; code: string; redirectUri: string; clientId: string; verifier: string }
): Promise<{ tokenStatus: number; mcpStatus: number; adminPower: boolean | null; error?: string }> {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const script = `python3 - <<'PY'
import json, socket, urllib.parse, urllib.request, urllib.error

HOST = ${JSON.stringify(o.privateHost)}
LOCAL = "http://127.0.0.1:${PRIVATE_AGENT_PORT}"
try:
    socket.getaddrinfo(HOST, 443)
    BASE = "https://" + HOST
    H = {}
except Exception:
    BASE = LOCAL
    H = {"Host": HOST}

def post(path, ctype, data, extra=None):
    hdrs = dict(H)
    hdrs["Content-Type"] = ctype
    if extra:
        hdrs.update(extra)
    r = urllib.request.Request(BASE + path, data=data, headers=hdrs, method="POST")
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, resp.read(8192).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(8192).decode("utf-8", "replace")

form = urllib.parse.urlencode({
    "grant_type": "authorization_code",
    "code": ${JSON.stringify(o.code)},
    "redirect_uri": ${JSON.stringify(o.redirectUri)},
    "client_id": ${JSON.stringify(o.clientId)},
    "code_verifier": ${JSON.stringify(o.verifier)},
}).encode("utf-8")
ts, tb = post("/oauth/token", "application/x-www-form-urlencoded", form)
out = {"tokenStatus": ts, "mcpStatus": 0, "adminPower": None}
if ts == 200:
    tok = json.loads(tb).get("access_token", "")
    rpc = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "whoami", "arguments": {}}}).encode("utf-8")
    ms, mb = post("/mcp", "application/json", rpc, {"Authorization": "Bearer " + tok})
    out["mcpStatus"] = ms
    if ms == 200:
        try:
            txt = json.loads(mb)["result"]["content"][0]["text"]
            out["adminPower"] = json.loads(txt).get("adminPower")
        except Exception as e:
            out["error"] = str(e)
    else:
        out["error"] = mb[:200]
else:
    out["error"] = tb[:200]
print(json.dumps(out))
PY`;
  const raw = (await onMachine(aws, entry.aws.machine, script, 60)).trim();
  return JSON.parse(raw.split("\n").at(-1) ?? "{}") as {
    tokenStatus: number;
    mcpStatus: number;
    adminPower: boolean | null;
    error?: string;
  };
}

/**
 * Verifies the internet-facing `EXTERNAL_AGENTS=off` lockdown on the public shell when a private listener is also
 * configured: `/mcp`, `/tokens/new`, `/api/agent/bridge`, OAuth metadata/token return 404, and `/oauth/authorize`
 * refuses loopback and built-in hosted-connector redirects with 400.
 */
export async function checkPublicOffLockdown(
  origin: string,
  req: {
    get: (url: string, o?: { headers?: Record<string, string>; maxRedirects?: number }) => Promise<{ status: () => number }>;
    post: (
      url: string,
      o?: { headers?: Record<string, string>; data?: unknown; maxRedirects?: number }
    ) => Promise<{ status: () => number }>;
  }
): Promise<string[]> {
  const problems: string[] = [];
  const postBlocked: [string, unknown][] = [
    ["/mcp", {}],
    ["/tokens/new", { label: "off-check", scope: "documents" }],
    ["/oauth/token", {}],
  ];
  for (const [path, data] of postBlocked) {
    const r = await req.post(`${origin}${path}`, { headers: { Origin: origin }, data, maxRedirects: 0 });
    if (r.status() != 404) problems.push(`public POST ${path} with agents=off answered ${r.status()}, expected 404`);
  }
  for (const path of ["/api/agent/bridge", "/.well-known/oauth-authorization-server"]) {
    const r = await req.get(`${origin}${path}`, { maxRedirects: 0 });
    if (r.status() != 404) problems.push(`public GET ${path} with agents=off answered ${r.status()}, expected 404`);
  }
  const challenge = "a".repeat(43);
  for (const [label, uri] of [
    ["loopback", "http://127.0.0.1:49999/callback"],
    ["hosted", "https://claude.ai/api/mcp/auth_callback"],
  ] as const) {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: "Erga-live-off.a1b2c3",
      redirect_uri: uri,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const r = await req.get(`${origin}/oauth/authorize?${q}`, { headers: { "Sec-Fetch-Dest": "document" }, maxRedirects: 0 });
    if (r.status() != 400) problems.push(`public /oauth/authorize ${label} with agents=off answered ${r.status()}, expected 400`);
  }
  return problems;
}

/**
 * Live check: a deploy-trusted OAuth redirect URI (`OAUTH_TRUSTED_REDIRECTS`) silently authorizes a signed-in admin
 * on top-level GET `/oauth/authorize` without showing consent, clamping scope strictly to `documents` even when
 * `?scope=admin` is requested. Works on public-OAuth instances (Cloudflare) and AWS `bridge` / `off` + `privateAgent`
 * instances (exchanging the CloudFront-sealed PKCE code on the EC2 private listener). Skips cleanly when unset.
 */
export async function checkTrustedSilentConnect(o: {
  origin: string;
  adaPage: Page;
  aws: AwsEntry | null;
  vars: Record<string, string> | null | undefined;
  tokens: string[];
  tool: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
}): Promise<LiveOk> {
  const trusted = trustedRedirectsOf(o.vars);
  if (!trusted.length) return { ok: null, note: "no OAUTH_TRUSTED_REDIRECTS configured on this instance" };
  const metaRes = await fetch(`${o.origin}/.well-known/oauth-authorization-server`, { redirect: "manual" });
  const privateHost = o.aws?.aws.privateAgent?.host ?? null;
  if (!metaRes.ok && !privateHost) return { ok: null, note: `public OAuth metadata unavailable (${metaRes.status})` };

  const agentsOff = o.vars?.EXTERNAL_AGENTS == "off";
  if (agentsOff && privateHost) {
    const lockProblems = await checkPublicOffLockdown(o.origin, o.adaPage.request);
    if (lockProblems.length) return fail(lockProblems.join("; "));
  }

  const redirectUri = trusted[0]!;
  let authEndpoint = `${o.origin}/oauth/authorize`;
  let tokenEndpoint: string | null = null;
  let expectedIss = privateHost ? `https://${privateHost}` : o.origin;
  let clientId = "Erga-live-trusted.a1b2c3";
  if (metaRes.ok) {
    const meta = (await metaRes.json()) as Record<string, string>;
    authEndpoint = meta.authorization_endpoint;
    tokenEndpoint = meta.token_endpoint;
    expectedIss = privateHost ? `https://${privateHost}` : meta.issuer;
    const reg = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Erga live trusted", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    const registered = ((await reg.json().catch(() => ({}))) as { client_id?: string }).client_id;
    if (!reg.ok || !registered) return fail(`DCR for trusted redirect ${redirectUri} failed (${reg.status})`);
    clientId = registered;
  }

  const beforeWho = await o.tool<{ tokens?: { id: string; scope: string }[] }>("whoami", {});
  const beforeIds = new Set((beforeWho.tokens ?? []).map((t) => t.id));

  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const page = await o.adaPage.context().newPage();
  let captured: URL | null = null;
  let tokenId: string | null = null;
  try {
    page.on("response", (res) => {
      const hit = trustedRedirectLocation({
        status: res.status(),
        url: res.url(),
        authEndpoint,
        location: res.headers()["location"],
        redirectUri,
      });
      if (hit) captured = hit;
    });
    await page.route(
      (url) => url.href.startsWith(redirectUri),
      (route) => {
        captured = new URL(route.request().url());
        return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Trusted callback</h1>" });
      }
    );
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "admin",
      state: "live-trusted",
      resource: `${expectedIss}/mcp`,
    });
    // Chromium may fail DNS lookup on the redirected test callback host before `page.route` intercepts it;
    // the silent 302 `Location` header is already captured above from the `authEndpoint` response.
    await page.goto(`${authEndpoint}?${q}`).catch(() => null);
    const back = await o.until(() => captured, 10_000);
    if (!back) {
      const body = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ").slice(0, 140);
      return fail(`trusted redirect did not authorize silently (ended at ${page.url()}: ${body})`);
    }
    const code = back.searchParams.get("code") ?? "";
    if (!code) return fail(`trusted callback received no code (${back.searchParams.get("error") ?? "empty"})`);
    if (back.searchParams.get("state") != "live-trusted") return fail(`state mismatch (${back.searchParams.get("state")})`);
    if (back.searchParams.get("iss") != expectedIss) return fail(`iss mismatch (${back.searchParams.get("iss")} != ${expectedIss})`);

    let exchangeNote = "";
    if (tokenEndpoint && !privateHost) {
      const tokRes = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: string };
      if (!tok.access_token) return fail(`trusted code exchange failed (${tokRes.status})`);
      const who = await bearerWhoami(o.origin, tok.access_token);
      if (who.status != 200 || !who.id) return fail(`whoami with trusted token answered ${who.status}`);
      tokenId = who.id;
      o.tokens.push(tokenId);
      if (who.adminPower !== false) return fail(`trusted silent grant received adminPower=${String(who.adminPower)}, expected false`);
      await o.tool("revoke", { token: tokenId });
      const stopped = await o.until(async () => ((await bearerWhoami(o.origin, tok.access_token!)).status == 401 ? true : null), 10_000);
      if (stopped) {
        const idx = o.tokens.indexOf(tokenId);
        if (idx >= 0) o.tokens.splice(idx, 1);
        tokenId = null;
      }
      exchangeNote = `adminPower=false despite ?scope=admin, revoked (${stopped ? "401" : "pending"})`;
    } else {
      const afterWho = await o.tool<{ tokens?: { id: string; scope: string }[] }>("whoami", {});
      const made = (afterWho.tokens ?? []).find((t) => !beforeIds.has(t.id));
      if (!made) return fail("trusted silent authorize returned a code, but whoami shows no new grant");
      tokenId = made.id;
      o.tokens.push(tokenId);
      if (made.scope != "documents") return fail(`trusted silent grant scope was "${made.scope}", expected "documents"`);
      if (o.aws && privateHost) {
        const ex = await exchangePrivateCodeOnAws(o.aws, { privateHost, code, redirectUri, clientId, verifier });
        if (ex.tokenStatus != 200 || ex.mcpStatus != 200 || ex.adminPower !== false)
          return fail(
            `private listener exchange failed (token ${ex.tokenStatus}, mcp ${ex.mcpStatus}, adminPower ${String(ex.adminPower)}${ex.error ? `: ${ex.error}` : ""})`
          );
        exchangeNote = `private listener token 200 + MCP whoami 200 (adminPower=false)`;
      } else {
        exchangeNote = `grant scope=documents`;
      }
      await o.tool("revoke", { token: tokenId });
      const idx = o.tokens.indexOf(tokenId);
      if (idx >= 0) o.tokens.splice(idx, 1);
      tokenId = null;
    }
    const offNote = agentsOff && privateHost ? "public off lockdown ok (404/400), " : "";
    return pass(`${offNote}silent 302 to ${redirectUri} (no consent click, iss=${expectedIss}), ${exchangeNote}`);
  } finally {
    await page.close().catch(() => null);
    if (tokenId && o.tokens.includes(tokenId)) {
      await o.tool("revoke", { token: tokenId }).catch(() => null);
      const idx = o.tokens.indexOf(tokenId);
      if (idx >= 0) o.tokens.splice(idx, 1);
    }
  }
}
