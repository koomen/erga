// Erga Security Oracle 4a: Account Resolution, Username Step & Dev Sign-In.
// Owns: server/identity/accounts.ts.
// Survivors: three faults in accounts.ts that change no answer today. Their guards stay: sign-in code keeps a guard that
// only a later mistake elsewhere would need.
// - The join cookie's purpose "join" made "": the purpose only keeps one kind of signed value from being read as
//   another (server/signed.ts), and no other kind has the purpose "".
// - vouchedSignIn, `name &&` before `name == outcome.suggestion` taken out: assigned() gives null or a name that is not
//   empty (usernames.ts), so the comparison alone says the same. The guard is all that keeps makeAccount from an empty
//   name, should assigned() and suggest() both ever give "".
// - refusedPage, `Object.hasOwn(SIGN_IN_PROVIDERS, v.provider) &&` taken out: for a provider's name that is a key of
//   every object ("constructor", "__proto__"), `?.only` is undefined, the answer the guard gives. It stays as the guard
//   against such keys, as devSignIn has it.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { Directory, type Vouched } from "../../../server/directory/index.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { devSignIn, ended, mayJoin, resolve, usernameStep, vouchedSignIn } from "../../../server/identity/accounts.ts";
import { SIGNED_OUT } from "../../../server/identity/caller.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { checkAccountsSecurityBoundaries, runRoute } from "./accounts-checks.ts";
import { type ToyAccountDir, toyResolveAccount, toySafeNext } from "./toy.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const ORIGIN = "https://erga.example.com";
const NOW_T = 1_800_000_000_000;

const AccountPlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "linkedActive",
    "linkedRenamedHandle",
    "linkedRemoved",
    "crossProviderSameName",
    "keepsClaim",
    "keepsAlreadyLinkedProvider",
    "keepsOnlyAdminsNonAdmin",
    "newMayJoin",
    "newRefused",
    "usernameFlowHappy",
    "usernameFlowCsrf",
    "usernameFlowWrongSubject",
    "usernameFlowBadName",
    "usernameFlowMethod405",
    "devSignInValid",
    "devSignInProtoProvider",
    "devSignInProd404",
  ]),
  provider: Schema.Literals(["github", "google", "sso"]),
  nextUrl: Schema.Literals(["/documents", "//evil.example/steal", "/\\evil.example", "/ada/doc?x=1"]),
  onlyAdmins: Schema.Boolean,
});
type AccountPlan = Schema.Schema.Type<typeof AccountPlanSchema>;

interface AccountObs {
  readonly resolveKind: string;
  readonly resolveLogin: string | null;
  readonly resolveClaimed: boolean;
  readonly httpStatus: number | null;
  readonly httpLocation: string | null;
  readonly protoSafe: boolean;
}

function accountVouched(plan: AccountPlan): Vouched {
  if (plan.scenario === "linkedActive")
    return { provider: "github", subject: "100", handle: "ada", name: "Ada", emails: [{ email: "ada@example.com", verified: true }] };
  if (plan.scenario === "linkedRenamedHandle") return { provider: "github", subject: "100", handle: "ada-new", name: "Ada", emails: [] };
  if (plan.scenario === "linkedRemoved") return { provider: "github", subject: "200", handle: "bo", name: "Bo", emails: [] };
  if (plan.scenario === "crossProviderSameName")
    return { provider: "google", subject: "g-1", handle: "ada@example.com", name: "Ada", emails: [] };
  if (plan.scenario === "keepsClaim" || plan.scenario === "keepsOnlyAdminsNonAdmin")
    return {
      provider: "sso",
      subject: "sso-ada",
      handle: "ada@example.com",
      name: "Ada",
      emails: [{ email: "ada@example.com", verified: true }],
    };
  if (plan.scenario === "keepsAlreadyLinkedProvider")
    return { provider: "github", subject: "999", handle: "stranger", name: "S", emails: [{ email: "ada@example.com", verified: true }] };
  return {
    provider: plan.provider,
    subject: "new-sub-1",
    handle: "erin@example.com",
    name: "Erin",
    emails: [{ email: "erin@example.com", verified: true }],
  };
}

