// The gate on CloudFront, whole: the four functions and the Lambda as gate/build.ts builds them, joined as a
// distribution joins them, so that a web Request gets a web Response (world.ts, `World.front`).
//
// What is known of CloudFront here, and where from:
//   - a behavior has one viewer-request function, chosen by the path's pattern (core.ts PATTERNS; deploy/hosts/aws);
//   - a function's own response goes straight to the viewer: no viewer-response function runs for it;
//   - a request that a function passes goes to the origin: for /_edge/*, /oauth/token and /oauth/register that is the
//     Lambda (an origin request), for every other path Erga;
//   - the viewer-response function runs on the Lambda's response and on Erga's, and its event's request is the
//     request as the viewer-request function left it (gate/mounts/aws/cloudfront.ts, the Trap at `scrub`: seen on
//     a real distribution);
//   - the Lambda gets one header of the request, x-erga-exchange, and no cookie or query (deploy/hosts/aws/template.ts,
//     GateOriginPolicy);
//   - the Lambda's call back to the shell is a new viewer request.
// The edge signing key is in the functions' KeyValueStore. No mount has a list of people: Erga's server refuses a
// sign-in from before its person's sessions' end.

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFunction, buildLambda, type Part, partsFor } from "../../../../gate/build.ts";
import { type Config, EXCHANGE, FRONT, PATTERNS } from "../../../../gate/core.ts";
import type { UrlEvent, UrlResponse } from "../../../../gate/mounts/aws/lambda.ts";
import { handlePrivateAuthorize } from "../../../../gate/mounts/web.ts";
import { webPort } from "../../../../gate/port.ts";
import { KEY } from "./situations.ts";
import { IDP, type World } from "./world.ts";

interface Value {
  value: string;
  multiValue?: { value: string }[];
  attributes?: string;
}
interface CfRequest {
  method: string;
  uri: string;
  querystring: Record<string, Value>;
  headers: Record<string, Value>;
  cookies: Record<string, Value>;
}
interface CfResponse {
  statusCode: number;
  statusDescription?: string;
  headers: Record<string, Value>;
  cookies: Record<string, Value>;
  body?: { encoding: "text"; data: string } | string;
}
type Handler = (event: { context: { requestId: string }; request: CfRequest; response?: CfResponse }) => Promise<CfRequest | CfResponse>;
type Lambda = (
  event: UrlEvent,
  context: unknown,
  o: { fetch: typeof fetch; secret?: (name: string) => Promise<string>; frontSecret?: () => Promise<string> }
) => Promise<UrlResponse>;

/** Separate signing key held only by the origin's private agent listener (never CloudFront KVS). */
export const PRIVATE_EDGE_KEY = `${KEY}-private-origin`;

const store = globalThis as { __gateStore?: { key: string } };
let made = 0;

/** A request as a function's event has it. */
function eventOf(request: Request, id: string) {
  const url = new URL(request.url);
  const headers: Record<string, Value> = {};
  for (const [k, v] of request.headers) if (k != "cookie") headers[k] = { value: v };
  headers.host = { value: url.host };
  const querystring: Record<string, Value> = Object.create(null);
  for (const part of url.search.slice(1).split("&").filter(Boolean)) {
    const at = part.indexOf("=");
    const k = at < 0 ? part : part.slice(0, at);
    const value = at < 0 ? "" : part.slice(at + 1);
    if (!(k in querystring)) querystring[k] = { value };
    else (querystring[k].multiValue ??= [{ value: querystring[k].value }]).push({ value });
  }
  const cookies: Record<string, Value> = {};
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (!cookies[name]) cookies[name] = { value };
    else (cookies[name].multiValue ??= [{ value: cookies[name].value }]).push({ value });
  }
  return { context: { requestId: id }, request: { method: request.method, uri: url.pathname, querystring, headers, cookies } };
}

const isResponse = (x: CfRequest | CfResponse): x is CfResponse => "statusCode" in x;

