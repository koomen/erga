// Erga Security Oracle 5: Custom-Domain Pass Handoff, Setup Links, Port-Isolated Cookies & Flash Notes.
// Owns: server/identity/domain-pass.ts, server/identity/setup-link.ts, server/identity/cookies.ts, server/identity/flash.ts.

import { Arbitrary, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { CALLER, type Proven } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { respond, runOn, toWeb } from "../../../server/http.ts";
import { cookieName, cookies, setCookie, withCookie } from "../../../server/identity/cookies.ts";
import {
  afterSignOut,
  DOMAIN_ERGA,
  DOMAIN_SIGN_OUT,
  domainPass,
  domainSignIn,
  domainVisitor,
} from "../../../server/identity/domain-pass.ts";
import { noteOf, readOnce, seeOther } from "../../../server/identity/flash.ts";
import { LINK_SECONDS, SetupLink, setupUrl } from "../../../server/identity/setup-link.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { toyIsLocal, toySafeNext, toySigned } from "./toy.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const NOW_T = 1_800_000_000_000;
const hdr = (c: Proven) => writeCaller(c, webPort);

// ============================================================================
// Oracle 10: Custom Domain Pass & Sign-Out Chain (`domain-pass.ts`)
// ============================================================================

const DomainPassPlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "fullRoundTrip",
    "unknownDomain404",
    "signedOutRedirectsToProvider",
    "signedOutUnknownProviderFallsBack",
    "agentSessionRedirectsToSignIn",
    "crossDomainPassReplay403",
    "tamperedPass403",
    "disallowedUserCookieRejected",
    "domainAuthNoApp404",
    "signOutChainFirstToSecond",
    "signOutChainLastToApp",
    "signOutChainNoAppToRoot",
    "unrelatedPathReturnsNull",
  ]),
  nextUrl: Schema.Literals(["/page", "//evil.example/phish", "/\\evil", "/a/b?q=1"]),
  mode: Schema.Literals(["oauth", "gateInside", "gateAlb"]),
});
type DomainPassPlan = Schema.Schema.Type<typeof DomainPassPlanSchema>;

interface DomainPassObs {
  readonly status: number;
  readonly location: string | null;
  readonly referrerPolicy: string | null;
  readonly noStore: boolean;
  readonly visitorLogin: string | null;
  readonly afterSignOutUrl: string;
}

function evalToyDomainPass(plan: DomainPassPlan): DomainPassObs {
  const safe = toySafeNext(plan.nextUrl);
  let status = 200;
  let location: string | null = null;
  let referrerPolicy: string | null = null;
  let noStore = false;
  let visitorLogin: string | null = null;

  if (plan.scenario === "fullRoundTrip") {
    status = 302;
    location = safe;
    referrerPolicy = "no-referrer";
    noStore = true;
    visitorLogin = "ada";
  } else if (plan.scenario === "disallowedUserCookieRejected") {
    status = 302;
    location = safe;
    referrerPolicy = "no-referrer";
    noStore = true;
    visitorLogin = null;
  } else if (plan.scenario === "crossDomainPassReplay403" || plan.scenario === "tamperedPass403") {
    status = 403;
    noStore = true;
  } else if (plan.scenario === "unknownDomain404" || plan.scenario === "domainAuthNoApp404") {
    status = 404;
  } else if (plan.scenario === "signedOutRedirectsToProvider") {
    const prov = plan.mode === "oauth" ? "github" : "sso";
    status = 302;
    location = `/auth/${prov}?next=${encodeURIComponent(`/auth/domain-pass?domain=site1.example.org&provider=${prov}&next=/page`)}`;
    noStore = true;
  } else if (plan.scenario === "signedOutUnknownProviderFallsBack") {
    status = 302;
    location = `/auth/sign-in?next=${encodeURIComponent("/auth/domain-pass?domain=site1.example.org&provider=unknown&next=/page")}`;
    noStore = true;
  } else if (plan.scenario === "agentSessionRedirectsToSignIn") {
    const signInPath = plan.mode === "oauth" ? "/auth/github" : "/auth/sign-in";
    status = 302;
    location = `${signInPath}?next=${encodeURIComponent("/auth/domain-pass?domain=site1.example.org&provider=github")}`;
    noStore = true;
  } else if (plan.scenario === "signOutChainFirstToSecond") {
    status = 302;
    location = "https://site2.example.org/_erga/sign-out";
    noStore = true;
  } else if (plan.scenario === "signOutChainLastToApp") {
    status = 302;
    location =
      plan.mode === "gateInside"
        ? "https://app.example.com/auth/signed-out?end"
        : plan.mode === "gateAlb"
          ? "https://app.example.com/auth/signed-out"
          : "https://app.example.com/";
    noStore = true;
  } else if (plan.scenario === "signOutChainNoAppToRoot") {
    status = 302;
    location = "/";
    noStore = true;
  } else {
    status = 0;
  }

  return {
    status,
    location,
    referrerPolicy,
    noStore,
    visitorLogin,
    afterSignOutUrl: "https://site1.example.org/_erga/sign-out",
  };
}

