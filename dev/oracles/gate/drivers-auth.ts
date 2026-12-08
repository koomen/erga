// Schemas, builders, and dual-target drivers for Oracles 1-3 (Auth, Sign-in, Hand-off).

import { Schema } from "effect";
import type { AgentMode, Config, Identity, Req } from "../../../gate/core.ts";
import type { OracleTarget } from "../index.ts";
import {
  BASE_NOW_MS,
  CookieJar,
  canonicalCaller,
  cookieMetaList,
  denyKeyOf,
  extractHopUrl,
  type GateEngine,
  makeReq,
  parseSetCookie,
  parseUrlParts,
  realEngine,
  TEST_KEY,
  toyEngine,
} from "./harness.ts";

export const ENGINES: readonly GateEngine[] = [realEngine, toyEngine];
export const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const SHELL_HOST = "erga.example.com";
const SAME_CONTENT = "pages.erga.example.com";
const CROSS_CONTENT = "erga-docs.example.net";
const SITE_HOST = "published.example.org";

export const ALICE: Identity = { p: "sso", sub: "alice-1", email: "alice@example.com", name: "Alice" };
export const ALICE_ACCESS: Identity = { p: "access", sub: "alice-acc", email: "alice@example.com", name: "Alice" };

export function buildConfig(opts: {
  https: boolean;
  open: boolean;
  topology: "same" | "cross";
  idpMode: "single" | "singleWithEnd" | "multi" | "access";
  agents?: AgentMode;
  withHealth?: boolean;
  withTag?: boolean;
  withChooser?: boolean;
  withCustomRedirect?: boolean;
  hours?: number;
  grantDays?: number;
}): Config {
  const idp: Config["idp"] =
    opts.idpMode === "access"
      ? "access"
      : opts.idpMode === "multi"
        ? {
            google: { authorize: "https://idp.example.com/google/auth", client: "cid-g", scope: "openid email" },
            github: {
              authorize: "https://idp.example.com/github/auth",
              client: "cid-gh",
              scope: "read:user",
              more: { allow_signup: "false" },
            },
          }
        : {
            sso: {
              authorize: "https://idp.example.com/auth",
              client: "cid-sso",
              scope: "openid email profile",
              ...(opts.idpMode === "singleWithEnd" ? { end: "https://idp.example.com/logout" } : {}),
            },
          };
  return {
    key: TEST_KEY,
    shell: opts.https ? SHELL_HOST : `${SHELL_HOST}:3000`,
    content:
      opts.topology === "same"
        ? opts.https
          ? SAME_CONTENT
          : `${SAME_CONTENT}:3000`
        : opts.https
          ? CROSS_CONTENT
          : `${CROSS_CONTENT}:3000`,
    https: opts.https,
    open: opts.open,
    sites: [opts.https ? SITE_HOST : `${SITE_HOST}:3000`],
    idp,
    ...(opts.withChooser && opts.idpMode !== "access" ? { chooser: "/auth/sign-in" } : {}),
    agents: opts.agents ?? "oauth",
    ...(opts.withCustomRedirect ? { redirects: ["https://partner.example.com/cb"] } : {}),
    ...(opts.withHealth ? { health: "/api/health" } : {}),
    ...(opts.withTag ? { tag: "_t1" } : {}),
    ...(opts.hours !== undefined ? { hours: opts.hours } : {}),
    ...(opts.grantDays !== undefined ? { grantDays: opts.grantDays } : {}),
  };
}

export const schemeOf = (c: Config) => (c.https ? "https://" : "http://");
export const isSameSiteCfg = (c: Config) => `.${c.content}`.endsWith(`.${c.shell}`);
export const cookieNameOf = (c: Config, base: string, hostScoped = true) =>
  `${hostScoped && c.https ? "__Host-" : ""}${base}${c.tag ?? ""}`;
export const shellMemberNameOf = (c: Config) => (isSameSiteCfg(c) ? cookieNameOf(c, "member", false) : cookieNameOf(c, "vouch"));

function navHeaders(
  nav: "document" | "iframe" | "frame" | "navigate" | "emptyHtml" | "fetch",
  originKind: "none" | "sameOrigin" | "siteNone" | "sameSite" | "crossSite" | "originMatch" | "originMismatch",
  c: Config,
  reqHost: string
): Record<string, string | undefined> {
  const h: Record<string, string | undefined> = {};
  if (nav === "document" || nav === "iframe" || nav === "frame") h["sec-fetch-dest"] = nav;
  else if (nav === "navigate") h["sec-fetch-mode"] = "navigate";
  else if (nav === "emptyHtml") {
    h["sec-fetch-dest"] = "empty";
    h.accept = "text/html,application/xhtml+xml";
  } else {
    h["sec-fetch-dest"] = "empty";
    h.accept = "application/json";
  }
  if (originKind === "sameOrigin") h["sec-fetch-site"] = "same-origin";
  else if (originKind === "siteNone") h["sec-fetch-site"] = "none";
  else if (originKind === "sameSite") h["sec-fetch-site"] = "same-site";
  else if (originKind === "crossSite") h["sec-fetch-site"] = "cross-site";
  else if (originKind === "originMatch") h.origin = `${schemeOf(c)}${reqHost}`;
  else if (originKind === "originMismatch") h.origin = "https://evil.example.net";
  return h;
}

// ---- Oracle 1: Auth Routing ----

