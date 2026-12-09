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

        if (s.credKind === "person" || s.credKind === "personDupCookie") {
          cookies[shellCookieName] = s.credKind === "personDupCookie" ? ["s.bogus.sig", validShellVal] : [validShellVal];
        } else if (s.credKind === "personExpired") cookies[shellCookieName] = [expiredShellVal];
        else if (s.credKind === "agent") headers.authorization = `Bearer ${agentTok}`;
        else if (s.credKind === "agentBad") headers.authorization = `Bearer ${expiredTok}`;
        else if (s.credKind === "agentAndPerson") {
          headers.authorization = `Bearer ${agentTok}`;
          cookies[shellCookieName] = [validShellVal];
        } else if (s.credKind === "accessPerson") access = { ...ALICE_ACCESS, e: BASE_NOW_S + 3600 };
        else if (s.credKind === "accessAgent") access = { ...ALICE_ACCESS, e: BASE_NOW_S + 3600, oauthClient: "mcp-cli" };
        else if (s.credKind === "accessExpired") access = { ...ALICE_ACCESS, e: BASE_NOW_S - 5 };

        const ans = await engine.gate(
          makeReq({ method: s.method, host: reqHost, path, headers, cookies, access, id: `auth-${i}` }),
          cfg,
          denied
        );
        observe(
          "step",
          ans.do === "forward"
            ? { step: i, do: "forward", caller: canonicalCaller(ans.caller), setCookies: cookieMetaList(ans.cookies) }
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

        if (s.hostKind === "content" && s.pathKind !== "edgeUnknown" && ans.do === "forward" && ans.caller.kind === "none")
          observe("reach", "content-forward-nobody");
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
          else if (cfg.open) observe("reach", "shell-nobody-open");
        }
        if (s.hostKind === "shell" && ans.do === "respond") {
          if (ans.status === 302 && ans.headers.location === "/cdn-cgi/access/logout") observe("reach", "access-signed-out-redirect");
          else if (ans.status === 200 && s.pathKind === "signedOut") observe("reach", "signed-out-edge-200");
          else if (ans.status === 302) observe("reach", "shell-redirect-signin");
          else if (ans.status === 403) observe("reach", "shell-403-csrf");
          else if (
            ans.status === 401 &&
            s.denied &&
            (s.credKind === "person" || s.credKind === "personDupCookie" || s.credKind === "accessPerson")
          )
            observe("reach", "shell-401-gone");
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
    "signOutFull",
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

export function expectedSafeNext(kind: SignInHistory["nextKind"], _cfg: Config): string {
  if (kind === "local") return "/notes/42";
  if (kind === "localQuery") return "/notes/42?tab=1";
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

      if (plan.scenario === "signOutFull") {
        const caller =
          plan.idpMode === "access"
            ? ({ kind: "person", ...ALICE_ACCESS, i: BASE_NOW_MS, e: BASE_NOW_S + 3600 } as const)
            : ({ kind: "person", ...id, i: BASE_NOW_MS, e: BASE_NOW_S + 3600 } as const);
        const outRes = await engine.after(makeReq({ host: cfg.shell, path: "/api/sign-out", method: "POST" }), cfg, denied, "out", caller);
        observe("afterOut", { ok: outRes !== null, cookies: outRes ? cookieMetaList(outRes.cookies) : [] });
        if (outRes) observe("reach", "signout-after-out");

        const endRes = await engine.gate(
          makeReq({ host: cfg.shell, path: "/auth/signed-out", query: { end: "" }, method: "GET" }),
          cfg,
          denied
        );
        const endLoc = endRes.do === "respond" ? endRes.headers.location : undefined;
        const triggered = endRes.do === "respond" && endRes.status === 302 && !!endLoc?.startsWith("https://idp.example.com/logout");
        observe("afterEnd", {
          triggered,
          status: endRes.do === "respond" ? endRes.status : null,
          locationHost: endLoc?.startsWith("http") ? new URL(endLoc).host : null,
        });
        if (triggered) observe("reach", "signout-after-end");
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
  scenario: Schema.Literals(["contentDocument", "contentIframe", "contentApi", "removedVouch404", "removedAccept404", "removedSignOut404"]),
  docLabel: Schema.Literals(["doc1", "alpha-2", "p9"]),
});

export type HandoffHistory = Schema.Schema.Type<typeof HandoffHistorySchema>;

export function driveHandoff(engine: GateEngine): OracleTarget<HandoffHistory> {
  return {
    name: engine.name,
    kind: engine.kind,
    async drive(plan, observe) {
      const cfg = buildConfig(plan);
      const denied = new Set<string>();
      const docHost = `${plan.docLabel}.${cfg.content}`;
      const acceptHost = `accept.${cfg.content}`;

      if (plan.scenario === "removedVouch404") {
        const r = await engine.gate(makeReq({ host: cfg.shell, path: "/_edge/vouch", id: "rem-v" }), cfg, denied);
        observe("content", { do: r.do, status: r.do === "respond" ? r.status : null, cookies: r.do === "respond" ? r.cookies : [] });
        if (r.do === "respond" && r.status === 404) observe("reach", "removed-edge-404");
        return;
      }
      if (plan.scenario === "removedAccept404" || plan.scenario === "removedSignOut404") {
        const path = plan.scenario === "removedAccept404" ? "/_edge/accept" : "/_edge/sign-out";
        const r = await engine.gate(makeReq({ host: acceptHost, path, id: "rem-a" }), cfg, denied);
        observe("content", { do: r.do, status: r.do === "respond" ? r.status : null, cookies: r.do === "respond" ? r.cookies : [] });
        if (r.do === "respond" && r.status === 404) observe("reach", "removed-edge-404");
        return;
      }
      const headers =
        plan.scenario === "contentApi"
          ? { "sec-fetch-dest": "empty", accept: "application/json" }
          : { "sec-fetch-dest": plan.scenario === "contentIframe" ? "iframe" : "document" };
      const r = await engine.gate(makeReq({ host: docHost, path: "/doc", headers, id: "doc-nf" }), cfg, denied);
      observe("content", {
        do: r.do,
        caller: r.do === "forward" ? canonicalCaller(r.caller) : null,
        cookies: r.do === "forward" ? r.cookies : [],
      });
      if (r.do === "forward" && r.caller.kind === "none") observe("reach", "content-nobody");
    },
  };
}

export function expectedAuthStep(plan: AuthHistory, i: number) {
  const cfg = buildConfig(plan);
  const s = plan.steps[i]!;
  if (s.pathKind === "edgeUnknown") return { do: "respond", status: 404 };
  if (s.hostKind === "content") return { do: "forward", callerKind: "none" };
  if (s.hostKind === "site") return { do: "forward", callerKind: "none" };
  if (s.hostKind === "unknown" || s.hostKind === "accept") return { do: "respond", status: 404 };
  if (cfg.health && (s.method === "GET" || s.method === "HEAD") && s.pathKind === "health") return { do: "forward", callerKind: "none" };
  let caller: "none" | "person" | "agent" | "bad" | "gone" = "none";
  if (plan.idpMode === "access") {
    if (s.credKind === "accessPerson") caller = s.denied ? "gone" : "person";
    else if (s.credKind === "accessAgent") caller = s.denied ? "bad" : "agent";
  } else if (s.credKind === "agent" || s.credKind === "agentAndPerson") caller = s.denied ? "bad" : "agent";
  else if (s.credKind === "agentBad") caller = "bad";
  else if (s.credKind === "person" || s.credKind === "personDupCookie") caller = s.denied ? "gone" : "person";
  if (caller === "gone") return { do: "respond", status: 401, clearsCookies: plan.idpMode !== "access" };
  if (caller === "bad") {
    const bearer = plan.idpMode !== "access" && (s.credKind === "agent" || s.credKind === "agentBad" || s.credKind === "agentAndPerson");
    return { do: "respond", status: 401, invalidToken: bearer };
  }
  const mutating = !/^(GET|HEAD|OPTIONS)$/.test(s.method);
  const csrf = mutating && (s.originKind === "sameSite" || s.originKind === "crossSite" || s.originKind === "originMismatch");
  if (caller === "person" && csrf) return { do: "respond", status: 403 };
  if (s.method === "GET" && s.pathKind === "signedOut") {
    if (plan.idpMode === "access") return { do: "respond", status: 302, locationPath: "/cdn-cgi/access/logout" };
    if (caller === "none" && !cfg.open) return { do: "respond", status: 200 };
  }
  const page = s.method === "GET" && s.navKind !== "fetch";
  const framed = s.navKind === "iframe" || s.navKind === "frame";
  if (caller === "none" && !cfg.open)
    return page && !framed && plan.idpMode !== "access" ? { do: "respond", status: 302 } : { do: "respond", status: 401 };
  return { do: "forward", callerKind: caller };
}
