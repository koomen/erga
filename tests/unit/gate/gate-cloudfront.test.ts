// The gate's mount on CloudFront (gate/mounts/aws/cloudfront*.ts, aws/lambda.ts: the gate in front, on AWS): the four
// functions as gate/build.ts builds them, and the Lambda, behind CloudFront's events. A whole sign-in and hand-off,
// through a pretend browser that keeps cookies as a browser does. (The gate inside a Worker: tests/unit/gate/gate-mounts.test.ts.)

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, mock, test } from "bun:test";
import {
  buildFunction,
  buildLambda,
  FUNCTION_MAX,
  FUNCTION_WARN_HEADROOM,
  functionHeadroomWarning,
  type Part,
  PARTS,
  refused,
} from "../../../gate/build.ts";
import { ASK, CALLER, type Caller, type Config, FRONT, open, PATTERNS, seal, TOKEN } from "../../../gate/core.ts";
import type { UrlEvent, UrlResponse } from "../../../gate/mounts/aws/lambda.ts";
import { webPort as port } from "../../../gate/port.ts";
import { hopOf } from "../../helpers/gate.ts";
import { CONTENT, IDP, ISSUER, issuer, KEY, PAGE, SHELL } from "../../helpers/gate-mounts.ts";

describe("on CloudFront: the four functions as built, and the Lambda", () => {
  const settings: Omit<Config, "key"> = {
    shell: SHELL,
    content: CONTENT,
    https: true,
    open: false,
    idp: { sso: { authorize: IDP.authorize, client: IDP.client, scope: "openid email profile" } },
    agents: "oauth",
    redirects: [],
  };
  type Handler = (event: unknown) => Promise<Record<string, any>>;
  type LambdaFn = (
    event: UrlEvent,
    context?: unknown,
    o?: { fetch?: typeof fetch; secret?: (name: string) => Promise<string>; frontSecret?: () => Promise<string> }
  ) => Promise<UrlResponse>;
  const fn = {} as Record<Part, Handler>;
  let lambda: LambdaFn;
  let oauthLambda: LambdaFn;
  const FRONT_KEY = "f".repeat(64);
  const denied = new Set<string>();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "erga-gate-"));
  /** A function as built for a deploy's settings, loaded. */
  const load = async (part: Part, config: Omit<Config, "key">, name: string = part): Promise<Handler> => {
    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, await buildFunction(part, config, true));
    return (await import(file)).handler;
  };

  beforeAll(async () => {
    // The runtime's two modules: `crypto` is Node's here; `cloudfront` gives the KeyValueStore.
    mock.module("cloudfront", () => ({
      default: { kvs: () => ({ get: async (k: string) => (k == "key" ? KEY : null), exists: async (k: string) => denied.has(k) }) },
    }));
    for (const part of PARTS) fn[part] = await load(part, settings);
    const cbFile = join(dir, "lambda.mjs");
    writeFileSync(
      cbFile,
      await buildLambda({
        shell: SHELL,
        region: "us-west-2",
        idp: { sso: { ...IDP, secret: "/erga/idp-secret" } },
        oauth: false,
      })
    );
    lambda = (await import(cbFile)).handler;
    const oaFile = join(dir, "lambda-oauth.mjs");
    writeFileSync(oaFile, await buildLambda({ shell: SHELL, region: "us-west-2", idp: {}, oauth: true }));
    oauthLambda = (await import(oaFile)).handler;
  });

  test("each function is under CloudFront's 10 KB, in syntax that its runtime takes, with a handler by that name and no export; warns below 512 B headroom", async () => {
    expect(FUNCTION_WARN_HEADROOM).toBe(512);
    expect(functionHeadroomWarning("response", FUNCTION_MAX - 512)).toBeNull();
    expect(functionHeadroomWarning("response", FUNCTION_MAX - 511)).toContain("511 B headroom");
    expect(functionHeadroomWarning("response", FUNCTION_MAX + 1)).toBeNull();
    const warned: string[] = [];
    for (const part of PARTS) {
      const code = await buildFunction(part, settings, false, (w) => warned.push(w));
      const size = new TextEncoder().encode(code).length;
      expect(size).toBeLessThanOrEqual(FUNCTION_MAX);
      expect(warned.some((w) => w.includes(`"${part}"`))).toBe(FUNCTION_MAX - size < FUNCTION_WARN_HEADROOM);
      // (tests/unit/gate/gate-lower.test.ts: what the runtime refuses, and that the lowering keeps what the code does.)
      expect(refused(code)).toEqual([]);
      expect(code).toMatch(/function handler\(e\)\{return [\w$]+\(e\)\}$/);
      expect(code).not.toMatch(/\bexport\b/);
    }
  });

  let n = 0;
  /** A request's event, as CloudFront gives it to a function. */
  const event = (
    url: string,
    o: { method?: string; cookies?: Record<string, string>; headers?: Record<string, string>; dest?: string } = {}
  ) => {
    const u = new URL(url);
    const headers: Record<string, { value: string }> = { host: { value: u.host }, "sec-fetch-dest": { value: o.dest ?? "document" } };
    for (const [k, v] of Object.entries(o.headers ?? {})) headers[k] = { value: v };
    const querystring: Record<string, { value: string }> = {};
    for (const [k, v] of new URLSearchParams(u.search)) querystring[k] = { value: encodeURIComponent(v) };
    const cookies: Record<string, { value: string }> = {};
    for (const [k, v] of Object.entries(o.cookies ?? {})) cookies[k] = { value: v };
    return { context: { requestId: `cf-${n++}` }, request: { method: o.method ?? "GET", uri: u.pathname, querystring, headers, cookies } };
  };
  /** A viewer request's function, as the distribution's behaviors choose it: by the path. */
  const viewer = (e: ReturnType<typeof event>) => {
    const path = e.request.uri;
    // (As the distribution's behaviors send it: by the gate's own patterns, deploy/hosts/aws/template.ts.)
    const fits = (patterns: string[]) => patterns.some((p) => (p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path == p));
    return fn[fits(PATTERNS.edge) ? "edge" : fits([...PATTERNS.forms, ...PATTERNS.fixed]) ? "agents" : "request"](e);
  };
  const callerIn = (request: Record<string, any>): Caller => JSON.parse(Buffer.from(request.headers[CALLER].value, "base64url").toString());

  /**
   * A POST to the agents' function, as the distribution carries it: the function; if it sends the request on, the
   * Lambda with the body, whose call comes to the function again. `lost`: the form's header is lost on the way back.
   */
  async function posted(path: string, body: string | undefined, headers: Record<string, string> = {}, lost = false) {
    const first = await fn.agents(event(`https://${SHELL}${path}`, { method: "POST", dest: "empty", headers }));
    if (first.statusCode) return { statusCode: first.statusCode, body: first.body.data as string, headers: {}, asked: 0, first };
    let asked = 0;
    const again = (async (url: string, init: RequestInit) => {
      asked++;
      // (A real request: a header's value with a line break throws here, as in the Lambda's runtime.)
      const sent = [...new Request(url, init).headers].filter(([name, value]) => value && !(lost && name == "x-erga-form"));
      const e = event(url, { method: "POST", dest: "empty", headers: Object.fromEntries(sent) });
      const answer = await fn.agents(e);
      if (answer == e.request) throw new Error("The function sent the request on to the Lambda again: a loop.");
      // (The function's answer comes back through the distribution, with CloudFront's own headers beside it.)
      const out = Object.fromEntries(Object.entries(answer.headers as Record<string, { value: string }>).map(([k, v]) => [k, v.value]));
      return new Response(answer.body.data, { status: answer.statusCode, headers: { ...out, "x-cache": "Miss from cloudfront" } });
    }) as unknown as typeof fetch;
    // (The distribution passes the Lambda one viewer header, x-erga-exchange, plus its OriginCustomHeader x-erga-front.)
    const sentOn: Record<string, string> = { [FRONT]: FRONT_KEY };
    if (first.headers["x-erga-exchange"]) sentOn["x-erga-exchange"] = first.headers["x-erga-exchange"].value;
    const urlEvent: UrlEvent = {
      rawPath: path,
      requestContext: { http: { method: "POST" } },
      headers: sentOn,
      ...(body != null ? { body: Buffer.from(body).toString("base64"), isBase64Encoded: true } : {}),
    };
    return { ...(await oauthLambda(urlEvent, null, { fetch: again, frontSecret: async () => FRONT_KEY })), asked, first };
  }

  /** A whole sign-in: the request function, the regional callback Lambda, the response function. The cookies it set. */
  async function signIn() {
    const start = await viewer(event(`https://${SHELL}/_edge/sign-in?next=/documents`));
    expect(start.statusCode).toBe(302);
    const state = new URL(start.headers.location.value).searchParams.get("state")!;
    const cookies = { "__Host-signin": start.cookies["__Host-signin"].value };
    const cb = event(`https://${SHELL}/_edge/callback?code=good&state=${state}`, {
      cookies,
      headers: { "x-erga-exchange": "forged", "x-erga-identity": "forged" },
    });
    const onward = await viewer(cb);
    // On to the Lambda, with what to trade: written by the function, whatever came in.
    expect(onward.headers["x-erga-identity"]).toBeUndefined();
    const fromLambda = await lambda(
      {
        rawPath: onward.uri,
        requestContext: { http: { method: "GET" } },
        headers: { "x-erga-exchange": onward.headers["x-erga-exchange"].value },
      },
      null,
      {
        fetch: issuer(),
        secret: async (name: string) => (name == "/erga/idp-secret" ? "idp-secret" : "wrong"),
      }
    );
    expect(fromLambda.statusCode).toBe(200);
    const response = {
      statusCode: 200,
      headers: { "x-erga-identity": { value: fromLambda.headers["x-erga-identity"] } },
      cookies: {},
    };
    const done = await fn.response({ ...event(`https://${SHELL}/_edge/callback?code=good&state=${state}`, { cookies }), response });
    return { done, state, cookies };
  }

  test("sign-in: the function starts it, the Lambda trades the code, the function signs", async () => {
    const { done } = await signIn();
    expect(done.statusCode).toBe(302);
    expect(done.headers.location.value).toBe("/documents");
    expect(done.headers["x-erga-identity"]).toBeUndefined();
    expect(done.cookies["__Host-erga"].attributes).toBe(`Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax`);
    expect(await open(port, KEY, "s", done.cookies["__Host-erga"].value, Date.now() / 1000)).toMatchObject({
      p: "sso",
      sub: "sub-ada",
      email: "ada@example.com",
    });
    expect(done.cookies["__Host-vouch"].attributes).toContain("SameSite=None");
    expect(done.cookies["__Host-signin"].attributes).toContain("Max-Age=0");
  });

  test("a sign-in that ends with nobody ends its state: the issuer's no at the function, and the Lambda's at the response function", async () => {
    const start = await viewer(event(`https://${SHELL}/_edge/sign-in?next=/documents`));
    const state = new URL(start.headers.location.value).searchParams.get("state")!;
    const cookies = { "__Host-signin": start.cookies["__Host-signin"].value };
    const ENDS = "Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
    // The issuer says no: a page that says so, where a redirect would start the same sign-in again.
    const no = await viewer(event(`https://${SHELL}/_edge/callback?error=access_denied&state=${state}`, { cookies }));
    expect([no.statusCode, no.headers.location, no.body.data]).toEqual([
      403,
      undefined,
      `The sign-in was refused. To try again, open https://${SHELL}/`,
    ]);
    expect(no.cookies["__Host-signin"]).toEqual({ value: "", attributes: ENDS });
    // The Lambda's answer for a code that the issuer refused: no identity. The response function ends the state.
    const response = { statusCode: 400, headers: {}, cookies: {} };
    const failed = await fn.response({ ...event(`https://${SHELL}/_edge/callback?code=bad&state=${state}`, { cookies }), response });
    expect(failed.statusCode).toBe(400);
    expect(failed.cookies).toEqual({ "__Host-signin": { value: "", attributes: ENDS } });
    // Any other address's answer ends nothing.
    const other = await fn.response({
      ...event(`https://${SHELL}/api/health`, { cookies }),
      response: { statusCode: 400, headers: {}, cookies: {} },
    });
    expect(other.cookies).toEqual({});
  });

  test("a document's link in a tab that is not signed in: the vouch sends it to sign in, and the sign-in keeps the document's address", async () => {
    const first = await viewer(event(PAGE));
    const vouch = await viewer(event(hopOf(first.body.data)));
    expect([vouch.statusCode, vouch.headers.location.value]).toEqual([302, `/_edge/sign-in?next=${encodeURIComponent(PAGE)}`]);
    const start = await viewer(event(`https://${SHELL}${vouch.headers.location.value}`));
    expect(new URL(start.headers.location.value).origin).toBe(ISSUER);
    const st = await open<{ s: string; x: string }>(port, KEY, "i", start.cookies["__Host-signin"].value, Date.now() / 1000);
    expect(st!.x).toBe(PAGE);
    // The response function signs the person in and sends the tab to the document.
    const identity = Buffer.from(JSON.stringify({ p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada" })).toString("base64url");
    const done = await fn.response({
      ...event(`https://${SHELL}/_edge/callback?code=good&state=${st!.s}`, {
        cookies: { "__Host-signin": start.cookies["__Host-signin"].value },
      }),
      response: { statusCode: 200, headers: { "x-erga-identity": { value: identity } }, cookies: {} },
    });
    expect([done.statusCode, done.headers.location.value]).toEqual([302, PAGE]);
    // A frame at the vouch gets the 401, as before.
    expect((await viewer(event(hopOf(first.body.data), { dest: "iframe" }))).statusCode).toBe(401);
  });

  test("an identity header signs nothing without the sign-in's state in the browser", async () => {
    const identity = Buffer.from(JSON.stringify({ p: "sso", sub: "sub-root", email: "root@example.com", name: "Root" })).toString(
      "base64url"
    );
    const response = () => ({ statusCode: 200, headers: { "x-erga-identity": { value: identity } }, cookies: {} });
    const no = await fn.response({ ...event(`https://${SHELL}/_edge/callback?code=x&state=y`), response: response() });
    expect(no.statusCode).toBe(400);
    expect(no.cookies).toEqual({});
    expect(no.headers["x-erga-identity"]).toBeUndefined();
    const elsewhere = await fn.response({ ...event(`https://${SHELL}/documents`), response: response() });
    expect(elsewhere.cookies).toEqual({});
  });

  test("the Lambda holds no key and names nobody for a code the issuer refuses, or for another path; the OAuth Lambda refuses calls without CloudFront's origin secret", async () => {
    const x = Buffer.from(
      JSON.stringify({
        do: "exchange",
        idp: "sso",
        code: "bad",
        verifier: "v".repeat(43),
        redirect: `https://${SHELL}/_edge/callback`,
        next: "/",
      })
    ).toString("base64url");
    const o = { fetch: issuer(), secret: async () => "idp-secret" };
    const refused = await lambda(
      { rawPath: "/_edge/callback", requestContext: { http: { method: "GET" } }, headers: { "x-erga-exchange": x } },
      null,
      o
    );
    expect(refused.headers["x-erga-identity"]).toBeUndefined();
    // (As a Worker's gate answers a sign-in that did not work: a 400.)
    expect([refused.statusCode, refused.body]).toEqual([400, "Sign-in didn't work. Try again."]);
    expect(refused.cookies).toEqual(["__Host-signin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"]);
    const other = await lambda(
      { rawPath: "/documents", requestContext: { http: { method: "GET" } }, headers: { "x-erga-exchange": x } },
      null,
      o
    );
    expect(other.headers["x-erga-identity"]).toBeUndefined();
    expect(other.statusCode).toBe(404);
    // Callback Lambda rejects /oauth/token (built with oauth: false), and OAuth Lambda rejects missing/wrong x-erga-front.
    expect((await lambda({ rawPath: "/oauth/token", requestContext: { http: { method: "POST" } }, headers: {} }, null, o)).statusCode).toBe(
      404
    );
    expect(
      (
        await oauthLambda({ rawPath: "/oauth/token", requestContext: { http: { method: "POST" } }, headers: {} }, null, {
          frontSecret: async () => FRONT_KEY,
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await oauthLambda({ rawPath: "/oauth/token", requestContext: { http: { method: "POST" } }, headers: { [FRONT]: "wrong" } }, null, {
          frontSecret: async () => FRONT_KEY,
        })
      ).statusCode
    ).toBe(403);
    expect(await buildLambda({ shell: SHELL, region: "us-west-2", idp: {} })).not.toContain(KEY);
  });

  test("a signed-in request goes on with the caller's header and without the gate's cookies; no proof gets a 401", async () => {
    const { done } = await signIn();
    const cookies = {
      "__Host-erga": done.cookies["__Host-erga"].value,
      "__Host-vouch": done.cookies["__Host-vouch"].value,
      theme: "dark",
    };
    const forged = Buffer.from(JSON.stringify({ kind: "person", sub: "sub-root" })).toString("base64url");
    const onward = await viewer(event(`https://${SHELL}/documents`, { cookies, headers: { [CALLER]: forged } }));
    expect(callerIn(onward)).toMatchObject({ kind: "person", sub: "sub-ada" });
    expect(Object.keys(onward.cookies)).toEqual(["theme"]);
    const none = await viewer(event(`https://${SHELL}/api/tools/x`, { method: "POST", dest: "empty", headers: { [CALLER]: forged } }));
    expect(none.statusCode).toBe(401);
    denied.add("deny:sub-ada");
    expect((await viewer(event(`https://${SHELL}/documents`, { cookies }))).statusCode).toBe(401);
    denied.clear();
  });

  test("a person's POST that another origin's page sent ends at the request function, and the response function signs nothing for one; a frame with no proof is not sent to sign in", async () => {
    const { done } = await signIn();
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value };
    const post = (path: string, headers: Record<string, string>) =>
      event(`https://${SHELL}${path}`, { method: "POST", dest: "empty", cookies, headers });
    const elsewhere: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example.org" },
    ];
    for (const from of elsewhere) {
      const answer = await viewer(post("/api/tools/x", from));
      expect([answer.statusCode, answer.body.data]).toEqual([403, "Only this site's own pages may do this."]);
    }
    const own = { "sec-fetch-site": "same-origin", origin: `https://${SHELL}` };
    expect(callerIn(await viewer(post("/api/tools/x", own)))).toMatchObject({ kind: "person", sub: "sub-ada" });
    // What Erga's answer asks: a token for the shell's own page only.
    const end = Math.floor(Date.now() / 1000) + 3600;
    const asks = (request: unknown) =>
      fn.response({
        context: { requestId: "cf-elsewhere" },
        request,
        response: { statusCode: 200, headers: { [ASK]: { value: `token grant9 ${end}` } }, cookies: {} },
      });
    for (const from of elsewhere) expect((await asks(post("/tokens/new", from).request)).headers[TOKEN]).toBeUndefined();
    expect((await asks(post("/tokens/new", own).request)).headers[TOKEN].value).toMatch(/^a\./);
    // A frame with no proof: a 401, at a page (the request function) and at the sign-in's own address (the edge
    // function). A tab goes to sign in.
    for (const path of ["/documents", "/_edge/sign-in"]) {
      const frame = await viewer(event(`https://${SHELL}${path}`, { dest: "iframe" }));
      expect([frame.statusCode, frame.headers.location, frame.cookies]).toEqual([401, undefined, {}]);
      expect((await viewer(event(`https://${SHELL}${path}`, { dest: "document" }))).statusCode).toBe(302);
    }
  });

  test("a request that goes on says the host the viewer asked for, whatever forwarded header came in", async () => {
    const { done } = await signIn();
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value };
    // Erga's server behind CloudFront (celld) takes this header for its own host: the function writes it.
    const plain = await viewer(event(`https://${SHELL}/documents`, { cookies }));
    expect(plain.headers["x-forwarded-host"]).toEqual({ value: SHELL });
    const forged = await viewer(event(`https://${SHELL}/documents`, { cookies, headers: { "x-forwarded-host": "evil.example" } }));
    expect(forged.headers["x-forwarded-host"]).toEqual({ value: SHELL });
    // A document's host, as a member: its own host.
    const member = await seal(port, KEY, "m", { p: "sso", sub: "sub-ada" }, Date.now() / 1000 + 60);
    const page = await viewer(event(PAGE, { cookies: { member }, headers: { "x-forwarded-host": SHELL } }));
    expect(page.headers["x-forwarded-host"]).toEqual({ value: new URL(PAGE).host });
  });

  test("no function writes a header that CloudFront refuses from a function (a 502 for the request)", async () => {
    // AWS's list of the headers that an edge function may not add or change ("Restrictions on edge functions").
    const refused =
      /^(connection|expect|keep-alive|proxy-authenticate|proxy-authorization|proxy-connection|trailer|upgrade|x-accel-.*|x-amz-cf-.*|x-amzn-.*|x-cache|x-edge-.*|x-forwarded-proto|x-real-ip|content-length|host|transfer-encoding|via)$/;
    const { done } = await signIn();
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value };
    const sent = event(`https://${SHELL}/documents`, { cookies });
    const before = JSON.stringify(sent.request.headers);
    const had = JSON.parse(before) as Record<string, unknown>;
    const on = await viewer(sent);
    const wrote = Object.keys(on.headers).filter((h) => JSON.stringify(on.headers[h]) != JSON.stringify(had[h]));
    expect(wrote.sort()).toEqual([CALLER, "x-erga-wire", "x-forwarded-host"]);
    expect(wrote.filter((h) => refused.test(h))).toEqual([]);
    // And each answer of the gate's own: its headers.
    for (const url of [
      `https://${SHELL}/documents`,
      `https://${SHELL}/_edge/sign-in`,
      `https://${SHELL}/.well-known/oauth-authorization-server`,
    ])
      expect(Object.keys((await viewer(event(url))).headers).filter((h) => refused.test(h))).toEqual([]);
  });

  test("each function answers its own addresses only: any other is a 404, also with a proof", async () => {
    const { done } = await signIn();
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value, "__Host-vouch": done.cookies["__Host-vouch"].value };
    const at = (path: string) => event(`https://${SHELL}${path}`, { cookies });
    expect((await fn.request(at("/_edge/sign-in"))).statusCode).toBe(404);
    expect((await fn.request(event(`https://accept.${CONTENT}/t/pass/`, { cookies }))).statusCode).toBe(404);
    expect((await fn.edge(at("/documents"))).statusCode).toBe(404);
    expect((await fn.edge(at("/oauth/token"))).statusCode).toBe(404);
    expect((await fn.agents(at("/documents"))).statusCode).toBe(404);
    expect((await fn.agents(at("/_edge/sign-in"))).statusCode).toBe(404);
  });

  test("the hand-off: the request function starts it, and the edge function runs its two steps", async () => {
    const { done } = await signIn();
    const first = await viewer(event(PAGE, { dest: "iframe" }));
    expect(first.statusCode).toBe(200);
    expect(first.cookies.nonce.attributes).toBe(`Path=/; Max-Age=120; HttpOnly; Domain=${CONTENT}; Secure; SameSite=None; Partitioned`);
    const vouch = await viewer(
      event(hopOf(first.body.data), { dest: "iframe", cookies: { "__Host-vouch": done.cookies["__Host-vouch"].value } })
    );
    expect(hopOf(vouch.body.data).startsWith(`https://accept.${CONTENT}/_edge/accept?ticket=`)).toBe(true);
    const accept = await viewer(event(hopOf(vouch.body.data), { dest: "iframe", cookies: { nonce: first.cookies.nonce.value } }));
    expect(hopOf(accept.body.data)).toBe(PAGE);
    const page = await viewer(event(PAGE, { dest: "iframe", cookies: { member: accept.cookies.member.value } }));
    expect(callerIn(page)).toEqual({ kind: "person", p: "sso", sub: "sub-ada" });
    expect(page.cookies).toEqual({});
  });

  test("an agent: the code from the response function, the token from the agents' function through the Lambda", async () => {
    const { done } = await signIn();
    const verifier = "v".repeat(43);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "claude-code",
      redirect_uri: "http://localhost:8123/callback",
      state: "st",
      code_challenge: await port.sha256(verifier),
      code_challenge_method: "S256",
    });
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value };
    const post = event(`https://${SHELL}/oauth/authorize?${query}`, { method: "POST", cookies, dest: "empty" });
    const onward = await viewer(structuredClone(post));
    expect(callerIn(onward).kind).toBe("person");
    // Erga approved. The response function sees the request as the request function left it (no gate cookies: a real
    // distribution shows it so), and takes the caller from its sealed header.
    expect(onward.cookies["__Host-erga"]).toBeUndefined();
    const signed = await fn.response({
      context: post.context,
      request: onward,
      response: { statusCode: 200, headers: { [ASK]: { value: "code grant1" } }, cookies: {} },
    });
    expect(signed.statusCode).toBe(302);
    expect(signed.headers[ASK]).toBeUndefined();
    const code = new URL(signed.headers.location.value).searchParams.get("code")!;
    expect(code).toMatch(/^c\./);
    // The token endpoint: no body at the function, so on to the Lambda, which sends the body here again in a header.
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "claude-code",
      redirect_uri: "http://localhost:8123/callback",
      code_verifier: verifier,
      code,
    }).toString();
    const answer = await posted("/oauth/token", form, { "content-type": "application/x-www-form-urlencoded" });
    expect(answer.asked).toBe(1);
    expect(answer.statusCode).toBe(200);
    // The function's answer goes back as it is: a page of any origin may read it (CORS), and no cache keeps it.
    expect(answer.headers).toEqual({
      "cache-control": "no-store",
      "content-type": "application/json",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    });
    const tokens = JSON.parse(answer.body!);
    const mcp = await viewer(
      event(`https://${SHELL}/mcp`, { method: "POST", dest: "empty", headers: { authorization: `Bearer ${tokens.access_token}` } })
    );
    expect(callerIn(mcp)).toEqual({ kind: "agent", p: "sso", sub: "sub-ada", g: "grant1", x: expect.stringMatching(/^[\w-]{16}$/) });
    expect(mcp.headers.authorization).toBeUndefined();
    // The metadata is the agents' function's; any other address there is nothing.
    expect((await fn.agents(event(`https://${SHELL}/.well-known/oauth-authorization-server`))).statusCode).toBe(200);
    expect((await fn.agents(event(`https://${SHELL}/documents`))).statusCode).toBe(404);
  });

  test("the response function signs for the caller of the request's own proof, never for a caller's header from the viewer", async () => {
    const end = Math.floor(Date.now() / 1000) + 3600;
    const victim = { kind: "person", p: "sso", sub: "sub-root", email: "root@example.com", name: "Root", i: 1, e: end };
    const forged = {
      [CALLER]: Buffer.from(JSON.stringify(victim)).toString("base64url"),
      // A sealed caller with another key, and one with no seal: neither counts.
      "x-erga-wire": await seal(port, "another key, of 32 characters or more", "w", { c: victim }, end),
    };
    const asks = (request: unknown, ask: string) =>
      fn.response({
        context: { requestId: "cf-forged" },
        request,
        response: { statusCode: 200, headers: { [ASK]: { value: ask } }, cookies: {} },
      });
    // With no proof: no token, and no code.
    const nobody = event(`https://${SHELL}/tokens/new`, { method: "POST", dest: "empty", headers: forged });
    expect((await asks(nobody.request, `token grant9 ${end}`)).headers[TOKEN]).toBeUndefined();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "claude-code",
      redirect_uri: "http://localhost:8123/callback",
      code_challenge: await port.sha256("v".repeat(43)),
      code_challenge_method: "S256",
    });
    const authorize = event(`https://${SHELL}/oauth/authorize?${query}`, { method: "POST", dest: "empty", headers: forged });
    const refused = await asks(authorize.request, "code grant9");
    expect([refused.statusCode, refused.headers.location]).toEqual([200, undefined]);
    // With their own sign-in: a token for themselves, whatever the header says.
    const { done } = await signIn();
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value };
    const ada = event(`https://${SHELL}/tokens/new`, { method: "POST", dest: "empty", cookies, headers: forged });
    const token = (await asks(ada.request, `token grant9 ${end}`)).headers[TOKEN].value;
    expect(await open(port, KEY, "a", token, Date.now() / 1000)).toMatchObject({ sub: "sub-ada", g: "grant9" });
  });

  test("the token endpoint's POST with no body ends at the function: with the pass, a lost form is an empty one", async () => {
    const form = { "content-type": "application/x-www-form-urlencoded" };
    // A header with no value may be lost on the way (`lost` pretends that it is). The function still hears a body.
    for (const body of [undefined, "", " "])
      for (const lost of [false, true]) {
        const answer = await posted("/oauth/token", body, form, lost);
        expect([answer.statusCode, JSON.parse(answer.body!), answer.asked]).toEqual([400, { error: "unsupported_grant_type" }, 1]);
      }
  });

  test("a registration's JSON on several lines registers: the body goes to the function in base64url", async () => {
    const client = { client_name: "Claude Code (erga) é", redirect_uris: ["http://localhost:51234/callback"] };
    for (const body of [JSON.stringify(client), JSON.stringify(client, null, 2), `${JSON.stringify(client)}\r\n`]) {
      const answer = await posted("/oauth/register", body, { "content-type": "application/json" });
      expect(answer.statusCode).toBe(201);
      expect(JSON.parse(answer.body!)).toMatchObject({ client_name: client.client_name, redirect_uris: client.redirect_uris });
    }
  });

  test("a body counts as in a Worker: a form or JSON only, 8 KB at most, and never a header that a client wrote", async () => {
    const client = { client_name: "Claude Code", redirect_uris: ["http://localhost:51234/callback"] };
    const json = { "content-type": "application/json" };
    const none = async (path: string, body: string, headers: Record<string, string>) => {
      const answer = await posted(path, body, headers);
      return [answer.statusCode, JSON.parse(answer.body!).error];
    };
    expect(await none("/oauth/register", JSON.stringify(client), { "content-type": "text/plain" })).toEqual([
      400,
      "invalid_client_metadata",
    ]);
    expect(await none("/oauth/register", JSON.stringify(client), {})).toEqual([400, "invalid_client_metadata"]);
    expect(await none("/oauth/register", JSON.stringify({ ...client, more: "x".repeat(9000) }), json)).toEqual([
      400,
      "invalid_client_metadata",
    ]);
    const refresh = "grant_type=refresh_token&refresh_token=r.x.y&client_id=claude-code";
    expect(await none("/oauth/token", refresh, { "content-type": "text/plain" })).toEqual([400, "unsupported_grant_type"]);
    expect(
      await none("/oauth/token", `${refresh}&more=${"x".repeat(9000)}`, { "content-type": "application/x-www-form-urlencoded" })
    ).toEqual([400, "unsupported_grant_type"]);
    // A client's own header under the form's name, with a pass of its own making or with none: the function reads
    // neither, and sends the request on for its body without them.
    for (const pass of [
      undefined,
      "f.e30.forged",
      await seal(port, "another key, of 32 characters or more", "f", {}, Date.now() / 1000 + 60),
    ]) {
      const own = {
        ...json,
        "x-erga-form": Buffer.from(JSON.stringify(client)).toString("base64url"),
        ...(pass ? { "x-erga-exchange": pass } : {}),
      };
      const answer = await posted("/oauth/register", "", own);
      expect(answer.asked).toBe(1);
      expect(answer.first.headers["x-erga-form"]).toBeUndefined();
      expect(answer.first.headers["x-erga-exchange"].value).not.toBe(pass);
      expect([answer.statusCode, JSON.parse(answer.body!).error]).toEqual([400, "invalid_client_metadata"]);
      const plain = await posted("/oauth/register", "", { ...own, "x-erga-form": JSON.stringify(client) });
      expect([plain.asked, plain.statusCode]).toEqual([1, 400]);
    }
  });

  test("no header of the gate's own goes on as a client wrote it", async () => {
    const { done } = await signIn();
    const names = ["caller", "gate", "form", "token", "front", "private", "wire", "exchange", "identity"].map((n) => `x-erga-${n}`);
    const headers = Object.fromEntries(names.map((n) => [n, "written-by-the-client"]));
    const cookies = { "__Host-erga": done.cookies["__Host-erga"].value };
    for (const e of [
      event(`https://${SHELL}/documents`, { cookies, headers }),
      event(`https://${SHELL}/oauth/token`, { method: "POST", dest: "empty", headers: { ...headers, "content-type": "application/json" } }),
    ]) {
      const on = await viewer(e);
      expect(on.statusCode).toBeUndefined();
      expect(names.filter((n) => on.headers[n] && on.headers[n].value == "written-by-the-client")).toEqual([]);
    }
  });

  test("a signed-in person's next page sets no member cookie again; a page that came with none gets one", async () => {
    const { done } = await signIn();
    const shell = { "__Host-erga": done.cookies["__Host-erga"].value };
    // The response function's event has the request as the request function left it: without the gate's cookies.
    const page = async (cookies: Record<string, string>) => {
      const e = event(`https://${SHELL}/documents`, { cookies });
      const on = await viewer(e);
      expect(on.cookies["__Host-erga"]).toBeUndefined();
      return fn.response({ context: e.context, request: on, response: { statusCode: 200, headers: {}, cookies: {} } });
    };
    expect((await page({ ...shell, "__Host-vouch": done.cookies["__Host-vouch"].value })).cookies).toEqual({});
    expect(Object.keys((await page(shell)).cookies)).toEqual(["__Host-vouch"]);
  });

  test("a person's page with no member cookie gets one again: the response function sets the cookie that the core asks for", async () => {
    const { done } = await signIn();
    const shell = { "__Host-erga": done.cookies["__Host-erga"].value };
    const answered = (e: ReturnType<typeof event>, ask?: string, f = fn.response) =>
      f({ ...e, response: { statusCode: 200, headers: ask ? { [ASK]: { value: ask } } : {}, cookies: {} } });
    // The browser lost its member cookie only (or never had one): its next page of the shell brings it back.
    const page = await answered(event(`https://${SHELL}/documents`, { cookies: shell }));
    expect(Object.keys(page.cookies)).toEqual(["__Host-vouch"]);
    expect(page.cookies["__Host-vouch"].attributes).toMatch(/^Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=None; Partitioned$/);
    expect(await open(port, KEY, "m", page.cookies["__Host-vouch"].value, Date.now() / 1000)).not.toBeNull();
    // Content under the shell's host: the one member cookie, for the shell's domain. Without it no document opens there.
    const near = await load("response", { ...settings, content: `pages.${SHELL}` }, "response-near");
    const one = await answered(event(`https://${SHELL}/documents`, { cookies: shell }), undefined, near);
    expect(one.cookies.member.attributes).toMatch(new RegExp(`^Path=/; Max-Age=\\d+; HttpOnly; Domain=${SHELL}; Secure; SameSite=Lax$`));
    // A service worker's navigation fetch (Sec-Fetch-Dest: empty with Sec-Fetch-Mode: navigate or Accept: text/html)
    // also restores a missing member cookie.
    for (const headers of [
      { "sec-fetch-mode": "navigate" },
      { "sec-fetch-mode": "same-origin", accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    ] as Record<string, string>[]) {
      const sw = await answered(event(`https://${SHELL}/documents`, { cookies: shell, dest: "empty", headers }));
      expect(Object.keys(sw.cookies)).toEqual(["__Host-vouch"]);
    }
    // None: with the cookie; for a script's request; for nobody, whatever header names a caller; on a document's host.
    const forged = {
      [CALLER]: Buffer.from(JSON.stringify({ kind: "person", sub: "sub-ada", e: Date.now() / 1000 + 60 })).toString("base64url"),
    };
    for (const e of [
      event(`https://${SHELL}/documents`, { cookies: { ...shell, "__Host-vouch": page.cookies["__Host-vouch"].value } }),
      event(`https://${SHELL}/api/news`, { cookies: shell, dest: "empty" }),
      event(`https://${SHELL}/documents`, { headers: forged }),
      event(PAGE, { cookies: shell, dest: "iframe", headers: forged }),
    ])
      expect((await answered(e)).cookies).toEqual({});
    // An answer that signs out only ends the cookies.
    const out = await answered(event(`https://${SHELL}/documents`, { cookies: shell }), "out");
    expect(out.cookies["__Host-vouch"].attributes).toContain("Max-Age=0");
  });

  test("sign-out: the mark and the next sign-in's question, the tab's steps, and the issuer's own sign-out from the response function alone", async () => {
    const { done } = await signIn();
    const shell = { "__Host-erga": done.cookies["__Host-erga"].value };
    const answered = (e: ReturnType<typeof event>, ask: string, f = fn.response) =>
      f({ ...e, response: { statusCode: 200, headers: { [ASK]: { value: ask } }, cookies: {} } });
    // Erga's answer asks "out": the cookies end, and the browser keeps the mark that it signed out.
    const out = await answered(event(`https://${SHELL}/auth/logout`, { method: "POST", cookies: shell }), "out");
    expect(out.cookies["__Host-out"]).toEqual({ value: "1", attributes: "Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax" });
    expect(out.cookies["__Host-erga"].attributes).toContain("Max-Age=0");
    // The tab at the documents' site: its cookies end there, and it goes on to the sign-out's end.
    const tab = await viewer(event(`https://accept.${CONTENT}/_edge/sign-out`));
    expect([tab.statusCode, tab.headers.location.value]).toEqual([302, `https://${SHELL}/auth/signed-out?end`]);
    expect(Object.keys(tab.cookies)).toEqual(["member", "nonce"]);
    for (const name of ["member", "nonce"]) expect(tab.cookies[name].attributes).toContain("Max-Age=0");
    // The sign-out's end goes on to Erga with nobody; any other page of the app starts a sign-in.
    const at = event(`https://${SHELL}/auth/signed-out?end`);
    const onward = await viewer(at);
    expect([onward.statusCode, callerIn(onward)]).toEqual([undefined, { kind: "none" }]);
    expect((await viewer(event(`https://${SHELL}/auth/logout`))).statusCode).toBe(302);
    // An issuer with no sign-out of its own: Erga's page is the answer.
    const page = await answered(event(`https://${SHELL}/auth/signed-out?end`), "end");
    expect([page.statusCode, page.headers.location, page.headers[ASK]]).toEqual([200, undefined, undefined]);
    // One that publishes it: the response function sends the tab there, and back to the page.
    const END = "https://idp.example.com/logout";
    const withEnd = {
      ...settings,
      idp: { sso: { authorize: IDP.authorize, client: IDP.client, scope: "openid email profile", end: END } },
    };
    const ended = await answered(event(`https://${SHELL}/auth/signed-out?end`), "end", await load("response", withEnd, "response-end"));
    expect([ended.statusCode, ended.headers.location.value]).toEqual([
      302,
      `${END}?client_id=${IDP.client}&post_logout_redirect_uri=${encodeURIComponent(`https://${SHELL}/auth/signed-out`)}`,
    ]);
    // (Only that function's code carries the address: the others have no room for it.)
    for (const part of PARTS) expect((await buildFunction(part, withEnd)).includes(END)).toBe(part == "response");
    // The next sign-in asks the issuer which account, and a sign-in ends the mark.
    const prompt = async (cookies: Record<string, string>) =>
      new URL((await viewer(event(`https://${SHELL}/_edge/sign-in`, { cookies }))).headers.location.value).searchParams.get("prompt");
    expect([await prompt({}), await prompt({ "__Host-out": "1" })]).toEqual([null, "select_account"]);
    expect(done.cookies["__Host-out"]).toEqual({ value: "", attributes: "Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
  });

  test("a document's answer asks the gate nothing", async () => {
    const out = await fn.response({
      ...event(PAGE, { dest: "iframe" }),
      response: { statusCode: 200, headers: { [ASK]: { value: "out" } }, cookies: {} },
    });
    expect(out.cookies).toEqual({});
    expect(out.headers[ASK]).toBeUndefined();
  });

  test("SSO blocks unauthenticated /llms.txt and /bridge/* and refuses direct /oauth/refresh without a gate check pass", async () => {
    const { done } = await signIn();
    const shell = { "__Host-erga": done.cookies["__Host-erga"].value };
    for (const p of ["/llms.txt", "/bridge/install.sh", "/bridge/latest.json", "/bridge/bridge.js"]) {
      expect((await viewer(event(`https://${SHELL}${p}`, { dest: "empty" }))).statusCode).toBe(401);
      expect((await viewer(event(`https://${SHELL}${p}`, { dest: "document" }))).statusCode).toBe(302);
    }
    const bearer = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, Math.floor(Date.now() / 1000) + 60);
    // Neither an agent Bearer token nor a browser shell cookie may hit POST /oauth/refresh directly.
    expect(
      (
        await viewer(
          event(`https://${SHELL}/oauth/refresh`, { method: "POST", dest: "empty", headers: { authorization: `Bearer ${bearer}` } })
        )
      ).statusCode
    ).toBe(401);
    expect((await viewer(event(`https://${SHELL}/oauth/refresh`, { method: "POST", dest: "empty", cookies: shell }))).statusCode).toBe(401);
    // A gate-sealed "q" pass is refused everywhere except POST /oauth/refresh.
    const qPass = await seal(port, KEY, "q", { p: "sso", sub: "sub-ada", g: "g1" }, Math.floor(Date.now() / 1000) + 60);
    expect(
      (await viewer(event(`https://${SHELL}/mcp`, { method: "POST", dest: "empty", headers: { authorization: `Bearer ${qPass}` } })))
        .statusCode
    ).toBe(401);
    const okRefresh = await viewer(
      event(`https://${SHELL}/oauth/refresh`, { method: "POST", dest: "empty", headers: { authorization: `Bearer ${qPass}` } })
    );
    expect(okRefresh.statusCode).toBeUndefined();
    expect(callerIn(okRefresh)).toEqual({ kind: "agent", p: "sso", sub: "sub-ada", g: "g1" });
  });

  test("built CloudFront Functions enforce agents: off and agents: bridge (Bearer rejection, pasted token refusal, OAuth 404)", async () => {
    const { done } = await signIn();
    const shell = { "__Host-erga": done.cookies["__Host-erga"].value };
    const bearer = await seal(port, KEY, "a", { p: "sso", sub: "sub-ada", g: "g1" }, Math.floor(Date.now() / 1000) + 60);

    const offCfg: Omit<Config, "key"> = { ...settings, agents: "off" };
    const offReq = await load("request", offCfg, "request-off");
    const offRes = await load("response", offCfg, "response-off");
    const offAg = await load("agents", offCfg, "agents-off");
    // Valid Bearer rejected 401; OAuth metadata 404; /mcp and /tokens/new 404 for signed-in human; after("token") refused.
    expect(
      (await offReq(event(`https://${SHELL}/api/tools`, { dest: "empty", headers: { authorization: `Bearer ${bearer}` } }))).statusCode
    ).toBe(401);
    expect((await offAg(event(`https://${SHELL}/.well-known/oauth-authorization-server`, { dest: "empty" }))).statusCode).toBe(404);
    expect((await offReq(event(`https://${SHELL}/mcp`, { method: "POST", dest: "empty", cookies: shell }))).statusCode).toBe(404);
    expect((await offReq(event(`https://${SHELL}/tokens/new`, { method: "POST", dest: "empty", cookies: shell }))).statusCode).toBe(404);
    const offMint = await offRes({
      ...event(`https://${SHELL}/tokens/new`, {
        method: "POST",
        dest: "empty",
        cookies: shell,
        headers: { "sec-fetch-site": "same-origin" },
      }),
      response: { statusCode: 200, headers: { [ASK]: { value: `token g1 ${Math.floor(Date.now() / 1000) + 3600}` } }, cookies: {} },
    });
    expect(offMint.headers[TOKEN]).toBeUndefined();

    const bridgeCfg: Omit<Config, "key"> = { ...settings, agents: "bridge" };
    const bridgeReq = await load("request", bridgeCfg, "request-bridge");
    const bridgeRes = await load("response", bridgeCfg, "response-bridge");
    const bridgeAg = await load("agents", bridgeCfg, "agents-bridge");
    // OAuth endpoints 404, but Bearer passes and pasted token mints.
    expect((await bridgeAg(event(`https://${SHELL}/.well-known/oauth-authorization-server`, { dest: "empty" }))).statusCode).toBe(404);
    expect((await bridgeReq(event(`https://${SHELL}/oauth/authorize`, { dest: "document", cookies: shell }))).statusCode).toBe(404);
    const bridgeBearer = await bridgeReq(
      event(`https://${SHELL}/mcp`, { method: "POST", dest: "empty", headers: { authorization: `Bearer ${bearer}` } })
    );
    expect(bridgeBearer.statusCode).toBeUndefined();
    expect(callerIn(bridgeBearer)).toEqual({ kind: "agent", p: "sso", sub: "sub-ada", g: "g1" });
    const bridgeMint = await bridgeRes({
      ...event(`https://${SHELL}/tokens/new`, {
        method: "POST",
        dest: "empty",
        cookies: shell,
        headers: { "sec-fetch-site": "same-origin" },
      }),
      response: { statusCode: 200, headers: { [ASK]: { value: `token g1 ${Math.floor(Date.now() / 1000) + 3600}` } }, cookies: {} },
    });
    expect(bridgeMint.headers[TOKEN]?.value).toStartWith("a.");
  });
});