export const AuthStepSchema = Schema.Struct({
  hostKind: Schema.Literals(["shell", "content", "site", "unknown", "accept"]),
  pathKind: Schema.Literals(["app", "api", "health", "signedOut", "edgeUnknown"]),
  method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "OPTIONS"]),
  navKind: Schema.Literals(["document", "iframe", "frame", "navigate", "emptyHtml", "fetch"]),
  originKind: Schema.Literals(["none", "sameOrigin", "siteNone", "sameSite", "crossSite", "originMatch", "originMismatch"]),
  credKind: Schema.Literals([
    "none",
    "person",
    "personDupCookie",
    "personExpired",
    "agent",
    "agentBad",
    "agentAndPerson",
    "accessPerson",
    "accessAgent",
    "accessExpired",
  ]),
  denied: Schema.Boolean,
  dropMember: Schema.Boolean,
});

export const AuthHistorySchema = Schema.Struct({
  https: Schema.Boolean,
  open: Schema.Boolean,
  topology: Schema.Literals(["same", "cross"]),
  idpMode: Schema.Literals(["single", "multi", "access"]),
  withHealth: Schema.Boolean,
  withTag: Schema.Boolean,
  withChooser: Schema.Boolean,
  steps: Schema.Array(AuthStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});

export type AuthHistory = Schema.Schema.Type<typeof AuthHistorySchema>;

export function driveAuthRouting(engine: GateEngine): OracleTarget<AuthHistory> {
  return {
    name: engine.name,
    kind: engine.kind,
    async drive(plan, observe) {
      const cfg = buildConfig(plan);
      const id = plan.idpMode === "multi" ? { ...ALICE, p: "google" } : ALICE;
      const validCookies = await engine.signInCookies(BASE_NOW_MS, cfg, id);
      const expiredCookies = await engine.signInCookies(BASE_NOW_MS - 40 * 24 * 3600 * 1000, cfg, id);
      const validShellVal = parseSetCookie(validCookies[0]!).value;
      const validMemberVal = parseSetCookie(validCookies[1]!).value;
      const expiredShellVal = parseSetCookie(expiredCookies[0]!).value;
      const agentTok = await engine.seal(cfg.key, "a", { p: id.p, sub: id.sub, g: "grant1" }, BASE_NOW_S + 3600);
      const expiredTok = await engine.seal(cfg.key, "a", { p: id.p, sub: id.sub, g: "grant1" }, BASE_NOW_S - 10);

      for (let i = 0; i < plan.steps.length; i++) {
        const s = plan.steps[i]!;
        const reqHost =
          s.hostKind === "shell"
            ? cfg.shell
            : s.hostKind === "content"
              ? `doc1.${cfg.content}`
              : s.hostKind === "site"
                ? cfg.sites![0]!
                : s.hostKind === "accept"
                  ? `accept.${cfg.content}`
                  : "stranger.example.net";
        const path =
          s.pathKind === "app"
            ? "/docs/1"
            : s.pathKind === "api"
              ? "/api/docs"
              : s.pathKind === "health"
                ? "/api/health"
                : s.pathKind === "signedOut"
                  ? "/auth/signed-out"
                  : "/_edge/unknown";
        const headers = navHeaders(s.navKind, s.originKind, cfg, reqHost);
        const cookies: Record<string, string[]> = {};
        let access: Req["access"] = null;
        const denied = new Set<string>();
        const activeId =
          s.credKind === "accessPerson" || s.credKind === "accessAgent" || s.credKind === "accessExpired" ? ALICE_ACCESS : id;
        if (s.denied) denied.add(denyKeyOf(activeId.p, activeId.sub));
        const shellCookieName = cookieNameOf(cfg, "erga");
        const smName = shellMemberNameOf(cfg);
        const contentMemberName = cookieNameOf(cfg, "member", false);

        if (s.credKind === "person" || s.credKind === "personDupCookie") {
          cookies[shellCookieName] = s.credKind === "personDupCookie" ? ["s.bogus.sig", validShellVal] : [validShellVal];
          if (!s.dropMember) {
            cookies[smName] = s.credKind === "personDupCookie" ? ["m.bogus.sig", validMemberVal] : [validMemberVal];
            cookies[contentMemberName] = cookies[smName]!;
          }
        } else if (s.credKind === "personExpired") cookies[shellCookieName] = [expiredShellVal];
        else if (s.credKind === "agent") headers.authorization = `Bearer ${agentTok}`;
        else if (s.credKind === "agentBad") headers.authorization = `Bearer ${expiredTok}`;
        else if (s.credKind === "agentAndPerson") {
          headers.authorization = `Bearer ${agentTok}`;
          cookies[shellCookieName] = [validShellVal];
        } else if (s.credKind === "accessPerson") {
          access = { ...ALICE_ACCESS, e: BASE_NOW_S + 3600 };
          if (!s.dropMember) {
            const accM = await engine.seal(cfg.key, "m", { p: "access", sub: ALICE_ACCESS.sub }, BASE_NOW_S + 3600);
            cookies[smName] = [accM];
            cookies[contentMemberName] = [accM];
          }
        } else if (s.credKind === "accessAgent") access = { ...ALICE_ACCESS, e: BASE_NOW_S + 3600, oauthClient: "mcp-cli" };
        else if (s.credKind === "accessExpired") access = { ...ALICE_ACCESS, e: BASE_NOW_S - 5 };

        const ans = await engine.gate(
          makeReq({ method: s.method, host: reqHost, path, headers, cookies, access, id: `auth-${i}` }),
          cfg,
          denied
        );
        observe(
          "step",
          ans.do === "forward"
            ? { step: i, do: "forward", caller: canonicalCaller(ans.caller), setCookies: cookieMetaList(ans.cookies), m: !!ans.m }
            : ans.do === "respond"
              ? {
                  step: i,
                  do: "respond",
                  status: ans.status,
                  locationPath: ans.headers.location ? parseUrlParts(ans.headers.location, `${schemeOf(cfg)}${cfg.shell}`).path : null,
                  hasNoStore: ans.headers["cache-control"] === "no-store" && ans.headers["referrer-policy"] === "no-referrer",
                  invalidToken: (ans.headers["www-authenticate"] ?? "").includes('error="invalid_token"'),
                  setCookies: cookieMetaList(ans.cookies),
                }
              : { step: i, do: ans.do }
        );

        if (s.hostKind === "site" && s.pathKind !== "edgeUnknown" && ans.do === "forward" && ans.caller.kind === "none")
          observe("reach", "site-forward-nobody");
        if (s.hostKind === "unknown" && ans.do === "respond" && ans.status === 404) observe("reach", "unknown-host-404");
        if (s.hostKind === "shell" && s.pathKind === "health" && cfg.health && ans.do === "forward" && ans.caller.kind === "none")
          observe("reach", "health-forward-nobody");
        if (s.hostKind === "shell" && ans.do === "forward") {
          if (ans.caller.kind === "person" && ans.caller.p === "access") observe("reach", "access-person-forward");
          else if (ans.caller.kind === "agent" && ans.caller.p === "access") observe("reach", "access-agent-forward");
          else if (ans.caller.kind === "person") observe("reach", "shell-person-forward");
          else if (ans.caller.kind === "agent") observe("reach", "shell-agent-forward");
          else if (s.pathKind === "signedOut") observe("reach", "signed-out-nobody-forward");
          else if (cfg.open) observe("reach", "shell-nobody-open");
          if (ans.cookies.length > 0) observe("reach", "member-backfill-set");
        }
        if (s.hostKind === "shell" && ans.do === "respond") {
          if (ans.status === 302 && ans.headers.location === "/cdn-cgi/access/logout") observe("reach", "access-signed-out-redirect");
          else if (ans.status === 302) observe("reach", "shell-redirect-signin");
          else if (ans.status === 403) observe("reach", "shell-403-csrf");
          else if (ans.status === 401 && ans.cookies.length > 0) observe("reach", "shell-401-gone");
          else if (ans.status === 401 && (ans.headers["www-authenticate"] ?? "").includes('error="invalid_token"'))
            observe("reach", "shell-401-invalid-token");
          else if (ans.status === 401 && (s.navKind === "iframe" || s.navKind === "frame")) observe("reach", "shell-framed-401");
          else if (ans.status === 401) observe("reach", "shell-401-unauthorized");
        }
      }
    },
  };
}

// ---- Oracle 2: Sign-in, Callback & Sign-out ----

export const SignInHistorySchema = Schema.Struct({
  https: Schema.Boolean,
  open: Schema.Boolean,
  topology: Schema.Literals(["same", "cross"]),
  idpMode: Schema.Literals(["single", "singleWithEnd", "multi", "access"]),
  withChooser: Schema.Boolean,
  withTag: Schema.Boolean,
  scenario: Schema.Literals([
    "happy",
    "joinInflight",
    "outPrompt",
    "framed",
    "unknownIdp",
    "idpError",
    "missingCode",
    "badState",
    "badStateSignedIn",
    "wrongIdp",
    "emptySub",
    "deniedUser",
    "accessIn",
    "signOutFull",
    "signOutAcceptFrame",
    "signOutAcceptFrameNoMember",
  ]),
  nextKind: Schema.Literals(["local", "localQuery", "contentUrl", "evilProtoRel", "evilBackslash", "evilEdge", "evilOrigin", "acceptHost"]),
  xTag: Schema.Literals(["", "probe", "BAD_123"]),
});

export type SignInHistory = Schema.Schema.Type<typeof SignInHistorySchema>;

function nextRawFor(kind: SignInHistory["nextKind"], cfg: Config): string {
  const sc = schemeOf(cfg);
  const map: Record<SignInHistory["nextKind"], string> = {
    local: "/notes/42",
    localQuery: "/notes/42?tab=1",
    contentUrl: `${sc}doc1.${cfg.content}/page`,
    evilProtoRel: "//evil.example.net/steal",
    evilBackslash: "/notes\\evil",
    evilEdge: "/_edge/sign-in",
    evilOrigin: "https://evil.example.net/phish",
    acceptHost: `${sc}accept.${cfg.content}/_edge/accept`,
  };
  return map[kind];
}

export function expectedSafeNext(kind: SignInHistory["nextKind"], cfg: Config): string {
  if (kind === "local") return "/notes/42";
  if (kind === "localQuery") return "/notes/42?tab=1";
  if (kind === "contentUrl" && !cfg.open) return `${schemeOf(cfg)}doc1.${cfg.content}/page`;
  return "/";
}

export function driveSignIn(engine: GateEngine): OracleTarget<SignInHistory> {
  return {
    name: engine.name,
    kind: engine.kind,
    async drive(plan, observe) {
      const cfg = buildConfig(plan);
      const jar = new CookieJar();
      const denied = new Set<string>();
      const idpName = plan.idpMode === "multi" ? (plan.scenario === "happy" ? "github" : "google") : "sso";
      const id: Identity = { p: idpName, sub: "bob-1", email: "bob@example.com", name: "Bob" };
      const nextRaw = nextRawFor(plan.nextKind, cfg);
      const origin = `${schemeOf(cfg)}${cfg.shell}`;

      if (plan.scenario === "accessIn") {
        const q = makeReq({
          host: cfg.shell,
          path: "/_edge/sign-in",
          query: { next: nextRaw },
          access: { ...ALICE_ACCESS, e: BASE_NOW_S + 3600 },
          id: "acc-in",
        });
        const ans = await engine.gate(q, cfg, denied);
        let negOk = true;
        if (plan.idpMode === "access") {
          const rDen = await engine.gate(q, cfg, new Set([denyKeyOf(ALICE_ACCESS.p, ALICE_ACCESS.sub)]));
          const rFr = await engine.gate({ ...q, headers: { "sec-fetch-dest": "iframe" } }, cfg, denied);
          const rNo = await engine.gate({ ...q, access: null }, cfg, denied);
          const rAg = await engine.gate({ ...q, access: { ...ALICE_ACCESS, e: BASE_NOW_S + 3600, oauthClient: "c1" } }, cfg, denied);
          negOk =
            rDen.do === "respond" &&
            rDen.status === 401 &&
            rDen.cookies.length === 1 &&
            rFr.do === "respond" &&
            rFr.status === 401 &&
            rNo.do === "respond" &&
            rNo.status === 401 &&
            rAg.do === "respond" &&
            rAg.status === 401;
        }
        const loc = ans.do === "respond" ? (ans.headers.location ?? null) : null;
        const projLoc =
          loc && plan.idpMode !== "access" && /^https?:\/\//.test(loc)
            ? (() => {
                const u = new URL(loc);
                return `${u.origin}${u.pathname}?client_id=${u.searchParams.get("client_id") ?? ""}`;
              })()
            : loc;
        observe("result", {
          do: ans.do,
          status: ans.do === "respond" ? ans.status : null,
          location: projLoc,
          cookies: ans.do === "respond" ? cookieMetaList(ans.cookies) : [],
          negOk,
        });
        if (plan.idpMode === "access" && ans.do === "respond" && ans.status === 302) observe("reach", "access-in-sets-member");
        return;
      }

      if (plan.scenario === "signOutFull" || plan.scenario === "signOutAcceptFrame" || plan.scenario === "signOutAcceptFrameNoMember") {
        const caller =
          plan.idpMode === "access"
            ? ({ kind: "person", ...ALICE_ACCESS, i: BASE_NOW_MS, e: BASE_NOW_S + 3600 } as const)
            : ({ kind: "person", ...id, i: BASE_NOW_MS, e: BASE_NOW_S + 3600 } as const);
        const outRes = await engine.after(makeReq({ host: cfg.shell, path: "/api/sign-out", method: "POST" }), cfg, denied, "out", caller);
        observe("afterOut", { ok: outRes !== null, cookies: outRes ? cookieMetaList(outRes.cookies) : [] });
        if (outRes) observe("reach", "signout-after-out");

        const endRes = await engine.after(makeReq({ host: cfg.shell, path: "/auth/signed-out", method: "GET" }), cfg, denied, "end", {
          kind: "none",
        });
        observe("afterEnd", {
          triggered: endRes !== null,
          status: endRes?.status ?? null,
          locationHost: endRes?.headers.location ? new URL(endRes.headers.location).host : null,
        });
        if (endRes) observe("reach", "signout-after-end");

        if (!isSameSiteCfg(cfg)) {
          const mVal = await engine.seal(cfg.key, "m", { p: id.p, sub: id.sub }, BASE_NOW_S + 3600);
          const headers = { "sec-fetch-dest": plan.scenario === "signOutFull" ? "document" : "iframe" };
          const cookies = plan.scenario === "signOutAcceptFrame" ? { [cookieNameOf(cfg, "member", false)]: [mVal] } : {};
          const accAns = await engine.gate(
            makeReq({ host: `accept.${cfg.content}`, path: "/_edge/sign-out", headers, cookies, id: "so-acc" }),
            cfg,
            denied
          );
          observe("acceptSignOut", {
            do: accAns.do,
            status: accAns.do === "respond" ? accAns.status : null,
            location: accAns.do === "respond" ? (accAns.headers.location ?? null) : null,
            cookies: accAns.do === "respond" ? cookieMetaList(accAns.cookies) : [],
          });
          if (accAns.do === "respond") {
            if (accAns.status === 302) observe("reach", "signout-accept-tab");
            else if (accAns.status === 200) observe("reach", "signout-accept-frame-ok");
            else if (accAns.status === 401) observe("reach", "signout-accept-frame-401");
          }
        }
        return;
      }

      if (plan.idpMode === "access") {
        const ans = await engine.gate(makeReq({ host: cfg.shell, path: "/_edge/callback", id: "acc-cb" }), cfg, denied);
        observe("accessEdge", { do: ans.do, status: ans.do === "respond" ? ans.status : null });
        return;
      }

      if (plan.scenario === "outPrompt") jar.inject(cookieNameOf(cfg, "out"), "1", cfg.shell);
      const signInQuery: Record<string, string> = { next: nextRaw };
      if (plan.idpMode === "multi") signInQuery.idp = plan.scenario === "unknownIdp" ? "nope" : idpName;
      else if (plan.scenario === "unknownIdp") signInQuery.idp = "nope";
      if (plan.xTag) signInQuery.x = plan.xTag;
      const signInHeaders = { "sec-fetch-dest": plan.scenario === "framed" ? "iframe" : "document" };

      const r1 = await engine.gate(
        makeReq({
          host: cfg.shell,
          path: "/_edge/sign-in",
          query: signInQuery,
          headers: signInHeaders,
          cookies: jar.forHost(cfg.shell),
          id: "si-1",
        }),
        cfg,
        denied
      );
      if (r1.do !== "respond") return;
      jar.apply(cfg.shell, r1.cookies);
      const loc1 = r1.headers.location ? parseUrlParts(r1.headers.location, origin) : null;
      observe("signIn", {
        status: r1.status,
        hasLocation: loc1 !== null,
        prompt: loc1?.query.prompt ?? null,
        moreParam: loc1?.query.allow_signup ?? null,
        challengeMethod: loc1?.query.code_challenge_method ?? null,
        cookies: cookieMetaList(r1.cookies),
      });
      if (r1.status === 404) {
        observe("reach", "signin-unknown-idp-404");
        return;
      }
      if (r1.status === 401) {
        observe("reach", "signin-framed-401");
        return;
      }
      observe("reach", "signin-redirect-idp");
      if (loc1?.query.prompt === "select_account") observe("reach", "signin-out-prompt");

      const activeState = loc1!.query.state!;
      const activeChallenge = loc1!.query.code_challenge!;
      if (plan.scenario === "joinInflight") {
        const rJoin = await engine.gate(
          makeReq({ host: cfg.shell, path: "/_edge/sign-in", query: signInQuery, cookies: jar.forHost(cfg.shell), id: "si-2" }),
          cfg,
          denied
        );
        if (rJoin.do === "respond" && rJoin.headers.location) {
          jar.apply(cfg.shell, rJoin.cookies);
          const locJoin = parseUrlParts(rJoin.headers.location, origin);
          observe("joinInflight", {
            sameState: locJoin.query.state === activeState,
            sameChallenge: locJoin.query.code_challenge === activeChallenge,
          });
          observe("reach", "signin-join-inflight");
        }
      }
      if (plan.scenario === "badStateSignedIn") jar.apply(cfg.shell, await engine.signInCookies(BASE_NOW_MS, cfg, id));

      const cbQuery: Record<string, string> =
        plan.scenario === "badState"
          ? { code: "auth-code-1" }
          : plan.scenario === "badStateSignedIn"
            ? { code: "auth-code-1", state: "wrong-state" }
            : plan.scenario === "idpError"
              ? { error: "access_denied", state: activeState }
              : plan.scenario === "missingCode"
                ? { state: activeState }
                : { code: "auth-code-1", state: activeState, iss: "https://idp.example.com" };
      const cbReq = makeReq({ host: cfg.shell, path: "/_edge/callback", query: cbQuery, cookies: jar.forHost(cfg.shell), id: "cb-1" });
      const r2 = await engine.gate(cbReq, cfg, denied);
      if (r2.do === "respond") {
        observe("callback", {
          do: "respond",
          status: r2.status,
          locationPath: r2.headers.location ? parseUrlParts(r2.headers.location, origin).path : null,
          canceled: r2.headers.location ? "canceled" in parseUrlParts(r2.headers.location, origin).query : false,
          cookies: cookieMetaList(r2.cookies),
        });
        if (r2.status === 302 && r2.headers.location === "/") observe("reach", "callback-expired-signedin-home");
        else if (r2.status === 400) observe("reach", "callback-expired-400");
        else if (r2.status === 302) observe("reach", "callback-error-chooser");
        else if (r2.status === 403) observe("reach", "callback-error-403");
        return;
      }
      if (r2.do === "exchange") {
        observe("callback", {
          do: "exchange",
          idp: r2.idp,
          code: r2.code,
          pkceMatches: (await engine.sha256(r2.verifier)) === activeChallenge,
          next: r2.next,
          x: r2.x,
          iss: r2.iss ?? null,
        });
        observe("reach", "callback-exchange");
        const finalId: Identity =
          plan.scenario === "wrongIdp" ? { ...id, p: "other-idp" } : plan.scenario === "emptySub" ? { ...id, sub: "" } : id;
        if (plan.scenario === "deniedUser") denied.add(denyKeyOf(finalId.p, finalId.sub));
        const r3 = await engine.signedIn(cbReq, cfg, denied, finalId);
        let signedInGuardsOk = true;
        if (plan.scenario === "happy") {
          const b1 = await engine.signedIn({ ...cbReq, method: "POST" }, cfg, denied, finalId);
          const b2 = await engine.signedIn({ ...cbReq, host: "other.example.net" }, cfg, denied, finalId);
          const b3 = await engine.signedIn({ ...cbReq, path: "/other" }, cfg, denied, finalId);
          const b4 = await engine.signedIn(cbReq, { ...cfg, idp: "access" }, denied, finalId);
          signedInGuardsOk =
            b1.do === "respond" &&
            b1.status === 400 &&
            b2.do === "respond" &&
            b2.status === 400 &&
            b3.do === "respond" &&
            b3.status === 400 &&
            b4.do === "respond" &&
            b4.status === 400;
        }
        observe("signedIn", {
          do: r3.do,
          status: r3.do === "respond" ? r3.status : null,
          location: r3.do === "respond" ? (r3.headers.location ?? null) : null,
          cookies: r3.do === "respond" ? cookieMetaList(r3.cookies) : [],
          signedInGuardsOk,
        });
        if (r3.do === "respond") {
          if (r3.status === 302) {
            observe("reach", "signedin-success");
            jar.apply(cfg.shell, r3.cookies);
            const afterReq = await engine.gate(
              makeReq({ host: cfg.shell, path: "/app", cookies: jar.forHost(cfg.shell), id: "after-si" }),
              cfg,
              denied
            );
            observe("postSignIn", { do: afterReq.do, caller: afterReq.do === "forward" ? canonicalCaller(afterReq.caller) : null });
          } else if (r3.status === 400) observe("reach", "signedin-wrong-idp-400");
          else if (r3.status === 403) observe("reach", "signedin-denied-403");
        }
      }
    },
  };
}

// ---- Oracle 3: Content Hand-off & Cookies ----

export const HandoffHistorySchema = Schema.Struct({
  https: Schema.Boolean,
  open: Schema.Boolean,
  topology: Schema.Literals(["same", "cross"]),
  withTag: Schema.Boolean,
  idpMode: Schema.Literals(["single", "access"]),
  scenario: Schema.Literals([
    "fullHandoff",
    "nonPageNoCookie",
    "framedSameSite",
    "droppedNonceAtAccept",
    "forgedNonceAtAccept",
    "expiredTicket",
    "deniedAtVouch",
    "deniedAtAccept",
    "deniedAtContent",
    "markLoopGuard",
    "vouchNoMemberTab",
    "vouchNoMemberFrame",
    "vouchBadBack",
    "vouchBadNonce",
    "acceptBadBack",
    "dupCookieContent",
  ]),
  docLabel: Schema.Literals(["doc1", "alpha-2", "p9"]),
});

export type HandoffHistory = Schema.Schema.Type<typeof HandoffHistorySchema>;

export function driveHandoff(engine: GateEngine): OracleTarget<HandoffHistory> {
  return {
    name: engine.name,
    kind: engine.kind,
    async drive(plan, observe) {
      const cfg = buildConfig(plan);
      const jar = new CookieJar();
      const denied = new Set<string>();
      const id = plan.idpMode === "access" ? ALICE_ACCESS : ALICE;
      const docHost = `${plan.docLabel}.${cfg.content}`;
      const docOrigin = `${schemeOf(cfg)}${docHost}`;
      const shellOrigin = `${schemeOf(cfg)}${cfg.shell}`;
      const acceptHost = `accept.${cfg.content}`;
      const memberName = cookieNameOf(cfg, "member", false);
      const nonceName = cookieNameOf(cfg, "nonce", false);

      const seedShellMember = async () => {
        if (plan.idpMode === "access") {
          const r = await engine.gate(
            makeReq({ host: cfg.shell, path: "/_edge/sign-in", access: { ...ALICE_ACCESS, e: BASE_NOW_S + 3600 }, id: "seed-acc" }),
            cfg,
            denied
          );
          if (r.do === "respond") jar.apply(cfg.shell, r.cookies);
        } else jar.apply(cfg.shell, await engine.signInCookies(BASE_NOW_MS, cfg, id));
      };

      if (plan.scenario === "dupCookieContent") {
        await seedShellMember();
        const validM = await engine.seal(cfg.key, "m", { p: id.p, sub: id.sub }, BASE_NOW_S + 3600);
        jar.inject(memberName, "m.forged.sig", docHost, cfg.content.replace(/:\d+$/, ""));
        jar.inject(memberName, validM, docHost, cfg.content.replace(/:\d+$/, ""));
        const r = await engine.gate(
          makeReq({ host: docHost, path: "/doc", headers: { "sec-fetch-dest": "iframe" }, cookies: jar.forHost(docHost), id: "dup-c" }),
          cfg,
          denied
        );
        observe("content", { do: r.do, caller: r.do === "forward" ? canonicalCaller(r.caller) : null });
        if (r.do === "forward") observe("reach", cfg.open ? "content-open-nobody" : "content-member-forward");
        return;
      }
      if (plan.scenario === "deniedAtContent") {
        const validM = await engine.seal(cfg.key, "m", { p: id.p, sub: id.sub }, BASE_NOW_S + 3600);
        jar.inject(memberName, validM, docHost, cfg.content.replace(/:\d+$/, ""));
        denied.add(denyKeyOf(id.p, id.sub));
        const r = await engine.gate(
          makeReq({ host: docHost, path: "/doc", headers: { "sec-fetch-dest": "document" }, cookies: jar.forHost(docHost), id: "den-c" }),
          cfg,
          denied
        );
        observe("content", {
          do: r.do,
          status: r.do === "respond" ? r.status : null,
          caller: r.do === "forward" ? canonicalCaller(r.caller) : null,
          cookies: r.do === "respond" ? cookieMetaList(r.cookies) : [],
        });
        if (r.do === "respond" && r.status === 401) observe("reach", "content-member-denied");
        if (r.do === "forward" && cfg.open) observe("reach", "content-open-nobody");
        return;
      }
      if (plan.scenario === "markLoopGuard" || plan.scenario === "nonPageNoCookie" || plan.scenario === "framedSameSite") {
        if (plan.scenario === "markLoopGuard")
          jar.inject(nonceName, await engine.seal(cfg.key, "d", {}, BASE_NOW_S + 20), docHost, cfg.content.replace(/:\d+$/, ""));
        const headers =
          plan.scenario === "nonPageNoCookie" ? { "sec-fetch-dest": "empty", accept: "application/json" } : { "sec-fetch-dest": "iframe" };
        const r = await engine.gate(
          makeReq({ host: docHost, path: "/doc", headers, cookies: jar.forHost(docHost), id: "c-edge" }),
          cfg,
          denied
        );
        observe("content", {
          do: r.do,
          status: r.do === "respond" ? r.status : null,
          caller: r.do === "forward" ? canonicalCaller(r.caller) : null,
        });
        if (r.do === "forward" && cfg.open) observe("reach", "content-open-nobody");
        else if (r.do === "respond" && r.status === 401) {
          if (plan.scenario === "markLoopGuard" && !isSameSiteCfg(cfg) && !cfg.open) observe("reach", "handoff-mark-loop-guard");
          if (plan.scenario === "nonPageNoCookie") observe("reach", "content-nonpage-401");
          if (plan.scenario === "framedSameSite" && isSameSiteCfg(cfg) && !cfg.open) observe("reach", "content-samesite-framed-401");
        }
        return;
      }
      if (
        plan.scenario === "vouchNoMemberTab" ||
        plan.scenario === "vouchNoMemberFrame" ||
        plan.scenario === "vouchBadBack" ||
        plan.scenario === "vouchBadNonce"
      ) {
        if (plan.scenario === "vouchBadBack" || plan.scenario === "vouchBadNonce") await seedShellMember();
        const back = plan.scenario === "vouchBadBack" ? "https://evil.example.net/x" : `${docOrigin}/doc`;
        const n = plan.scenario === "vouchBadNonce" ? "too-short" : await engine.sha256("sample-nonce");
        const dest = plan.scenario === "vouchNoMemberFrame" ? "iframe" : "document";
        const r = await engine.gate(
          makeReq({
            host: cfg.shell,
            path: "/_edge/vouch",
            query: { back, n },
            headers: { "sec-fetch-dest": dest },
            cookies: jar.forHost(cfg.shell),
            id: "v-edge",
          }),
          cfg,
          denied
        );
        const lp = r.do === "respond" && r.headers.location ? parseUrlParts(r.headers.location, shellOrigin) : null;
        observe("vouch", {
          do: r.do,
          status: r.do === "respond" ? r.status : null,
          locationPath: lp?.path ?? null,
          locationNext: lp?.query.next ?? null,
        });
        if (r.do === "respond" && !isSameSiteCfg(cfg) && !cfg.open) {
          if (plan.scenario === "vouchNoMemberTab" && r.status === 302) observe("reach", "vouch-no-member-tab");
          if (plan.scenario === "vouchNoMemberFrame" && r.status === 401) observe("reach", "vouch-no-member-frame");
          if ((plan.scenario === "vouchBadBack" || plan.scenario === "vouchBadNonce") && r.status === 400)
            observe("reach", "vouch-bad-params");
        }
        return;
      }

      await seedShellMember();
      if (isSameSiteCfg(cfg)) {
        const r1 = await engine.gate(
          makeReq({ host: docHost, path: "/doc", headers: { "sec-fetch-dest": "document" }, id: "ss-1" }),
          cfg,
          denied
        );
        observe("step1", {
          do: r1.do,
          status: r1.do === "respond" ? r1.status : null,
          caller: r1.do === "forward" ? canonicalCaller(r1.caller) : null,
        });
        if (r1.do === "respond" && r1.status === 302) observe("reach", "content-samesite-redirect");
        if (r1.do === "forward" && cfg.open) observe("reach", "content-open-nobody");
        return;
      }
      const r1 = await engine.gate(
        makeReq({ host: docHost, path: "/doc", query: { v: "1" }, headers: { "sec-fetch-dest": "iframe" }, id: "ho-1" }),
        cfg,
        denied
      );
      if (r1.do === "forward") {
        observe("step1", { do: "forward", caller: canonicalCaller(r1.caller) });
        if (cfg.open) observe("reach", "content-open-nobody");
        return;
      }
      if (r1.do !== "respond") return;
      const hop1 = extractHopUrl(r1.body);
      observe("step1", {
        status: r1.status,
        hasHop: hop1 !== null,
        csp: r1.headers["content-security-policy"] ?? null,
        cookies: cookieMetaList(r1.cookies),
      });
      observe("reach", "handoff-start-hop");
      jar.apply(docHost, r1.cookies);

      const u1 = parseUrlParts(hop1!, shellOrigin);
      if (plan.scenario === "deniedAtVouch") denied.add(denyKeyOf(id.p, id.sub));
      const r2 = await engine.gate(
        makeReq({
          host: u1.host,
          path: u1.path,
          query: u1.query,
          headers: { "sec-fetch-dest": "iframe" },
          cookies: jar.forHost(u1.host),
          id: "ho-2",
        }),
        cfg,
        denied
      );
      if (r2.do !== "respond") return;
      const hop2 = extractHopUrl(r2.body);
      observe("step2", { status: r2.status, hasHop: hop2 !== null, cookies: cookieMetaList(r2.cookies) });
      if (r2.status === 401 && plan.scenario === "deniedAtVouch") {
        observe("reach", "vouch-denied");
        return;
      }
      if (!hop2) return;
      observe("reach", "handoff-vouch-ticket");

      const u2 = parseUrlParts(hop2, `${schemeOf(cfg)}${acceptHost}`);
      const accQuery = { ...u2.query, ...(plan.scenario === "acceptBadBack" ? { back: "https://evil.example.net/steal" } : {}) };
      if (plan.scenario === "deniedAtAccept") denied.add(denyKeyOf(id.p, id.sub));
      const accCookies =
        plan.scenario === "droppedNonceAtAccept"
          ? {}
          : plan.scenario === "forgedNonceAtAccept"
            ? { [nonceName]: ["n.script-chosen.sig"] }
            : jar.forHost(acceptHost);
      const r3 = await engine.gate(
        makeReq({
          host: u2.host,
          path: u2.path,
          query: accQuery,
          headers: { "sec-fetch-dest": "iframe" },
          cookies: accCookies,
          now: plan.scenario === "expiredTicket" ? BASE_NOW_MS + 120_000 : BASE_NOW_MS,
          id: "ho-3",
        }),
        cfg,
        denied
      );
      if (r3.do !== "respond") return;
      const hop3 = extractHopUrl(r3.body);
      observe("step3", {
        status: r3.status,
        hasHop: hop3 !== null,
        contentType: r3.headers["content-type"] ?? null,
        cookies: cookieMetaList(r3.cookies),
      });
      if (plan.scenario === "droppedNonceAtAccept" && r3.status === 400) {
        observe("reach", "handoff-accept-unsupported");
        return;
      }
      if (plan.scenario === "forgedNonceAtAccept" && r3.status === 400) {
        observe("reach", "handoff-accept-bad-nonce");
        return;
      }
      if (plan.scenario === "deniedAtAccept" && r3.status === 400) {
        observe("reach", "handoff-accept-denied");
        return;
      }
      if (!hop3) return;
      observe("reach", "handoff-accept-success");
      jar.apply(acceptHost, r3.cookies);

      const u3 = parseUrlParts(hop3, docOrigin);
      const r4 = await engine.gate(
        makeReq({
          host: u3.host,
          path: u3.path,
          query: u3.query,
          headers: { "sec-fetch-dest": "iframe" },
          cookies: jar.forHost(u3.host),
          id: "ho-4",
        }),
        cfg,
        denied
      );
      observe("step4", { do: r4.do, caller: r4.do === "forward" ? canonicalCaller(r4.caller) : null });
      if (r4.do === "forward") observe("reach", "content-member-forward");
    },
  };
}

export function expectedAuthStep(plan: AuthHistory, i: number) {
  const cfg = buildConfig(plan);
  const s = plan.steps[i]!;
  if (s.pathKind === "edgeUnknown" || s.hostKind === "accept") return { do: "respond", status: 404 };
  if (s.hostKind === "content") {
    if (cfg.open) return { do: "forward", callerKind: "none" };
    const hasMember = !s.dropMember && (s.credKind === "person" || s.credKind === "personDupCookie" || s.credKind === "accessPerson");
    if (hasMember) return s.denied ? { do: "respond", status: 401, clearsCookies: true } : { do: "forward", callerKind: "person" };
    const page = s.method === "GET" && s.navKind !== "fetch";
    const framed = s.navKind === "iframe" || s.navKind === "frame";
    if (!page || (isSameSiteCfg(cfg) && framed)) return { do: "respond", status: 401 };
    return isSameSiteCfg(cfg) ? { do: "respond", status: 302 } : { do: "respond", status: 200 };
  }
  if (s.hostKind === "site") return { do: "forward", callerKind: "none" };
  if (s.hostKind === "unknown") return { do: "respond", status: 404 };
  if (cfg.health && (s.method === "GET" || s.method === "HEAD") && s.pathKind === "health") return { do: "forward", callerKind: "none" };
  let caller: "none" | "person" | "agent" | "bad" | "gone" = "none";
  if (plan.idpMode === "access") {
    if (s.credKind === "accessPerson") caller = s.denied ? "gone" : "person";
    else if (s.credKind === "accessAgent") caller = s.denied ? "bad" : "agent";
  } else if (s.credKind === "agent" || s.credKind === "agentAndPerson") caller = s.denied ? "bad" : "agent";
  else if (s.credKind === "agentBad") caller = "bad";
  else if (s.credKind === "person" || s.credKind === "personDupCookie") caller = s.denied ? "gone" : "person";
  if (caller === "gone") return { do: "respond", status: 401, clearsCookies: true };
  if (caller === "bad") {
    const bearer = plan.idpMode !== "access" && (s.credKind === "agent" || s.credKind === "agentBad" || s.credKind === "agentAndPerson");
    return { do: "respond", status: 401, invalidToken: bearer };
  }
  const mutating = !/^(GET|HEAD|OPTIONS)$/.test(s.method);
  const csrf = mutating && (s.originKind === "sameSite" || s.originKind === "crossSite" || s.originKind === "originMismatch");
  if (caller === "person" && csrf) return { do: "respond", status: 403 };
  if (s.method === "GET" && s.pathKind === "signedOut") {
    if (plan.idpMode === "access") return { do: "respond", status: 302, locationPath: "/cdn-cgi/access/logout" };
    if (caller === "none") return { do: "forward", callerKind: "none" };
  }
  const page = s.method === "GET" && s.navKind !== "fetch";
  const framed = s.navKind === "iframe" || s.navKind === "frame";
  if (caller === "none" && !cfg.open)
    return page && !framed && plan.idpMode !== "access" ? { do: "respond", status: 302 } : { do: "respond", status: 401 };
  return { do: "forward", callerKind: caller, expectsMemberBackfill: caller === "person" && page && s.dropMember };
}
