// Erga Oracle suite for Server Identity (`mode.ts`, `usernames.ts`, `grants.ts`).

import { Database } from "bun:sqlite";
import { Arbitrary, Schema } from "effect";
import type { Directory, Sql } from "../../../server/directory/index.ts";
import {
  CODE_USED_TWICE,
  DEVICE_INTERVAL_S,
  DEVICE_TTL_MS,
  formatUserCode,
  GRANT_DAYS,
  Grants,
  HANDOFF_TTL_MS,
  normalizeUserCode,
  NOT_FOR_AGENTS,
  ScopeError,
} from "../../../server/identity/grants.ts";
import { isAccessMode, providersOf, signInOf } from "../../../server/identity/mode.ts";
import { assigned, RULE_ABOUT, RULE_ENDS, RULE_LABEL, ruleNow, whyNot } from "../../../server/identity/usernames.ts";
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
    "gateFront",
    "gateSsoAccess",
    "gateSsoOidc",
    "conflictGateSso",
    "conflictOidc",
    "badOidcJson",
    "badOidcLabel41",
    "badOidcEmptyLabel",
  ]),
  usernameRule: Schema.Literals(["github", "email", "choose"]),
  waysKind: Schema.Literals(["githubOnly", "googleOnly", "both", "ssoOnly", "mixedGoogleSso", "empty"]),
  rulesKind: Schema.Literals(["none", "oneWorkspace", "oneGithubOrg", "twoWorkspaces"]),
  anyone: Schema.Literals(["none", "public", "read", "write"]),
  verified: Schema.Boolean,
  inGroup: Schema.Boolean,
  domainMatch: Schema.Boolean,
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
    expectedMode: { mode: string; at: string | null; access: boolean; providers: string[] } | null;
    expectedReasonNull: boolean;
    expectedAssigned: string | null;
  }