function responseOf(r: CfResponse): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(r.headers)) headers.set(k, v.value);
  for (const [name, v] of Object.entries(r.cookies ?? {}))
    headers.append("set-cookie", `${name}=${v.value}${v.attributes ? `; ${v.attributes}` : ""}`);
  const body = typeof r.body == "string" ? r.body : (r.body?.data ?? "");
  const none = r.statusCode == 204 || r.statusCode == 304 || (r.statusCode >= 300 && r.statusCode < 400);
  return new Response(none ? null : body, { status: r.statusCode, statusText: r.statusDescription ?? "", headers });
}

/** The request that the origin gets: the function's request, as a web Request. */
function originRequest(r: CfRequest, was: Request, body: string | undefined): Request {
  const url = new URL(was.url);
  const headers = new Headers();
  for (const [k, v] of Object.entries(r.headers)) if (k != "host") headers.set(k, v.value);
  const cookie = Object.entries(r.cookies)
    .flatMap(([name, v]) => (v.multiValue ?? [v]).map((x) => `${name}=${x.value}`))
    .join("; ");
  if (cookie) headers.set("cookie", cookie);
  return new Request(url, {
    method: r.method,
    headers,
    body: r.method == "GET" || r.method == "HEAD" ? undefined : body,
    redirect: "manual",
  });
}

/** The built functions and regional Lambdas, by the settings: a build for each world would take a second. */
const BUILT: Record<string, Promise<{ fn: Partial<Record<Part, Handler>>; lambda: Lambda; oauthLambda?: Lambda }>> = {};
async function build(dir: string, settings: Omit<Config, "key">, n: number) {
  const parts = partsFor(settings.agents);
  const [builtFns, cbCode, oaCode] = await Promise.all([
    Promise.all(parts.map(async (part) => [part, await buildFunction(part, settings, true)] as const)),
    buildLambda({
      shell: settings.shell,
      region: "us-west-2",
      idp: { sso: { ...IDP, secret: "/erga/idp-secret" } },
      oauth: false,
    }),
    settings.agents == "oauth" ? buildLambda({ shell: settings.shell, region: "us-west-2", idp: {}, oauth: true }) : Promise.resolve(null),
  ]);
  const fn: Partial<Record<Part, Handler>> = {};
  for (const [part, code] of builtFns) {
    const file = join(dir, `${part}-${n}.mjs`);
    writeFileSync(file, code);
    fn[part] = (await import(file)).handler;
  }
  const cbFile = join(dir, `lambda-${n}.mjs`);
  writeFileSync(cbFile, cbCode);
  const lambda: Lambda = (await import(cbFile)).handler;
  let oauthLambda: Lambda | undefined;
  if (oaCode != null) {
    const oaFile = join(dir, `lambda-oauth-${n}.mjs`);
    writeFileSync(oaFile, oaCode);
    oauthLambda = (await import(oaFile)).handler;
  }
  return { fn, lambda, oauthLambda };
}

