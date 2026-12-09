// A whole deployment to drive as a client does: the gate in its real mount, a pretend Erga behind it, a pretend
// identity provider (and Cloudflare Access) in front, and a browser that keeps cookies as a browser does.
//
// The gate's side is the real code: the Worker's mount (gate/mounts/web.ts, `handle`), or the four CloudFront functions
// and the Lambda as gate/build.ts builds them (cloudfront.ts). What is pretend is what the gate does not own:
//
//   Erga       answers every request with who the gate said calls. It keeps Erga's own rules that matter here: a
//              person's POST counts only from the shell's own pages (the Origin checks in server/); a sign-in from
//              before its person signed out (in another browser) gets nothing, and its page is sent to end the
//              browser's cookies and sign in again; an agent whose grant is revoked gets nothing (server/identity/
//              admit.ts). The gate keeps no list of people. Document hosts hold zero credentials and forward as nobody.
//   provider   sends the browser back to the callback with a code, or with an error. Its own sign-out (/logout) sends
//              the browser back where the request says.
//   Access     in front of the shell's host: lets through only a request with its own sign-in, except the paths that
//              the deploy opens (core.ts, ACCESS_OPEN). Its proof says when it was issued, and its own sign-out comes
//              back to the address that the request names (`returnTo`). (A model of a service that is not ours.)
//
// The browser's cookie rules are RFC 6265bis and CHIPS: host-only and Domain cookies, Path, the __Host- prefix,
// SameSite, Partitioned (kept by the top-level site), and a script's document.cookie (never HttpOnly).

import {
  ACCESS_OPEN,
  ACCESS_SIGN_OUT,
  type AgentMode,
  ASK,
  CALLER,
  type Caller,
  type Config,
  type Identity,
  REFRESH,
} from "../../../../gate/core.ts";
import { handle, type Mount } from "../../../../gate/mounts/web.ts";
import { oidcExchange } from "../../../../gate/oidc.ts";
import { webPort } from "../../../../gate/port.ts";
import { ADA, configOf, hopOf, ISSUER, modeKey } from "./situations.ts";
import type { Setup } from "./vocabulary.ts";