>({
  id: "identity.mode-and-usernames",
  owns: ["server/identity/mode.ts", "server/identity/usernames.ts"],
  law: {
    id: "identity.mode-usernames",
    statement:
      "signInOf fails closed on conflicting or malformed deploy settings and accurately classifies providersOf/isAccessMode; whyNot/ruleNow/assigned enforce sole-provider/SSO/Workspace preconditions without ever crashing on mixed ways.",
    authority: "server/identity/mode.ts & server/identity/usernames.ts",
  },
  arbitrary: Arbitrary.schema(ModeAndUsernamesSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("oauth-and-github-rule", ["mode-ok", "username-assigned"], () => ({
        modeKind: "oauthPlain",
        usernameRule: "github",
        waysKind: "githubOnly",
        rulesKind: "none",
        anyone: "write",
        verified: true,
        inGroup: false,
        domainMatch: false,
      })),
      con("front-gate-and-sso-github-blocked", ["mode-ok", "username-null"], () => ({
        modeKind: "gateFront",
        usernameRule: "github",
        waysKind: "ssoOnly",
        rulesKind: "none",
        anyone: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
      })),
      con("sso-access-and-email-rule", ["mode-access", "username-assigned"], () => ({
        modeKind: "gateSsoAccess",
        usernameRule: "email",
        waysKind: "ssoOnly",
        rulesKind: "none",
        anyone: "write",
        verified: true,
        inGroup: false,
        domainMatch: false,
      })),
      con("google-workspace-email", ["mode-oidc", "username-assigned"], () => ({
        modeKind: "oauthWithOidcMax40",
        usernameRule: "email",
        waysKind: "googleOnly",
        rulesKind: "oneWorkspace",
        anyone: "public",
        verified: true,
        inGroup: true,
        domainMatch: true,
      })),
      con("google-workspace-outside-group-or-domain", ["mode-oidc", "username-null"], () => ({
        modeKind: "oauthWithOidc",
        usernameRule: "email",
        waysKind: "googleOnly",
        rulesKind: "oneWorkspace",
        anyone: "none",
        verified: true,
        inGroup: true,
        domainMatch: false,
      })),
      con("google-workspace-wrong-group", ["mode-ok", "username-null"], () => ({
        modeKind: "gateSsoOidc",
        usernameRule: "email",
        waysKind: "googleOnly",
        rulesKind: "oneWorkspace",
        anyone: "none",
        verified: true,
        inGroup: false,
        domainMatch: true,
      })),
      con("mixed-google-sso-no-crash", ["mode-throws", "username-null"], () => ({
        modeKind: "conflictGateSso",
        usernameRule: "email",
        waysKind: "mixedGoogleSso",
        rulesKind: "none",
        anyone: "none",
        verified: true,
        inGroup: false,
        domainMatch: false,
      })),
      con("bad-oidc-label-41", ["mode-throws", "username-null"], () => ({
        modeKind: "badOidcLabel41",
        usernameRule: "email",
        waysKind: "googleOnly",
        rulesKind: "twoWorkspaces",
        anyone: "write",
        verified: true,
        inGroup: true,
        domainMatch: true,
      })),
      con("bad-oidc-empty-label", ["mode-throws", "username-null"], () => ({
        modeKind: "badOidcEmptyLabel",
        usernameRule: "email",
        waysKind: "googleOnly",
        rulesKind: "oneGithubOrg",
        anyone: "read",
        verified: false,
        inGroup: true,
        domainMatch: true,
      })),
      con("bad-oidc-json-and-front", ["mode-throws", "username-null"], () => ({
        modeKind: "badOidcJson",
        usernameRule: "email",
        waysKind: "googleOnly",
        rulesKind: "none",
        anyone: "write",
        verified: false,
        inGroup: true,
        domainMatch: true,
      })),
    ],
  },
  states: ["mode-ok", "mode-access", "mode-oidc", "mode-throws", "username-assigned", "username-null"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const aud = "a".repeat(64);
        const modeInput =
          plan.modeKind === "oauthPlain"
            ? { gate: "", sso: "", ssoSecret: "", oidc: "", oidcSecret: "", apps: EMPTY_APPS, origins: EMPTY_ORIGINS }
            : plan.modeKind === "oauthWithOidc"
              ? {
                  gate: "",
                  sso: "",
                  ssoSecret: "",
                  oidc: JSON.stringify({ label: "Corp SSO", oidc: VALID_OIDC }),
                  oidcSecret: "sec",
                  apps: EMPTY_APPS,
                  origins: EMPTY_ORIGINS,
                }
              : plan.modeKind === "oauthWithOidcMax40"
                ? {
                    gate: "",
                    sso: "",
                    ssoSecret: "",
                    oidc: JSON.stringify({ label: "L".repeat(40), oidc: VALID_OIDC }),
                    oidcSecret: "sec",
                    apps: EMPTY_APPS,
                    origins: EMPTY_ORIGINS,
                  }
                : plan.modeKind === "gateFront"
                  ? { gate: "  key-front  ", sso: "", ssoSecret: "", oidc: "", oidcSecret: "", apps: EMPTY_APPS, origins: EMPTY_ORIGINS }
                  : plan.modeKind === "gateSsoAccess"
                    ? {
                        gate: "",
                        sso: JSON.stringify({ access: { team: "acme", aud } }),
                        ssoSecret: "",
                        oidc: "",
                        oidcSecret: "",
                        apps: EMPTY_APPS,
                        origins: EMPTY_ORIGINS,
                      }
                    : plan.modeKind === "gateSsoOidc"
                      ? {
                          gate: "",
                          sso: JSON.stringify({ oidc: VALID_OIDC }),
                          ssoSecret: "sec",
                          oidc: "",
                          oidcSecret: "",
                          apps: EMPTY_APPS,
                          origins: EMPTY_ORIGINS,
                        }
                      : plan.modeKind === "conflictGateSso"
                        ? {
                            gate: "k",
                            sso: JSON.stringify({ access: { team: "acme", aud } }),
                            ssoSecret: "",
                            oidc: "",
                            oidcSecret: "",
                            apps: EMPTY_APPS,
                            origins: EMPTY_ORIGINS,
                          }
                        : plan.modeKind === "conflictOidc"
                          ? {
                              gate: "k",
                              sso: "",
                              ssoSecret: "",
                              oidc: JSON.stringify({ label: "X", oidc: VALID_OIDC }),
                              oidcSecret: "s",
                              apps: EMPTY_APPS,
                              origins: EMPTY_ORIGINS,
                            }
                          : plan.modeKind === "badOidcLabel41"
                            ? {
                                gate: "",
                                sso: "",
                                ssoSecret: "",
                                oidc: JSON.stringify({ label: "L".repeat(41), oidc: VALID_OIDC }),
                                oidcSecret: "s",
                                apps: EMPTY_APPS,
                                origins: EMPTY_ORIGINS,
                              }
                            : plan.modeKind === "badOidcEmptyLabel"
                              ? {
                                  gate: "",
                                  sso: "",
                                  ssoSecret: "",
                                  oidc: JSON.stringify({ label: "   ", oidc: VALID_OIDC }),
                                  oidcSecret: "s",
                                  apps: EMPTY_APPS,
                                  origins: EMPTY_ORIGINS,
                                }
                              : {
                                  gate: "",
                                  sso: "",
                                  ssoSecret: "",
                                  oidc: JSON.stringify({ label: "X", oidc: [] }),
                                  oidcSecret: "s",
                                  apps: EMPTY_APPS,
                                  origins: EMPTY_ORIGINS,
                                };

        let modeThrew = false;
        let modeSummary: { mode: string; at: string | null; access: boolean; providers: string[] } | null = null;
        let errText = "";
        try {
          const s = signInOf(modeInput);
          const acc = isAccessMode(s);
          modeSummary = { mode: s.mode, at: s.mode === "gate" ? s.at : null, access: acc, providers: providersOf(s) };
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
          errNonEmpty: !modeThrew || errText.length > 0,
          summary: modeSummary,
          nullAccess: isAccessMode(null),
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
                    ? ["google", "sso"]
                    : [];
        const rules =
          plan.rulesKind === "none"
            ? []
            : plan.rulesKind === "oneWorkspace"
              ? [{ kind: "workspace" as const, value: "example.org" }]
              : plan.rulesKind === "oneGithubOrg"
                ? [{ kind: "github_org" as const, value: "acme" }]
                : [
                    { kind: "workspace" as const, value: "example.org" },
                    { kind: "workspace" as const, value: "example.net" },
                  ];
        const f = { ways, rules, anyone: plan.anyone };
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
        observe("reach", name !== null ? "username-assigned" : "username-null");
        const reasonTextOk =
          reason === null ||
          (reason.length > 0 &&
            (plan.waysKind !== "ssoOnly" || plan.usernameRule !== "github" || reason.includes("single sign-on")) &&
            (plan.usernameRule !== "email" ||
              plan.waysKind === "ssoOnly" ||
              ((plan.rulesKind !== "none" || reason.includes("no group rule")) &&
                (plan.rulesKind !== "oneGithubOrg" || reason.includes("GitHub organization")) &&
                (plan.rulesKind !== "twoWorkspaces" || reason.includes("2 group rules")) &&
                ((plan.anyone !== "read" && plan.anyone !== "write") || reason.includes("Anyone can sign in")))));
        observe("usernames", {
          reasonNull: reason === null,
          reasonTextOk,
          effMatches: eff === (reason ? "choose" : plan.usernameRule),
          assigned: name,
          labelsOk: !!RULE_LABEL.github && !!RULE_ABOUT.email && !!RULE_ENDS.github && !!RULE_ENDS.email,
        });
      },
    },
  ],
  model: (plan) => {
    const modeThrows =
      plan.modeKind === "conflictGateSso" ||
      plan.modeKind === "conflictOidc" ||
      plan.modeKind === "badOidcJson" ||
      plan.modeKind === "badOidcLabel41" ||
      plan.modeKind === "badOidcEmptyLabel";
    const expectedMode = modeThrows
      ? null
      : plan.modeKind === "oauthPlain"
        ? { mode: "oauth", at: null, access: false, providers: ["github", "google"] }
        : plan.modeKind === "oauthWithOidc" || plan.modeKind === "oauthWithOidcMax40"
          ? { mode: "oauth", at: null, access: false, providers: ["github", "google", "oidc"] }
          : plan.modeKind === "gateFront"
            ? { mode: "gate", at: "front", access: false, providers: ["sso"] }
            : plan.modeKind === "gateSsoAccess"
              ? { mode: "gate", at: "inside", access: true, providers: ["sso"] }
              : { mode: "gate", at: "inside", access: false, providers: ["sso"] };
    const reasonNull =
      plan.usernameRule === "choose" ||
      (plan.usernameRule === "github" && plan.waysKind === "githubOnly") ||
      (plan.usernameRule === "email" &&
        (plan.waysKind === "ssoOnly" ||
          (plan.waysKind === "googleOnly" && plan.rulesKind === "oneWorkspace" && (plan.anyone === "none" || plan.anyone === "public"))));
    let expectedAssigned: string | null = null;
    if (reasonNull && plan.usernameRule === "github") expectedAssigned = "ada-l";
    else if (reasonNull && plan.usernameRule === "email" && plan.verified) {
      if (plan.waysKind === "ssoOnly") expectedAssigned = "ada-l";
      else if (plan.waysKind === "googleOnly" && plan.inGroup && plan.domainMatch) expectedAssigned = "ada-l";
    }
    return { modeThrows, expectedMode, expectedReasonNull: reasonNull, expectedAssigned };
  },
  check: (_plan, trace, expected) => {
    const m = trace.find((o) => o.checkpoint === "mode")?.value as Record<string, any>;
    const u = trace.find((o) => o.checkpoint === "usernames")?.value as Record<string, any>;
    return (
      differs("identity.mode-usernames", "mode.threw", m?.threw, expected.modeThrows) ??
      differs("identity.mode-usernames", "mode.errNonEmpty", m?.errNonEmpty, true) ??
      differs("identity.mode-usernames", "mode.summary", m?.summary, expected.expectedMode) ??
      differs("identity.mode-usernames", "mode.nullAccess", m?.nullAccess, false) ??
      differs("identity.mode-usernames", "usernames.reasonNull", u?.reasonNull, expected.expectedReasonNull) ??
      differs("identity.mode-usernames", "usernames.reasonTextOk", u?.reasonTextOk, true) ??
      differs("identity.mode-usernames", "usernames.effMatches", u?.effMatches, true) ??
      differs("identity.mode-usernames", "usernames.assigned", u?.assigned, expected.expectedAssigned) ??
      differs("identity.mode-usernames", "usernames.labelsOk", u?.labelsOk, true) ??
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
      exchange TEXT, oauth_client_id TEXT
    );
    CREATE UNIQUE INDEX agent_grants_oauth_client ON agent_grants (provider, subject, oauth_client_id) WHERE oauth_client_id IS NOT NULL;
    CREATE TABLE device_codes (
      device_hash TEXT PRIMARY KEY, user_code TEXT NOT NULL UNIQUE, approve_state TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL, challenge TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      code TEXT, expires INTEGER NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE oauth_handoffs (handoff_hash TEXT PRIMARY KEY, outcome TEXT NOT NULL, expires INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE identities (provider TEXT NOT NULL, subject TEXT NOT NULL, login TEXT NOT NULL, last_used INTEGER);
    CREATE TABLE server_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
    recheck: { counts: () => true },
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
            const badScope = await throwsScope(() => grants.check(maker, { scope: "super" as any }, now));
            const pastExp = await throwsScope(() => grants.check(maker, { scope: "documents", expires: now }, now));
            const clamped = await grants.check(maker, { scope: "documents", expires: now + 999 * 86_400_000 }, now);
            const adminRes = plan.isAdmin
              ? (await grants.check(maker, { scope: "admin" }, now)).scope === "admin"
              : await throwsScope(() => grants.check(maker, { scope: "admin" }, now));
            const docRes = plan.docReadable
              ? (await grants.check(maker, { scope: "document", docId: "doc-1" }, now)).docId === "doc-1"
              : await throwsScope(() => grants.check(maker, { scope: "document", docId: "doc-1" }, now));
            const made = await grants.make(maker, "   ", { scope: "documents" });
            const madeNamed = await grants.make(maker, "  My   App  ", { scope: "documents" });
            const madeDoc = plan.docReadable ? await grants.make(maker, "D", { scope: "document", docId: "doc-1" }) : null;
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
            const makeBlocked = await throwsScope(() => grants.make(agentMaker, "x", { scope: "documents" }), NOT_FOR_AGENTS);
            const g = await grants.make(maker, "App", { scope: "documents" });
            const scopeBlocked = await throwsScope(() => grants.setScope(agentMaker, g.id, "documents", now), NOT_FOR_AGENTS);
            observe("ok", makeBlocked && scopeBlocked);
            break;
          }
          case "goodExchangeReplayRevokes": {
            const g = await grants.make(maker, "MCP", { scope: "documents" });
            const ok1 = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 1000);
            const ok1Again = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 1000 + 5 * 60_000);
            const ok1Touch = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 1000 + 5 * 60_000 + 1);
            const wrongSub = await grants.good({ p: "sso", sub: "other", g: g.id, x: "ex1" }, now + 2000);
            const replay = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex2" }, now + 3000);
            const afterRevoke = await grants.good({ p: "sso", sub: "sub-1", g: g.id, x: "ex1" }, now + 4000);
            const logRow = db.query("SELECT via FROM server_config_versions LIMIT 1").get() as { via: string } | null;
            // Verify double-exchange revocation uses the caller's `now`, not wall-clock Date.now() (past-dated expiry).
            const past = 1_000_000;
            const gPast = await grants.make(maker, "Past", { scope: "documents" });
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
            const gDocs = await grants.make(maker, "App1", { scope: "documents" });
            const badScope = await throwsScope(() => grants.setScope(maker, gDocs.id, "document" as any, now));
            const adminAttempt = plan.isAdmin
              ? (await grants.setScope(maker, gDocs.id, "admin", now))?.scope === "admin"
              : await throwsScope(() => grants.setScope(maker, gDocs.id, "admin", now));
            const noop = (await grants.setScope(maker, gDocs.id, plan.isAdmin ? "admin" : "documents", now)) !== null;
            let maxExp = gDocs.expires;
            const docWidenBlocked = plan.docReadable
              ? await throwsScope(async () => {
                  const gDoc = await grants.make(maker, "DocOnly", { scope: "document", docId: "doc-1" });
                  maxExp = Math.max(maxExp, gDoc.expires);
                  await grants.setScope(maker, gDoc.id, "documents", now);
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

const DeviceHandoffSchema = Schema.Struct({
  scenario: Schema.Literals([
    "deviceHappyAndSingleConsume",
    "deviceDeniedAndMissing",
    "deviceExactExpiryCleanup",
    "handoffExactExpiryAndReplay",
    "handoffNewlineAndEmptyGuards",
  ]),
  outcome: Schema.Literals(["approved", "denied"]),
});
type DeviceHandoffPlan = Schema.Schema.Type<typeof DeviceHandoffSchema>;

defineOracle<DeviceHandoffPlan, DeviceHandoffPlan, { ok: true }>({
  id: "identity.device-and-handoff",
  owns: ["server/identity/grants.ts"],
  law: {
    id: "identity.device-handoff",
    statement:
      "RFC 8628 device codes enforce TTL, normalization, idempotent completion, atomic single-delivery poll bound to client_id, and exact-expiry cleanup; OAuth handoffs enforce single-use claiming, exact-expiry consistency (now === expires), newline isolation, and empty-argument rejection.",
    authority: "server/identity/grants.ts (startDevice..claimHandoff), RFC 8628",
  },
  arbitrary: Arbitrary.schema(DeviceHandoffSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 16,
    constructed: [
      con("device-happy", ["deviceHappyAndSingleConsume"], () => ({ scenario: "deviceHappyAndSingleConsume", outcome: "approved" })),
      con("device-denied", ["deviceDeniedAndMissing"], () => ({ scenario: "deviceDeniedAndMissing", outcome: "denied" })),
      con("device-exact-expiry", ["deviceExactExpiryCleanup"], () => ({ scenario: "deviceExactExpiryCleanup", outcome: "approved" })),
      con("handoff-exact-expiry", ["handoffExactExpiryAndReplay"], () => ({ scenario: "handoffExactExpiryAndReplay", outcome: "denied" })),
      con("handoff-newline-empty", ["handoffNewlineAndEmptyGuards"], () => ({
        scenario: "handoffNewlineAndEmptyGuards",
        outcome: "approved",
      })),
    ],
  },
  states: [
    "deviceHappyAndSingleConsume",
    "deviceDeniedAndMissing",
    "deviceExactExpiryCleanup",
    "handoffExactExpiryAndReplay",
    "handoffNewlineAndEmptyGuards",
  ],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.scenario);
        const { db, grants } = makeGrantsEnv({ isAdmin: false, docReadable: false });
        const t0 = BASE_NOW_MS;
        const secret = "test-device-secret";

        switch (plan.scenario) {
          case "deviceHappyAndSingleConsume": {
            const norm = normalizeUserCode("bcdf-ghjk ");
            const fmt = formatUserCode("bcdfghjk");
            const fmtShort = formatUserCode("bcdf");
            const s = await grants.startDevice(secret, "Erga-Bridge", "c".repeat(43), t0);
            const rowsBeforeApprove = (db.query("SELECT COUNT(*) AS n FROM device_codes").get() as { n: number }).n;
            const found = await grants.findDevice(secret, s.verifyCode, t0 + 1000);
            const pend = await grants.pollDevice(secret, s.deviceCode, "Erga-Bridge", t0 + 1000);
            const wrongCid = await grants.pollDevice(secret, s.deviceCode, "Other", t0 + 1000);
            const c1 =
              found?.state === "pending"
                ? await grants.completeDevice(secret, found.approveState, { ok: true, code: "gate-code-1" }, t0 + 2000)
                : null;
            const c2 =
              found?.state === "pending" ? await grants.completeDevice(secret, found.approveState, { ok: false }, t0 + 3000) : null;
            const p1 = await grants.pollDevice(secret, s.deviceCode, "Erga-Bridge", t0 + 4000);
            const p2 = await grants.pollDevice(secret, s.deviceCode, "Erga-Bridge", t0 + 5000);
            const foundAfter = await grants.findDevice(secret, s.verifyCode, t0 + 6000);
            observe(
              "ok",
              norm === "BCDFGHJK" &&
                fmt === "BCDF-GHJK" &&
                fmtShort === "BCDF" &&
                rowsBeforeApprove === 0 &&
                s.expiresIn === DEVICE_TTL_MS / 1000 &&
                s.interval === DEVICE_INTERVAL_S &&
                found?.state === "pending" &&
                pend.status === "pending" &&
                wrongCid.status === "invalid" &&
                c1?.outcome === "approved" &&
                c2?.outcome === "approved" &&
                p1.status === "approved" &&
                p1.code === "gate-code-1" &&
                p2.status === "invalid" &&
                foundAfter?.state === "approved"
            );
            break;
          }
          case "deviceDeniedAndMissing": {
            const s = await grants.startDevice(secret, "Erga-Bridge", "c".repeat(43), t0);
            const found = await grants.findDevice(secret, s.verifyCode, t0 + 1000);
            const comp =
              found?.state === "pending" ? await grants.completeDevice(secret, found.approveState, { ok: false }, t0 + 2000) : null;
            const poll = await grants.pollDevice(secret, s.deviceCode, "Erga-Bridge", t0 + 3000);
            const missFind = await grants.findDevice(secret, "   ", t0);
            const missComp = await grants.completeDevice(secret, "no-such-state", { ok: true, code: "x" }, t0);
            observe("ok", comp?.outcome === "denied" && poll.status === "denied" && missFind === null && missComp.outcome === "missing");
            break;
          }
          case "deviceExactExpiryCleanup": {
            const s = await grants.startDevice(secret, "Erga-Bridge", "c".repeat(43), t0);
            const tExp = t0 + DEVICE_TTL_MS;
            const fExp = await grants.findDevice(secret, s.verifyCode, tExp);
            const pExp = await grants.pollDevice(secret, s.deviceCode, "Erga-Bridge", tExp);
            // Starting a new device writes 0 rows; completing an approved one at tExp cleans expired rows (<= not <).
            const s0 = await grants.startDevice(secret, "Erga-Bridge", "a".repeat(43), t0);
            const f0 = await grants.findDevice(secret, s0.verifyCode, t0 + 1000);
            if (f0?.state === "pending") await grants.completeDevice(secret, f0.approveState, { ok: true, code: "old-code" }, t0 + 2000);
            const s2 = await grants.startDevice(secret, "Erga-Bridge", "d".repeat(43), tExp);
            const countAfterStart = (db.query("SELECT COUNT(*) AS n FROM device_codes").get() as { n: number }).n;
            const f2 = await grants.findDevice(secret, s2.verifyCode, tExp);
            if (f2?.state === "pending") await grants.completeDevice(secret, f2.approveState, { ok: true, code: "new-code" }, tExp);
            const countAfterComplete = (db.query("SELECT COUNT(*) AS n FROM device_codes").get() as { n: number }).n;
            observe("ok", fExp?.state === "expired" && pExp.status === "expired" && countAfterStart === 1 && countAfterComplete === 1);
            break;
          }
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
    differs("identity.device-handoff", plan.scenario, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches handoff exact-expiry off-by-one",
      law: "identity.device-handoff",
      history: "handoff-exact-expiry",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});
