// What the properties, the attackers' moves, the parity checks and the journeys share: a check's form, the deployments
// that each runs on, and a person's and an agent's ordinary steps in a world (world.ts).
//
// A check is general: it says what must hold (a requirement, an RFC's rule), then tries every deployment and every
// variant that it can make. It names no bug. What it finds is in `saw`; bugs.ts says which bug each failure is.

import { ALB_HEADER, type Alb, fromAlb } from "../../../../gate/alb.ts";
import { ASK, REFRESH } from "../../../../gate/core.ts";
import { readCaller } from "../../../../gate/mounts/web.ts";
import { webPort } from "../../../../gate/port.ts";
import { fromPrivate, PRIVATE } from "../../../../gate/private.ts";
import { APP, MODES, modeKey, VERIFIER, WHOLE } from "./situations.ts";
import type { Setup } from "./vocabulary.ts";
import { Browser, clockBack, type Visit, World, type WorldOptions } from "./world.ts";

export interface Outcome {
  /** The property holds, the move is defended, the mounts agree, the journey ends where it should. */
  ok: boolean;
  /** What was observed, in a line or a few. */
  saw: string;
  /** How many cases the check tried, and how many of them failed. */
  tried: number;
  failed: number;
  /** The cases that failed, by a short name: bugs.ts and the tests read these. */
  failures: string[];
}
export interface Check {
  id: string;
  kind: "property" | "attacker" | "parity" | "journey";
  title: string;
  /** The requirement, the RFC section or the threat that it comes from. */
  why: string;
  run: () => Promise<Outcome>;
}

/** Every deployment in the Worker. */
export const DEPLOYED: readonly [Setup, WorldOptions][] = MODES.map((m) => [m, {}] as [Setup, WorldOptions]);
export const MEMBERS_ONLY = DEPLOYED.filter(([m]) => !m.open);

export async function worldOf(m: Setup, o: WorldOptions = {}): Promise<World> {
  clockBack();
  return new World(m, o);
}

/** The outcome of cases: each a name and what went wrong ("" for none). */
export function outcomeOf(cases: [string, string][], held = "held in every case"): Outcome {
  const bad = cases.filter(([, wrong]) => wrong);
  return {
    ok: !bad.length,
    tried: cases.length,
    failed: bad.length,
    failures: bad.map(([name]) => name),
    saw: bad.length ? bad.map(([name, wrong]) => `${name}: ${wrong}`).join("\n") : `${held} (${cases.length})`,
  };
}

/** A new browser, signed in as a person does it. Open deployments: by the provider's button on Erga's page. */
export async function signedIn(w: World): Promise<Browser> {
  const b = new Browser(w);
  await signIn(b);
  return b;
}
export const signIn = (b: Browser): Promise<Visit> =>
  b.go(
    b.world.m.open && b.world.m.idp == "oidc"
      ? `${b.world.origin()}/_edge/sign-in?idp=github&next=/documents`
      : `${b.world.origin()}/documents`
  );

/** The app's own page, which holds a document's frame. */
export const appPage = (w: World) => `${w.origin()}/documents`;
/** A document in the app's frame, and in a tab of its own. */
export const frameDoc = (b: Browser, o: { top?: string } = {}) => b.go(b.world.doc(), { frame: o.top ?? appPage(b.world) });
export const tabDoc = (b: Browser) => b.go(b.world.doc());

/** Erga served the request (2xx) to a caller that is somebody. */
export const served = (v: Visit) => v.status >= 200 && v.status < 300 && !!v.who && v.who != "none";

const FORM = { "content-type": "application/x-www-form-urlencoded" };
export const post = (w: World, path: string, body: string, headers: Record<string, string> = FORM) =>
  w.fetch(new Request(`${w.origin()}${path}`, { method: "POST", headers, body }));

export interface Tokens {
  client: string;
  code: string;
  access: string;
  refresh: string;
}
/** An agent's app gets a token, with the person's approval in `b` (the gate's own OAuth server: not behind Access). */
export async function agentTokens(b: Browser): Promise<Tokens> {
  const w = b.world;
  const reg = await post(w, "/oauth/register", JSON.stringify({ redirect_uris: [APP], client_name: "Claude Code (erga)" }), {
    "content-type": "application/json",
  });
  const client = ((await reg.json()) as { client_id: string }).client_id;
  const page = `${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: client })}`;
  await b.go(page);
  const yes = await b.go(page, { method: "POST", from: page, body: "approve=1", headers: FORM, follow: false });
  const code = new URL(yes.next ?? "http://none/").searchParams.get("code") ?? "";
  const got = (await (await post(w, "/oauth/token", codeForm(client, code))).json()) as { access_token?: string; refresh_token?: string };
  return { client, code, access: got.access_token ?? "", refresh: got.refresh_token ?? "" };
}
export const codeForm = (client: string, code: string, more: Record<string, string> = {}) =>
  new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: VERIFIER,
    redirect_uri: APP,
    client_id: client,
    ...more,
  }).toString();
