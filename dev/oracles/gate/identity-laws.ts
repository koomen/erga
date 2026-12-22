// Erga Oracle suite for Server Identity (`mode.ts`, `usernames.ts`, `grants.ts`).

import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { Arbitrary, Schema } from "effect";
import type { Directory, Sql } from "../../../server/directory/index.ts";
import { CODE_USED_TWICE, GRANT_DAYS, Grants, HANDOFF_TTL_MS, NOT_FOR_AGENTS, ScopeError } from "../../../server/identity/grants.ts";
import { allowsPrivateAgent, frontSignInDays, isAccessMode, isAlbMode, providersOf, signInOf } from "../../../server/identity/mode.ts";
import { assigned, RULE_ABOUT, RULE_ENDS, RULE_LABEL, ruleNow, usernameFacts, whyNot } from "../../../server/identity/usernames.ts";
import { asCaller, makeHttpsApp } from "../https-app.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW_MS } from "./harness.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

// ============================================================================
// Oracle 9: Sign-in Mode Parsing & Username Assignment Rules
// ============================================================================

const ModeAndUsernamesSchema = Schema.Struct({
  modeKind: Schema.Literals([
    "oauthPlain",
    "oauthWithOidc",
    "oauthWithOidcMax40",
    "gateSsoAlb",
    "gateSsoAccess",
    "gateSsoOidc",
    "retiredGateKeyNoSso",
    "retiredGateKeyWhitespace",
    "retiredGateKeyWithAlbSso",
    "conflictOidc",
    "badOidcJson",
    "badOidcLabel41",
    "badOidcEmptyLabel",
  ]),
  /** The hours of a front's session, as setup writes them in SSO (null: none written; 0, -24 and 1.5 are no hours). */
  frontHours: Schema.NullOr(Schema.Literals([0, -24, 1.5, 1, 24, 25, 168, 720, 5000])),
  usernameRule: Schema.Literals(["github", "email", "choose"]),
  waysKind: Schema.Literals(["githubOnly", "googleOnly", "both", "ssoOnly", "mixedGoogleSso", "empty"]),
  // Who can sign in (the one rule that is set), and the one group the server has: it counts only while the rule is group.
  signIn: Schema.Literals(["anyone", "group", "people"]),
  groupKind: Schema.Literals(["none", "workspace", "githubOrg"]),
  verified: Schema.Boolean,
  inGroup: Schema.Boolean,
  domainMatch: Schema.Boolean,
  /** An account holds the address's prefix already, at a first sign-in with single sign-on. */
  prefixTaken: Schema.Boolean,
});
type ModeAndUsernamesPlan = Schema.Schema.Type<typeof ModeAndUsernamesSchema>;

const EMPTY_APPS = { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } };
const EMPTY_ORIGINS = { github: null, google: null };
const VALID_OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  client: "cid",
};

defineOracle<
  ModeAndUsernamesPlan,
  ModeAndUsernamesPlan,
  {
    modeThrows: boolean;
    expectedMode: { mode: string; at: string | null; access: boolean; alb: boolean; priv: boolean; providers: string[] } | null;
    expectedDays: number | null;
    expectedReasonNull: boolean;
    expectedEff: string;
    expectedAssigned: string | null;
    expectedGroup: { kind: string; value: string } | null;
    expectedFirst: { entry: [string, string]; to: string | null; login: string | null } | null;
  }