export const IDP = { issuer: "https://idp.example.com", authorize: ISSUER, token: "https://idp.example.com/token", client: "client-1" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

// ---------------------------------------------------------------- the clock

let skew = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + skew;
/** Time passes, for the gate and for the browser. */
export const wait = (seconds: number) => {
  skew += seconds * 1000;
};
export const clockBack = () => {
  skew = 0;
};

// ---------------------------------------------------------------- the deployment

export interface Reached {
  method: string;
  host: string;
  path: string;
  caller: Caller;
  /** The request's headers and cookie names, as Erga got them. */
  headers: Record<string, string>;
  cookies: string[];
}

export interface WorldOptions {
  /** Which mount runs the gate. "cloudfront": members only, OIDC (the only deployment that has it). */
  mount?: "worker" | "cloudfront";
  agents?: AgentMode;
  /** Erga checks a person's POST's Origin itself (it does). Off: what the gate alone lets through. */
  ergaChecksOrigin?: boolean;
  config?: Partial<Config>;
}

export class World {
  readonly c: Config;
  readonly name: string;
  readonly mount: "worker" | "cloudfront";
  /** When each person last signed out (ms): Erga refuses a sign-in made until then. */
  readonly sessionsEnded = new Map<string, number>();
  /** The agent grants revoked in Erga (behind Access: the OAuth clients whose grant is). */
  readonly revokedGrants = new Set<string>();
  /** The number of the grant that Erga gives an approval now: a revoked grant's ID is never given again. */
  private grants = 7;
  /** What the provider answers a sign-in with. */
  idp: "code" | "error" | "badcode" = "code";
  /** The seconds that a person takes at the provider's page. */
  slow = 0;
  /** Every Set-Cookie line that an answer carried, with the host that sent it. */
  readonly cookiesSet: { host: string; line: string }[] = [];
  /** Every request that reached Erga. */
  readonly reached: Reached[] = [];
  /** The CloudFront functions' answer to a request (cloudfront.ts sets it). */
  front?: (request: Request) => Promise<Response>;

  constructor(
    readonly m: Setup,
    readonly o: WorldOptions = {}
  ) {
    this.mount = o.mount ?? "worker";
    this.c = { ...configOf(m), agents: o.agents ?? "oauth", ...o.config };
    // The CloudFront gate names no health path: there the machine asks itself (core.ts, Config.health).
    if (this.mount == "cloudfront") delete this.c.health;
    this.name = `${modeKey(m)}${this.mount == "cloudfront" ? " on CloudFront" : ""}${o.agents && o.agents != "oauth" ? `, agents=${o.agents}` : ""}`;
  }

  /** As new, for a test that uses a world again: nobody signed out, and no grant is revoked. */
  forget() {
    this.sessionsEnded.clear();
    this.revokedGrants.clear();
    this.grants = 7;
  }
  /** The grant of a person's approval now. */
  get grant() {
    return `g${this.grants}`;
  }
  /**
   * A person signs out, in another browser (server/identity/sign-in.ts, `signOut`): every sign-in of theirs made until
   * now is ended. Nobody is banned: a sign-in made after it counts. Their agents' grants stay.
   */
  signOutElsewhere(sub: string) {
    this.sessionsEnded.set(sub, Date.now());
  }
  /** The person revokes their agents' grants (Settings): the grant of their approval until now, and their Access client's. */
  revokeGrants() {
    this.revokedGrants.add(this.grant).add(ACCESS_CLIENT);
    this.grants++;
  }
  origin(host = this.c.shell) {
    return `https://${host}`;
  }
  doc(path = "/ada/notes/index.html") {
    return `https://abc12345-ada.${this.c.content}${path}`;
  }

  /** The provider's token endpoint: it trades the code "good". */
  readonly issuer: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body));
    if (String(input) != IDP.token || form.get("code") != "good" || !form.get("code_verifier")) return new Response("{}", { status: 400 });
    const claims = {
      iss: IDP.issuer,
      aud: IDP.client,
      exp: Date.now() / 1000 + 300,
      sub: ADA.sub,
      email: ADA.email,
      email_verified: true,
      name: ADA.name,
    };
    return Response.json({ id_token: `${b64({ alg: "RS256" })}.${b64(claims)}.sig` });
  }) as typeof fetch;

  /** Erga: see the top. */
  readonly erga = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    let caller: Caller = { kind: "none" };
    try {
      caller = JSON.parse(Buffer.from(request.headers.get(CALLER) ?? "", "base64url").toString());
    } catch {}
    const cookies = (request.headers.get("cookie") ?? "")
      .split(";")
      .map((p) => p.split("=")[0].trim())
      .filter(Boolean);
    this.reached.push({
      method: request.method,
      host: url.host,
      path: url.pathname,
      caller,
      headers: Object.fromEntries(request.headers),
      cookies,
    });
    const answer = (status: number, ask?: string) =>
      new Response(
        JSON.stringify({
          erga: true,
          who: caller.kind,
          sub: caller.kind == "person" || caller.kind == "agent" ? caller.sub : "",
          path: url.pathname,
        }),
        {
          status,
          headers: { "content-type": "application/json", "x-erga-stub": caller.kind, ...(ask ? { [ASK]: ask } : {}) },
        }
      );
    // A sign-in from before its person's sign-out (server/identity/admit.ts, `signedOut`): a page goes to end the
    // browser's cookies (behind Access: by Access's own sign-out, and back) and comes again; anything else is refused.
    if (caller.kind == "person" && caller.i <= (this.sessionsEnded.get(caller.sub) ?? -1)) {
      const page = request.method == "GET" && /^(document|iframe|frame)$/.test(request.headers.get("sec-fetch-dest") ?? "");
      if (!page) return answer(401);
      const here = url.pathname + url.search;
      const location = this.c.idp == "access" ? `${ACCESS_SIGN_OUT}?returnTo=${encodeURIComponent(url.origin + here)}` : here;
      return new Response(null, { status: 302, headers: { location, ...(this.c.idp == "access" ? {} : { [ASK]: "out" }) } });
    }
    // An agent whose grant is revoked is nobody, whatever it asks.
    if (caller.kind == "agent" && this.revokedGrants.has(caller.c ?? caller.g)) return answer(401);
    if (url.pathname == REFRESH && request.method == "POST") return caller.kind == "agent" ? answer(200, "refresh") : answer(401);
    if (url.pathname == "/auth/sign-out") return answer(200, "out");
    // Deploy-trusted redirect on top-level GET /oauth/authorize silently asks the gate for a code.
    if (
      url.pathname == "/oauth/authorize" &&
      request.method == "GET" &&
      caller.kind == "person" &&
      !/^(i?frame|object|embed|fencedframe)$/.test(request.headers.get("sec-fetch-dest") ?? "") &&
      this.c.trustedRedirects?.includes(url.searchParams.get("redirect_uri") ?? "")
    )
      return answer(200, `code ${this.grant}`);
    if (request.method != "POST" || caller.kind != "person") return answer(200);
    if (this.o.ergaChecksOrigin !== false && request.headers.get("origin") != url.origin) return answer(403);
    const body = await request.text();
    if (url.pathname == "/oauth/authorize") return answer(200, body.includes("deny") ? "deny" : `code ${this.grant}`);
    if (url.pathname == "/settings/tokens") return answer(200, `token ${this.grant} ${Math.floor(Date.now() / 1000) + 3600}`);
    return answer(200);
  };

  /** The Worker's mount, as server/identity/mount.ts makes it. */
  get mounted(): Mount {
    const access = this.c.idp == "access";
    return {
      config: () => this.c,
      port: webPort,
      exchange: async (x) => {
        // Members only: the gate's own exchange (gate/sso.ts). Open: Erga's own entry for the provider, which trades
        // nothing for a callback that names another issuer than Google's, and does not read the name in GitHub's
        // (GitHub publishes none: server/identity/sign-in.ts).
        const identity: Identity | null = this.m.open
          ? x.code == "good" && (x.idp != "google" || x.iss == null || x.iss == "https://accounts.google.com")
            ? { ...ADA, p: x.idp }
            : null
          : await oidcExchange("sso", { ...IDP, secret: "idp-secret" }, x, this.issuer);
        return identity ? { identity } : new Response("Sign-in didn't work. Try again.", { status: 400 });
      },
      ...(access ? { access: async (r: Request) => accessProof(r.headers.get("cf-access-jwt-assertion")) } : {}),
      upstream: this.erga,
    };
  }

  /** A request from the internet: through Access where it is in front, then the gate in its mount. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin == IDP.issuer) return this.provider(url);
    if (this.c.idp == "access" && url.host == this.c.shell) {
      const through = accessFront(request, url);
      if (through instanceof Response) return through;
      request = through;
    }
    const answer = await (this.mount == "cloudfront" ? this.front!(request) : handle(request, this.mounted));
    for (const line of answer.headers.getSetCookie()) this.cookiesSet.push({ host: url.host, line });
    return answer;
  }

  /** The provider's sign-in page: straight back to the callback. */
  provider(url: URL): Response {
    // Its own sign-out (end_session_endpoint): back to the address that the request names.
    if (url.pathname == "/logout")
      return new Response(null, { status: 302, headers: { location: url.searchParams.get("post_logout_redirect_uri") ?? this.origin() } });
    const back = new URL(url.searchParams.get("redirect_uri") ?? `${this.origin()}/_edge/callback`);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    if (this.slow) wait(this.slow);
    if (this.idp == "error") back.searchParams.set("error", "access_denied");
    else back.searchParams.set("code", this.idp == "code" ? "good" : "bad");
    return new Response(null, { status: 302, headers: { location: back.href } });
  }
}

