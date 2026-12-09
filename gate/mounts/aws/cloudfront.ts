// The gate as CloudFront Functions (SSO on AWS). It is the core and this adapter, and nothing else: HMAC and SHA-256
// from the runtime's `crypto`, the edge key from the functions' KeyValueStore (the one key store; the gate keeps no
// list of people: a sign-in from before its person's sign-out is refused at Erga's server), no network and no
// body. gate/build.ts builds it with the deploy's settings in place of GATE_CONFIG, as four
// functions (cloudfront-<part>.ts; this file is what they share), each under CloudFront's 10 KB. Each of the first
// three is the viewer request of its own paths' behavior, and answers 404 for any other address:
//
//   edge       /_edge/*: the gate's own paths (`edge`): the sign-in's start and callback, and the hand-off's steps. The
//              callback goes on to Lambda@Edge (lambda.ts) with what to trade (x-erga-exchange).
//   agents     /.well-known/oauth-*, /oauth/token and /oauth/register (`agents`): fixed JSON, and the two that take a
//              body. Their POST goes on to the Lambda for its body, with a pass that the function signs
//              (x-erga-exchange); the Lambda sends the body here again (x-erga-form) with the pass. The function
//              reads a body only with its pass.
//   request    every other behavior (`pass`). Its own response, or the request on to the origin with the caller's
//              header and without the gate's cookies and tokens. It writes x-forwarded-host too (a behavior has one
//              viewer-request function, and Erga's server reads its own host from it). It can't write the scheme:
//              CloudFront refuses a function that writes x-forwarded-proto (cloudfront-request.ts).
//   response   the viewer response of every behavior. It signs: the callback's cookies, from the identity the Lambda
//              gave (x-erga-identity); and what Erga's answer asks (x-erga-gate: a code, a token, sign-out). And it
//              sets the member cookie for a person's page that came with none (the core's `memberFor`).
//
// An instance's stacks make all of it (deploy/hosts/aws/template.ts: the behaviors, the store, the origin's header; with
// deploy/hosts/aws/gate.ts, which builds the code and writes the edge key).
// Erga's machine is private: only the distribution reaches it (a VPC origin), with a fixed origin header that only
// the distribution knows (x-erga-front: the value of Erga's GATE_KEY, set as the origin's custom header, which
// replaces any header of that name from a viewer). Erga answers no request without it. The caller's header is written here on every request that goes on.
//
// The runtime (cloudfront-js-2.0) refuses spread, destructuring, default params, ?., ??, for...of, bare catch {}, and
// unsettled await: this file and gate/core.ts are written in CloudFront-compatible JS directly, and gate/build.ts checks
// each bundle with Vite's parseAst and fails on any refused syntax. A real distribution ran the four functions as built (2026-11-18),
// and showed that a viewer-response function runs after an origin-request Lambda's own response, and that a
// WebSocket's first request passes the request function. The response function's event has the request as the viewer
// sent it (AWS's documentation: "the actual request that CloudFront received from the viewer"), with the viewer's
// cookies and any header the viewer wrote: so it reads no header of the gate's own from it, and finds the caller
// again from the request's proof (cloudfront-response.ts).

import crypto from "crypto";
// @ts-expect-error The CloudFront Functions runtime's module.
import cf from "cloudfront";
import { type Answer, type Config, GATE_HEADERS, type Port, READ, type Req } from "../../core.ts";

/** The deploy's settings (all but the key), put here by the build. */
declare const GATE_CONFIG: Omit<Config, "key">;

interface Value {
  value: string;
  multiValue?: { value: string }[];
  attributes?: string;
}
export interface CfRequest {
  method: string;
  uri: string;
  querystring: Record<string, Value>;
  headers: Record<string, Value>;
  cookies: Record<string, Value>;
}
export interface CfResponse {
  statusCode: number;
  statusDescription?: string;
  headers: Record<string, Value>;
  cookies: Record<string, Value>;
  body?: { encoding: "text"; data: string };
}
export interface CfEvent {
  context: { requestId: string };
  request: CfRequest;
  response?: CfResponse;
}