>({
  id: "identity.mode-and-usernames",
  owns: ["server/identity/mode.ts", "server/identity/usernames.ts"],
  law: {
    id: "identity.mode-usernames",
    statement:
      "signInOf fails closed on conflicting, malformed, or retired-GATE_KEY-without-SSO deploy settings (never coming up open) and accurately classifies providersOf/isAccessMode; frontSignInDays gives the days that a sign-in lasts where a front holds the session (its hours as setup wrote them, else setup's own), and none where the admins say; usernameFacts gives the one group only while the sign-in rule that is set is group (never with single sign-on), and whyNot/ruleNow/assigned enforce sole-provider/SSO/one-Workspace-group preconditions without ever crashing on mixed ways; with single sign-on the setting usernames is the address's prefix by default, whatever the deploy's default, and a first sign-in with a free prefix is named by it with no username step (no address, or a taken prefix: the step).",
    authority: "server/identity/mode.ts & server/identity/usernames.ts",
  },
  arbitrary: Arbitrary.schema(ModeAndUsernamesSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("oauth-and-github-rule", ["mode-ok", "username-assigned"], () => ({
        modeKind: "oauthPlain",
        frontHours: null,
        usernameRule: "github",
        waysKind: "githubOnly",
        signIn: "anyone",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("alb-gate-and-sso-github-is-email", ["mode-ok", "username-assigned"], () => ({
        modeKind: "gateSsoAlb",
        frontHours: 25,
        usernameRule: "github",
        waysKind: "ssoOnly",
        signIn: "people",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      // With single sign-on a stored choose names nobody: the address's prefix does.
      con("sso-choose-is-email", ["mode-access", "username-assigned", "sso-named"], () => ({
        modeKind: "gateSsoAccess",
        frontHours: null,
        usernameRule: "choose",
        waysKind: "ssoOnly",
        signIn: "people",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      // A first sign-in with single sign-on whose prefix an account holds: the username step.
      con("sso-first-sign-in-prefix-taken", ["mode-ok", "username-assigned", "sso-step"], () => ({
        modeKind: "gateSsoOidc",
        frontHours: null,
        usernameRule: "choose",
        waysKind: "ssoOnly",
        signIn: "people",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: true,
      })),
      con("sso-access-and-email-rule", ["mode-access", "username-assigned"], () => ({
        modeKind: "gateSsoAccess",
        frontHours: 24,
        usernameRule: "email",
        waysKind: "ssoOnly",
        signIn: "anyone",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("google-workspace-email", ["mode-oidc", "username-assigned"], () => ({
        modeKind: "oauthWithOidcMax40",
        frontHours: null,
        usernameRule: "email",
        waysKind: "googleOnly",
        signIn: "group",
        groupKind: "workspace",
        verified: true,
        inGroup: true,
        domainMatch: true,
        prefixTaken: false,
      })),
      con("google-workspace-outside-group-or-domain", ["mode-oidc", "username-null"], () => ({
        modeKind: "oauthWithOidc",
        frontHours: null,
        usernameRule: "email",
        waysKind: "googleOnly",
        signIn: "group",
        groupKind: "workspace",
        verified: true,
        inGroup: true,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("google-workspace-wrong-group", ["mode-ok", "username-null"], () => ({
        modeKind: "gateSsoOidc",
        frontHours: null,
        usernameRule: "email",
        waysKind: "googleOnly",
        signIn: "group",
        groupKind: "workspace",
        verified: true,
        inGroup: false,
        domainMatch: true,
        prefixTaken: false,
      })),
      con("mixed-google-sso-no-crash", ["mode-throws", "username-null"], () => ({
        modeKind: "conflictOidc",
        frontHours: null,
        usernameRule: "email",
        waysKind: "mixedGoogleSso",
        signIn: "people",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("bad-oidc-label-41", ["mode-throws", "username-null"], () => ({
        modeKind: "badOidcLabel41",
        frontHours: null,
        usernameRule: "email",
        waysKind: "googleOnly",
        signIn: "people",
        groupKind: "workspace",
        verified: true,
        inGroup: true,
        domainMatch: true,
        prefixTaken: false,
      })),
      con("bad-oidc-empty-label", ["mode-throws", "username-null"], () => ({
        modeKind: "badOidcEmptyLabel",
        frontHours: null,
        usernameRule: "email",
        waysKind: "googleOnly",
        signIn: "group",
        groupKind: "githubOrg",
        verified: false,
        inGroup: true,
        domainMatch: true,
        prefixTaken: false,
      })),
      con("bad-oidc-json-and-front", ["mode-throws", "username-null"], () => ({
        modeKind: "badOidcJson",
        frontHours: null,
        usernameRule: "email",
        waysKind: "googleOnly",
        signIn: "anyone",
        groupKind: "none",
        verified: false,
        inGroup: true,
        domainMatch: true,
        prefixTaken: false,
      })),
      con("retired-gate-key-fails-closed", ["mode-throws", "username-null"], () => ({
        modeKind: "retiredGateKeyNoSso",
        frontHours: null,
        usernameRule: "email",
        waysKind: "ssoOnly",
        signIn: "people",
        groupKind: "none",
        verified: false,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("retired-gate-key-whitespace-open", ["mode-ok", "username-assigned"], () => ({
        modeKind: "retiredGateKeyWhitespace",
        frontHours: null,
        usernameRule: "github",
        waysKind: "githubOnly",
        signIn: "anyone",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("access-hours-that-are-no-hours", ["mode-access", "username-assigned"], () => ({
        modeKind: "gateSsoAccess",
        frontHours: 1.5,
        usernameRule: "email",
        waysKind: "ssoOnly",
        signIn: "anyone",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("alb-hours-that-are-no-hours", ["mode-ok", "username-assigned"], () => ({
        modeKind: "gateSsoAlb",
        frontHours: -24,
        usernameRule: "github",
        waysKind: "ssoOnly",
        signIn: "people",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
      con("retired-gate-key-with-alb-sso", ["mode-ok", "username-assigned"], () => ({
        modeKind: "retiredGateKeyWithAlbSso",
        frontHours: null,
        usernameRule: "github",
        waysKind: "ssoOnly",
        signIn: "people",
        groupKind: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
        prefixTaken: false,
      })),
    ],
  },
  states: ["mode-ok", "mode-access", "mode-oidc", "mode-throws", "username-assigned", "username-null", "sso-named", "sso-step"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const aud = "a".repeat(64);
        const albArn = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef";
        const hours = plan.frontHours == null ? {} : { hours: plan.frontHours };
        const modeInput =
          plan.modeKind === "oauthPlain"
            ? { sso: "", ssoSecret: "", oidc: "", oidcSecret: "", apps: EMPTY_APPS, origins: EMPTY_ORIGINS }
            : plan.modeKind === "oauthWithOidc"
              ? {
                  sso: "",
                  ssoSecret: "",
                  oidc: JSON.stringify({ label: "Corp SSO", oidc: VALID_OIDC }),
                  oidcSecret: "sec",
                  apps: EMPTY_APPS,
                  origins: EMPTY_ORIGINS,
                }
              : plan.modeKind === "oauthWithOidcMax40"
                ? {
                    sso: "",
                    ssoSecret: "",
                    oidc: JSON.stringify({ label: "L".repeat(40), oidc: VALID_OIDC }),
                    oidcSecret: "sec",
                    apps: EMPTY_APPS,
                    origins: EMPTY_ORIGINS,
                  }
                : plan.modeKind === "gateSsoAlb"
                  ? {
                      sso: JSON.stringify({ alb: { signer: albArn, issuer: VALID_OIDC.issuer, client: VALID_OIDC.client, ...hours } }),
                      ssoSecret: "",
                      oidc: "",
                      oidcSecret: "",
                      apps: EMPTY_APPS,
                      origins: EMPTY_ORIGINS,
                    }
                  : plan.modeKind === "gateSsoAccess"
                    ? {
                        sso: JSON.stringify({ access: { team: "acme", aud, ...hours } }),
                        ssoSecret: "",
                        oidc: "",
                        oidcSecret: "",
                        apps: EMPTY_APPS,
                        origins: EMPTY_ORIGINS,
                      }
                    : plan.modeKind === "gateSsoOidc"
                      ? {
                          sso: JSON.stringify({ oidc: VALID_OIDC }),
                          ssoSecret: "sec",
                          oidc: "",
                          oidcSecret: "",
                          apps: EMPTY_APPS,
                          origins: EMPTY_ORIGINS,
                        }
                      : plan.modeKind === "retiredGateKeyNoSso"
                        ? {
                            sso: "",
                            ssoSecret: "",
                            gateKey: "retired-cloudfront-gate-key-32-chars",
                            oidc: "",
                            oidcSecret: "",
                            apps: EMPTY_APPS,
                            origins: EMPTY_ORIGINS,
                          }
                        : plan.modeKind === "retiredGateKeyWhitespace"
                          ? {
                              sso: "",
                              ssoSecret: "",
                              gateKey: "   ",
                              oidc: "",
                              oidcSecret: "",
                              apps: EMPTY_APPS,
                              origins: EMPTY_ORIGINS,
                            }
                          : plan.modeKind === "retiredGateKeyWithAlbSso"
                            ? {
                                sso: JSON.stringify({
                                  alb: { signer: albArn, issuer: VALID_OIDC.issuer, client: VALID_OIDC.client, ...hours },
                                }),
                                ssoSecret: "",
                                gateKey: "stray-retired-gate-key-32-chars-000",
                                oidc: "",
                                oidcSecret: "",
                                apps: EMPTY_APPS,
                                origins: EMPTY_ORIGINS,
                              }
                            : plan.modeKind === "conflictOidc"
                              ? {
                                  sso: JSON.stringify({ access: { team: "acme", aud } }),
                                  ssoSecret: "",
                                  oidc: JSON.stringify({ label: "X", oidc: VALID_OIDC }),
                                  oidcSecret: "s",
                                  apps: EMPTY_APPS,
                                  origins: EMPTY_ORIGINS,
                                }
                              : plan.modeKind === "badOidcLabel41"
                                ? {
                                    sso: "",
                                    ssoSecret: "",
                                    oidc: JSON.stringify({ label: "L".repeat(41), oidc: VALID_OIDC }),
                                    oidcSecret: "s",
                                    apps: EMPTY_APPS,
                                    origins: EMPTY_ORIGINS,
                                  }
                                : plan.modeKind === "badOidcEmptyLabel"
                                  ? {
                                      sso: "",
                                      ssoSecret: "",
                                      oidc: JSON.stringify({ label: "   ", oidc: VALID_OIDC }),
                                      oidcSecret: "s",
                                      apps: EMPTY_APPS,
                                      origins: EMPTY_ORIGINS,
                                    }
                                  : {
                                      sso: "",
                                      ssoSecret: "",
                                      oidc: JSON.stringify({ label: "X", oidc: [] }),
                                      oidcSecret: "s",
                                      apps: EMPTY_APPS,
                                      origins: EMPTY_ORIGINS,
                                    };

        let modeThrew = false;
        let modeSummary: { mode: string; at: string | null; access: boolean; alb: boolean; priv: boolean; providers: string[] } | null =
          null;
        let errText = "";
        try {
          const s = signInOf(modeInput);
          const acc = isAccessMode(s);
          modeSummary = {
            mode: s.mode,
            at: s.mode === "gate" ? s.at : null,
            access: acc,
            alb: isAlbMode(s),
            priv: allowsPrivateAgent(s),
            providers: providersOf(s),
          };
          if (acc) observe("reach", "mode-access");
          else if (s.mode === "oauth" && s.issuer) observe("reach", "mode-oidc");
          else observe("reach", "mode-ok");
        } catch (e) {
          modeThrew = true;
          errText = (e as Error).message;
          observe("reach", "mode-throws");
        }
        observe("mode", {
          threw: modeThrew,
          errNonEmpty:
            !modeThrew ||
            (errText.length > 0 &&
              (plan.modeKind !== "retiredGateKeyNoSso" || (errText.includes("GATE_KEY") && errText.includes("bun erga setup")))),
          summary: modeSummary,
          nullAccess: isAccessMode(null),
          days: frontSignInDays(modeInput.sso),
        });

        const ways =
          plan.waysKind === "githubOnly"
            ? ["github"]
            : plan.waysKind === "googleOnly"
              ? ["google"]
              : plan.waysKind === "both"
                ? ["github", "google"]
                : plan.waysKind === "ssoOnly"
                  ? ["sso"]
                  : plan.waysKind === "mixedGoogleSso"
                    ? ["sso", "google"]
                    : [];
        // The group the conditions read, as a server with that rule and that group gives it (usernameFacts): the one
        // group, only while the rule that is set is group; with single sign-on, never.
        const sso = plan.waysKind === "ssoOnly";
        // The deploy's default for usernames (SERVER_DEFAULTS) is the plan's rule.
        const server = makeHttpsApp({ signInMode: sso ? "gate" : "oauth", defaults: { usernames: plan.usernameRule } });
        const root = { login: "root", admin: true };
        if (plan.groupKind === "workspace")
          await Effect.runPromise(server.dir.rules.set(root, { kind: "workspace", value: "example.org" }));
        if (plan.groupKind === "githubOrg") await Effect.runPromise(server.dir.rules.set(root, { kind: "github_org", value: "acme" }));
        if (sso) await Effect.runPromise(server.dir.config.set(root, "sign_in", plan.signIn));
        else await Effect.runPromise(server.dir.setSignIn(root, plan.signIn));
        const { group } = await usernameFacts(server.platform);
        const f = { ways, group: group && { kind: group.kind, value: group.value } };
        observe("facts", { group: f.group });
        const reason = whyNot(plan.usernameRule, f);
        const eff = ruleNow(plan.usernameRule, f);
        const prov = ways[0] ?? "github";
        const email = plan.domainMatch ? "Ada.L@example.org" : "Ada.L@other.net";
        const vouched =
          prov === "github"
            ? { provider: "github", subject: "1", handle: "Ada-L", name: "Ada", emails: [] }
            : {
                provider: prov,
                subject: "2",
                handle: email,
                name: "Ada",
                emails: [{ email, verified: plan.verified }],
                ...(plan.inGroup ? { groups: ["workspace:example.org"] } : {}),
              };
        const name = assigned(plan.usernameRule, f, vouched);
        // A person whom another provider vouched for (an admin's test sign-in with a provider that is off) is named by
        // no rule: the rules' conditions are of the server's one way in.
        const elsewhere = { ...vouched, provider: prov === "google" ? "github" : "google" };
        if (assigned(plan.usernameRule, f, elsewhere) !== null) throw new Error("assigned named a person of another provider");
        // With single sign-on a group says nothing of a username (no server's facts have one there: usernameFacts).
        if (
          sso &&
          name !== null &&
          assigned(plan.usernameRule, { ways, group: { kind: "workspace", value: "other.example" } }, vouched) !== name
        )
          throw new Error("assigned read a group with single sign-on");
        observe("reach", name !== null ? "username-assigned" : "username-null");
        const reasonTextOk =
          reason === null ||
          (reason.length > 0 &&
            (plan.waysKind !== "ssoOnly" || reason.includes("single sign-on")) &&
            (plan.usernameRule !== "email" ||
              plan.waysKind === "ssoOnly" ||
              (f.group
                ? (f.group.kind === "workspace" || reason.includes("the group is a GitHub organization")) &&
                  !reason.includes("isn't limited to one group")
                : reason.includes("sign-in isn't limited to one group") && !reason.includes("GitHub organization"))));
        observe("usernames", {
          reasonNull: reason === null,
          reasonTextOk,
          eff,
          assigned: name,
          labelsOk: !!RULE_LABEL.github && !!RULE_ABOUT.email && !!RULE_ENDS.github && !!RULE_ENDS.email,
        });
        if (sso) {
          // A first sign-in through the app, as the gate in front gives it: the gate gives an address only when its
          // issuer verified it. Before it, what the setting says (its value and where that comes from).
          if (plan.prefixTaken) await server.seedUser("ada-l");
          const entry = await Effect.runPromise(server.dir.config.entry("usernames"));
          const who = { kind: "person" as const, p: "sso", sub: "sub-new", email: plan.verified ? email : "", name: "Ada", i: BASE_NOW_MS };
          const answer = await server.callApp(
            asCaller(`https://${server.appHost}/auth/sso?next=%2Fdocuments`, { ...who, e: Math.floor(Date.now() / 1000) + 3600 })
          );
          const to = answer.headers.get("location");
          observe("reach", to == "/documents" ? "sso-named" : "sso-step");
          observe("first", {
            entry: [entry.value, entry.source],
            to,
            login: (await server.dir.identities.find("sso", "sub-new"))?.login ?? null,
          });
        }
      },
    },
  ],
  model: (plan) => {
    const modeThrows =
      plan.modeKind === "retiredGateKeyNoSso" ||
      plan.modeKind === "conflictOidc" ||
      plan.modeKind === "badOidcJson" ||
      plan.modeKind === "badOidcLabel41" ||
      plan.modeKind === "badOidcEmptyLabel";
    const expectedMode = modeThrows
      ? null
      : plan.modeKind === "oauthPlain" || plan.modeKind === "retiredGateKeyWhitespace"
        ? { mode: "oauth", at: null, access: false, alb: false, priv: false, providers: ["github", "google"] }
        : plan.modeKind === "oauthWithOidc" || plan.modeKind === "oauthWithOidcMax40"
          ? { mode: "oauth", at: null, access: false, alb: false, priv: false, providers: ["github", "google", "oidc"] }
          : plan.modeKind === "gateSsoAlb" || plan.modeKind === "retiredGateKeyWithAlbSso"
            ? { mode: "gate", at: "alb", access: false, alb: true, priv: true, providers: ["sso"] }
            : plan.modeKind === "gateSsoAccess"
              ? { mode: "gate", at: "inside", access: true, alb: false, priv: false, providers: ["sso"] }
              : { mode: "gate", at: "inside", access: false, alb: false, priv: false, providers: ["sso"] };
    // Where a front holds the session, a sign-in lasts the days of its hours (90 at most), else what setup makes by
    // itself: 30 at Cloudflare Access, 7 at the load balancer. Elsewhere the admins say (null).
    const written = Number.isInteger(plan.frontHours) && plan.frontHours! > 0 ? Math.min(Math.ceil(plan.frontHours! / 24), 90) : null;
    const expectedDays =
      plan.modeKind === "gateSsoAlb" || plan.modeKind === "retiredGateKeyWithAlbSso"
        ? (written ?? 7)
        : plan.modeKind === "gateSsoAccess"
          ? (written ?? 30)
          : plan.modeKind === "conflictOidc"
            ? 30
            : null;
    // With single sign-on the rule is always email, whatever is set: the admin is offered no other.
    const sso = plan.waysKind === "ssoOnly";
    const reasonNull = sso
      ? plan.usernameRule === "email"
      : plan.usernameRule === "choose" ||
        (plan.usernameRule === "github" && plan.waysKind === "githubOnly") ||
        (plan.usernameRule === "email" && plan.waysKind === "googleOnly" && plan.signIn === "group" && plan.groupKind === "workspace");
    const expectedEff = sso ? "email" : reasonNull ? plan.usernameRule : "choose";
    const expectedGroup =
      plan.waysKind === "ssoOnly" || plan.signIn !== "group" || plan.groupKind === "none"
        ? null
        : plan.groupKind === "workspace"
          ? { kind: "workspace", value: "example.org" }
          : { kind: "github_org", value: "acme" };
    let expectedAssigned: string | null = null;
    if (expectedEff === "github") expectedAssigned = "ada-l";
    else if (expectedEff === "email" && plan.verified) {
      if (sso) expectedAssigned = "ada-l";
      else if (plan.waysKind === "googleOnly" && plan.inGroup && plan.domainMatch) expectedAssigned = "ada-l";
    }
    // With single sign-on the setting is the address's prefix by default, whatever the deploy's default; a first sign-in
    // with a free prefix is named by it at once, and one with no address or a taken prefix goes to the username step.
    const named = plan.verified && !plan.prefixTaken;
    const expectedFirst = sso
      ? { entry: ["email", "default"] as [string, string], to: named ? "/documents" : "/auth/username", login: named ? "ada-l" : null }
      : null;
    return {
      modeThrows,
      expectedMode,
      expectedDays,
      expectedReasonNull: reasonNull,
      expectedEff,
      expectedAssigned,
      expectedGroup,
      expectedFirst,
    };
  },
  check: (_plan, trace, expected) => {
    const m = trace.find((o) => o.checkpoint === "mode")?.value as Record<string, any>;
    const u = trace.find((o) => o.checkpoint === "usernames")?.value as Record<string, any>;
    return (
      differs("identity.mode-usernames", "mode.threw", m?.threw, expected.modeThrows) ??
      differs("identity.mode-usernames", "mode.errNonEmpty", m?.errNonEmpty, true) ??
      differs("identity.mode-usernames", "mode.summary", m?.summary, expected.expectedMode) ??
      differs("identity.mode-usernames", "mode.nullAccess", m?.nullAccess, false) ??
      differs("identity.mode-usernames", "mode.days", m?.days, expected.expectedDays) ??
      differs("identity.mode-usernames", "facts.group", trace.find((o) => o.checkpoint === "facts")?.value, {
        group: expected.expectedGroup,
      }) ??
      differs("identity.mode-usernames", "usernames.reasonNull", u?.reasonNull, expected.expectedReasonNull) ??
      differs("identity.mode-usernames", "usernames.reasonTextOk", u?.reasonTextOk, true) ??
      differs("identity.mode-usernames", "usernames.eff", u?.eff, expected.expectedEff) ??
      differs("identity.mode-usernames", "usernames.assigned", u?.assigned, expected.expectedAssigned) ??
      differs("identity.mode-usernames", "usernames.labelsOk", u?.labelsOk, true) ??
      differs("identity.mode-usernames", "first", trace.find((o) => o.checkpoint === "first")?.value ?? null, expected.expectedFirst) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches mixed google+sso crash or false accept",
      law: "identity.mode-usernames",
      history: "mixed-google-sso-no-crash",
      corrupt: (trace) => {
        const u = trace.find((o) => o.checkpoint === "usernames");
        if (u) (u.value as any).reasonNull = true;
        return trace;
      },
    },
    {
      // A Workspace is set there, and the listed people sign in: it is not the one way in.
      name: "catches the group counted while another sign-in rule is set",
      law: "identity.mode-usernames",
      history: "bad-oidc-label-41",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "facts" ? { ...o, value: { group: { kind: "workspace", value: "example.org" } } } : o)),
    },
    {
      name: "catches retired GATE_KEY without SSO failing open as oauth",
      law: "identity.mode-usernames",
      history: "retired-gate-key-fails-closed",
      corrupt: (trace) => {
        const m = trace.find((o) => o.checkpoint === "mode");
        if (m) {
          (m.value as any).threw = false;
          (m.value as any).summary = { mode: "oauth", at: null, access: false, alb: false, priv: false, providers: ["github", "google"] };
        }
        return trace;
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 10 & 11: Grants, Access Clients, Device Codes & Single-Use Handoffs
// ============================================================================

function makeGrantsEnv(opts: { isAdmin: boolean; docReadable: boolean }) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE agent_grants (
      id TEXT PRIMARY KEY, login TEXT NOT NULL, provider TEXT NOT NULL, subject TEXT NOT NULL,
      label TEXT NOT NULL, scope TEXT NOT NULL, doc_id TEXT,
      expires INTEGER NOT NULL, created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER,
      exchange TEXT, oauth_client_id TEXT, agent_service TEXT
    );
    CREATE UNIQUE INDEX agent_grants_oauth_client ON agent_grants (provider, subject, oauth_client_id) WHERE oauth_client_id IS NOT NULL;
    CREATE TABLE device_codes (
      device_hash TEXT PRIMARY KEY, user_code TEXT NOT NULL UNIQUE, approve_state TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL, challenge TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      code TEXT, expires INTEGER NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE oauth_handoffs (handoff_hash TEXT PRIMARY KEY, outcome TEXT NOT NULL, expires INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE server_config_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by TEXT NOT NULL, changes TEXT NOT NULL, via TEXT, grant_id TEXT);
  `);
  const sql: Sql = {
    all: async <T = Record<string, unknown>>(q: string, ...p: unknown[]) => db.query(q).all(...(p as any[])) as T[],
    run: async (q: string, ...p: unknown[]) => {
      db.query(q).run(...(p as any[]));
    },
    batch: async (stmts) => {
      for (const [q, ...p] of stmts) db.query(q).run(...(p as any[]));
    },
  } as Sql;
  const events: string[] = [];
  const dir = {
    users: {
      isAdmin: async () => opts.isAdmin,
      pagesChanged: async () => {
        events.push("pagesChanged");
      },
    },
    config: { get: async () => GRANT_DAYS },
    connectedAgent: async () => null,
    find: async (id: string) => (id === "doc-1" ? { id: "doc-1" } : null),
    access: async () => opts.docReadable,
    publish: async (items: { key: string }[]) => {
      for (const it of items) events.push(it.key);
    },
  } as unknown as Directory;
  return { db, grants: new Grants(sql, dir), events };
}

const GrantsScenarioSchema = Schema.Struct({
  isAdmin: Schema.Boolean,
  docReadable: Schema.Boolean,
  scenario: Schema.Literals([
    "checkAndMakeBoundaries",
    "agentCannotMakeOrWiden",
    "goodExchangeReplayRevokes",
    "forAccessClientLifecycle",
    "setScopeAndRevokeList",
  ]),
});
type GrantsScenarioPlan = Schema.Schema.Type<typeof GrantsScenarioSchema>;

defineOracle<GrantsScenarioPlan, GrantsScenarioPlan, { ok: true }>({
  id: "identity.grants-lifecycle",
  owns: ["server/identity/grants.ts"],
  law: {
    id: "identity.grants",
    statement:
      "Grants enforce admin/doc/expiry boundaries, forbid agents from creating or widening grants, lock OAuth exchanges to first `x` and auto-revoke on second `x`, renew naturally expired unrevoked Access client grants while permanently refusing revoked ones, and keep list/revoke consistent.",
    authority: "server/identity/grants.ts, AGENTS.md rule 1, RFC 6749 §4.1.2",
  },
  arbitrary: Arbitrary.schema(GrantsScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      con("check-and-make", ["checkAndMakeBoundaries"], () => ({ isAdmin: true, docReadable: true, scenario: "checkAndMakeBoundaries" })),
      con("agent-forbidden", ["agentCannotMakeOrWiden"], () => ({ isAdmin: true, docReadable: true, scenario: "agentCannotMakeOrWiden" })),
      con("exchange-replay", ["goodExchangeReplayRevokes"], () => ({
        isAdmin: false,
        docReadable: false,
        scenario: "goodExchangeReplayRevokes",
      })),
      con("access-client", ["forAccessClientLifecycle"], () => ({
        isAdmin: false,
        docReadable: false,
        scenario: "forAccessClientLifecycle",
      })),
      con("set-scope-revoke-list", ["setScopeAndRevokeList"], () => ({
        isAdmin: true,
        docReadable: true,
        scenario: "setScopeAndRevokeList",
      })),
    ],
  },
  states: [
    "checkAndMakeBoundaries",
    "agentCannotMakeOrWiden",
    "goodExchangeReplayRevokes",
    "forAccessClientLifecycle",
    "setScopeAndRevokeList",
  ],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.scenario);
        const { db, grants, events } = makeGrantsEnv(plan);
        const maker = { login: "Ada", provider: "sso", subject: "sub-1" };
        const now = Date.now();
        const throwsScope = async (fn: () => Promise<unknown>, msgPart?: string) => {
          try {
            await fn();
            return false;
          } catch (e) {
            return e instanceof ScopeError && (!msgPart || e.message.includes(msgPart));
          }
        };

        switch (plan.scenario) {
          case "checkAndMakeBoundaries": {
            const badScope = await throwsScope(() => Effect.runPromise(grants.check(maker, { scope: "super" as any }, now)));
            const pastExp = await throwsScope(() => Effect.runPromise(grants.check(maker, { scope: "documents", expires: now }, now)));
            const clamped = await Effect.runPromise(grants.check(maker, { scope: "documents", expires: now + 999 * 86_400_000 }, now));
            const adminRes = plan.isAdmin
              ? (await Effect.runPromise(grants.check(maker, { scope: "admin" }, now))).scope === "admin"
              : await throwsScope(() => Effect.runPromise(grants.check(maker, { scope: "admin" }, now)));
            const docRes = plan.docReadable
              ? (await Effect.runPromise(grants.check(maker, { scope: "document", docId: "doc-1" }, now))).docId === "doc-1"
              : await throwsScope(() => Effect.runPromise(grants.check(maker, { scope: "document", docId: "doc-1" }, now)));
            const made = await Effect.runPromise(grants.make(maker, "   ", { scope: "documents" }));
            const madeNamed = await Effect.runPromise(grants.make(maker, "  My   App  ", { scope: "documents" }));
            const madeDoc = plan.docReadable
              ? await Effect.runPromise(grants.make(maker, "D", { scope: "document", docId: "doc-1" }))
              : null;
            const listCheck = await grants.list("ada", 10, 0, now);
            observe(
              "ok",
              badScope &&
                pastExp &&
                clamped.expires === now + GRANT_DAYS * 86_400_000 &&
                adminRes &&
                docRes &&
                made.login === "ada" &&
                made.label === "Agent" &&
                madeNamed.label === "My App" &&
                (!plan.docReadable || (madeDoc?.docId === "doc-1" && listCheck.grants.some((x) => x.docId === "doc-1"))) &&
                listCheck.grants.every((x) => x.lastUsed === null) &&
                events.includes(`token:${made.id}`)
            );
            break;
          }
          case "agentCannotMakeOrWiden": {
            const agentMaker = { ...maker, via: "agent-token" };
            const makeBlocked = await throwsScope(
              () => Effect.runPromise(grants.make(agentMaker, "x", { scope: "documents" })),
              NOT_FOR_AGENTS
            );
            const g = await Effect.runPromise(grants.make(maker, "App", { scope: "documents" }));
            const scopeBlocked = await throwsScope(
              () => Effect.runPromise(grants.setScope(agentMaker, g.id, "documents", now)),
              NOT_FOR_AGENTS
            );
            observe("ok", makeBlocked && scopeBlocked);
            break;
          }
          case "goodExchangeReplayRevokes": {
            const g = await Effect.runPromise(grants.make(maker, "MCP", { scope: "documents" }));
            const ok1 = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 1000);
            const ok1Again = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 1000 + 5 * 60_000);
            const ok1Touch = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 1000 + 5 * 60_000 + 1);
            const wrongSub = await grants.good({ p: "sso", sub: "other", g: g.id, x: "ex1" }, now + 2000);
            const replay = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex2" }, now + 3000);
            const afterRevoke = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 4000);
            const logRow = db.query("SELECT via FROM server_config_versions LIMIT 1").get() as { via: string } | null;
            // Verify double-exchange revocation uses the caller's `now`, not wall-clock Date.now() (past-dated expiry).
            const past = 1_000_000;
            const gPast = await Effect.runPromise(grants.make(maker, "Past", { scope: "documents" }));
            db.run("UPDATE agent_grants SET expires = ?1 WHERE id = ?2", [past + 60_000, gPast.id]);
            const p1 = await grants.good({ p: "sso", sub: "sub-1", g: gPast.id, x: "px1" }, past + 1000);
            const pReplay = await grants.good({ p: "sso", sub: "sub-1", g: gPast.id, x: "px2" }, past + 2000);
            const pAfter = await grants.good({ p: "sso", sub: "sub-1", g: gPast.id, x: "px1" }, past + 3000);
            observe(
              "ok",
              ok1 !== null &&
                ok1.lastUsed === now + 1000 &&
                ok1Again !== null &&
                ok1Again.lastUsed === now + 1000 &&
                ok1Touch !== null &&
                ok1Touch.lastUsed === now + 1000 + 5 * 60_000 + 1 &&
                wrongSub === null &&
                replay === null &&
                afterRevoke === null &&
                logRow?.via === CODE_USED_TWICE &&
                p1 !== null &&
                pReplay === null &&
                pAfter === null
            );
            break;
          }
          case "forAccessClientLifecycle": {
            const blank = await grants.forAccessClient({ p: "access", sub: "s1", c: "   " }, "Ada", "App", now);
            const created = await grants.forAccessClient({ p: "access", sub: "s1", c: "cid-1" }, "Ada", "Claude", now);
            const again = await grants.forAccessClient({ p: "access", sub: "s1", c: "cid-1" }, "Ada", "Other", now + 5 * 60_000);
            const touched = await grants.forAccessClient({ p: "access", sub: "s1", c: "cid-1" }, "Ada", "Other", now + 5 * 60_000 + 1);
            const wrongLogin = await grants.forAccessClient({ p: "access", sub: "s1", c: "cid-1" }, "Bob", "Other", now + 1000);
            const atExactExp = await grants.forAccessClient({ p: "access", sub: "s1", c: "cid-1" }, "Ada", "Claude", created!.expires);
            await grants.revoke("ada", created!.id);
            const afterRevoke = await grants.forAccessClient(
              { p: "access", sub: "s1", c: "cid-1" },
              "Ada",
              "Claude",
              created!.expires + 2000
            );
            observe(
              "ok",
              blank === null &&
                created !== null &&
                created.scope === "documents" &&
                again?.id === created.id &&
                again.lastUsed === now &&
                touched?.lastUsed === now + 5 * 60_000 + 1 &&
                wrongLogin === null &&
                atExactExp !== null &&
                atExactExp.id === created.id &&
                atExactExp.expires === created.expires + GRANT_DAYS * 86_400_000 &&
                afterRevoke === null
            );
            break;
          }
          case "setScopeAndRevokeList": {
            const gDocs = await Effect.runPromise(grants.make(maker, "App1", { scope: "documents" }));
            const badScope = await throwsScope(() => Effect.runPromise(grants.setScope(maker, gDocs.id, "document" as any, now)));
            const adminAttempt = plan.isAdmin
              ? (await Effect.runPromise(grants.setScope(maker, gDocs.id, "admin", now)))?.scope === "admin"
              : await throwsScope(() => Effect.runPromise(grants.setScope(maker, gDocs.id, "admin", now)));
            const noop = (await Effect.runPromise(grants.setScope(maker, gDocs.id, plan.isAdmin ? "admin" : "documents", now))) !== null;
            let maxExp = gDocs.expires;
            const docWidenBlocked = plan.docReadable
              ? await throwsScope(async () => {
                  const gDoc = await Effect.runPromise(grants.make(maker, "DocOnly", { scope: "document", docId: "doc-1" }));
                  maxExp = Math.max(maxExp, gDoc.expires);
                  await Effect.runPromise(grants.setScope(maker, gDoc.id, "documents", now));
                })
              : true;
            const listedLive = await grants.list("ada", 10, 0, now);
            const listedExpired = await grants.list("ada", 10, 0, maxExp);
            const rev1 = await grants.revoke("ada", gDocs.id);
            const rev2 = await grants.revoke("ada", gDocs.id);
            observe(
              "ok",
              badScope &&
                adminAttempt &&
                noop &&
                docWidenBlocked &&
                listedLive.total >= 1 &&
                listedExpired.total === 0 &&
                listedExpired.grants.length === 0 &&
                rev1 === true &&
                rev2 === false
            );
            break;
          }
        }
        db.close();
      },
    },
  ],
  model: () => ({ ok: true as const }),
  check: (plan, trace, expected) =>
    differs("identity.grants", plan.scenario, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches code exchange replay not revoking grant",
      law: "identity.grants",
      history: "exchange-replay",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});

const HandoffSchema = Schema.Struct({
  scenario: Schema.Literals(["handoffExactExpiryAndReplay", "handoffNewlineAndEmptyGuards"]),
  outcome: Schema.Literals(["approved", "denied"]),
});
type HandoffPlan = Schema.Schema.Type<typeof HandoffSchema>;

defineOracle<HandoffPlan, HandoffPlan, { ok: true }>({
  id: "identity.oauth-handoff",
  owns: ["server/identity/grants.ts"],
  law: {
    id: "identity.oauth-handoff",
    statement:
      "OAuth handoffs enforce single-use claiming, exact-expiry consistency (now === expires), newline isolation, and empty-argument rejection.",
    authority: "server/identity/grants.ts (handoffOutcome, claimHandoff)",
  },
  arbitrary: Arbitrary.schema(HandoffSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      con("handoff-exact-expiry", ["handoffExactExpiryAndReplay"], () => ({ scenario: "handoffExactExpiryAndReplay", outcome: "denied" })),
      con("handoff-newline-empty", ["handoffNewlineAndEmptyGuards"], () => ({
        scenario: "handoffNewlineAndEmptyGuards",
        outcome: "approved",
      })),
    ],
  },
  states: ["handoffExactExpiryAndReplay", "handoffNewlineAndEmptyGuards"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.scenario);
        const { db, grants } = makeGrantsEnv({ isAdmin: false, docReadable: false });
        const t0 = BASE_NOW_MS;

        switch (plan.scenario) {
          case "handoffExactExpiryAndReplay": {
            const tExp = t0 + HANDOFF_TTL_MS;
            const c1 = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", "approved", t0);
            const cDup = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", "denied", t0 + 1000);
            const outBefore = await grants.handoffOutcome("ch-1", "http://127.0.0.1:4000/cb", "st-1", tExp);
            const cAtExp = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", plan.outcome, tExp);
            const outAfter = await grants.handoffOutcome("ch-1", "http://127.0.0.1:4000/cb", "st-1", tExp + 1);
            observe(
              "ok",
              c1.claimed === true &&
                cDup.claimed === false &&
                cDup.outcome === "approved" &&
                outBefore === null &&
                cAtExp.claimed === true &&
                outAfter === plan.outcome
            );
            break;
          }
          case "handoffNewlineAndEmptyGuards": {
            const c1 = await grants.claimHandoff("a", "b\nc", "d", "approved", t0);
            const c2 = await grants.claimHandoff("a\nb", "c", "d", "denied", t0);
            const empty1 = await grants.claimHandoff("", "http://localhost/cb", "st", "approved", t0);
            const empty2 = await grants.claimHandoff("ch", "", "st", "approved", t0);
            const outEmpty = await grants.handoffOutcome("", "http://localhost/cb", "st", t0);
            observe(
              "ok",
              c1.claimed === true && c2.claimed === true && empty1.claimed === false && empty2.claimed === false && outEmpty === null
            );
            break;
          }
        }
        db.close();
      },
    },
  ],
  model: () => ({ ok: true as const }),
  check: (plan, trace, expected) =>
    differs("identity.oauth-handoff", plan.scenario, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches handoff exact-expiry off-by-one",
      law: "identity.oauth-handoff",
      history: "handoff-exact-expiry",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});
