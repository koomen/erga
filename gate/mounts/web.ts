// The gate on web Requests (a Worker's): the mount of the gate inside Erga's own Worker (server/identity/mount.ts), on
// Cloudflare in every mode, and on AWS where anyone may come in. `handle` is the Worker's first step:
//
//   1. the request as the core reads it (`reqOf`);
//   2. the core's answer; the two things it can't do itself: /oauth/token's body into the header, and the sign-in's
//      code exchange (`exchange`), after which the core signs;
//   3. on to Erga (`upstream`), without the gate's cookies and tokens, with the caller in a header written here;
//   4. what Erga's answer asks of the gate (core.ts, `after`), and the cookies the core adds.
//
// It decides nothing: each decision is the core's, or (the two that need the network) access.ts's and oidc.ts's.
//
// Trap: the caller's header is written on every request that goes on, whatever came in under its name. Erga trusts it
// only because nothing reaches Erga but through here. Where the gate is in front instead (CloudFront), it proves that
// with a key that the deploy gives the gate and Erga (core.ts, FRONT: the origin's fixed header): Erga answers no
// request without it (`fromFront`).

import { agentAfter, asked } from "../agents.ts";
import {
  after,
  type Answer,
  ASK,
  type Caller,
  CALLER,
  type Config,
  endState,
  EXCHANGE,
  FORM,
  FRONT,
  formOf,
  front,
  gate,
  GATE_COOKIES,
  GATE_HEADERS,
  type Identity,
  PRIVATE,
  type Port,
  READ,
  REFRESH,
  type Req,
  seal,
  SIGN_IN_DAYS,
  SIGN_IN_DAYS_MAX,
  signedIn,
  typed,
} from "../core.ts";
import { elsewhere, NO_STORE } from "../http.ts";

/**
 * A request that came through the gate in front (core.ts, `front`: it carries Erga's GATE_KEY), as the app hears it:
 * without the key, which ends here (the app copies a request's headers on, to a document's host). Null: any other
 * request, which gets nothing.
 */
export function fromFront(request: Request, key: string): Request | null {
  if (!front(request.headers.get(FRONT), key)) return null;
  const headers = new Headers(request.headers);
  headers.delete(FRONT);
  return new Request(request, { headers });
}

/**
 * A request that arrived through the EC2 private agent listener (core.ts, `PRIVATE`: `x-erga-private` matched against
 * PRIVATE_AGENT_KEY). Strips every gate header before handing the request to the private `handle()` mount.
 */
export function fromPrivate(request: Request, key: string): Request | null {
  if (!front(request.headers.get(PRIVATE), key)) return null;
  const headers = new Headers(request.headers);
  for (const h of GATE_HEADERS) headers.delete(h);
  return new Request(request, { headers });
}

/** What the sign-in's code exchange gave: who signed in, or a page that says why not. */
export type Exchanged = { identity: Identity; next?: string; cookies?: string[] } | Response;

export interface Mount {
  /** The gate's settings for this request. */
  config(request: Request): Config | Promise<Config>;
  port: Port;
  /** The callback's network call: the code, traded at the issuer for who signed in. */
  exchange(x: Extract<Answer, { do: "exchange" }>, request: Request): Promise<Exchanged>;
  /** Behind Cloudflare Access: the person (or OAuth agent) of the request's proof, as access.ts checked it. */
  access?(request: Request): Promise<(Identity & { e: number; oauthClient?: string }) | null>;
  /** Erga. */
  upstream(request: Request): Promise<Response>;
}

/** A Cookie header's cookies: every value of each name. */
export function parseCookies(header: string | null): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null);
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (name) (out[name] ??= []).push(part.slice(at + 1).trim());
  }
  return out;
}