function evalToyAccount(plan: AccountPlan): AccountObs {
  const dir: ToyAccountDir = {
    users: new Map([
      ["koomen", { login: "koomen", allowed: true, admin: true }],
      ["ada", { login: "ada", allowed: true, admin: false }],
      ["bo", { login: "bo", allowed: false, admin: false }],
    ]),
    identities: new Map([
      ["github:100", "ada"],
      ["github:200", "bo"],
    ]),
    keeps: new Map([["ada@example.com", "ada"]]),
    takenNames: new Set(["koomen", "ada", "bo", "admin"]),
  };
  const baseV = accountVouched(plan);
  const joinAllowed = plan.scenario === "newMayJoin" || plan.scenario.startsWith("usernameFlow");
  const onlyAdmins = plan.scenario === "keepsOnlyAdminsNonAdmin" ? true : plan.onlyAdmins;
  const r = toyResolveAccount(dir, baseV, { join: joinAllowed, onlyAdmins });
  const safe = toySafeNext(plan.nextUrl);
  const checkHttp = plan.scenario.startsWith("usernameFlow") || plan.scenario.startsWith("devSignIn");

  let httpStatus: number | null = null;
  let httpLocation: string | null = null;
  if (checkHttp) {
    if (plan.scenario === "devSignInProtoProvider") httpStatus = 400;
    else if (plan.scenario === "devSignInProd404") httpStatus = 404;
    else if (plan.scenario === "devSignInValid" || plan.scenario === "usernameFlowHappy") {
      httpStatus = 302;
      httpLocation = safe;
    } else if (plan.scenario === "usernameFlowCsrf") httpStatus = 403;
    else if (plan.scenario === "usernameFlowWrongSubject") httpStatus = 400;
    else if (plan.scenario === "usernameFlowBadName") {
      httpStatus = 303;
      httpLocation = "/auth/username";
    } else if (plan.scenario === "usernameFlowMethod405") httpStatus = 405;
  }

  return {
    resolveKind: r.kind,
    resolveLogin: r.kind === "in" ? r.login : r.kind === "refused" ? (r.login ?? null) : null,
    resolveClaimed: r.kind === "in" ? Boolean(r.claimed) : false,
    httpStatus,
    httpLocation,
    protoSafe: true,
  };
}

