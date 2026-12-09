// The way in: every request to the app passes here first (worker/index.ts; the tests' server), whatever the mode
// (mode.ts). This file decides nothing about who may pass: the gate does (gate/).
//
//   the gate inside   The gate runs here, as the first call (gate/mounts/web.ts, `handle`): it answers its own paths
//                     (the sign-in's start and callback, MCP's authorization server), drops its cookies and tokens,
//                     and passes the rest on with the caller. Where anyone may come in (oauth), its two tasks that
//                     need the network or the database are Erga's: the callback's code exchange (sign-in.ts: each
//                     provider's own, GitHub's too), and the settings (caller.ts). With the organization's sign-in
//                     (gate/sso.ts), only a request with a proof goes on: the exchange and Access's proof are the
//                     gate's own.
//   the gate in front A request counts only with the key that the gate and this server share (gate/core.ts, `front`):
//                     any other request gets nothing, so the caller's header can't come from anyone else. The key
//                     goes no further than this check: the app hears the request without it.
//
// Removal (gate/core.ts): the gate asks a deny list for each person that a cookie or a token names. Erga's directory
// is that list (admit.ts, `removed`). Where only members come in and the gate is inside, the gate's port asks it here.
// Where anyone may come in, the gate has no list: a removed person is anyone there, and Erga refuses them as a person
// itself (admit.ts). A document's pages origin serves only the public loader and /erga-sw.js (zero cookies, zero
// document bytes); all document file fetches go through the app origin, so removal takes effect there immediately.
//
// Local development has no issuer, so this file is one (`dev`): each request with no sign-in of its own comes in as
// the person a tab names (?user=Ada, carried along in its links), else as the dev login, unless the browser signed
// out (the server's own browser comes so: worker/render.ts). The cookie it adds is a real one, made as a sign-in
// makes it, so the gate and the app see one kind of person.
// Trap: `dev` is narrow on purpose (Platform.dev: DEV_LOGIN is set, and the host is localhost or 127.0.0.1): a
// document's pages origin there (its authors' code) and a deployed server never get it.

import { HttpServerResponse } from "effect/http";
import { fromAlb, stripAlbHeaders } from "../../gate/alb.ts";
import { type Exchanged, fromFront, fromPrivate, handle, handlePrivateAuthorize, type Mount, parseCookies } from "../../gate/mounts/web.ts";
import { webPort } from "../../gate/port.ts";
import { overHttps } from "../../shared/http.ts";
import { runOn, toWeb } from "../http.ts";
import type { Platform } from "../platform.ts";
import { type ResolvedAccount, removed, shareAccount } from "./admit.ts";
import { contentDomain, DEV, edgeKey, gateConfig, SIGNED_OUT, signInCookiesFor } from "./caller.ts";
import { cookieName } from "./cookies.ts";
import { GRANT_DAYS } from "./grants.ts";
import { agentModeOf, allowsPrivateAgent } from "./mode.ts";
import { exchange, signInFailed } from "./sign-in.ts";

/** A name as a login: letters and digits, the rest as dashes ("Ada Lovelace" → "ada-lovelace"). */
const loginOf = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 39) || "me";

/** Local development's request, signed in as the top of this file says; any other request as it is. */
async function devRequest(platform: Platform, request: Request): Promise<Request> {
  const url = new URL(request.url);
  if (!platform.dev(url) || !platform.signIn.devLogin) return request;
  const had = parseCookies(request.headers.get("cookie"));
  const as = url.searchParams.get("user")?.trim().slice(0, 40);
  const login = as ? loginOf(as) : platform.signIn.devLogin;
  const set = (await signInCookiesFor(platform, url, { p: DEV, sub: login, email: "", name: as || login })).map((c) => c.split(";")[0]);
  const names = set.map((c) => c.slice(0, c.indexOf("=")));
  // A tab's name wins over the browser's own sign-in; else that sign-in, or its sign-out, stands.
  if (!as && (had[names[0]] || had[cookieName(url, SIGNED_OUT)])) return request;
  const kept = Object.entries(had).flatMap(([name, values]) => (names.includes(name) ? [] : values.map((v) => `${name}=${v}`)));
  const headers = new Headers(request.headers);
  headers.set("cookie", [...kept, ...set].join("; "));
  return new Request(request, { headers });
}