/** Decodes a URL query string with first-value-wins for identical raw keys, flagging keys repeated under two raw encodings. */
function parseQuery(search: string): { query: Record<string, string>; dupQuery: boolean } {
  const query: Record<string, string> = Object.create(null);
  const rawKey: Record<string, string> = Object.create(null);
  let dupQuery = false;
  for (const part of search.split("&")) {
    if (!part) continue;
    const at = part.indexOf("=");
    const rk = at < 0 ? part : part.slice(0, at);
    let dk = "";
    try {
      dk = decodeURIComponent(rk.replace(/\+/g, " "));
    } catch {
      continue;
    }
    if (!dk) continue;
    if (dk in query) {
      if (rawKey[dk] != rk) dupQuery = true;
    } else {
      rawKey[dk] = rk;
      let v = "";
      if (at >= 0) {
        try {
          v = decodeURIComponent(part.slice(at + 1).replace(/\+/g, " "));
        } catch {}
      }
      query[dk] = v;
    }
  }
  return { query, dupQuery };
}

/** A request as the core reads it. */
export async function reqOf(request: Request, m: Pick<Mount, "access">): Promise<Req> {
  const url = new URL(request.url);
  const { query, dupQuery } = parseQuery(url.search.slice(1));
  return {
    method: request.method,
    host: url.host.toLowerCase(),
    path: url.pathname,
    query,
    dupQuery,
    headers: Object.fromEntries(READ.map((name) => [name, request.headers.get(name) ?? undefined])),
    cookies: parseCookies(request.headers.get("cookie")),
    id: `${request.headers.get("cf-ray") ?? ""}.${crypto.randomUUID()}`,
    now: Date.now(),
    ...(m.access ? { access: await m.access(request) } : {}),
  };
}

const answerOf = (a: Extract<Answer, { do: "respond" }>, more: string[] = []) => {
  const headers = new Headers(a.headers);
  for (const c of [...a.cookies, ...more]) headers.append("set-cookie", c);
  return new Response(a.status == 204 || a.status == 302 ? null : a.body, { status: a.status, headers });
};

/** The caller as the header carries it, and back (Erga's side reads it). */
export const writeCaller = (caller: Caller, port: Port) => port.enc(JSON.stringify(caller));
export function readCaller(request: Request, port: Port): Caller {
  try {
    const c = JSON.parse(port.dec(request.headers.get(CALLER) ?? "") ?? "");
    return c && typeof c.kind == "string" ? c : { kind: "none" };
  } catch {
    return { kind: "none" };
  }
}

/** The gate's answer to a request, or Erga's behind it. */
export async function handle(request: Request, m: Mount): Promise<Response> {
  const c = await m.config(request);
  const q = await reqOf(request, m);
  let a = await gate(q, c, m.port);
  if (a.do == "body") {
    const ok = typed(request.headers.get("content-type"));
    q.headers[FORM] = formOf(ok, ok ? await request.text() : "");
    a = await gate(q, c, m.port);
  }
  if (a.do == "refresh") {
    const check = new Request(new URL(REFRESH, request.url), {
      method: "POST",
      headers: { [CALLER]: writeCaller({ kind: "agent", ...a.agent }, m.port) },
    });
    const verified = await m.upstream(check);
    if (verified.status == 200 && verified.headers.get(ASK)?.split(" ")[0] == "refresh") {
      q.headers[EXCHANGE] = await seal(m.port, c.key, "v", a.agent, Math.floor(q.now / 1000) + 60);
      a = await gate(q, c, m.port);
    } else {
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    }
  }
  if (a.do == "exchange") {
    const x = await m.exchange(a, request);
    // No person for the code: the mount's own page. The sign-in is over, so its state ends with it. (The page as the
    // mount made it, with one more header: a copy of it loses the content type that its text gave it, in Bun.)
    if (x instanceof Response) {
      x.headers.append("set-cookie", endState(c));
      return x;
    }
    return answerOf((await signedIn(q, c, m.port, x.identity, x.next)) as Extract<Answer, { do: "respond" }>, x.cookies);
  }
  if (a.do == "respond") return answerOf(a);
  if (a.do != "forward") return new Response("Bad request", { status: 400 });
  // On to Erga: none of the gate's cookies or tokens, and the caller as the gate found it.
  const headers = new Headers(request.headers);
  const drop = new Set(GATE_COOKIES(c));
  const kept = (headers.get("cookie") ?? "").split(";").filter((part) => part.trim() && !drop.has(part.split("=")[0].trim()));
  if (kept.length) headers.set("cookie", kept.map((s) => s.trim()).join("; "));
  else headers.delete("cookie");
  if (/^Bearer(?:\s|$)/i.test(headers.get("authorization") ?? "")) headers.delete("authorization");
  for (const h of [...GATE_HEADERS, "cf-access-jwt-assertion"]) headers.delete(h);
  headers.set(CALLER, writeCaller(a.caller, m.port));
  const answer = await m.upstream(new Request(request, { headers }));
  const ask = answer.headers.get(ASK);
  // A socket's answer goes as it is (a copy would lose the socket).
  if (answer.status == 101 || (!ask && !a.cookies.length)) return answer;
  const change = await after(q, c, m.port, ask, a.caller);
  const out = new Headers(answer.headers);
  out.delete(ASK);
  for (const [k, v] of Object.entries(change?.headers ?? {})) out.set(k, v);
  // (An answer that signs out sets none of the gate's cookies: it only ends them.)
  for (const cookie of [...(ask?.split(" ")[0] == "out" ? [] : a.cookies), ...(change?.cookies ?? [])]) out.append("set-cookie", cookie);
  if (change?.status) {
    await answer.body?.cancel();
    return new Response(null, { status: change.status, headers: out });
  }
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
}