export const refreshForm = (client: string, refresh: string) =>
  new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: client }).toString();

export const nameOf = (w: World) => w.name;
export { modeKey };

const ALB_SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef";
const ALB_ISSUER = "https://idp.example.com";
const ALB_CLIENT = "alb-client";
const ALB_KID = "kid-model-1";
const MODEL_PRIV_KEY = "model-private-agent-listener-key-at-least-32-chars";
const MODEL_EDGE_KEY = "model-edge-signing-key-at-least-32-chars-0123456789";

let cachedModelAlb: Promise<{ alb: Alb; ask: typeof fetch; sign: () => Promise<string> }> | null = null;
function modelAlbFixture() {
  return (cachedModelAlb ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString("base64")}\n-----END PUBLIC KEY-----\n`;
    const ask = (async () => new Response(pem, { status: 200 })) as unknown as typeof fetch;
    const alb: Alb = { signer: ALB_SIGNER, issuer: ALB_ISSUER, client: ALB_CLIENT };
    const sign = async () => {
      const head = Buffer.from(
        JSON.stringify({
          alg: "ES256",
          kid: ALB_KID,
          signer: ALB_SIGNER,
          iss: ALB_ISSUER,
          client: ALB_CLIENT,
          exp: Math.floor(Date.now() / 1000) + 86400,
        })
      ).toString("base64url");
      const body = Buffer.from(JSON.stringify({ sub: "ada", email: "ada@example.com", email_verified: true, name: "Ada" })).toString(
        "base64url"
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`))
      );
      return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
    };
    return { alb, ask, sign };
  })());
}

/** Shared AWS ALB + PrivateLink (`fromAlb` + `fromPrivate`) harness for gate-model journeys and parity checks. */
export async function makeAlbPrivateHarness(o: {
  shell: string;
  privateHost: string;
  redirects: readonly string[];
  trustedRedirects: readonly string[];
}) {
  const { alb, ask, sign } = await modelAlbFixture();
  const jwt = await sign();
  const upstream = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const caller = readCaller(request, webPort);
    const ans = (status: number, askVal?: string) =>
      new Response(JSON.stringify({ erga: true, who: caller.kind }), {
        status,
        headers: { "content-type": "application/json", "x-erga-stub": caller.kind, ...(askVal ? { [ASK]: askVal } : {}) },
      });
    if (url.pathname == REFRESH && request.method == "POST") return caller.kind == "agent" ? ans(200, "refresh") : ans(401);
    if (
      url.pathname == "/oauth/authorize" &&
      request.method == "GET" &&
      caller.kind == "person" &&
      !/^(i?frame|object|embed|fencedframe)$/.test(request.headers.get("sec-fetch-dest") ?? "") &&
      o.trustedRedirects.includes(url.searchParams.get("redirect_uri") ?? "")
    )
      return ans(200, "code grant-priv");
    if (request.method == "POST" && url.pathname == "/oauth/authorize" && caller.kind == "person") {
      const body = await request.text();
      return ans(200, body.includes("deny") ? "deny" : "code grant-priv");
    }
    return ans(200);
  };
  const albFetch = (request: Request) =>
    fromAlb(
      request,
      {
        alb,
        shell: o.shell,
        ask,
        privateHost: o.privateHost,
        redirects: o.redirects,
        trustedRedirects: o.trustedRedirects,
        edgeKey: () => MODEL_EDGE_KEY,
      },
      upstream
    );
  const privFetch = (request: Request) => {
    const headers = new Headers(request.headers);
    headers.set(PRIVATE, MODEL_PRIV_KEY);
    return fromPrivate(
      new Request(request, { headers }),
      { shell: o.shell, host: o.privateHost, key: MODEL_PRIV_KEY, edgeKey: () => MODEL_EDGE_KEY, redirects: o.redirects },
      upstream
    );
  };
  return { albFetch, privFetch, jwt, albHeader: ALB_HEADER };
}
