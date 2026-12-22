// The gate on web Requests (a Worker's): the mount of the gate inside Erga's own Worker (server/identity/mount.ts), on
// Cloudflare in every mode, and on AWS where anyone may come in. `handle` is the Worker's first step:
//
//   1. the request as the core reads it (`reqOf`);
//   2. the core's answer; the one thing it can't do itself: the sign-in's code exchange (`exchange`), after which the
//      core signs;
//   3. on to Erga (`upstream`), without the gate's cookies and tokens, with the caller attached in memory (`gate/caller.ts`);
//   4. what Erga's answer asks of the gate (core.ts, `after`), and the cookies the core adds.
//
// It decides nothing: each decision is the core's, or (the two that need the network) access.ts's and oidc.ts's.
//
// Trap: verified identity is attached directly to the forwarded `Request` in memory (`withCaller`), never in an HTTP
// header, and `new Request(request.url, ...)` is used instead of `new Request(request, { headers })` so stripping every
// header never hits Bun's empty-Headers copy bug.

import { withCaller } from "../caller.ts";
import {
  after,
  type Answer,
  ASK,
  type Config,
  endState,
  gate,
  GATE_COOKIES,
  GATE_HEADERS,
  type Identity,
  READ,
  type Req,
  type Respond,
  signedIn,
} from "../core.ts";
import { parseQuery, readBody } from "../private.ts";

/** What the sign-in's code exchange gave: who signed in, or a page that says why not. */
export type Exchanged = { identity: Identity; next?: string; cookies?: string[] } | Response;

export interface Mount {
  /** The gate's settings for this request. */
  config(request: Request): Config | Promise<Config>;
  /** The callback's network call: the code, traded at the issuer for who signed in. */
  exchange(x: Extract<Answer, { do: "exchange" }>, request: Request): Promise<Exchanged>;
  /** Behind Cloudflare Access: the person (or OAuth agent) of the request's proof, as access.ts checked it. */
  access?(request: Request): Promise<(Identity & { e: number; oauthClient?: string }) | null>;
  /** Whether Erga still has an agent's grant (core.ts, Req.live). */
  live: Req["live"];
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

/** A request as the core reads it. */
export async function reqOf(request: Request, m: Pick<Mount, "access" | "live">): Promise<Req> {
  const url = new URL(request.url);
  const { query, dup } = parseQuery(url.search.slice(1));
  return {
    method: request.method,
    host: url.host.toLowerCase(),
    path: url.pathname,
    query,
    dupQuery: dup,
    headers: Object.fromEntries(READ.map((name) => [name, request.headers.get(name) ?? undefined])),
    cookies: parseCookies(request.headers.get("cookie")),
    id: `${request.headers.get("cf-ray") ?? ""}.${crypto.randomUUID()}`,
    now: Date.now(),
    body: () => readBody(request),
    live: m.live,
    ...(m.access ? { access: await m.access(request) } : {}),
  };
}

const answerOf = (a: Respond, more: string[] = []) => {
  const headers = new Headers(a.headers);
  for (const c of [...a.cookies, ...more]) headers.append("set-cookie", c);
  return new Response(a.status == 204 || a.status == 302 ? null : a.body, { status: a.status, headers });
};

/** The gate's answer to a request, or Erga's behind it. */
export async function handle(request: Request, m: Mount): Promise<Response> {
  const c = await m.config(request);
  const q = await reqOf(request, m);
  const a = await gate(q, c);
  if (a.do == "exchange") {
    const x = await m.exchange(a, request);
    // No person for the code: the mount's own page. The sign-in is over, so its state ends with it. (The page as the
    // mount made it, with one more header: a copy of it loses the content type that its text gave it, in Bun.)
    if (x instanceof Response) {
      x.headers.append("set-cookie", endState(c));
      return x;
    }
    return answerOf(await signedIn(q, c, x.identity, x.next), x.cookies);
  }
  if (a.do == "respond") return answerOf(a);
  // On to Erga: none of the gate's cookies or tokens, and the caller attached in memory.
  const headers = new Headers(request.headers);
  const drop = new Set(GATE_COOKIES(c));
  const kept = (headers.get("cookie") ?? "").split(";").filter((part) => part.trim() && !drop.has(part.split("=")[0].trim()));
  if (kept.length) headers.set("cookie", kept.map((s) => s.trim()).join("; "));
  else headers.delete("cookie");
  if (/^Bearer(?:\s|$)/i.test(headers.get("authorization") ?? "")) headers.delete("authorization");
  for (const h of [...GATE_HEADERS, "cf-access-jwt-assertion"]) headers.delete(h);
  const fwd = withCaller(new Request(request.url, { method: request.method, headers, body: request.body }), a.caller);
  const answer = await m.upstream(fwd);
  const ask = answer.headers.get(ASK);
  // A socket's answer goes as it is (a copy would lose the socket).
  if (answer.status == 101 || !ask) return answer;
  const change = await after(q, c, ask, a.caller);
  const out = new Headers(answer.headers);
  out.delete(ASK);
  for (const [k, v] of Object.entries(change?.headers ?? {})) out.set(k, v);
  for (const cookie of change?.cookies ?? []) out.append("set-cookie", cookie);
  if (change?.status) {
    await answer.body?.cancel();
    return new Response(null, { status: change.status, headers: out });
  }
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
}