defineOracle<AccountPlan, AccountPlan, AccountObs>({
  id: "security.accounts-lifecycle",
  owns: ["server/identity/accounts.ts"],
  law: {
    id: "accounts-lifecycle",
    statement:
      "resolve binds accounts strictly by (provider, subject), never links across providers by email/login, enforces one-time keeps claim and onlyAdmins guard; usernameStep binds signed join cookie to caller subject + Origin CSRF and never completes login after a failed write; devSignIn rejects non-dev hosts and Object.prototype provider names. Only the one rule that is set lets a person in, at a first sign-in and at each later one: under 'group' an invite makes no account outside the group (an admin's does) and with no group only admins sign in; under 'people' the group's member makes none; and another group, another rule, or a place on the list taken away refuses an account's next sign-in.",
    authority: "server/identity/accounts.ts",
  },
  arbitrary: Arbitrary.schema(AccountPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("dev-sign-in-rejects-prototype-provider", [], () => ({
        scenario: "devSignInProtoProvider",
        provider: "github",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("keeps-claim-succeeds-once", [], () => ({
        scenario: "keepsClaim",
        provider: "sso",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("keeps-claim-and-only-admins-guard", [], () => ({
        scenario: "keepsOnlyAdminsNonAdmin",
        provider: "sso",
        nextUrl: "//evil.example/steal",
        onlyAdmins: true,
      })),
      con("keeps-already-linked-provider-refused", [], () => ({
        scenario: "keepsAlreadyLinkedProvider",
        provider: "github",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("username-step-happy-path-and-safe-next", [], () => ({
        scenario: "usernameFlowHappy",
        provider: "google",
        nextUrl: "//evil.example/steal",
        onlyAdmins: false,
      })),
      con("username-step-csrf", [], () => ({
        scenario: "usernameFlowCsrf",
        provider: "google",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("username-step-wrong-subject-rejected", [], () => ({
        scenario: "usernameFlowWrongSubject",
        provider: "google",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("username-step-bad-name-flash-303", [], () => ({
        scenario: "usernameFlowBadName",
        provider: "google",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("dev-sign-in-prod-404", [], () => ({
        scenario: "devSignInProd404",
        provider: "github",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("linked-removed-user-refused", [], () => ({
        scenario: "linkedRemoved",
        provider: "github",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
      con("new-refused-and-auto-username", [], () => ({
        scenario: "newRefused",
        provider: "github",
        nextUrl: "/documents",
        onlyAdmins: false,
      })),
    ],
  },
  model: (plan) => evalToyAccount(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["koomen"], providers: ["github", "google"] });
        const ADMIN = { login: "koomen", admin: true };
        await Effect.runPromise(
          dir.identities.createAccount(
            "ada",
            { provider: "github", subject: "100", handle: "ada", name: "Ada", emails: [{ email: "ada@example.com", verified: true }] },
            { role: "user" }
          )
        );
        await Effect.runPromise(
          dir.identities.createAccount(
            "bo",
            { provider: "github", subject: "200", handle: "bo", name: "Bo", emails: [{ email: "bo@example.com", verified: true }] },
            { role: "user" }
          )
        );
        // Bo taken off the list, while only the listed people sign in: his linked identity signs in to nothing.
        await Effect.runPromise(dir.users.unlist(ADMIN, "bo"));
        sql.db.exec(
          "INSERT INTO people (provider, handle, subject, role, created, added_by, added_via, login) VALUES ('sso', 'ada@example.com', NULL, 'user', 1, 'koomen', NULL, 'ada')"
        );

        const platform = {
          secret: "acc-secret",
          dev: (u: URL) => u.hostname === "localhost",
          directory: dir,
          own: { get: async () => undefined, put: async () => {}, delete: async () => {} },
          signIn: { mode: "oauth", devLogin: "dev", apps: {}, origins: {}, issuer: null },
          deploy: { app: null, domains: [], version: null },
          pagesDomain: () => "localhost",
        } as unknown as Platform;

        const baseV = accountVouched(plan);
        const joinAllowed = plan.scenario === "newMayJoin" || plan.scenario.startsWith("usernameFlow");
        const onlyAdmins = plan.scenario === "keepsOnlyAdminsNonAdmin" ? true : plan.onlyAdmins;
        const r = await resolve(dir, baseV, { join: joinAllowed, onlyAdmins });

        let httpStatus: number | null = null;
        let httpLocation: string | null = null;
        let protoSafe = true;

        if (plan.scenario === "devSignInProtoProvider") {
          for (const bad of ["toString", "constructor", "__proto__", "valueOf"]) {
            const resp = await runRoute(
              devSignIn,
              new Request(`http://localhost:4712/auth/dev?provider=${bad}&subject=1&handle=x`),
              platform
            );
            if (resp.status !== 400) protoSafe = false;
            httpStatus = resp.status;
          }
        } else if (plan.scenario === "devSignInProd404") {
          const resp = await runRoute(devSignIn, new Request(`${ORIGIN}/auth/dev?provider=github&subject=1&handle=ada`), platform);
          httpStatus = resp.status;
          if (plan.provider === "github" && plan.nextUrl === "/documents" && !plan.onlyAdmins) {
            await checkAccountsSecurityBoundaries();
          }
        } else if (plan.scenario === "devSignInValid") {
          const resp = await runRoute(
            devSignIn,
            new Request(`http://localhost:4712/auth/dev?provider=github&subject=100&handle=ada&next=${encodeURIComponent(plan.nextUrl)}`),
            platform
          );
          httpStatus = resp.status;
          httpLocation = resp.headers.get("location");
        } else if (plan.scenario.startsWith("usernameFlow")) {
          await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
          const reqStart = new Request(`${ORIGIN}/auth/callback`, { headers: { cookie: `${SIGNED_OUT}=1` } });
          const end = await runOn(vouchedSignIn(platform, reqStart, baseV, plan.nextUrl, {}), reqStart, platform);
          const endWeb = toWeb(ended(end, reqStart, plan.nextUrl));
          const joinCookie =
            endWeb.headers
              .getSetCookie()
              .map((c) => c.split(";")[0])
              .find((c) => c.startsWith("erga_join=")) ?? "";
          const callerSub = plan.scenario === "usernameFlowWrongSubject" ? "other-sub" : baseV.subject;
          const caller: Proven = {
            kind: "person",
            p: baseV.provider,
            sub: callerSub,
            email: "erin@example.com",
            name: "Erin",
            i: NOW_T,
            e: NOW_T / 1000 + 3600,
          };
          await runRoute(
            usernameStep,
            withCaller(new Request(`${ORIGIN}/auth/username?check=erin`, { headers: { cookie: joinCookie } }), caller),
            platform
          );
          await runRoute(
            usernameStep,
            withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: joinCookie } }), caller),
            platform
          );
          if (plan.scenario === "usernameFlowMethod405") {
            const resp = await runRoute(
              usernameStep,
              withCaller(new Request(`${ORIGIN}/auth/username`, { method: "DELETE", headers: { cookie: joinCookie } }), caller),
              platform
            );
            httpStatus = resp.status;
          } else {
            const postHeaders = new Headers({
              cookie: joinCookie,
              "content-type": "application/x-www-form-urlencoded",
              origin: plan.scenario === "usernameFlowCsrf" ? "https://evil.example.com" : ORIGIN,
            });
            const wanted = plan.scenario === "usernameFlowBadName" ? "admin" : "erin";
            const resp = await runRoute(
              usernameStep,
              withCaller(
                new Request(`${ORIGIN}/auth/username`, { method: "POST", headers: postHeaders, body: `username=${wanted}` }),
                caller
              ),
              platform
            );
            httpStatus = resp.status;
            httpLocation = resp.headers.get("location");
          }
        } else {
          const mjProd = await mayJoin(platform, new URL(`${ORIGIN}/`), baseV);
          const mjDev = await mayJoin(platform, new URL("http://localhost:4712/"), baseV);
          if (mjProd !== false || mjDev !== true) throw new Error(`mayJoin mismatch: prod=${mjProd} dev=${mjDev}`);
          const seenTest: unknown[] = [];
          const req = new Request(`${ORIGIN}/auth/callback`);
          const end = await runOn(
            vouchedSignIn(platform, req, baseV, plan.nextUrl, {
              onlyAdmins,
              tested: async (e) => {
                seenTest.push(e);
              },
            }),
            req,
            platform
          );
          if (seenTest.length !== 1) throw new Error("vouchedSignIn did not invoke tested callback");
          const endWeb = toWeb(ended(end, req, plan.nextUrl));
          if (plan.scenario === "linkedActive" && onlyAdmins && endWeb.status !== 403) {
            throw new Error("onlyAdmins must return 403 for non-admin linked user");
          }
          if (plan.scenario === "newRefused") {
            if (endWeb.status !== 403) throw new Error("refused user must get 403");
            await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
            await Effect.runPromise(dir.config.set(ADMIN, "usernames", "github"));
            const autoV: Vouched = { provider: "github", subject: "auto-1", handle: "zoe", name: "Zoe", emails: [] };
            const autoEnd = await runOn(vouchedSignIn(platform, req, autoV, "/docs", {}), req, platform);
            const zoeUser = await dir.users.get("zoe");
            if (
              !("identity" in autoEnd) ||
              autoEnd.next !== undefined ||
              !(await dir.identities.find("github", "auto-1")) ||
              !zoeUser ||
              zoeUser.access !== false
            ) {
              throw new Error("auto-assigned username failed or gave explicit access to open-sign-in user");
            }
            await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
            // Waiting invited person gets their invited role and their waiting row is removed
            const waitPerson = await Effect.runPromise(
              dir.people.add(ADMIN, { provider: "github", handle: "waiter", subject: "wait-1" }, "admin")
            );
            const waitV: Vouched = { provider: "github", subject: "wait-1", handle: "waiter", name: "Waiter", emails: [] };
            const waitEnd = await runOn(vouchedSignIn(platform, req, waitV, "/docs", {}), req, platform);
            const waiterUser = await dir.users.get("waiter");
            if (!("identity" in waitEnd) || waiterUser?.role !== "admin" || (await dir.people.get(waitPerson.id)) !== null) {
              throw new Error("waiting person invite did not grant invited role or clear waiting row");
            }
            // Local dev open join (may == false, no person): gets explicit user access
            const localReq = new Request("http://localhost:4712/auth/callback");
            const localV: Vouched = { provider: "github", subject: "local-1", handle: "localdev", name: "Local Dev", emails: [] };
            const localEnd = await runOn(vouchedSignIn(platform, localReq, localV, "/docs", {}), localReq, platform);
            const localUser = await dir.users.get("localdev");
            if (!("identity" in localEnd) || localUser?.role !== "user" || localUser?.access !== true) {
              throw new Error("local dev join did not grant explicit user access");
            }
            const noHandleEnd = await runOn(
              vouchedSignIn(platform, req, { provider: "sso", subject: "sub-x", handle: "", name: null, emails: [] }, "/", {}),
              req,
              platform
            );
            const nhText = await toWeb(ended(noHandleEnd, req, "/")).text();
            if (!nhText.includes("sub-x")) throw new Error("refusedPage with empty handle must show subject ID");
          }
        }

        observe("account", {
          resolveKind: r.kind,
          resolveLogin: r.kind === "in" ? r.login : r.kind === "refused" ? (r.login ?? null) : null,
          resolveClaimed: r.kind === "in" ? Boolean(r.claimed) : false,
          httpStatus,
          httpLocation,
          protoSafe,
        } satisfies AccountObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("account", evalToyAccount(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "account")?.value as AccountObs | undefined;
    if (!obs) return violation("driver-crashed", "account", "accounts driver threw");
    if (!obs.protoSafe) return violation("proto-provider", "protoSafe", "devSignIn accepted Object.prototype provider key");
    if (obs.httpLocation && (obs.httpLocation.startsWith("//") || obs.httpLocation.includes("\\"))) {
      return violation("open-redirect", "httpLocation", "accounts emitted unsafe redirect Location", {
        actual: obs.httpLocation,
        expected: "/",
      });
    }
    return differs("accounts-lifecycle", "account", obs, expected) ?? pass;
  },
});
