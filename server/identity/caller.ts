// Erga's side of the gate (gate/caller.ts, gate/core.ts): the one check in front of every request. The gate attaches
// the verified caller directly to the in-memory `Request` (`WeakMap<Request, Proven>`, never an HTTP header); Erga
// decides what that caller may do (admit.ts), and asks the gate for the few things only the gate does (it alone signs):
// an agent's code or token, and sign-out.
//
// Where the gate runs is the deploy's choice (mode.ts): inside this Worker via `gate/mounts/web.ts`, or behind AWS ALB
// via `gate/alb.ts` (and `gate/private.ts` on `:8082`). Erga's code is the same in both: it reads the in-memory caller
// here, and answers with the header that asks the gate.
//
// Trap: `callerOf` reads only the in-memory `WeakMap<Request, Proven>` populated by the gate (`gate/caller.ts`); no
// HTTP header or cookie can forge a caller. worker/index.ts passes every request through `gated` (mount.ts), and
// nothing else may call the app with an outside request.
// Trap: the gate's settings (gateConfig) read the database only where the gate signs a session or agent credential
// (the callback, /oauth/authorize, and /tokens/new) or takes an agent's app's redirect (/oauth/register, /oauth/token). Each request passes here before the app, and a new server's first
// ones come before its database has a table (worker/dev.ts, /__erga/migrate): a read on every path stops them all.

import { albEndUrl } from "../../gate/alb.ts";
import { callerOf, type Identity } from "../../gate/caller.ts";
import { ASK, CALLBACK, type Config, HEALTH, REGISTER, SIGN_IN, SIGNED_OUT_AT, signInCookies, TOKEN_PATH } from "../../gate/core.ts";
import { webPort } from "../../gate/port.ts";
import { HttpServerResponse } from "effect/http";
import { isLocal, overHttps } from "../../shared/http.ts";
import { OIDC, SIGN_IN_PROVIDERS, SSO } from "../../shared/sign-in.ts";
import type { Vouched } from "../directory/index.ts";
import type { Platform } from "../platform.ts";
import { GRANT_DAYS } from "./grants.ts";
import { agentModeOf } from "./mode.ts";
import { type Provider, PROVIDERS, providerOf } from "./providers.ts";
import { signInApp } from "./settings.ts";

/** Who calls, as the gate attached them in memory (`gate/caller.ts`): nobody, a person who signed in, or an agent. */
export { callerOf };

/** Local development's issuer: its subject is an account's login. It counts only there (admit.ts). */
export const DEV = "dev";
/** Local development: this browser signed out, so it's nobody (not the dev login) until it signs in again (mount.ts). */
export const SIGNED_OUT = "erga_signed_out";

/** The provider a person's account is kept under: the gate's issuer; with a gate in front, the organization's sign-in (SSO). */
export const providerFor = (platform: Pick<Platform, "signIn">, who: Pick<Identity, "p">) => (platform.signIn.mode == "gate" ? SSO : who.p);

/**
 * A person as a gate in front names them, as every sign-in gives one (accounts.ts). The gate gives an address only
 * when its issuer verified it.
 */
export const vouchedOf = (platform: Pick<Platform, "signIn">, who: Identity): Vouched => ({
  provider: providerFor(platform, who),
  subject: who.sub,
  handle: who.email.toLowerCase(),
  name: who.name || null,
  emails: who.email ? [{ email: who.email.toLowerCase(), verified: true }] : [],
  groups: [],
});

/**
 * An answer that asks the gate (gate/core.ts, `after`): "code <grant>", "deny", "token <grant> <end>", "out". The ask
 * is for this one request's browser, so no cache keeps the answer, whatever the route said of it: a shared cache
 * (CloudFront, before the gate's response function) would give the ask to the next browser too, and sign it out.
 */
export const asking = (response: HttpServerResponse.HttpServerResponse, ask: string) =>
  HttpServerResponse.setHeaders(response, { [ASK]: ask, "Cache-Control": "no-store" });

