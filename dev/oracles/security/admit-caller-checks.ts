// Deep security & boundary checks for server/identity/admit.ts and server/identity/caller.ts,
// imported by dev/oracles/security/security-admit-caller.oracle.test.ts.

import { HttpServerResponse } from "effect/http";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { ACCESS_SIGN_OUT, ASK, CALLBACK, SIGN_IN, SIGNED_OUT_AT } from "../../../gate/core.ts";
import { toWeb } from "../../../server/http.ts";
import { accessAgentLabel, actingAdmin, refusedAgent, sessionOf, signedOut, viewRequest } from "../../../server/identity/admit.ts";
import { DEV, edgeKey, gateConfig, signedOutAt, vouchedOf, wantsGroups } from "../../../server/identity/caller.ts";
import type { Provider } from "../../../server/identity/providers.ts";
import type { Platform } from "../../../server/platform.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const ORIGIN = "https://erga.example.com";
const HOUR = 3_600_000;
const BASE_T = 1_800_000_000_000;

export async function checkAdmitSecurityBoundaries(): Promise<void> {
  // 1. NOBODY caller (`kind: "none"`) MUST NOT invoke person()/identities.find()
  {
    let findCalls = 0;
    const platform = {
      secret: "s",
      dev: () => false,
      signIn: { mode: "oauth", devLogin: "dev" },
      pagesDomain: () => "pages.example.com",
      directory: {
        identities: {
          find: async () => {
            findCalls++;
            return null;
          },
        },
        users: {
          allowed: async () => false,
          get: async () => null,
          signedIn: async () => null,
          actsAsAdmin: async () => false,
        },
        recheck: { hours: () => null, passed: async () => {} },
        find: async () => null,
      },
      grants: { good: async () => null },
    } as unknown as Platform;
    const req = new Request(`${ORIGIN}/documents`);
    check((await sessionOf(platform, req)) === null && findCalls === 0, "kind=none caller must return null without calling person()");
    check((await actingAdmin(platform.directory.users, null)) === false, "actingAdmin(null) is false");
  }

  // 2. Exact sessionsEnded / user.ended boundaries (<= vs <), dev vs non-dev name/as/recheck.passed,
  //    Access-mode signedOut redirect vs non-page, non-Access 400+ page redirect no-store, and tooOld()!
  {
    const signedInCalls: { login: string; name: string | null; create?: boolean }[] = [];
    const passedCalls: { provider: string; sub: string; i: number; checked: number | null }[] = [];
    let recheckHours: number | null = null;
    let sessionsEnded = 0;
    let userEnded = 0;
    let avatar: string | null = null;
    let devHost = false;
    let signInMode: Platform["signIn"] = {
      mode: "oauth",
      apps: {},
      origins: {},
      issuer: null,
      devLogin: "dev",
    } as unknown as Platform["signIn"];
    let rejectPassed = false;

    const platform = {
      secret: "s",
      dev: () => devHost,
      get signIn() {
        return signInMode;
      },
      pagesDomain: () => "pages.example.com",
      directory: {
        identities: {
          find: async (_p: string, sub: string) =>
            sub === "sub-ada" ? { login: "ada", sessionsEnded, recheck: "8", lastUsed: BASE_T - 1000 } : null,
        },
        users: {
          allowed: async (login: string) => login === "ada" || login === "devuser",
          get: async (login: string) => (login === "ada" ? { login: "ada", name: "Ada", ended: userEnded, avatar } : null),
          signedIn: async (login: string, name: string | null, opts?: { create?: boolean }) => {
            signedInCalls.push({ login, name, create: opts?.create });
            return { login, name: name || login, ended: userEnded, avatar };
          },
          actsAsAdmin: async () => true,
        },
        recheck: {
          hours: (raw: string | null) => (raw ? recheckHours : null),
          passed: async (provider: string, sub: string, i: number, checked: number | null) => {
            passedCalls.push({ provider, sub, i, checked });
            if (rejectPassed) throw new Error("recheck write failed");
          },
        },
        find: async (ref: string) => (ref === "/ada/notes" || ref === "/_home" ? { id: "doc1" } : null),
      },
      grants: {
        good: async (who: { g: string }) => (who.g === "g1" ? { id: "g1", login: "ada", scope: "documents", docId: null } : null),
      },
    } as unknown as Platform;

    const personCaller = (i: number, p = "github", sub = "sub-ada"): Proven => ({
      kind: "person",
      p,
      sub,
      email: "ada@example.com",
      name: "Ada Lovelace",
      i,
      e: Math.floor(BASE_T / 1000) + 3600,
    });

    // 2a. Exact `who.i <= account.sessionsEnded`: equal MUST be rejected & mark `ended`; +1 MUST be admitted!
    sessionsEnded = BASE_T;
    userEnded = 0;
    const reqEqSess = withCaller(new Request(`${ORIGIN}/documents`, { headers: { "sec-fetch-dest": "document" } }), personCaller(BASE_T));
    check((await sessionOf(platform, reqEqSess)) === null, "who.i === account.sessionsEnded must be rejected");
    const out401 = toWeb(signedOut(platform, reqEqSess, HttpServerResponse.empty({ status: 401 })));
    check(
      out401.status === 302 &&
        out401.headers.get("location") === "/documents" &&
        out401.headers.get("cache-control") === "no-store" &&
        out401.headers.get(ASK) === "out",
      "signedOut on 400+ page redirect sets Cache-Control: no-store and x-erga-ask: out"
    );

    // Same ended request behind Cloudflare Access mode: page redirects to ACCESS_SIGN_OUT?returnTo=..., non-page returns answer unchanged!
    const accessSignIn = {
      mode: "gate",
      at: "inside",
      sso: { idp: "access", access: { team: "t", aud: "a" } },
    } as unknown as Platform["signIn"];
    const accessPageOut = toWeb(signedOut({ signIn: accessSignIn }, reqEqSess, HttpServerResponse.empty({ status: 200 })));
    check(
      accessPageOut.status === 302 &&
        accessPageOut.headers.get("location") === `${ACCESS_SIGN_OUT}?returnTo=${encodeURIComponent(`${ORIGIN}/documents`)}` &&
        accessPageOut.headers.get("cache-control") === "no-store",
      "signedOut in Access mode redirects page to ACCESS_SIGN_OUT?returnTo=... with no-store"
    );
    const reqEqSessApi = withCaller(new Request(`${ORIGIN}/api/docs`, { method: "POST" }), personCaller(BASE_T));
    check((await sessionOf(platform, reqEqSessApi)) === null, "POST ended session rejected");
    const accessApiOut = toWeb(signedOut({ signIn: accessSignIn }, reqEqSessApi, HttpServerResponse.empty({ status: 401 })));
    check(
      accessApiOut.status === 401 && accessApiOut.headers.get(ASK) === null,
      "signedOut in Access mode leaves non-page answer unchanged"
    );

    // `who.i === account.sessionsEnded + 1` MUST succeed, call `recheck.passed`, omit `as` & `avatar` keys, and pass `name=null` to `signedIn` on non-dev host!
    signedInCalls.length = 0;
    passedCalls.length = 0;
    rejectPassed = true;
    const reqAfterSess = withCaller(new Request(`${ORIGIN}/documents?user=victim`), personCaller(BASE_T + 1));
    const sesOk = await sessionOf(platform, reqAfterSess);
    check(
      sesOk !== null &&
        sesOk.login === "ada" &&
        sesOk.name === "Ada" &&
        !("as" in sesOk) &&
        !("avatar" in sesOk) &&
        signedInCalls.at(-1)?.name === null &&
        signedInCalls.at(-1)?.create === false &&
        passedCalls.length === 1 &&
        passedCalls[0]!.i === BASE_T + 1,
      "admitted non-dev person ignores ?user=, omits absent avatar/as keys, passes null name to signedIn, and calls recheck.passed even on rejection"
    );
    rejectPassed = false;

    // 2b. Exact `who.i <= user.ended` (with `sessionsEnded = 0` so account check passes and reaches user.ended check!):
    sessionsEnded = 0;
    userEnded = BASE_T;
    const reqEqUser = withCaller(new Request(`${ORIGIN}/documents`), personCaller(BASE_T));
    check((await sessionOf(platform, reqEqUser)) === null, "who.i === user.ended must be rejected");
    const userEndedOut = toWeb(signedOut(platform, reqEqUser, HttpServerResponse.empty({ status: 200 })));
    check(userEndedOut.headers.get(ASK) === "out", "user.ended rejection marks request ended for signedOut");
    const reqAfterUser = withCaller(new Request(`${ORIGIN}/documents`), personCaller(BASE_T + 1));
    check((await sessionOf(platform, reqAfterUser)) !== null, "who.i === user.ended + 1 admitted");

    // 2c. Dev issuer (`p: DEV`) on dev host skips sessionsEnded, user.ended, tooOld, AND recheck.passed, passes dev name to signedIn!
    devHost = true;
    sessionsEnded = BASE_T + 9999;
    userEnded = BASE_T + 9999;
    recheckHours = 1;
    signedInCalls.length = 0;
    passedCalls.length = 0;
    const reqDev = withCaller(new Request("http://localhost:4712/documents?user=Guest"), personCaller(1000, DEV, "devuser"));
    const sesDev = await sessionOf(platform, reqDev);
    check(
      sesDev !== null &&
        sesDev.login === "devuser" &&
        sesDev.as === "Guest" &&
        signedInCalls.at(-1)?.name === "Ada Lovelace" &&
        signedInCalls.at(-1)?.create === true &&
        passedCalls.length === 0,
      "dev issuer on localhost skips ended/tooOld/recheck.passed and forwards name + ?user="
    );
    devHost = false;
    sessionsEnded = 0;
    userEnded = 0;

    // 2d. tooOld() + signedOut() re-check boundaries (page half-hours vs non-page full-hours, /auth/ & pagesDomain exemption, oauth vs gate SIGN_IN)
    const origNow = Date.now;
    Date.now = () => BASE_T;
    try {
      recheckHours = 8;
      // Page GET at exact half-life (4h): MUST be tooOld and signedOut redirects to /auth/github?next=... with no-store
      const reqPageHalf = withCaller(
        new Request(`${ORIGIN}/ada/notes?x=1`, { headers: { "sec-fetch-dest": "document" } }),
        personCaller(BASE_T - 4 * HOUR)
      );
      check((await sessionOf(platform, reqPageHalf)) === null, "page GET at exact hours/2 is tooOld");
      const redirOauth = toWeb(signedOut(platform, reqPageHalf, HttpServerResponse.empty({ status: 401 })));
      check(
        redirOauth.status === 302 &&
          redirOauth.headers.get("location") === `/auth/github?next=${encodeURIComponent("/ada/notes?x=1")}` &&
          redirOauth.headers.get("cache-control") === "no-store",
        "tooOld page in oauth mode redirects to /auth/<p>?next=... with no-store"
      );

      // Page GET 1 ms before half-life: NOT tooOld!
      const reqPageBefore = withCaller(
        new Request(`${ORIGIN}/ada/notes`, { headers: { "sec-fetch-dest": "document" } }),
        personCaller(BASE_T - 4 * HOUR + 1)
      );
      check((await sessionOf(platform, reqPageBefore)) !== null, "page GET 1ms before hours/2 is still admitted");

      // /auth/ path at 4h (half-life): NOT treated as page, so NOT tooOld until full 8h; at 8h returns null AND signedOut does NOT redirect!
      const reqAuthHalf = withCaller(
        new Request(`${ORIGIN}/auth/sign-in`, { headers: { "sec-fetch-dest": "document" } }),
        personCaller(BASE_T - 4 * HOUR)
      );
      check((await sessionOf(platform, reqAuthHalf)) !== null, "/auth/ path is not treated as page (allowed at hours/2)");
      const reqAuthFull = withCaller(
        new Request(`${ORIGIN}/auth/sign-in`, { headers: { "sec-fetch-dest": "document" } }),
        personCaller(BASE_T - 8 * HOUR)
      );
      check((await sessionOf(platform, reqAuthFull)) === null, "/auth/ path at full hours is tooOld");
      const authOut = toWeb(signedOut(platform, reqAuthFull, HttpServerResponse.empty({ status: 401 })));
      check(
        authOut.status === 401 && authOut.headers.get("location") === null,
        "tooOld non-page keeps original answer without redirecting"
      );

      // Document subdomain (*.pages.example.com) at 4h is NOT a page (allowed at 4h, rejected without redirect at 8h)
      const reqDocSubHalf = withCaller(
        new Request("https://abc-ada.pages.example.com/index.html", { headers: { "sec-fetch-dest": "document" } }),
        personCaller(BASE_T - 4 * HOUR)
      );
      check((await sessionOf(platform, reqDocSubHalf)) !== null, "pagesDomain subdomain is not treated as page (allowed at hours/2)");

      // Gate mode tooOld page redirects to SIGN_IN?next=...
      signInMode = {
        mode: "gate",
        at: "inside",
        sso: { idp: { sso: { authorize: "https://idp.example.com", client: "c", scope: "openid" } } },
      } as unknown as Platform["signIn"];
      const reqGateOld = withCaller(
        new Request(`${ORIGIN}/documents`, { headers: { "sec-fetch-dest": "document" } }),
        personCaller(BASE_T - 4 * HOUR, "sso")
      );
      check((await sessionOf(platform, reqGateOld)) === null, "gate mode page at hours/2 is tooOld");
      const redirGate = toWeb(signedOut(platform, reqGateOld, HttpServerResponse.empty({ status: 401 })));
      check(
        redirGate.status === 302 && redirGate.headers.get("location") === `${SIGN_IN}?next=${encodeURIComponent("/documents")}`,
        "tooOld page in gate mode redirects to SIGN_IN?next=..."
      );
    } finally {
      Date.now = origNow;
    }

    // 3. agentModeOf(platform) == "off" && !onPrivate blocks agents; privateHost admits agents even when agents="off"!
    const offPlat = {
      ...platform,
      signIn: { mode: "oauth", apps: {}, origins: {}, issuer: null, devLogin: "dev" },
      agents: "off",
      oauth: { privateHost: "priv.example.com", redirects: [], trustedRedirects: [] },
    } as unknown as Platform;
    const agCaller: Proven = { kind: "agent", p: "github", sub: "sub-ada", g: "g1" };
    const reqOffPublic = withCaller(new Request(`${ORIGIN}/api/tools/whoami`), agCaller);
    check(
      (await sessionOf(offPlat, reqOffPublic)) === null && (await refusedAgent(offPlat, reqOffPublic)) === true,
      "agents=off refuses agent on public host"
    );
    const reqOffPriv = withCaller(new Request("https://priv.example.com/api/tools/whoami"), agCaller);
    check(
      (await sessionOf(offPlat, reqOffPriv))?.login === "ada" && (await refusedAgent(offPlat, reqOffPriv)) === false,
      "agents=off still admits agent on configured privateHost"
    );

    // 4. accessAgentLabel with absent user-agent header + empty clientId -> "Access agent"
    check(
      accessAgentLabel(new Request(`${ORIGIN}/mcp`), "!!!") === "Access agent",
      "accessAgentLabel fallback without UA or alnum clientId"
    );

    // 5. viewRequest(as=null), view() with disallowed user & no avatar, onDocument("/") & onDocument("/single")
    const vrNull = viewRequest(`${ORIGIN}/api/tools/read`, { method: "GET", headers: new Headers() }, null);
    check((await sessionOf(platform, vrNull)) === null, "viewRequest with as=null never attaches view session");

    const vrDisallowed = viewRequest(`${ORIGIN}/api/tools/read`, { method: "GET", headers: new Headers() }, { login: "bo", doc: "doc1" });
    check((await sessionOf(platform, vrDisallowed)) === null, "view session rejected when user is not allowed");

    const vrNoAvatar = viewRequest(`${ORIGIN}/api/tools/read`, { method: "GET", headers: new Headers() }, { login: "ada", doc: "doc1" });
    const sesView = await sessionOf(platform, vrNoAvatar);
    check(sesView !== null && sesView.view === true && !("avatar" in sesView), "view session omits avatar key when user.avatar is null");

    const seenRefs: string[] = [];
    const findSpyPlat = {
      ...platform,
      directory: {
        ...platform.directory,
        find: async (ref: string) => {
          seenRefs.push(ref);
          return ref === "/_home" ? { id: "doc1" } : null;
        },
      },
    } as unknown as Platform;
    const vrRoot = viewRequest(`${ORIGIN}/`, { method: "GET", headers: new Headers() }, { login: "ada", doc: "doc1" });
    check(
      (await sessionOf(findSpyPlat, vrRoot)) === null && seenRefs.length === 0,
      "onDocument('/') returns false without calling directory.find"
    );

    const vrSingle = viewRequest(`${ORIGIN}/documents`, { method: "GET", headers: new Headers() }, { login: "ada", doc: "doc1" });
    check(
      (await sessionOf(findSpyPlat, vrSingle)) === null && seenRefs.length === 0,
      "onDocument('/documents') with no second segment returns false without calling directory.find('/documents/undefined')"
    );
  }
}