const kvs = cf.kvs();
export const port: Port = {
  hmac: (key, text) => crypto.createHmac("sha256", key).update(text).digest("base64url"),
  sha256: (text) => crypto.createHash("sha256").update(text).digest("base64url"),
  enc: (text) => Buffer.from(text).toString("base64url"),
  dec: (text) => Buffer.from(text, "base64url").toString(),
  // No list of people at the edge: a sign-in from before its person's sign-out is refused at Erga's server
  // (server/identity/admit.ts), which responds 401 on APIs and redirects pages with x-erga-gate: out to clear the
  // cookie.
};

/** The deploy's settings, with the edge key from the KeyValueStore. */
export async function config(): Promise<Config> {
  const c = GATE_CONFIG as Config;
  c.key = await kvs.get("key");
  return c;
}

const plain = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch (_e) {
    return "";
  }
};

/** The event's request as the core reads it. */
export const reqOf = (event: CfEvent): Req => {
  const r = event.request;
  const query: Record<string, string> = Object.create(null);
  let dupQuery = false;
  for (const k in r.querystring) {
    const dk = plain(k);
    if (!dk) continue;
    if (dk in query) dupQuery = true;
    else query[dk] = plain(r.querystring[k].value);
  }
  const cookies: Record<string, string[]> = {};
  for (const k in r.cookies) cookies[k] = r.cookies[k].multiValue ? r.cookies[k].multiValue!.map((v) => v.value) : [r.cookies[k].value];
  const headers: Record<string, string | undefined> = {};
  for (let i = 0; i < READ.length; i++) headers[READ[i]] = r.headers[READ[i]] && r.headers[READ[i]].value;
  return {
    method: r.method,
    host: ((r.headers.host && r.headers.host.value) || "").toLowerCase(),
    path: r.uri,
    query,
    dupQuery,
    headers,
    cookies,
    id: event.context.requestId,
    now: Date.now(),
  };
};

/** A response's cookies, from Set-Cookie lines. */
export const setCookies = (to: Record<string, Value>, lines: string[]) => {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const at = line.indexOf("="),
      end = line.indexOf("; ");
    to[line.slice(0, at)] = { value: line.slice(at + 1, end), attributes: line.slice(end + 2) };
  }
};

/**
 * A request that goes on (to Erga, or to the Lambda), without any header of the gate's own that came with it
 * (core.ts, GATE_HEADERS): the function then writes its own.
 *
 * The wire (core.ts, WIRE) is the caller as the request function found it, sealed under the edge key (kind "w"), for
 * the response function; `m`: the request's page needs a member cookie (the core's `memberFor`).
 * Trap: the viewer-response event has the request as the viewer-request function left it (seen on a real
 * distribution, 2026-11-19: the gate's cookies, which that function deletes, were gone there). So the response
 * function can't find the caller, or the member cookie, in the cookies again, and must not trust a header a viewer
 * could write: it takes this one only, and only with a good seal. The request function always writes it over whatever
 * came in.
 */
export const scrub = (r: CfRequest): CfRequest => {
  for (let i = 0; i < GATE_HEADERS.length; i++) delete r.headers[GATE_HEADERS[i]];
  return r;
};

/** The core's own answer, as CloudFront takes it. Any other answer here (none: not this function's address) is a 404. */
export const responseOf = (a: Answer | null): CfResponse => {
  const r = a && a.do == "respond" ? a : { status: 404, headers: {} as Record<string, string>, cookies: [] as string[], body: "Not found" };
  const out: CfResponse = { statusCode: r.status, headers: {}, cookies: {}, body: { encoding: "text", data: r.body } };
  for (const k in r.headers) out.headers[k] = { value: r.headers[k] };
  setCookies(out.cookies, r.cookies);
  return out;
};