/** The edge key of a gate inside this Worker: from the server's secret, and apart from every other use of it. */
const edgeText = new TextEncoder();
const b64url = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const keys = new Map<string, Promise<string>>();
export const edgeKey = (secret: string) => {
  let key = keys.get(secret);
  if (!key) {
    if (keys.size > 4) keys.clear();
    keys.set(
      secret,
      (key = crypto.subtle
        .importKey("raw", edgeText.encode(`erga-edge-key:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
        .then((k) => crypto.subtle.sign("HMAC", k, edgeText.encode("the gate inside the Worker")))
        .then((sig) => b64url(new Uint8Array(sig))))
    );
  }
  return key;
};

/** A local server's port, with its colon: each names its hosts and its cookies for it. */
const portOf = (url: URL) => (isLocal(url) && url.port ? `:${url.port}` : "");

/** The documents' domain, as the gate names it (gate/core.ts, Config.content): with the port, locally. */
export const contentDomain = (platform: Pick<Platform, "pagesDomain">, url: URL) => `${platform.pagesDomain(url)}${portOf(url)}`;

/**
 * The gate's settings, where it runs inside this Worker. `url`: the request's address.
 *
 * Where anyone may come in (oauth): a request with no proof goes on as nobody, and the OAuth providers sign people in.
 * Its issuers are read only by the gate's own sign-in (?idp=): there, the app of the provider it names (x=pending:
 * the values that wait for a test sign-in).
 * With the organization's sign-in (gate/sso.ts): only a request with a proof goes on, and the issuer is the deploy's,
 * or Cloudflare Access. Two things go on with no proof, as nobody: the server's health report, which the account's
 * deployer asks after each deploy (gate/core.ts, Config.health), and a custom domain's published site (Config.sites:
 * the deploy's domains), where Erga answers only that site (server/app.ts).
 *
 * The shell is the deploy's app host and no other, in both: an address of this Worker that the deploy did not name
 * (its workers.dev address, where the app has a domain) is a 404, so Erga builds no address from a host name that it
 * does not know. A server that holds no deploy facts (this machine's, a test's, celld's) does not know its host: there
 * the shell is the request's own, where anyone may come in. Custom domains go on as nobody.
 *
 * How long a sign-in lasts is the admins' setting (sign_in_days), read only where the gate signs one: its callback
 * (this file's second trap). A change is for the sign-ins after it: a cookie keeps the end it was signed with. Local
 * development's own sign-in (signInCookiesFor) lasts the gate's own 30 days, whatever the setting.
 */
export async function gateConfig(platform: Platform, url: URL): Promise<Config> {
  const content = contentDomain(platform, url);
  const host = url.host.toLowerCase();
  const sso = platform.signIn.mode == "gate" && platform.signIn.at == "inside" ? platform.signIn.sso : null;
  // A document's host, or a custom domain's, has the app's host as its shell: the deploy says which that is.
  const apart = host.endsWith(`.${content}`) || platform.deploy.domains.includes(url.hostname);
  const idp: Config["idp"] = {};
  const asked = url.pathname == SIGN_IN ? url.searchParams.get("idp") : null;
  const id = providerOf(asked);
  if (id && platform.signIn.mode == "oauth") {
    const app = await signInApp(platform, url.searchParams.get("x") == "pending" ? "pending" : "active", id);
    if (app?.clientId) idp[id] = await issuerOf(platform, id, app.clientId);
  }
  // The deploy's issuer beside the providers (mode.ts). (It asks which account only after a sign-out: gate/core.ts.)
  const issuer = platform.signIn.mode == "oauth" ? platform.signIn.issuer : null;
  if (asked == OIDC && issuer) Object.assign(idp, issuer.idp);
  const app = platform.deploy.app ? platform.deploy.app + portOf(url) : "";
  const needsHours = url.pathname == CALLBACK || url.pathname == "/oauth/authorize" || url.pathname == "/tokens/new";
  const service = ["/oauth/authorize", REGISTER, TOKEN_PATH].includes(url.pathname)
    ? await platform.directory.connectedAgent({ fresh: true })
    : null;
  return {
    key: await edgeKey(platform.secret),
    shell: apart ? app : app || host,
    content,
    https: url.protocol == "https:",
    open: !sso,
    sites: platform.deploy.domains.map((d) => d + portOf(url)),
    idp: sso ? sso.idp : idp,
    // (With the organization's sign-in: the deployer's check of a new release has no sign-in. Where anyone may come
    // in, the report goes on as every path does.)
    ...(sso ? { health: HEALTH } : { chooser: "/auth/sign-in" }),
    agents: agentModeOf(platform),
    ...(platform.oauth?.redirects.length ? { redirects: platform.oauth.redirects } : {}),
    ...(service ? { service } : {}),
    ...(needsHours ? { hours: (await platform.directory.config.get("sign_in_days", { fresh: true })) * 24 } : {}),
    grantDays: GRANT_DAYS,
    tag: portOf(url).replace(":", "_"),
  };
}

/**
 * Where a sign-out's tab goes after the Erga domain's page and each custom domain's sign-out. Where the gate signs
 * people in: the gate's last step (`/auth/signed-out?end`), which sends the tab to the provider's sign-out and ends
 * at `/auth/signed-out`. Where anyone may come in: home.
 */
export function signedOutAt(platform: Pick<Platform, "signIn">, url?: URL): string {
  if (platform.signIn.mode != "gate") return "/";
  if (platform.signIn.at == "alb") {
    const origin = url ? (overHttps(url.origin) ?? `${url.protocol}//${url.host}`) : "";
    return origin ? albEndUrl(platform.signIn.alb, origin) : SIGNED_OUT_AT;
  }
  return `${SIGNED_OUT_AT}?end`;
}

/** Whether the group that decides who signs in is of this provider's kind: then its sign-in asks for its groups. */
export async function wantsGroups(platform: Pick<Platform, "directory">, provider: Provider): Promise<boolean> {
  const kind = SIGN_IN_PROVIDERS[provider].groups?.kind;
  if (!kind) return false;
  try {
    const dir = platform.directory;
    return (await dir.signIn()) == "group" && (await dir.rules.all()).some((r) => r.kind == kind);
  } catch {
    return false;
  }
}

/** A provider as the gate's issuer: where its sign-in is, this server's client there, and what the sign-in asks. */
async function issuerOf(platform: Platform, id: Provider, client: string) {
  const p = PROVIDERS[id];
  const origin = platform.signIn.mode == "oauth" ? platform.signIn.origins[id] : null;
  const { scope, ...more } = p.authorize({ groups: await wantsGroups(platform, id) });
  return { authorize: p.authorizeUrl(origin), client, scope, more };
}

/**
 * A sign-in's cookies, made here: local development's sign-in, which has no issuer (accounts.ts, mount.ts). Only where
 * the gate runs inside this Worker, and only for local development's callers.
 */
export async function signInCookiesFor(platform: Platform, url: URL, identity: Identity, now = Date.now()): Promise<string[]> {
  return signInCookies(now, await gateConfig(platform, url), webPort, identity);
}