/** The app's answer to a request, behind the gate: `erga` is the app. */
export async function gated(platform: Platform, request: Request, erga: (request: Request) => Promise<Response>): Promise<Response> {
  const signIn = platform.signIn;
  const priv = allowsPrivateAgent(signIn) ? platform.privateAgent : null;
  const viaPrivate = priv ? fromPrivate(request, priv.key) : null;
  if (viaPrivate && priv) {
    const url = new URL(viaPrivate.url);
    if (url.host.toLowerCase() != priv.host || !platform.deploy.app)
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    const cleanPrivate = stripAlbHeaders(viaPrivate);
    // EC2 nginx proxies http://127.0.0.1:CELLD_PORT with Host: privateHost; normalize scheme to https for the gate.
    const normalized =
      url.protocol == "https:"
        ? cleanPrivate
        : new Request(`https://${priv.host}${url.pathname}${url.search}`, {
            method: cleanPrivate.method,
            headers: cleanPrivate.headers,
            ...(cleanPrivate.method != "GET" && cleanPrivate.method != "HEAD" ? { body: cleanPrivate.body } : {}),
          });
    const privateMount: Mount = {
      config: async (r) => {
        const u = new URL(r.url);
        return {
          key: await edgeKey(platform.secret),
          shell: platform.deploy.app!,
          privateHost: priv.host,
          content: contentDomain(platform, u),
          https: true,
          open: false,
          idp: {},
          agents: agentModeOf(platform),
          ...(platform.oauth?.redirects.length ? { redirects: platform.oauth.redirects } : {}),
          grantDays: GRANT_DAYS,
        };
      },
      port: { ...webPort, denied: (sub, p) => removed(platform, { p, sub }, new URL(normalized.url)) },
      exchange: async () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } }),
      upstream: erga,
    };
    return handle(normalized, privateMount);
  }
  if (signIn.mode == "gate" && signIn.at == "front") {
    const through = fromFront(request, signIn.key);
    if (through) {
      const url = new URL(through.url);
      const shell = platform.deploy.app ?? "";
      if (priv && url.pathname == "/oauth/authorize" && (!shell || url.host.toLowerCase() == shell)) {
        // Private agent OAuth codes are signed on EC2 with the server's own key (`edgeKey`), separate from CloudFront's KVS cookie key.
        // Fail closed (`shell == ""` -> 404 inside handlePrivateAuthorize) if deploy.app is unset.
        return handlePrivateAuthorize(
          through,
          {
            key: await edgeKey(platform.secret),
            shell,
            privateHost: priv.host,
            content: contentDomain(platform, url),
            https: url.protocol == "https:" || !!overHttps(through.url),
            open: false,
            idp: {},
            agents: agentModeOf(platform),
            ...(platform.oauth?.redirects.length ? { redirects: platform.oauth.redirects } : {}),
            ...(platform.oauth?.trustedRedirects.length ? { trustedRedirects: platform.oauth.trustedRedirects } : {}),
            grantDays: GRANT_DAYS,
          },
          webPort,
          erga
        );
      }
      return erga(through);
    }
    return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  }
  let checked: { p: string; sub: string; account: ResolvedAccount | null } | null = null;
  const keep = (who: { p: string; sub: string }, account: ResolvedAccount | null) => {
    checked = { ...who, account };
  };
  const pass = (r: Request) => {
    if (checked) shareAccount(r, checked, checked.account);
    return erga(r);
  };
  if (signIn.mode == "gate" && signIn.at == "alb") {
    const url = new URL(request.url);
    return fromAlb(
      request,
      {
        alb: signIn.alb,
        shell: platform.deploy.app ?? "",
        denied: (sub, p) => removed(platform, { p, sub }, url, keep),
        ...(signIn.ask ? { ask: signIn.ask } : {}),
        ...(platform.oauth?.privateHost
          ? {
              privateHost: platform.oauth.privateHost,
              redirects: platform.oauth.redirects,
              trustedRedirects: platform.oauth.trustedRedirects,
              edgeKey: () => edgeKey(platform.secret),
              signInDays: () => platform.directory.config.get("sign_in_days", { fresh: true }),
              grantDays: GRANT_DAYS,
            }
          : {}),
      },
      pass
    );
  }
  const sso = signIn.mode == "gate" ? signIn.sso : null;
  const mount: Mount = {
    config: (r) => gateConfig(platform, new URL(r.url)),
    // The deny list, where only members come in: Erga's directory.
    port: sso ? { ...webPort, denied: (sub, p) => removed(platform, { p, sub }, new URL(request.url), keep) } : webPort,
    exchange: sso
      ? // The organization's issuer: the gate's own exchange. Who signed in, or the page that says it didn't work.
        async (x): Promise<Exchanged> => {
          const identity = await sso.exchange(x);
          return identity ? { identity } : toWeb(signInFailed("the organization's sign-in gave no person for the code"));
        }
      : // The callback's code, traded by the provider's own entry: who signed in, or the page that says why not.
        async (x, r): Promise<Exchanged> => {
          const ended = await runOn(exchange(x), r, platform);
          return HttpServerResponse.isHttpServerResponse(ended) ? toWeb(ended) : ended;
        },
    ...(sso?.access ? { access: sso.access } : {}),
    upstream: pass,
  };
  // (Local development's own sign-in is only where anyone may come in.)
  return handle(sso ? request : await devRequest(platform, request), mount);
}