// ---------------------------------------------------------------- Cloudflare Access, in front (a model)

const ACCESS_COOKIE = "CF_Authorization";
/** The OAuth client of the person's app, behind Access (Access Managed OAuth). */
const ACCESS_CLIENT = "client-app";
/**
 * Access's proof, as the mount's check gives it: a person's ("ada.<when Access issued it, ms>"), or an OAuth client's
 * for the person.
 */
const accessProof = (value: string | null) => {
  const issued = /^ada\.(\d+)$/.exec(value ?? "")?.[1];
  const e = Math.floor(Date.now() / 1000) + 3600;
  if (issued) return { ...ADA, p: "access", e, i: Number(issued) };
  return value == "ada-agent" ? { ...ADA, p: "access", e, oauthClient: ACCESS_CLIENT } : null;
};

/** Access's answer itself, or the request on to the gate with Access's proof in its header. */
function accessFront(request: Request, url: URL): Request | Response {
  const headers = new Headers(request.headers);
  headers.delete("cf-access-jwt-assertion");
  const cookie = /(?:^|;\s*)CF_Authorization=([^;]*)/.exec(headers.get("cookie") ?? "")?.[1];
  const bearer = /^Bearer\s+(access-\S+)$/.exec(headers.get("authorization") ?? "")?.[1];
  const proof = /^ada\.\d+$/.test(cookie ?? "") ? cookie! : bearer == "access-agent-token" ? "ada-agent" : null;
  // Access's own sign-out, which Cloudflare answers before the gate: its sign-in in this browser ends. With
  // `returnTo` (an address of this application: Cloudflare's session management docs) the browser comes back after.
  if (url.pathname == ACCESS_SIGN_OUT) {
    const end = `${ACCESS_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
    const back = url.searchParams.get("returnTo");
    return back && new URL(back, url).host == url.host
      ? new Response(null, { status: 302, headers: { location: back, "set-cookie": end } })
      : new Response("Access: signed out.", { headers: { "set-cookie": end } });
  }
  if (proof) headers.set("cf-access-jwt-assertion", proof);
  else if (!ACCESS_OPEN.includes(url.pathname)) {
    // No sign-in at Access: a page signs in there and comes back; anything else is refused before the gate.
    const page = request.method == "GET" && /^(document|iframe)$/.test(headers.get("sec-fetch-dest") ?? "");
    if (!page) return new Response("Access: sign in first.", { status: 401 });
    if (headers.get("sec-fetch-dest") == "iframe") return new Response("Access: sign in first.", { status: 401 });
    return new Response(null, {
      status: 302,
      headers: { location: url.href, "set-cookie": `${ACCESS_COOKIE}=ada.${Date.now()}; Path=/; HttpOnly; Secure; SameSite=Lax` },
    });
  }
  return new Request(request, { headers });
}

// ---------------------------------------------------------------- the browser

/** The site of a host: its last two labels (the hosts here are under example.com, example.net, example.org and .example). */
export const siteOf = (host: string) => host.split(":")[0].split(".").slice(-2).join(".");

interface Kept {
  name: string;
  value: string;
  /** The host that set it, and the Domain it named (else it is the host's only). */
  host: string;
  domain?: string;
  path: string;
  sameSite: "Lax" | "None" | "Strict";
  httpOnly: boolean;
  /** Partitioned: the top-level site it was set under. */
  partition?: string;
  ends: number;
}

export interface Step {
  url: string;
  method: string;
  status: number;
  /** Who Erga heard, where the request reached it. */
  who?: string;
  set: string[];
}

export interface Visit {
  status: number;
  url: string;
  steps: Step[];
  /** The browser came to an address again, holding the same cookies: it would go round for ever. */
  looped: boolean;
  /** Who Erga heard at the end, where the last request reached it. */
  who?: string;
  body: string;
  headers: Headers;
  /** Where the browser would go next, when it was told not to follow. */
  next?: string;
}

export interface Going {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** A frame's document, and the address of the page at the top that holds it. */
  frame?: string;
  /** A script's request (fetch), from this page. */
  script?: string;
  /** The page that the person clicked a link or sent a form on. None: the person typed the address. */
  from?: string;
  max?: number;
  /** false: stop at the first answer (`Visit.next` is where it would go). */
  follow?: boolean;
}

export class Browser {
  jar: Kept[] = [];
  /** A browser that keeps no cookie of another site in a frame unless it is Partitioned (Safari, Firefox; Chrome's own setting). */
  blocksThirdParty = false;

  constructor(readonly world: World) {}

  /** The cookies of one name that the browser holds, for any host. */
  has(name: string) {
    const now = Date.now();
    return this.jar.filter((k) => k.name == name && k.ends > now);
  }

  /** A Set-Cookie line, from a host's answer or from a script on one of its pages. */
  set(line: string, host: string, top: string, script = false): boolean {
    const [pair, ...attrs] = line.split(";").map((s) => s.trim());
    const at = pair.indexOf("=");
    if (at < 1) return false;
    const name = pair.slice(0, at);
    const a = Object.fromEntries(attrs.map((x) => [x.split("=")[0].toLowerCase(), x.split("=").slice(1).join("=")]));
    const bare = host.split(":")[0];
    const domain = a.domain?.replace(/^\./, "").toLowerCase();
    const path = a.path?.startsWith("/") ? a.path : "/";
    const sameSite = /^none$/i.test(a.samesite ?? "") ? "None" : /^strict$/i.test(a.samesite ?? "") ? "Strict" : "Lax";
    const secure = "secure" in a;
    if (script && "httponly" in a) return false;
    if (domain && bare != domain && !bare.endsWith(`.${domain}`)) return false;
    // A Domain that is a whole site's suffix (example.com is, com is not) may be named; nothing wider.
    if (domain && domain.split(".").length < 2) return false;
    if (name.startsWith("__Host-") && (!secure || domain || path != "/")) return false;
    if ((sameSite == "None" || "partitioned" in a) && !secure) return false;
    const third = siteOf(top) != siteOf(bare);
    const partition = "partitioned" in a ? siteOf(top) : undefined;
    if (third && !partition && this.blocksThirdParty) return false;
    const same = (k: Kept) =>
      k.name == name && k.host == (domain ? k.host : bare) && k.domain == domain && k.path == path && k.partition == partition;
    const old = this.jar.find(same);
    // A script never changes a cookie that it can't read.
    if (script && old?.httpOnly) return false;
    this.jar = this.jar.filter((k) => !same(k));
    const age = "max-age" in a ? Number(a["max-age"]) : 400 * 86400;
    if (age > 0)
      this.jar.push({
        name,
        value: pair.slice(at + 1),
        host: bare,
        domain,
        path,
        sameSite,
        httpOnly: "httponly" in a,
        partition,
        ends: Date.now() + age * 1000,
      });
    return true;
  }

  /** The Cookie header for a request. `top`: the host of the page at the top. `lax`: SameSite=Lax cookies go with it. */
  cookies(url: URL, top: string, lax: boolean): string {
    const now = Date.now();
    const bare = url.hostname;
    const third = siteOf(top) != siteOf(bare);
    return this.jar
      .filter((k) => k.ends > now)
      .filter((k) => (k.domain ? bare == k.domain || bare.endsWith(`.${k.domain}`) : bare == k.host))
      .filter((k) => k.path == "/" || url.pathname == k.path || url.pathname.startsWith(k.path.endsWith("/") ? k.path : `${k.path}/`))
      .filter((k) => (k.partition ? k.partition == siteOf(top) : !(third && this.blocksThirdParty)))
      .filter((k) => k.sameSite == "None" || lax)
      .sort((x, y) => y.path.length - x.path.length)
      .map((k) => `${k.name}=${k.value}`)
      .join("; ");
  }

  /** A script on a page sets a cookie (document.cookie). */
  script(page: string, line: string, top = page) {
    return this.set(line, new URL(page).host, new URL(top).host, true);
  }

  /** Go to an address, and on, as a browser does: redirects and the hand-off's pages. */
  async go(address: string, o: Going = {}): Promise<Visit> {
    let url = new URL(address);
    let method = o.method ?? "GET";
    let body = o.body;
    let from = o.script ?? o.from;
    const steps: Step[] = [];
    const seen = new Set<string>();
    for (let hop = 0; hop < (o.max ?? 14); hop++) {
      const top = o.frame ?? o.script ?? url.href;
      const topHost = new URL(top).host;
      // SameSite: a frame's or a script's request is same-site when its target is the top page's site. A tab's own
      // navigation carries Lax cookies when it is a GET, or comes from the same site.
      const sameSite = siteOf(topHost) == siteOf(url.host) && (!from || siteOf(new URL(from).host) == siteOf(url.host));
      const lax = o.frame || o.script ? sameSite : method == "GET" || sameSite;
      const headers: Record<string, string> = {
        "sec-fetch-dest": o.script ? "empty" : o.frame ? "iframe" : "document",
        "sec-fetch-mode": o.script ? "cors" : "navigate",
        "sec-fetch-site": !from
          ? "none"
          : new URL(from).origin == url.origin
            ? "same-origin"
            : siteOf(new URL(from).host) == siteOf(url.host)
              ? "same-site"
              : "cross-site",
        ...(from && (method != "GET" || o.script) ? { origin: new URL(from).origin } : {}),
        ...o.headers,
      };
      const cookie = this.cookies(url, topHost, lax);
      if (cookie) headers.cookie = cookie;
      // The same address with every cookie that the browser holds the same, for any host: a round that signed the
      // browser in at the shell, and comes back to a document's address, is not the same round.
      const held = this.jar.filter((k) => k.ends > Date.now()).map((k) => `${k.host} ${k.partition ?? ""} ${k.name}=${k.value}`);
      const key = `${method} ${url.href} ${held.sort().join("; ")}`;
      if (seen.has(key)) return { status: 0, url: url.href, steps, looped: true, body: "", headers: new Headers() };
      seen.add(key);
      const answer = await this.world.fetch(
        new Request(url, { method, headers, body: method == "GET" || method == "HEAD" ? undefined : body, redirect: "manual" })
      );
      const set = answer.headers.getSetCookie();
      for (const line of set) this.set(line, url.host, topHost);
      const who = answer.headers.get("x-erga-stub") ?? undefined;
      steps.push({
        url: url.href,
        method,
        status: answer.status,
        who,
        set: set.map((s) => s.split("=")[0] + (/Max-Age=0\b/.test(s) ? "-" : "+")),
      });
      const text = answer.status == 101 ? "" : await answer.text();
      const location = answer.status >= 300 && answer.status < 400 ? answer.headers.get("location") : null;
      const next = location ?? (answer.status == 200 && !o.script ? hopOf(text) : "");
      if (!next || o.follow === false)
        return {
          status: answer.status,
          url: url.href,
          steps,
          looped: false,
          who,
          body: text,
          headers: answer.headers,
          ...(next ? { next: new URL(next, url).href } : {}),
        };
      from = url.href;
      url = new URL(next, url);
      // A 302 to a POST becomes a GET.
      method = "GET";
      body = undefined;
    }
    return { status: 0, url: url.href, steps, looped: true, body: "", headers: new Headers() };
  }

  /** Sign in at the shell, as a person does: open a page of it. */
  signIn(path = "/documents") {
    return this.go(`${this.world.origin()}${path}`);
  }
}

/** A visit's trail in a line. */
export const trailOf = (v: Visit) =>
  v.steps
    .map((s) => `${new URL(s.url).host.split(".")[0]}${new URL(s.url).pathname} ${s.status}${s.who ? ` (${s.who})` : ""}`)
    .join(" -> ") + (v.looped ? " -> ... (again)" : "");