export async function checkCallerSecurityBoundaries(): Promise<void> {
  // 1. edgeKey() exact cache hit (identical Promise ref) and eviction strictly at `keys.size > 4` (keeps 5, clears on 6th)
  {
    const tag = `ek-${Date.now()}-${Math.random()}`;
    const probe = edgeKey(`${tag}-probe`);
    check(edgeKey(`${tag}-probe`) === probe, "edgeKey caches and returns identical Promise reference for same secret");
    // Advance until keys.clear() fires once; right after that, the map holds 1 entry (`probe2`)
    let cleared = false;
    for (let i = 0; i < 10; i++) {
      void edgeKey(`${tag}-fill-${i}`);
      if (edgeKey(`${tag}-probe`) !== probe) {
        cleared = true;
        break;
      }
    }
    check(cleared, "edgeKey clears cache once keys.size exceeds 4 (kills if(false))");
    // Now map has 2 entries (last fill + re-inserted probe); add 3 more -> total 5 (size never > 4 before insert!)
    const p1 = edgeKey(`${tag}-p1`);
    void edgeKey(`${tag}-p2`);
    void edgeKey(`${tag}-p3`);
    check(edgeKey(`${tag}-p1`) === p1, "edgeKey retains entries while keys.size <= 4 before insert (kills keys.size >= 4 & if(true))");
    // One more unique key sees keys.size === 5 > 4 -> clears cache!
    void edgeKey(`${tag}-p4`);
    const p1After = edgeKey(`${tag}-p1`);
    check(p1After !== p1, "edgeKey evicts old entries on 6th distinct secret");
    check(typeof (await p1After) === "string" && (await p1After).length > 20, "edgeKey resolves to base64url HMAC string");
  }

  // 2. gateConfig():
  //    - `mode == "gate" && at == "inside"` vs `mode == "gate" && at == "alb"` (`open: true`, no `sso`)
  //    - `url.pathname == SIGN_IN` guard (non-SIGN_IN with `?idp=github` MUST NOT read signInApp!)
  //    - `signInApp` receives `"active"` (not `""`) when `x != "pending"`, empty `clientId` leaves `idp: {}`
  //    - custom `signIn.origins.github` used by `issuerOf`, and `x=consent&hint=...` forwarded
  //    - `needsHours` on `/oauth/authorize` and `/tokens/new` reads `sign_in_days` with `{ fresh: true }`
  //    - `oauth.redirects` and `oauth.trustedRedirects` propagated
  {
    const configGets: { key: string; fresh?: boolean }[] = [];
    const customOrigin = "https://ghe.example.com";
    const mkPlat = (overrides: Record<string, unknown> = {}) =>
      ({
        secret: "caller-sec",
        pagesDomain: () => "pages.example.com",
        deploy: { app: "app.example.com", domains: ["site.example.org"], version: null },
        agents: "oauth",
        oauth: {
          redirects: ["https://r.example.com/cb"],
          trustedRedirects: ["https://t.example.com/cb"],
          privateHost: "priv.example.com",
        },
        signIn: {
          mode: "oauth",
          apps: { github: { clientId: "gh-cid", secret: "gh-sec" }, google: { clientId: "gg-cid", secret: "gg-sec" } },
          origins: { github: customOrigin, google: null },
          issuer: { idp: { oidc: { authorize: "https://oidc.example.com/auth", client: "oidc-c", scope: "openid" } } },
          devLogin: "dev",
          encryptionKey: "enc",
        },
        own: { get: async () => undefined },
        directory: {
          config: {
            get: async (key: string, opts?: { fresh?: boolean }) => {
              configGets.push({ key, fresh: opts?.fresh });
              return 14;
            },
          },
          rules: { all: async () => [] },
        },
        ...overrides,
      }) as unknown as Platform;

    // 2a. Non-SIGN_IN path with ?idp=github MUST NOT populate idp
    const cfgNonSignIn = await gateConfig(mkPlat(), new URL("https://app.example.com/documents?idp=github"));
    check(
      Object.keys(cfgNonSignIn.idp).length === 0 &&
        cfgNonSignIn.redirects?.[0] === "https://r.example.com/cb" &&
        cfgNonSignIn.trustedRedirects?.[0] === "https://t.example.com/cb" &&
        cfgNonSignIn.hours === undefined,
      "gateConfig ignores ?idp on non-SIGN_IN path, forwards redirects/trustedRedirects, and skips sign_in_days"
    );

    // 2b. SIGN_IN with ?idp=github uses active app + custom origin; ?idp=google tests x=consent&hint= refresh consent params
    const cfgGh = await gateConfig(mkPlat(), new URL(`https://app.example.com${SIGN_IN}?idp=github`));
    const ghIdp = typeof cfgGh.idp === "object" ? cfgGh.idp.github : undefined;
    check(
      ghIdp !== undefined && ghIdp.client === "gh-cid" && ghIdp.authorize.startsWith(customOrigin),
      "gateConfig SIGN_IN?idp=github reads active app and applies custom signIn.origins.github"
    );

    const cfgGoPlain = await gateConfig(mkPlat(), new URL(`https://app.example.com${SIGN_IN}?idp=google`));
    const cfgGoConsentHint = await gateConfig(
      mkPlat(),
      new URL(`https://app.example.com${SIGN_IN}?idp=google&x=consent&hint=ada@example.com`)
    );
    const cfgGoConsentNoHint = await gateConfig(mkPlat(), new URL(`https://app.example.com${SIGN_IN}?idp=google&x=consent`));
    const goPlain = typeof cfgGoPlain.idp === "object" ? cfgGoPlain.idp.google : undefined;
    const goHint = typeof cfgGoConsentHint.idp === "object" ? cfgGoConsentHint.idp.google : undefined;
    const goNoHint = typeof cfgGoConsentNoHint.idp === "object" ? cfgGoConsentNoHint.idp.google : undefined;
    check(
      goPlain !== undefined &&
        goPlain.more?.prompt !== "consent" &&
        goHint !== undefined &&
        goHint.more?.prompt === "consent" &&
        goHint.more?.login_hint === "ada@example.com" &&
        goNoHint !== undefined &&
        goNoHint.more?.prompt === "consent" &&
        goNoHint.more?.login_hint === undefined,
      "gateConfig issuerOf forwards refresh consent + login_hint strictly when x=consent"
    );

    // 2c. SIGN_IN with ?idp=google when clientId is empty "" MUST NOT add google to idp!
    const emptyGooglePlat = mkPlat({
      signIn: {
        mode: "oauth",
        apps: { github: { clientId: "gh-cid", secret: "gh-sec" }, google: { clientId: "", secret: "" } },
        origins: { github: customOrigin, google: null },
        issuer: null,
        devLogin: "dev",
        encryptionKey: "enc",
      },
    });
    const cfgEmptyClient = await gateConfig(emptyGooglePlat, new URL(`https://app.example.com${SIGN_IN}?idp=google`));
    check(Object.keys(cfgEmptyClient.idp).length === 0, "gateConfig omits idp entry when app.clientId is empty");

    // 2d. mode=gate at=alb (NOT inside) MUST have open: true and NOT use sso or oauth issuer!
    const albPlat = mkPlat({
      signIn: {
        mode: "gate",
        at: "alb",
        alb: {
          signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
          issuer: "https://idp.example.com",
          client: "sso-c",
          end: "https://idp.example.com/logout",
        },
        // Intentional decoy properties to catch `mode == "gate" && at == "inside"` -> `||` and `mode == "oauth"` -> `!=`
        sso: { idp: { sso: { authorize: "https://wrong", client: "bad", scope: "openid" } } },
        issuer: { idp: { oidc: { authorize: "https://wrong-oidc", client: "bad", scope: "openid" } } },
      },
    });
    const cfgAlb = await gateConfig(albPlat, new URL(`https://app.example.com${SIGN_IN}?idp=oidc`));
    check(cfgAlb.open === true && Object.keys(cfgAlb.idp).length === 0, "gate/alb has open:true and ignores sso/oauth issuer");

    // 2e. needsHours on CALLBACK, /oauth/authorize, and /tokens/new all read sign_in_days with { fresh: true }!
    for (const p of [CALLBACK, "/oauth/authorize", "/tokens/new"]) {
      configGets.length = 0;
      const cfg = await gateConfig(mkPlat(), new URL(`https://app.example.com${p}`));
      check(
        cfg.hours === 14 * 24 && configGets.length === 1 && configGets[0]!.key === "sign_in_days" && configGets[0]!.fresh === true,
        `gateConfig on ${p} reads sign_in_days with { fresh: true }`
      );
    }

    // 3. signedOutAt() for gate/alb WITH http:// (overHttps upgrades), https:// (overHttps returns null -> protocol//host), and WITHOUT url (SIGNED_OUT_AT), plus vouchedOf verified:true
    const endWithHttpUrl = signedOutAt(albPlat, new URL("http://app.example.com/auth/sign-out"));
    const endWithHttpsUrl = signedOutAt(albPlat, new URL("https://app.example.com/auth/sign-out"));
    const endNoUrl = signedOutAt(albPlat);
    const vVerified = vouchedOf(mkPlat(), { p: "github", sub: "1", email: "Ada@Example.COM", name: "Ada" });
    check(
      endWithHttpUrl.startsWith("https://idp.example.com/logout") &&
        endWithHttpUrl.includes(encodeURIComponent("https://app.example.com")) &&
        endWithHttpsUrl.startsWith("https://idp.example.com/logout") &&
        endWithHttpsUrl.includes(encodeURIComponent("https://app.example.com")) &&
        endNoUrl === SIGNED_OUT_AT &&
        vVerified.emails.length === 1 &&
        vVerified.emails[0]!.email === "ada@example.com" &&
        vVerified.emails[0]!.verified === true,
      "signedOutAt in gate/alb handles http:// (overHttps), https:// (fallback origin), and no url; vouchedOf marks email verified:true"
    );

    // 4. wantsGroups() on provider without groups kind returns false without calling rules.all
    let rulesCalled = 0;
    const wgPlat = {
      directory: {
        rules: {
          all: async () => {
            rulesCalled++;
            return [{ kind: "github_org", value: "acme" }];
          },
        },
      },
    } as unknown as Platform;
    check(
      (await wantsGroups(wgPlat, "oidc" as unknown as Provider)) === false && rulesCalled === 0,
      "wantsGroups returns false without querying rules when provider has no groups kind"
    );
  }
}