defineOracle<DomainPassPlan, DomainPassPlan, DomainPassObs>({
  id: "security.domain-pass-handoff",
  owns: ["server/identity/domain-pass.ts"],
  law: {
    id: "domain-pass-handoff",
    statement:
      "domainPass issues short-lived domain-bound passes only for configured deploy.domains and non-agent human sessions with Referrer-Policy: no-referrer and Cache-Control: no-store; /_erga/pass rejects cross-domain/tampered passes and enforces safeNext; domainVisitor requires Users.allowed; sign-out chains across all custom domains.",
    authority: "server/identity/domain-pass.ts",
  },
  arbitrary: Arbitrary.schema(DomainPassPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("full-round-trip-and-safe-next", ["round-trip"], () => ({
        scenario: "fullRoundTrip",
        nextUrl: "//evil.example/phish",
        mode: "oauth",
      })),
      con("cross-domain-pass-replay-blocked", ["cross-domain-replay"], () => ({
        scenario: "crossDomainPassReplay403",
        nextUrl: "/page",
        mode: "oauth",
      })),
      con("agent-cannot-mint-domain-pass", ["agent-blocked"], () => ({
        scenario: "agentSessionRedirectsToSignIn",
        nextUrl: "/page",
        mode: "oauth",
      })),
      con("disallowed-user-visitor-cookie-rejected", ["disallowed-visitor"], () => ({
        scenario: "disallowedUserCookieRejected",
        nextUrl: "/page",
        mode: "oauth",
      })),
      con("sign-out-chain-across-custom-domains", ["sign-out-chain"], () => ({
        scenario: "signOutChainFirstToSecond",
        nextUrl: "/page",
        mode: "gateAlb",
      })),
      con("sign-out-chain-last-to-app-gate-inside", ["sign-out-last"], () => ({
        scenario: "signOutChainLastToApp",
        nextUrl: "/page",
        mode: "gateInside",
      })),
      con("sign-out-chain-last-to-app-gate-alb", ["sign-out-last-alb"], () => ({
        scenario: "signOutChainLastToApp",
        nextUrl: "/page",
        mode: "gateAlb",
      })),
      con("unknown-domain-404", ["unknown-domain"], () => ({
        scenario: "unknownDomain404",
        nextUrl: "/page",
        mode: "oauth",
      })),
      con("domain-auth-no-app-404", ["no-app-404"], () => ({
        scenario: "domainAuthNoApp404",
        nextUrl: "/page",
        mode: "oauth",
      })),
    ],
  },
  model: (plan) => evalToyDomainPass(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        let userAllowed = true;
        const domains = ["site1.example.org", "site2.example.org"];
        const hasApp = plan.scenario !== "domainAuthNoApp404" && plan.scenario !== "signOutChainNoAppToRoot";
        const platform = {
          secret: "dp-secret",
          dev: () => false,
          signIn:
            plan.mode === "oauth"
              ? { mode: "oauth", apps: { github: { clientId: "c", secret: "s" }, google: { clientId: "", secret: "" } }, origins: {} }
              : plan.mode === "gateInside"
                ? {
                    mode: "gate",
                    at: "inside",
                    sso: { idp: { sso: { authorize: "https://idp.example.com/auth", client: "sso-c", scope: "openid" } } },
                  }
                : {
                    mode: "gate",
                    at: "alb",
                    alb: {
                      signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
                      issuer: "https://idp.example.com",
                      client: "sso-c",
                    },
                  },
          deploy: { app: hasApp ? "app.example.com" : null, domains, version: null },
          pagesDomain: () => "pages.example.com",
          directory: {
            users: {
              allowed: async (login: string) => login === "ada" && userAllowed,
              get: async (login: string) => (login === "ada" ? { login: "ada", name: "Ada", ended: 0 } : null),
              signedIn: async (login: string) => (login === "ada" && userAllowed ? { login: "ada", name: "Ada", ended: 0 } : null),
            },
            identities: {
              find: async (_p: string, sub: string) => (sub === "sub-ada" ? { login: "ada", sessionsEnded: 0, recheck: null } : null),
            },
            // (The re-check of a sign-in's age is off here: security-recheck.oracle.test.ts has its law.)
            recheck: { hours: () => null, counts: () => true, passed: async () => {} },
          },
          grants: {
            good: async (who: { g: string }) => (who.g === "g1" ? { id: "g1", login: "ada", scope: "documents", docId: null } : null),
          },
        } as unknown as Platform;

        const personCaller = hdr({
          kind: "person",
          p: "github",
          sub: "sub-ada",
          email: "ada@example.com",
          name: "Ada",
          i: NOW_T,
          e: NOW_T / 1000 + 3600,
        });
        const agentCaller = hdr({ kind: "agent", p: "github", sub: "sub-ada", g: "g1" });

        let status = 200;
        let location: string | null = null;
        let referrerPolicy: string | null = null;
        let noStore = false;
        let visitorLogin: string | null = null;

        if (
          plan.scenario === "fullRoundTrip" ||
          plan.scenario === "crossDomainPassReplay403" ||
          plan.scenario === "disallowedUserCookieRejected"
        ) {
          if (plan.mode === "oauth") {
            const r0 = await runOn(
              domainSignIn,
              new Request(`https://site1.example.org${DOMAIN_ERGA}auth/github?next=${encodeURIComponent(plan.nextUrl)}`),
              platform
            );
            if (!r0) throw new Error("expected redirect from /_erga/auth/github");
            const r0Web = toWeb(r0);
            if (r0Web.status !== 302 || r0Web.headers.get("cache-control") !== "no-store") {
              throw new Error("domain auth redirect missing 302 or no-store");
            }
          }
          const passResp = await respond(
            domainPass,
            new Request(
              `https://app.example.com/auth/domain-pass?domain=site1.example.org&provider=github&next=${encodeURIComponent(plan.nextUrl)}`,
              { headers: { [CALLER]: personCaller } }
            ),
            platform
          );
          const passLoc = passResp.headers.get("location")!;
          if (passResp.headers.get("referrer-policy") !== "no-referrer" || passResp.headers.get("cache-control") !== "no-store") {
            throw new Error("domainPass missing referrer-policy or cache-control");
          }
          const passUrl = new URL(passLoc);
          if (passUrl.searchParams.get("next") !== toySafeNext(plan.nextUrl)) {
            throw new Error("domainPass dropped next param");
          }
          const passToken = passUrl.searchParams.get("pass")!;
          const targetHost = plan.scenario === "crossDomainPassReplay403" ? "site2.example.org" : "site1.example.org";

          const tradeReq = new Request(
            `https://${targetHost}/_erga/pass?pass=${encodeURIComponent(passToken)}&next=${encodeURIComponent(plan.nextUrl)}`
          );
          const tradeRes = await runOn(domainSignIn, tradeReq, platform);
          const tradeWeb = toWeb(tradeRes!);
          status = tradeWeb.status;
          location = tradeWeb.headers.get("location");
          referrerPolicy = tradeWeb.headers.get("referrer-policy");
          noStore = tradeWeb.headers.get("cache-control") === "no-store";

          if ((await domainVisitor(platform, new Request(`https://${targetHost}/api/llm`))) !== null) {
            throw new Error("domainVisitor must return null with no cookie");
          }
          const cookiePair = tradeWeb.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .find((c) => c.startsWith("erga_visitor="));
          if (cookiePair) {
            if (plan.scenario === "disallowedUserCookieRejected") userAllowed = false;
            const v = await domainVisitor(platform, new Request(`https://${targetHost}/api/llm`, { headers: { cookie: cookiePair } }));
            visitorLogin = v?.login ?? null;
          }
        } else if (plan.scenario === "unknownDomain404") {
          const resp = await respond(
            domainPass,
            new Request("https://app.example.com/auth/domain-pass", { headers: { [CALLER]: personCaller } }),
            platform
          );
          if ((await resp.text()) !== "Not found") throw new Error("expected Not found body");
          status = resp.status;
          const emptyPlat = { ...platform, deploy: { ...platform.deploy, domains: [] } } as unknown as Platform;
          const afterEmpty = afterSignOut(emptyPlat, new URL("https://app.example.com/auth/logout"));
          if (plan.mode === "oauth" && afterEmpty !== "/") throw new Error("afterSignOut with no domains must return /");
          const badProv = await runOn(domainSignIn, new Request("https://site1.example.org/_erga/auth/nope"), platform);
          if (badProv !== null) throw new Error("unknown custom domain provider must return null");
        } else if (plan.scenario === "signedOutRedirectsToProvider" || plan.scenario === "signedOutUnknownProviderFallsBack") {
          const prov = plan.scenario === "signedOutRedirectsToProvider" ? (plan.mode === "oauth" ? "github" : "sso") : "unknown";
          const resp = await respond(
            domainPass,
            new Request(`https://app.example.com/auth/domain-pass?domain=site1.example.org&provider=${prov}&next=/page`),
            platform
          );
          status = resp.status;
          location = resp.headers.get("location");
          noStore = resp.headers.get("cache-control") === "no-store";
        } else if (plan.scenario === "agentSessionRedirectsToSignIn") {
          const resp = await respond(
            domainPass,
            new Request("https://app.example.com/auth/domain-pass?domain=site1.example.org&provider=github", {
              headers: { [CALLER]: agentCaller },
            }),
            platform
          );
          status = resp.status;
          location = resp.headers.get("location");
          noStore = resp.headers.get("cache-control") === "no-store";
        } else if (plan.scenario === "tamperedPass403") {
          const res = await runOn(domainSignIn, new Request("https://site1.example.org/_erga/pass?pass=bad.sig"), platform);
          const web = toWeb(res!);
          status = web.status;
          noStore = web.headers.get("cache-control") === "no-store";
        } else if (plan.scenario === "domainAuthNoApp404") {
          const prov = plan.mode === "oauth" ? "github" : "sso";
          const res = await runOn(domainSignIn, new Request(`https://site1.example.org/_erga/auth/${prov}`), platform);
          const web = toWeb(res!);
          status = web.status;
        } else if (
          plan.scenario === "signOutChainFirstToSecond" ||
          plan.scenario === "signOutChainLastToApp" ||
          plan.scenario === "signOutChainNoAppToRoot"
        ) {
          const host = plan.scenario === "signOutChainFirstToSecond" ? "site1.example.org" : "site2.example.org";
          const res = await runOn(domainSignIn, new Request(`https://${host}${DOMAIN_SIGN_OUT}`), platform);
          const web = toWeb(res!);
          status = web.status;
          location = web.headers.get("location");
          noStore = web.headers.get("cache-control") === "no-store";
        } else {
          const res = await runOn(domainSignIn, new Request("https://site1.example.org/normal-page"), platform);
          status = res === null ? 0 : 200;
        }

        observe("domain-pass", {
          status,
          location,
          referrerPolicy,
          noStore,
          visitorLogin,
          afterSignOutUrl: afterSignOut(platform, new URL("https://app.example.com/auth/logout")),
        } satisfies DomainPassObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("domain-pass", evalToyDomainPass(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "domain-pass")?.value as DomainPassObs;
    if (obs.location && (obs.location.startsWith("//") || obs.location.includes("\\"))) {
      return violation("dp-open-redirect", "location", "domain-pass emitted unsafe Location");
    }
    return differs("domain-pass-handoff", "domain-pass", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 11: Setup Link, Port-Isolated Cookies & Flash Notes
// (`setup-link.ts`, `cookies.ts`, `flash.ts`)
// ============================================================================

const AuxPlanSchema = Schema.Struct({
  url: Schema.Literals([
    "https://erga.example.com/auth/username",
    "http://erga.example.com/auth/username",
    "http://localhost:4400/auth/username",
    "https://localhost:4400/auth/username",
    "http://127.0.0.1:4512/docs",
    "http://erga.localhost:4512/",
  ]),
  noteError: Schema.Literals(["That name is taken.", "<script>alert(1)</script>", ""]),
  noteValue: Schema.Literals(["ada", "__proto__", "constructor"]),
  tamperFlash: Schema.Boolean,
  otherPortCookie: Schema.Boolean,
  setupDeltaSec: Schema.Literals([0, 1799, 1800, 1801]),
  wrongSecret: Schema.Boolean,
});
type AuxPlan = Schema.Schema.Type<typeof AuxPlanSchema>;

interface AuxObs {
  readonly cookieNameOut: string;
  readonly setCookieSecure: boolean;
  readonly setCookieHttpOnly: boolean;
  readonly setCookieSameSiteLax: boolean;
  readonly parsedOwnOnly: boolean;
  readonly flashStatus: number;
  readonly flashNoteMatch: boolean;
  readonly flashClearedOnReadOnce: boolean;
  readonly setupUrlValid: boolean;
  readonly setupOpens: boolean;
  readonly setupUnique: boolean;
}

function evalToyAux(plan: AuxPlan): AuxObs {
  const u = new URL(plan.url);
  const suffix = toyIsLocal(u) && u.port ? `_${u.port}` : "";
  const toySetup = toySigned("setup-link", (v): v is { n: string } => !!v && typeof (v as { n?: unknown }).n === "string", 1800);
  const tok = toySetup.seal("setup-secret", { n: "nonce-1" }, { now: NOW_T });
  const opened = toySetup.open(plan.wrongSecret ? "wrong" : "setup-secret", tok, NOW_T + plan.setupDeltaSec * 1000);
  return {
    cookieNameOut: `erga_flash${suffix}`,
    setCookieSecure: u.protocol === "https:",
    setCookieHttpOnly: true,
    setCookieSameSiteLax: true,
    parsedOwnOnly: true,
    flashStatus: 303,
    flashNoteMatch: true,
    flashClearedOnReadOnce: true,
    setupUrlValid: true,
    setupOpens: opened !== null,
    setupUnique: true,
  };
}

defineOracle<AuxPlan, AuxPlan, AuxObs>({
  id: "security.setup-cookies-flash",
  owns: ["server/identity/setup-link.ts", "server/identity/cookies.ts", "server/identity/flash.ts"],
  law: {
    id: "setup-cookies-flash",
    statement:
      "cookies isolate local ports without leaking sibling ports and always emit HttpOnly + SameSite=Lax (+ Secure over HTTPS); flash notes use 303 + no-store + signed cookie cleared on readOnce; setupUrl mints unique 30-minute signed links.",
    authority: "server/identity/setup-link.ts, cookies.ts & flash.ts",
  },
  arbitrary: Arbitrary.schema(AuxPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("local-port-cookie-isolation-and-flash", ["local-port-iso"], () => ({
        url: "http://localhost:4400/auth/username",
        noteError: "That name is taken.",
        noteValue: "__proto__",
        tamperFlash: false,
        otherPortCookie: true,
        setupDeltaSec: 1799,
        wrongSecret: false,
      })),
      con("https-prod-secure-cookie-and-setup-expiry", ["https-secure", "setup-expired"], () => ({
        url: "https://erga.example.com/auth/username",
        noteError: "<script>alert(1)</script>",
        noteValue: "ada",
        tamperFlash: true,
        otherPortCookie: false,
        setupDeltaSec: 1800,
        wrongSecret: false,
      })),
      con("setup-wrong-secret-rejected", ["setup-wrong-secret"], () => ({
        url: "https://localhost:4400/auth/username",
        noteError: "",
        noteValue: "constructor",
        tamperFlash: false,
        otherPortCookie: true,
        setupDeltaSec: 0,
        wrongSecret: true,
      })),
    ],
  },
  model: (plan) => evalToyAux(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const u = new URL(plan.url);
        const req = new Request(plan.url);
        const cname = cookieName(u, "erga_flash");
        if (cookieName(new URL("http://localhost/"), "erga_flash") !== "erga_flash") {
          throw new Error("localhost without port must not add suffix");
        }
        if (cookieName(new URL("https://erga.example.com:8443/"), "erga_flash") !== "erga_flash") {
          throw new Error("non-local with port must not add suffix");
        }
        const sc = setCookie(req, "erga_flash", "val123", 60, "/auth");
        const wcWeb = toWeb(withCookie(HttpServerResponse.empty({ status: 200 }), req, "erga_test", "abc", 60));
        const wcHeader = wcWeb.headers.getSetCookie()[0] ?? "";
        if (!wcHeader.includes("HttpOnly") || !wcHeader.includes("SameSite=Lax")) {
          throw new Error("withCookie missing security attributes");
        }

        const otherSuffix = toyIsLocal(u) && u.port ? "_9999" : "";
        const cookieHdr =
          plan.otherPortCookie && otherSuffix ? `${cname}=mine; erga_flash${otherSuffix}=theirs; unrelated=x` : `${cname}=mine`;
        const parsed = cookies(new Request(plan.url, { headers: { cookie: cookieHdr } }));
        const parsedOwnOnly = parsed.get("erga_flash") === "mine" && (!otherSuffix || parsed.size === 1);

        const platform = { secret: "flash-secret" } as unknown as Platform;
        const note = { error: plan.noteError, value: plan.noteValue };
        const redir = await Effect.runPromise(seeOther(platform, req, "/auth/username", note));
        const redirWeb = toWeb(redir);
        if (redirWeb.headers.get("cache-control") !== "no-store") {
          throw new Error("seeOther missing Cache-Control: no-store");
        }
        const rawCookie = redirWeb.headers.getSetCookie()[0] ?? "";
        const pair = rawCookie.split(";")[0] ?? "";
        const sentPair = plan.tamperFlash ? `${pair}x` : pair;
        const getReq = new Request(plan.url, { headers: { cookie: sentPair } });
        const opened = await noteOf(plan.wrongSecret ? ({ secret: "other-secret" } as unknown as Platform) : platform, getReq);
        const flashNoteMatch =
          plan.tamperFlash || plan.wrongSecret ? opened === null : opened?.error === note.error && opened?.value === note.value;

        const clearedWeb = toWeb(readOnce(HttpServerResponse.empty({ status: 200 }), getReq));
        const clearedSet = clearedWeb.headers.getSetCookie().join("; ");
        const untouchedWeb = toWeb(readOnce(HttpServerResponse.empty({ status: 200 }), new Request(plan.url)));
        const flashClearedOnReadOnce =
          clearedSet.includes(`${cname}=`) && clearedSet.includes("Max-Age=0") && untouchedWeb.headers.getSetCookie().length === 0;

        const url1 = await setupUrl("erga.example.com", "setup-secret");
        const url2 = await setupUrl("erga.example.com", "setup-secret");
        const parsedSetup = new URL(url1);
        const tok = parsedSetup.searchParams.get("t");
        const sealedAtBase = await SetupLink.seal("setup-secret", { n: "nonce-1" }, { now: NOW_T });
        const openedSetup = await SetupLink.open(
          plan.wrongSecret ? "wrong" : "setup-secret",
          sealedAtBase,
          NOW_T + plan.setupDeltaSec * 1000
        );

        observe("aux", {
          cookieNameOut: cname,
          setCookieSecure: /\bSecure\b/i.test(sc),
          setCookieHttpOnly: /\bHttpOnly\b/i.test(sc),
          setCookieSameSiteLax: /\bSameSite=Lax\b/i.test(sc),
          parsedOwnOnly,
          flashStatus: redirWeb.status,
          flashNoteMatch,
          flashClearedOnReadOnce,
          setupUrlValid: parsedSetup.origin === "https://erga.example.com" && parsedSetup.pathname === "/setup" && Boolean(tok),
          setupOpens: openedSetup !== null,
          setupUnique: url1 !== url2 && LINK_SECONDS === 1800,
        } satisfies AuxObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("aux", evalToyAux(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "aux")?.value as AuxObs;
    return differs("setup-cookies-flash", "aux", obs, expected) ?? pass;
  },
});