/**
 * Handles `/oauth/authorize` at the origin behind a front gate (CloudFront) when `privateHost` signs agent credentials
 * under the origin's own key (`config.key`, separate from CloudFront's edge cookie key). Validates method, person
 * caller, CSRF, and OAuth parameters (`asked`), forwards to `upstream`, and signs `code`/`deny` redirects locally while
 * passing any other `x-erga-gate` ask (such as `out`) back to the front gate.
 */
export async function handlePrivateAuthorize(
  request: Request,
  config: Config,
  port: Port,
  upstream: (request: Request) => Promise<Response>
): Promise<Response> {
  const q = await reqOf(request, {});
  if (q.dupQuery) return new Response("Bad request", { status: 400, headers: NO_STORE });
  if (!config.shell || q.host != config.shell) return new Response("Not found", { status: 404, headers: NO_STORE });
  const who = readCaller(request, port);
  if (who.kind == "agent") return new Response("Not for an agent.", { status: 403, headers: NO_STORE });
  if (!/^(GET|HEAD|POST)$/.test(q.method)) return new Response("GET or POST only", { status: 405, headers: NO_STORE });
  if (who.kind != "person") return new Response("Sign in first.", { status: 401, headers: NO_STORE });
  if (elsewhere(q, config)) return new Response("Only this site's own pages may do this.", { status: 403, headers: NO_STORE });
  const hours =
    config.hours ??
    (who.e > 0 && who.i > 0
      ? Math.max(1, Math.min(SIGN_IN_DAYS_MAX * 24, Math.round((who.e - Math.floor(who.i / 1000)) / 3600)))
      : SIGN_IN_DAYS * 24);
  const c: Config = { ...config, hours };
  if (!asked(q, c)) return new Response("This authorization request isn't valid.", { status: 400, headers: NO_STORE });
  const answer = await upstream(request);
  const ask = answer.headers.get(ASK);
  const verb = ask?.split(" ")[0];
  if (verb != "code" && verb != "deny") return answer;
  const change = await agentAfter(q, c, port, ask!.split(" "), who, Math.floor(q.now / 1000));
  const out = new Headers(answer.headers);
  out.delete(ASK);
  for (const [k, v] of Object.entries(change?.headers ?? {})) out.set(k, v);
  if (change?.status) {
    await answer.body?.cancel();
    return new Response(null, { status: change.status, headers: out });
  }
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
}
