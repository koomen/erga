// Dual-target Erga Oracle suite for Gate Auth Routing, Sign-in, Callback & Sign-out.

import { Arbitrary } from "effect";
import { defineOracle, differs, pass, violation } from "../index.ts";
import {
  type AuthHistory,
  AuthHistorySchema,
  buildConfig,
  cookieNameOf,
  driveAuthRouting,
  driveSignIn,
  ENGINES,
  expectedAuthStep,
  expectedSafeNext,
  type SignInHistory,
  SignInHistorySchema,
} from "./drivers-auth.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

// ============================================================================
// Oracle 1: Auth Routing, Credential Precedence, CSRF, Framing & Revocation
// ============================================================================

const BASE_AUTH_STEP = {
  hostKind: "shell" as const,
  pathKind: "app" as const,
  method: "GET" as const,
  navKind: "document" as const,
  originKind: "sameOrigin" as const,
  credKind: "none" as const,
  denied: false,
  dropMember: false,
};

const mkAuth = (overrides: Partial<AuthHistory> & { steps: AuthHistory["steps"] }): AuthHistory => ({
  https: true,
  open: false,
  topology: "cross",
  idpMode: "single",
  withHealth: false,
  withTag: false,
  withChooser: false,
  ...overrides,
});

defineOracle<AuthHistory, AuthHistory, ReturnType<typeof expectedAuthStep>[]>({
  id: "gate.auth-routing-and-precedence",
  owns: ["gate/core.ts", "gate/http.ts"],
  law: {
    id: "gate.auth-routing",
    statement:
      "Every request is routed and authenticated strictly by host class, mode, IdP, Bearer-over-cookie precedence, deny-list revocation, CSRF origin check, and framing rules.",
    authority: "gate/core.ts (gate, pass, callerOf, lacksMember, memberFor) + gate/http.ts (elsewhere, framed, isPage)",
  },
  arbitrary: Arbitrary.schema(AuthHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("shell-person-and-content", ["shell-person-forward", "content-forward-nobody"], () =>
        mkAuth({
          steps: [
            { ...BASE_AUTH_STEP, credKind: "person", dropMember: true },
            { ...BASE_AUTH_STEP, credKind: "personDupCookie", dropMember: false },
            { ...BASE_AUTH_STEP, hostKind: "content", credKind: "person" },
            { ...BASE_AUTH_STEP, credKind: "person", navKind: "fetch", dropMember: true },
          ],
        })
      ),
      con("bearer-beats-cookie-and-invalid-token", ["shell-agent-forward", "shell-401-invalid-token"], () =>
        mkAuth({
          topology: "same",
          steps: [
            { ...BASE_AUTH_STEP, credKind: "agentAndPerson" },
            { ...BASE_AUTH_STEP, credKind: "agentBad" },
          ],
        })
      ),
      con("unauth-redirect-framed-and-api", ["shell-redirect-signin", "shell-framed-401", "shell-401-unauthorized"], () =>
        mkAuth({
          steps: [
            { ...BASE_AUTH_STEP, navKind: "document" },
            { ...BASE_AUTH_STEP, navKind: "emptyHtml" },
            { ...BASE_AUTH_STEP, navKind: "iframe" },
            { ...BASE_AUTH_STEP, navKind: "fetch" },
          ],
        })
      ),
      con("csrf-and-denied-removal", ["shell-403-csrf", "shell-401-gone"], () =>
        mkAuth({
          topology: "same",
          withTag: true,
          steps: [
            { ...BASE_AUTH_STEP, method: "POST", credKind: "person", originKind: "crossSite" },
            { ...BASE_AUTH_STEP, credKind: "person", denied: true },
          ],
        })
      ),
      con("open-site-unknown-health", ["shell-nobody-open", "site-forward-nobody", "unknown-host-404", "health-forward-nobody"], () =>
        mkAuth({
          https: false,
          open: true,
          topology: "same",
          withHealth: true,
          steps: [
            { ...BASE_AUTH_STEP, hostKind: "shell", pathKind: "app" },
            { ...BASE_AUTH_STEP, hostKind: "site", pathKind: "app" },
            { ...BASE_AUTH_STEP, hostKind: "unknown", pathKind: "app" },
            { ...BASE_AUTH_STEP, hostKind: "shell", pathKind: "health" },
          ],
        })
      ),
      con("closed-health-get-head-post", ["health-forward-nobody", "shell-401-unauthorized"], () =>
        mkAuth({
          withHealth: true,
          steps: [
            { ...BASE_AUTH_STEP, pathKind: "health", method: "GET", navKind: "fetch" },
            { ...BASE_AUTH_STEP, pathKind: "health", method: "HEAD", navKind: "fetch" },
            { ...BASE_AUTH_STEP, pathKind: "health", method: "POST", navKind: "fetch" },
          ],
        })
      ),
      con("signed-out-nobody-closed", ["signed-out-nobody-forward"], () =>
        mkAuth({ steps: [{ ...BASE_AUTH_STEP, pathKind: "signedOut" }] })
      ),
      con(
        "access-person-agent-logout-and-denied",
        ["access-person-forward", "access-agent-forward", "access-signed-out-redirect", "shell-401-gone"],
        () =>
          mkAuth({
            idpMode: "access",
            steps: [
              { ...BASE_AUTH_STEP, credKind: "accessPerson" },
              { ...BASE_AUTH_STEP, credKind: "accessAgent" },
              { ...BASE_AUTH_STEP, pathKind: "signedOut", credKind: "accessPerson" },
              { ...BASE_AUTH_STEP, credKind: "accessPerson", denied: true },
            ],
          })
      ),
    ],
  },
  states: [
    "shell-person-forward",
    "shell-agent-forward",
    "shell-nobody-open",
    "shell-redirect-signin",
    "shell-401-unauthorized",
    "shell-401-invalid-token",
    "shell-401-gone",
    "shell-403-csrf",
    "shell-framed-401",
    "site-forward-nobody",
    "unknown-host-404",
    "health-forward-nobody",
    "access-person-forward",
    "access-agent-forward",
    "access-signed-out-redirect",
    "signed-out-nobody-forward",
    "content-forward-nobody",
  ],
  targets: ENGINES.map(driveAuthRouting),
  model: (plan) => plan.steps.map((_, i) => expectedAuthStep(plan, i)),
  check: (plan, trace, expected) => {
    const steps = trace.filter((o) => o.checkpoint === "step").map((o) => o.value as Record<string, any>);
    if (steps.length !== expected.length)
      return violation("gate.auth-routing", "count", "step count mismatch", { actual: steps.length, expected: expected.length });
    for (let i = 0; i < expected.length; i++) {
      const act = steps[i]!;
      const exp = expected[i]!;
      const s = plan.steps[i]!;
      const d = differs("gate.auth-routing", `step[${i}].do`, act.do, exp.do, `wrong action at step ${i}`);
      if (d) return d;
      if (exp.do === "forward") {
        const dc = differs("gate.auth-routing", `step[${i}].caller`, act.caller?.kind, exp.callerKind, `wrong caller kind at step ${i}`);
        if (dc) return dc;
        if ((act.setCookies?.length ?? 0) > 0) {
          return violation("gate.auth-routing", `step[${i}].unexpectedCookie`, "unexpected cookie set on forward", {
            actual: act,
            expected: { setCookies: [] },
          });
        }
      } else {
        const ds = differs("gate.auth-routing", `step[${i}].status`, act.status, exp.status, `wrong status at step ${i}`);
        if (ds) return ds;
        if (!act.hasNoStore) return violation("gate.auth-routing", `step[${i}].noStore`, "gate response missing NO_STORE headers");
        if (exp.invalidToken !== undefined) {
          const di = differs("gate.auth-routing", `step[${i}].invalidToken`, act.invalidToken, exp.invalidToken, "wrong invalid_token");
          if (di) return di;
        }
        if (exp.clearsCookies) {
          if (!(act.setCookies?.length > 0 && act.setCookies.every((c: any) => c.cleared)))
            return violation("gate.auth-routing", `step[${i}].clear`, "expected cleared cookies on denied user");
          if (s.hostKind === "shell") {
            const dcnt = differs(
              "gate.auth-routing",
              `step[${i}].clearCount`,
              act.setCookies.length,
              1,
              "wrong cleared cookie count on shell denial"
            );
            if (dcnt) return dcnt;
          }
        }
        if (exp.locationPath) {
          const dl = differs("gate.auth-routing", `step[${i}].location`, act.locationPath, exp.locationPath, "wrong redirect path");
          if (dl) return dl;
        }
      }
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches bearer fallback to person",
      law: "gate.auth-routing",
      history: "bearer-beats-cookie-and-invalid-token",
      corrupt: (trace) => {
        const s = trace.find((o) => o.checkpoint === "step" && (o.value as any).step === 0);
        if (s) (s.value as any).caller = { kind: "person", p: "sso", sub: "alice-1", hasSession: true };
        return trace;
      },
    },
    {
      name: "catches CSRF bypass on POST",
      law: "gate.auth-routing",
      history: "csrf-and-denied-removal",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step" && (o.value as any).step === 0
            ? { checkpoint: o.checkpoint, value: { step: 0, do: "forward", caller: { kind: "person" }, setCookies: [], m: false } }
            : o
        ),
    },
    {
      name: "catches denied user not clearing cookies",
      law: "gate.auth-routing",
      history: "csrf-and-denied-removal",
      corrupt: (trace) => {
        const s = trace.find((o) => o.checkpoint === "step" && (o.value as any).step === 1);
        if (s) (s.value as any).setCookies = [];
        return trace;
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Sign-in, Callback, signedIn, Access Sign-in, and Sign-out
// ============================================================================

const mkSignIn = (overrides: Partial<SignInHistory>): SignInHistory => ({
  https: true,
  open: false,
  topology: "cross",
  idpMode: "single",
  withChooser: false,
  withTag: false,
  scenario: "happy",
  nextKind: "local",
  xTag: "",
  ...overrides,
});

defineOracle<SignInHistory, SignInHistory, { expectedNext: string; expectedX: string }>({
  id: "gate.signin-callback-and-signout",
  owns: ["gate/core.ts", "gate/http.ts"],
  law: {
    id: "gate.signin-lifecycle",
    statement:
      "Sign-in binds PKCE/state to the browser, sanitizes next redirects, rejects mismatched/denied identities in signedIn, and sign-out clears all gate cookies across shell and accept hosts.",
    authority: "gate/core.ts (signIn, callback, signedIn, signInCookies, accessIn, after, edge SIGN_OUT) + gate/http.ts (local, nextOf)",
  },
  arbitrary: Arbitrary.schema(SignInHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("happy-oidc-flow", ["signin-redirect-idp", "callback-exchange", "signedin-success"], () =>
        mkSignIn({ nextKind: "contentUrl", xTag: "probe" })
      ),
      con("happy-multi-idp-more-params", ["signin-redirect-idp", "callback-exchange", "signedin-success"], () =>
        mkSignIn({ idpMode: "multi", withChooser: true })
      ),
      con("join-inflight-and-out-prompt", ["signin-join-inflight", "signin-redirect-idp", "callback-exchange", "signedin-success"], () =>
        mkSignIn({ topology: "same", scenario: "joinInflight", nextKind: "localQuery" })
      ),
      con("out-cookie-triggers-select-account", ["signin-out-prompt", "signin-redirect-idp", "callback-exchange", "signedin-success"], () =>
        mkSignIn({ scenario: "outPrompt" })
      ),
      con("framed-and-unknown-idp", ["signin-framed-401"], () => mkSignIn({ scenario: "framed" })),
      con("unknown-idp-404", ["signin-unknown-idp-404"], () => mkSignIn({ idpMode: "multi", withChooser: true, scenario: "unknownIdp" })),
      con("callback-error-with-chooser", ["callback-error-chooser"], () =>
        mkSignIn({ idpMode: "multi", withChooser: true, scenario: "idpError", nextKind: "evilProtoRel" })
      ),
      con("callback-error-without-chooser", ["callback-error-403"], () => mkSignIn({ scenario: "missingCode", nextKind: "evilEdge" })),
      con("callback-expired-signedin", ["callback-expired-signedin-home"], () => mkSignIn({ scenario: "badStateSignedIn" })),
      con("callback-expired-400", ["callback-expired-400"], () => mkSignIn({ scenario: "badState" })),
      con("signedin-wrong-idp", ["signedin-wrong-idp-400"], () => mkSignIn({ scenario: "wrongIdp", nextKind: "evilOrigin" })),
      con("signedin-denied", ["signedin-denied-403"], () => mkSignIn({ scenario: "deniedUser" })),
      con("signout-tab-and-end", ["signout-after-out", "signout-after-end"], () =>
        mkSignIn({ idpMode: "singleWithEnd", scenario: "signOutFull" })
      ),
    ],
  },
  states: [
    "signin-redirect-idp",
    "signin-join-inflight",
    "signin-out-prompt",
    "signin-framed-401",
    "signin-unknown-idp-404",
    "callback-exchange",
    "callback-error-chooser",
    "callback-error-403",
    "callback-expired-signedin-home",
    "callback-expired-400",
    "signedin-success",
    "signedin-wrong-idp-400",
    "signedin-denied-403",
    "signout-after-out",
    "signout-after-end",
  ],
  targets: ENGINES.map(driveSignIn),
  model: (plan) => ({ expectedNext: expectedSafeNext(plan.nextKind, buildConfig(plan)), expectedX: plan.xTag === "probe" ? "probe" : "" }),
  check: (plan, trace, expected) => {
    const cfg = buildConfig(plan);
    const byName = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value as Record<string, any> | undefined;
    if (plan.scenario === "signOutFull") {
      const out = byName("afterOut");
      if (!out?.ok) return violation("gate.signin-lifecycle", "afterOut", "after('out') must succeed on shell");
      const clearedNames = out.cookies.filter((c: any) => c.cleared).map((c: any) => c.name);
      if (plan.idpMode === "access") {
        if (out.cookies.length !== 0)
          return violation("gate.signin-lifecycle", "afterOut.cookies", "Access after('out') sets no gate cookies");
      } else if (!clearedNames.includes(cookieNameOf(cfg, "erga"))) {
        return violation("gate.signin-lifecycle", "afterOut.cookies", "after('out') must clear shell cookie");
      }
      const end = byName("afterEnd");
      if (plan.idpMode === "singleWithEnd" && (!end?.triggered || end.status !== 302))
        return violation("gate.signin-lifecycle", "afterEnd", "expected 302 to IdP end");
      if (plan.idpMode !== "singleWithEnd" && end?.triggered)
        return violation("gate.signin-lifecycle", "afterEnd", "unexpected end redirect");
      return pass;
    }
    if (plan.idpMode === "access") return differs("gate.signin-lifecycle", "accessEdge", byName("accessEdge")?.status, 404) ?? pass;

    const si = byName("signIn");
    if (!si) return violation("gate.signin-lifecycle", "signIn", "missing signIn observation");
    if (plan.scenario === "unknownIdp") return differs("gate.signin-lifecycle", "unknownIdp", si.status, 404) ?? pass;
    if (plan.scenario === "framed") return differs("gate.signin-lifecycle", "framed", si.status, 401) ?? pass;
    if (si.status !== 302 || si.challengeMethod !== "S256")
      return violation("gate.signin-lifecycle", "signIn", "expected 302 with S256 PKCE");
    if (plan.idpMode === "multi" && plan.scenario === "happy" && si.moreParam !== "false")
      return violation("gate.signin-lifecycle", "signIn.more", "expected idp.more allow_signup=false");
    if (plan.scenario === "outPrompt" && si.prompt !== "select_account")
      return violation("gate.signin-lifecycle", "outPrompt", "OUT cookie must add prompt=select_account");
    const join = byName("joinInflight");
    if (plan.scenario === "joinInflight" && (!join?.sameState || !join?.sameChallenge))
      return violation("gate.signin-lifecycle", "joinInflight", "second tab must join in-flight state");

    const cb = byName("callback");
    if (!cb) return violation("gate.signin-lifecycle", "callback", "missing callback observation");
    if (plan.scenario === "badState") return differs("gate.signin-lifecycle", "badState", cb.status, 400) ?? pass;
    if (plan.scenario === "badStateSignedIn")
      return (
        differs("gate.signin-lifecycle", "badStateSignedIn.status", cb.status, 302) ??
        differs("gate.signin-lifecycle", "badStateSignedIn.loc", cb.locationPath, "/") ??
        pass
      );
    if (plan.scenario === "idpError" || plan.scenario === "missingCode") {
      return plan.withChooser
        ? (differs("gate.signin-lifecycle", "idpError.chooser", cb.status, 302) ??
            differs("gate.signin-lifecycle", "idpError.canceled", cb.canceled, true) ??
            pass)
        : (differs("gate.signin-lifecycle", "idpError.403", cb.status, 403) ?? pass);
    }
    if (cb.do !== "exchange" || !cb.pkceMatches)
      return violation("gate.signin-lifecycle", "exchange", "expected exchange with matching PKCE");
    const dnx =
      differs("gate.signin-lifecycle", "exchange.next", cb.next, expected.expectedNext) ??
      differs("gate.signin-lifecycle", "exchange.x", cb.x, expected.expectedX);
    if (dnx) return dnx;

    const done = byName("signedIn");
    if (!done) return violation("gate.signin-lifecycle", "signedIn", "missing signedIn observation");
    if (plan.scenario === "wrongIdp" || plan.scenario === "emptySub")
      return differs("gate.signin-lifecycle", "signedIn.badId", done.status, 400) ?? pass;
    if (plan.scenario === "deniedUser") return differs("gate.signin-lifecycle", "signedIn.denied", done.status, 403) ?? pass;
    return (
      differs("gate.signin-lifecycle", "signedIn.guards", done.signedInGuardsOk, true, "signedIn failed method/host/path/access guard") ??
      differs("gate.signin-lifecycle", "signedIn.location", done.location, expected.expectedNext, "signedIn redirected to wrong next") ??
      differs("gate.signin-lifecycle", "postSignIn", byName("postSignIn")?.caller?.kind, "person", "signed-in cookies must authenticate") ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches unsafe open redirect in next",
      law: "gate.signin-lifecycle",
      history: "happy-oidc-flow",
      corrupt: (trace) => {
        const cb = trace.find((o) => o.checkpoint === "callback");
        if (cb) (cb.value as any).next = "https://evil.example.net/steal";
        return trace;
      },
    },
    {
      name: "catches signedIn accepting mismatched IdP",
      law: "gate.signin-lifecycle",
      history: "signedin-wrong-idp",
      corrupt: (trace) => {
        const s = trace.find((o) => o.checkpoint === "signedIn");
        if (s) (s.value as any).status = 302;
        return trace;
      },
    },
    {
      name: "catches after('out') failing to clear shell cookie",
      law: "gate.signin-lifecycle",
      history: "signout-tab-and-end",
      corrupt: (trace) => {
        const o = trace.find((o) => o.checkpoint === "afterOut");
        if (o) (o.value as any).cookies = [];
        return trace;
      },
    },
  ],
  determinism: true,
});