/** The world's gate, as a distribution: every request through the functions. */
export async function distribution(world: World): Promise<(request: Request) => Promise<Response>> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "erga-gate-model-"));
  // The runtime's `cloudfront` module: the KeyValueStore.
  mkdirSync(join(dir, "node_modules", "cloudfront"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "cloudfront", "package.json"), '{"name":"cloudfront","type":"module","main":"index.js"}');
  writeFileSync(
    join(dir, "node_modules", "cloudfront", "index.js"),
    `export default { kvs: () => ({ get: async (k) => (k == "key" ? globalThis.__gateStore.key : null) }) };`
  );
  const { key: _key, ...settings } = world.c;
  const built = (BUILT[JSON.stringify(settings)] ??= build(dir, settings as Omit<Config, "key">, made++));
  const { fn, lambda, oauthLambda } = await built;
  const n = made++;

  let id = 0;
  const fits = (path: string, patterns: string[]) => patterns.some((p) => (p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path == p));
  const front = async (request: Request): Promise<Response> => {
    store.__gateStore = { key: KEY };
    const path = new URL(request.url).pathname;
    const body = request.method == "GET" || request.method == "HEAD" ? undefined : await request.text();
    const event = eventOf(request, `cf-${n}-${id++}`);
    const part: Part = fits(path, PATTERNS.edge)
      ? "edge"
      : world.c.agents == "oauth" && fits(path, [...PATTERNS.forms, ...PATTERNS.fixed])
        ? "agents"
        : "request";
    const first = await fn[part]!(event);
    if (isResponse(first)) return responseOf(first);
    let fromOrigin: CfResponse;
    if (part == "request") {
      // The origin's fixed header (deploy/hosts/aws/template.ts, OriginCustomHeaders): CloudFront writes it over a viewer's.
      const toErga = originRequest(first, request, body);
      toErga.headers.set(FRONT, KEY);
      const answer =
        world.c.privateHost && new URL(toErga.url).host.toLowerCase() == world.c.shell && path == "/oauth/authorize"
          ? await handlePrivateAuthorize(toErga, { ...world.c, key: PRIVATE_EDGE_KEY }, webPort, world.erga)
          : await world.erga(toErga);
      const headers: Record<string, Value> = {};
      for (const [k, v] of answer.headers) if (k != "set-cookie") headers[k] = { value: v };
      const cookies: Record<string, Value> = {};
      for (const line of answer.headers.getSetCookie()) {
        const at = line.indexOf("="),
          end = line.indexOf("; ");
        cookies[line.slice(0, at)] = {
          value: line.slice(at + 1, end < 0 ? undefined : end),
          attributes: end < 0 ? "" : line.slice(end + 2),
        };
      }
      fromOrigin = { statusCode: answer.status, statusDescription: answer.statusText, headers, cookies, body: await answer.text() };
    } else {
      // Regional Lambda Function URL origin (callback with OAC, or OAuth with x-erga-front). Its call back to the shell
      // is a real fetch's: a header's value with a line break is refused there (the Fetch standard), which `new Request` does.
      const headers: Record<string, string> = {};
      if (first.headers[EXCHANGE]) headers[EXCHANGE] = first.headers[EXCHANGE].value;
      if (part == "agents") headers[FRONT] = KEY;
      const target = part == "agents" ? oauthLambda! : lambda;
      const got = await target(
        {
          rawPath: first.uri,
          requestContext: { http: { method: first.method } },
          headers,
          ...(body != null ? { body: Buffer.from(body).toString("base64"), isBase64Encoded: true } : {}),
        },
        null,
        {
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith(IDP.issuer)) return world.issuer(input, init);
            return front(new Request(url, init));
          }) as typeof fetch,
          secret: async () => "idp-secret",
          ...(part == "agents" ? { frontSecret: async () => KEY } : {}),
        }
      );
      const out: Record<string, Value> = {};
      for (const [k, v] of Object.entries(got.headers)) out[k] = { value: v };
      const cookies: Record<string, Value> = {};
      for (const line of got.cookies ?? []) {
        const at = line.indexOf("="),
          end = line.indexOf("; ");
        cookies[line.slice(0, at)] = {
          value: line.slice(at + 1, end < 0 ? undefined : end),
          attributes: end < 0 ? "" : line.slice(end + 2),
        };
      }
      fromOrigin = { statusCode: got.statusCode, headers: out, cookies, body: got.body };
    }
    // Real CloudFront skips viewer-response on origin 4xx/5xx responses (server/identity/admit.ts).
    if (fromOrigin.statusCode >= 400) return responseOf(fromOrigin);
    // The viewer response: with the request as the viewer-request function left it.
    store.__gateStore = { key: KEY };
    const last = (await fn.response!({ context: event.context, request: first, response: fromOrigin })) as CfResponse;
    return responseOf(last);
  };
  return front;
}
