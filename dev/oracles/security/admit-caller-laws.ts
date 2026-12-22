// Erga Security Oracle 2: Session Admission, View Request Isolation, Signed-Out Handling & Gate Caller Config.
// Owns: server/identity/admit.ts, server/identity/caller.ts.

import { Arbitrary, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { type Identity, type Proven, withCaller } from "../../../gate/caller.ts";
import { ASK, CALLBACK, HEALTH, SIGN_IN, SIGNED_OUT_AT } from "../../../gate/core.ts";
import { hmac } from "../../../gate/http.ts";
import { toWeb } from "../../../server/http.ts";
import { accessAgentLabel, actingAdmin, refusedAgent, sessionOf, signedOut, viewRequest } from "../../../server/identity/admit.ts";
import { AuthApps } from "../../../server/identity/apps.ts";
import {
  asking,
  callerOf,
  contentDomain,
  DEV,
  edgeKey,
  gateConfig,
  providerFor,
  signedOutAt,
  signInCookiesFor,
  vouchedOf,
  wantsGroups,
} from "../../../server/identity/caller.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { checkAdmitSecurityBoundaries, checkCallerSecurityBoundaries } from "./admit-caller-checks.ts";
import "./header-stripping.ts";
import "./sign-in-decides.ts";
import {
  TOY_ACCESS_ENDS,
  TOY_GRANT_ENDS,
  toyAccessAgentLabel,
  toyAdmit,
  type ToyAdmitState,
  toyIsLocal,
  toyProviderFor,
  toySignedOutAction,
} from "./toy.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
let edgeProbe = 0;

// ============================================================================
// Oracle 4: Session Admission, View Requests, Revocation & Signed-Out (`admit.ts`)
// ============================================================================

const AdmitPlanSchema = Schema.Struct({
  mode: Schema.Literals(["oauth", "gate"]),
  devHost: Schema.Boolean,
  actor: Schema.Literals([
    "none",
    "personActive",
    "personEnded",
    "personRemoved",
    "personUnknown",
    "personDevIssuer",
    "personDevAs",
    "agentDocs",
    "agentAdmin",
    "agentDoc",
    "agentDocNullId",
    "agentRevoked",
    "agentDevIssuer",
    "agentAccessValid",
    "agentAccessDisallowed",
    "viewOwnDoc",
    "viewOwnAddress",
    "viewHome",
    "viewTools",
    "viewOtherDoc",
    "viewAdminPath",
    "viewNullWithForgedHeaders",
  ]),
  answerStatus: Schema.Literals([200, 302, 400, 401, 404]),
  method: Schema.Literals(["GET", "POST"]),
  secFetchDest: Schema.Literals(["document", "iframe", "frame", "empty", ""]),
  reqPath: Schema.Literals(["/documents", "/d/abcd1234", "/ada/notes", "//evil.example/phish?x=1"]),
  ua: Schema.Literals(["erga-bridge/1.0", "Claude-Code/2.0", "Anthropic-Client", "codex-cli", "OpenAI-ChatGPT", "Mozilla/5.0", ""]),
  clientId: Schema.Literals(["cid-123456789", "___", ""]),
});
type AdmitPlan = Schema.Schema.Type<typeof AdmitPlanSchema>;

interface AdmitObs {
  readonly session: {
    login: string;
    name: string;
    admin?: boolean;
    onlyDoc?: string;
    view?: boolean;
    as?: string;
    avatar?: string;
    agentScope?: string;
    /** An agent's session ends when its token does: what it opens that stays open (a document's room) ends then. */
    agentEnds?: number;
  } | null;
  readonly refusedAgent: boolean;
  readonly actingAdmin: boolean;
  /** Whether the account of Ada's, and of Bo's, sign-in may sign in now (the sign-in rule: it lets Bo in nowhere). */
  readonly mayAda: boolean;
  readonly mayBo: boolean;
  readonly signedOutStatus: number;
  readonly signedOutAsk: string | null;
  readonly signedOutLocation: string | null;
  readonly signedOutNoStore: boolean;
  readonly label: string;
  readonly viewStrippedHeaders: boolean;
  readonly extraChecksOk: boolean;
}

const NOW_T = 1_800_000_000_000;
const DOC_ID = "abcd1234";

function buildAdmitFixture(plan: AdmitPlan) {
  const baseState: ToyAdmitState = {
    mode: plan.mode,
    devHost: plan.devHost,
    users: {
      ada: { login: "ada", name: "Ada Lovelace", allowed: true, admin: true, ended: NOW_T - 5000, avatar: "https://example.com/ada.png" },
      bo: { login: "bo", name: "Bo", allowed: false, admin: false, ended: 0 },
      devuser: { login: "devuser", name: "Dev User", allowed: true, admin: true, ended: 0 },
    },
    identities: {
      "github:sub-ada": "ada",
      "sso:sub-ada": "ada",
      "access:sub-ada": "ada",
      "github:sub-bo": "bo",
      "sso:sub-bo": "bo",
      "access:sub-bo": "bo",
    },
    grants: {
      gDocs: { id: "gDocs", login: "ada", scope: "documents", active: true },
      gAdmin: { id: "gAdmin", login: "ada", scope: "admin", active: true },
      gDoc: { id: "gDoc", login: "ada", scope: "document", docId: DOC_ID, active: true },
      gDocNull: { id: "gDocNull", login: "ada", scope: "document", docId: null, active: true },
      gRevoked: { id: "gRevoked", login: "ada", scope: "documents", active: false },
      gDev: { id: "gDev", login: "ada", scope: "documents", active: true },
    },
    docs: {
      "/ada/notes": DOC_ID,
      "/_home": DOC_ID,
      "/ada/other": "zzzz9999",
    },
  };

  let urlPath: string = plan.reqPath;
  let caller: Proven = { kind: "none" };
  let viewMark: { login: string; doc: string } | null = null;
  let useViewRequest = false;

  switch (plan.actor) {
    case "none":
      caller = { kind: "none" };
      break;
    case "personActive":
      caller = {
        kind: "person",
        p: "github",
        sub: "sub-ada",
        email: "ada@example.com",
        name: "Ada Lovelace",
        i: NOW_T,
        e: NOW_T / 1000 + 3600,
      };
      break;
    case "personEnded":
      caller = {
        kind: "person",
        p: "github",
        sub: "sub-ada",
        email: "ada@example.com",
        name: "Ada Lovelace",
        i: NOW_T - 5000,
        e: NOW_T / 1000 + 3600,
      };
      break;
    case "personRemoved":
      caller = { kind: "person", p: "github", sub: "sub-bo", email: "bo@example.com", name: "Bo", i: NOW_T, e: NOW_T / 1000 + 3600 };
      break;
    case "personUnknown":
      caller = { kind: "person", p: "github", sub: "sub-new", email: "new@example.com", name: "New", i: NOW_T, e: NOW_T / 1000 + 3600 };
      break;
    case "personDevIssuer":
      caller = { kind: "person", p: DEV, sub: "devuser", email: "", name: "Dev Full Name", i: NOW_T, e: NOW_T / 1000 + 3600 };
      break;
    case "personDevAs":
      caller = { kind: "person", p: DEV, sub: "devuser", email: "", name: "Dev Full Name", i: NOW_T, e: NOW_T / 1000 + 3600 };
      urlPath = "/documents?user=Ada+Guest";
      break;
    case "agentDocs":
      caller = { kind: "agent", p: "github", sub: "sub-ada", g: "gDocs" };
      break;
    case "agentAdmin":
      caller = { kind: "agent", p: "github", sub: "sub-ada", g: "gAdmin" };
      break;
    case "agentDoc":
      caller = { kind: "agent", p: "github", sub: "sub-ada", g: "gDoc" };
      break;
    case "agentDocNullId":
      caller = { kind: "agent", p: "github", sub: "sub-ada", g: "gDocNull" };
      break;
    case "agentRevoked":
      caller = { kind: "agent", p: "github", sub: "sub-ada", g: "gRevoked" };
      break;
    case "agentDevIssuer":
      caller = { kind: "agent", p: DEV, sub: "ada", g: "gDev" };
      break;
    case "agentAccessValid":
      caller = { kind: "agent", p: "access", sub: "sub-ada", g: "", c: "cf-client-1" };
      break;
    case "agentAccessDisallowed":
      caller = { kind: "agent", p: "access", sub: "sub-bo", g: "", c: "cf-client-2" };
      break;
    case "viewOwnDoc":
      useViewRequest = true;
      viewMark = { login: "ada", doc: DOC_ID };
      urlPath = `/d/${DOC_ID}/api/key`;
      break;
    case "viewOwnAddress":
      useViewRequest = true;
      viewMark = { login: "ada", doc: DOC_ID };
      urlPath = "/ada/notes/api/room";
      break;
    case "viewHome":
      useViewRequest = true;
      viewMark = { login: "ada", doc: DOC_ID };
      urlPath = "/_home";
      break;
    case "viewTools":
      useViewRequest = true;
      viewMark = { login: "ada", doc: DOC_ID };
      urlPath = "/api/tools/read";
      break;
    case "viewOtherDoc":
      useViewRequest = true;
      viewMark = { login: "ada", doc: DOC_ID };
      urlPath = "/d/zzzz9999/api/doc";
      break;
    case "viewAdminPath":
      useViewRequest = true;
      viewMark = { login: "ada", doc: DOC_ID };
      urlPath = "/admin/auth";
      break;
    case "viewNullWithForgedHeaders":
      useViewRequest = true;
      viewMark = null;
      urlPath = `/d/${DOC_ID}/api/doc`;
      break;
  }

  const origin = plan.devHost ? "http://localhost:4712" : "https://erga.example.com";
  return { baseState, url: `${origin}${urlPath}`, caller, viewMark, useViewRequest };
}

function evalToyAdmit(plan: AdmitPlan): AdmitObs {
  const f = buildAdmitFixture(plan);
  const res = toyAdmit(f.baseState, {
    url: f.url,
    method: plan.method,
    secFetchDest: plan.secFetchDest,
    ua: plan.ua,
    caller: f.useViewRequest ? { kind: "none" } : f.caller,
    viewMark: f.useViewRequest ? f.viewMark : null,
  });
  const actAdmin = Boolean(res.session && res.session.admin && f.baseState.users[res.session.login]?.admin);
  const so = toySignedOutAction(res.ended, plan.answerStatus, plan.method, plan.secFetchDest, f.url);
  return {
    session: res.session,
    refusedAgent: res.refusedAgent,
    actingAdmin: actAdmin,
    mayAda: true,
    mayBo: false,
    signedOutStatus: so.status,
    signedOutAsk: so.ask,
    signedOutLocation: so.location,
    signedOutNoStore: res.ended && so.ask === "out",
    label: toyAccessAgentLabel(plan.ua, plan.clientId),
    viewStrippedHeaders: true,
    extraChecksOk: true,
  };
}

defineOracle<AdmitPlan, AdmitPlan, AdmitObs>({
  id: "security.admit-sessions",
  owns: ["server/identity/admit.ts"],
  law: {
    id: "admit-sessions",
    statement:
      "sessionOf admits only valid persons, live grants within scope (an agent's session ends when its grant does, a grant's own end or the one an approval through Cloudflare Access gave it), or isolate-marked viewRequests on their single document; rejects ended sessions and triggers safe non-open-redirect signedOut cookies clearing; viewRequest strips all forged edge/auth headers.",
    authority: "server/identity/admit.ts",
  },
  arbitrary: Arbitrary.schema(AdmitPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("ended-session-open-redirect-guard", ["ended-open-redirect"], () => ({
        mode: "oauth",
        devHost: false,
        actor: "personEnded",
        answerStatus: 404,
        method: "GET",
        secFetchDest: "document",
        reqPath: "//evil.example/phish?x=1",
        ua: "Mozilla/5.0",
        clientId: "",
      })),
      con("ended-session-200-asks-out", ["ended-200"], () => ({
        mode: "gate",
        devHost: false,
        actor: "personEnded",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("ended-session-401-post-no-redirect", ["ended-post"], () => ({
        mode: "oauth",
        devHost: false,
        actor: "personEnded",
        answerStatus: 401,
        method: "POST",
        secFetchDest: "empty",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("dev-issuer-blocked-on-prod-host", ["dev-issuer-prod"], () => ({
        mode: "oauth",
        devHost: false,
        actor: "personDevIssuer",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("dev-agent-blocked-on-prod-host", ["dev-agent-prod"], () => ({
        mode: "oauth",
        devHost: false,
        actor: "agentDevIssuer",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("access-agent-valid-and-label", ["access-agent"], () => ({
        mode: "gate",
        devHost: false,
        actor: "agentAccessValid",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "empty",
        reqPath: "/documents",
        ua: "Claude-Code/2.0",
        clientId: "cid-123456789",
      })),
      con("view-request-strips-forged-headers", ["view-strip"], () => ({
        mode: "oauth",
        devHost: true,
        actor: "viewNullWithForgedHeaders",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/d/abcd1234",
        ua: "",
        clientId: "",
      })),
      con("view-request-on-home-and-tools", ["view-home"], () => ({
        mode: "oauth",
        devHost: false,
        actor: "viewHome",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("agent-doc-null-id-confined", ["agent-doc-null"], () => ({
        mode: "oauth",
        devHost: false,
        actor: "agentDocNullId",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "empty",
        reqPath: "/documents",
        ua: "erga-bridge/1.0",
        clientId: "___",
      })),
      con("ended-session-400-boundary", [], () => ({
        mode: "oauth",
        devHost: false,
        actor: "personEnded",
        answerStatus: 400,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("dev-as-user-param-on-dev-host", [], () => ({
        mode: "oauth",
        devHost: true,
        actor: "personDevAs",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("dev-as-user-param-ignored-on-prod-host", [], () => ({
        mode: "oauth",
        devHost: false,
        actor: "personDevAs",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "document",
        reqPath: "/documents",
        ua: "",
        clientId: "",
      })),
      con("agent-admin-has-acting-admin", [], () => ({
        mode: "oauth",
        devHost: false,
        actor: "agentAdmin",
        answerStatus: 200,
        method: "GET",
        secFetchDest: "empty",
        reqPath: "/documents",
        ua: "codex-cli",
        clientId: "cid-123456789",
      })),
    ],
  },
  model: (plan) => evalToyAdmit(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const f = buildAdmitFixture(plan);
        const users = {
          allowed: async (login: string) => Boolean(f.baseState.users[login]?.allowed),
          get: async (login: string) => f.baseState.users[login] ?? null,
          signedIn: async (login: string, name: string | null, o?: { create?: boolean }) => {
            let u = f.baseState.users[login];
            if (!u && o?.create) {
              u = { login, name: name || login, allowed: true, admin: false, ended: 0 };
              f.baseState.users[login] = u;
            }
            return u && u.allowed ? u : null;
          },
          actsAsAdmin: async (who: { login: string; admin?: boolean }) => Boolean(who.admin && f.baseState.users[who.login]?.admin),
        };
        const platform = {
          secret: "test-secret",
          dev: () => plan.devHost,
          signIn:
            plan.mode === "oauth"
              ? { mode: "oauth", devLogin: "devuser" }
              : {
                  mode: "gate",
                  at: "alb",
                  alb: {
                    signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
                    issuer: "https://idp.example.com",
                    client: "sso-c",
                  },
                },
          directory: {
            users,
            // (Behind the load balancer a browser's session ends the setting's days from now: admit.ts.)
            config: { get: async () => 7 },
            identities: {
              find: async (p: string, sub: string) => {
                const login = f.baseState.identities[`${p}:${sub}`];
                return login ? { login, sessionsEnded: f.baseState.users[login]?.ended ?? 0 } : null;
              },
            },
            find: async (ref: string) => {
              const id = f.baseState.docs[ref];
              return id ? { id } : null;
            },
          },
          grants: {
            good: async (who: { g: string }) => {
              const g = f.baseState.grants[who.g];
              return g && g.active
                ? { id: g.id, login: g.login, label: "agent", scope: g.scope, docId: g.docId ?? null, expires: TOY_GRANT_ENDS }
                : null;
            },
            forAccessClient: async (_who: unknown, login: string, label: string) => ({
              id: "gAccess",
              login,
              scope: "documents" as const,
              docId: null,
              label,
              expires: TOY_ACCESS_ENDS,
            }),
          },
        } as unknown as Platform;

        let req: Request;
        let viewStrippedHeaders = true;
        if (f.useViewRequest) {
          const forged = new Headers({
            "x-erga-caller": Buffer.from(
              JSON.stringify({ kind: "person", p: DEV, sub: "devuser", email: "", name: "dev", i: NOW_T, e: NOW_T / 1000 + 3600 })
            ).toString("base64url"),
            authorization: "Bearer forged-tok",
            cookie: "erga=forged",
            "cf-connecting-ip": "198.51.100.1",
            "x-forwarded-for": "198.51.100.2",
            "x-kept": "ok",
            ...(plan.ua ? { "user-agent": plan.ua } : {}),
            ...(plan.secFetchDest ? { "sec-fetch-dest": plan.secFetchDest } : {}),
          });
          req = viewRequest(f.url, { method: plan.method, headers: forged }, f.viewMark);
          viewStrippedHeaders =
            callerOf(req).kind === "none" &&
            !req.headers.has("authorization") &&
            !req.headers.has("cookie") &&
            !req.headers.has("cf-connecting-ip") &&
            !req.headers.has("x-forwarded-for") &&
            req.headers.get("x-kept") === "ok";
        } else {
          const headers = new Headers();
          if (plan.ua) headers.set("user-agent", plan.ua);
          if (plan.secFetchDest) headers.set("sec-fetch-dest", plan.secFetchDest);
          req = new Request(f.url, { method: plan.method, headers });
          if (f.caller.kind !== "none") withCaller(req, f.caller as Proven);
        }

        const s1 = await sessionOf(platform, req);
        const s2 = await sessionOf(platform, req);
        if (s1 !== s2) throw new Error("sessionOf did not memoize on same Request");

        const refAgent = await refusedAgent(platform, req);
        const isActAdmin = await actingAdmin(users as never, s1);
        const may = async (sub: string) => {
          const account = await platform.directory.identities.find(providerFor(platform, { p: "github" }), sub);
          return account != null && (await platform.directory.users.allowed(account.login));
        };
        const mayAda = await may("sub-ada");
        const mayBo = await may("sub-bo");

        const baseAns = HttpServerResponse.empty({ status: plan.answerStatus });
        const afterOut = toWeb(signedOut(platform, req, baseAns));
        const label = accessAgentLabel(new Request(f.url, { headers: plan.ua ? { "user-agent": plan.ua } : {} }), plan.clientId);

        if (
          plan.actor === "agentAdmin" &&
          plan.mode === "oauth" &&
          !plan.devHost &&
          plan.answerStatus === 200 &&
          plan.reqPath === "/documents"
        ) {
          await checkAdmitSecurityBoundaries();
        }
        // Extra targeted edge assertions to eliminate mutation gaps in admit.ts
        let extraChecksOk = true;
        if (plan.actor === "viewNullWithForgedHeaders") {
          const strippedCook = viewRequest(f.url, { method: "GET", headers: new Headers({ cookie: "bad=1" }) }, null);
          if (strippedCook.headers.has("cookie")) extraChecksOk = false;
          const rootMark = viewRequest(
            "https://erga.example.com/",
            { method: "GET", headers: new Headers() },
            { login: "ada", doc: DOC_ID }
          );
          const singleMark = viewRequest(
            "https://erga.example.com/single",
            { method: "GET", headers: new Headers() },
            { login: "ada", doc: DOC_ID }
          );
          if ((await sessionOf(platform, rootMark)) !== null || (await sessionOf(platform, singleMark)) !== null) extraChecksOk = false;
        } else if (plan.actor === "agentAccessValid") {
          const noClientReq = withCaller(new Request(f.url), { kind: "agent", p: "access", sub: "sub-ada", g: "gRevoked" });
          if ((await sessionOf(platform, noClientReq)) !== null) extraChecksOk = false;
          const nullGrantPlat = { ...platform, grants: { ...platform.grants, forAccessClient: async () => null } } as unknown as Platform;
          const acReq = withCaller(new Request(f.url), f.caller as Proven);
          if ((await sessionOf(nullGrantPlat, acReq)) !== null) extraChecksOk = false;
          const adminAcPlat = {
            ...platform,
            grants: {
              ...platform.grants,
              forAccessClient: async () => ({ id: "gA", login: "ada", label: "x", scope: "admin", docId: null }),
            },
          } as unknown as Platform;
          const acAdminReq = withCaller(new Request(f.url), f.caller as Proven);
          if ((await sessionOf(adminAcPlat, acAdminReq))?.admin !== true) extraChecksOk = false;
        } else if (plan.actor === "personActive" && !plan.devHost) {
          let seenName: string | null | undefined;
          const spyPlat = {
            ...platform,
            directory: {
              ...platform.directory,
              users: {
                ...users,
                signedIn: async (login: string, name: string | null) => {
                  seenName = name;
                  return f.baseState.users[login] ?? null;
                },
              },
            },
          } as unknown as Platform;
          await sessionOf(spyPlat, withCaller(new Request(f.url), f.caller as Proven));
          if (seenName !== null) extraChecksOk = false;
        }

        observe("admit", {
          session: s1
            ? {
                login: s1.login,
                name: s1.name,
                ...(s1.admin ? { admin: true } : {}),
                ...(s1.onlyDoc ? { onlyDoc: s1.onlyDoc } : {}),
                ...(s1.view ? { view: true } : {}),
                ...(s1.as ? { as: s1.as } : {}),
                ...(s1.avatar ? { avatar: s1.avatar } : {}),
                ...(s1.agent ? { agentScope: s1.agent.scope, agentEnds: s1.ends ?? 0 } : {}),
              }
            : null,
          refusedAgent: refAgent,
          actingAdmin: isActAdmin,
          mayAda,
          mayBo,
          signedOutStatus: afterOut.status,
          signedOutAsk: afterOut.headers.get(ASK),
          signedOutLocation: afterOut.headers.get("location"),
          signedOutNoStore: afterOut.headers.get("cache-control") === "no-store",
          label,
          viewStrippedHeaders,
          extraChecksOk,
        } satisfies AdmitObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("admit", evalToyAdmit(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "admit")?.value as AdmitObs | undefined;
    if (!obs) return violation("driver-crashed", "admit", "admit driver threw");
    if (obs.signedOutLocation && obs.signedOutLocation.startsWith("//")) {
      return violation("signed-out-open-redirect", "signedOutLocation", "signedOut emitted protocol-relative redirect", {
        actual: obs.signedOutLocation,
        expected: "/",
      });
    }
    return differs("admit-sessions", "admit", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 5: Caller Helpers & Gate Config (`server/identity/caller.ts`)
// ============================================================================

const CallerPlanSchema = Schema.Struct({
  mode: Schema.Literals(["oauth", "oauthWithOidc", "gateInsideSso", "gateAlb"]),
  hostKind: Schema.Literals(["appProd", "appLocalPort", "docSubdomain", "customDomain"]),
  path: Schema.Literals(["/documents", CALLBACK, `${SIGN_IN}?idp=github`, `${SIGN_IN}?idp=github&x=pending`, `${SIGN_IN}?idp=oidc`]),
  hasDeployApp: Schema.Boolean,
  /** The one rule that is set: only `group` asks a sign-in for its person's groups. */
  signIn: Schema.Literals(["anyone", "group", "people"]),
  /** The one group is a GitHub organization (else there is none). */
  hasGithubGroup: Schema.Boolean,
  rulesThrow: Schema.Boolean,
  memberOnlyCaller: Schema.Boolean,
  signInDays: Schema.Literals([7, 30]),
});
type CallerPlan = Schema.Schema.Type<typeof CallerPlanSchema>;

interface CallerObs {
  readonly callerKind: string;
  readonly provider: string;
  readonly vouchedEmailCount: number;
  readonly vouchedHandle: string;
  readonly askHeader: string | null;
  readonly askNoStore: boolean;
  readonly content: string;
  readonly signedOutUrl: string;
  readonly wantsGithubGroups: boolean;
  readonly wantsGoogleGroups: boolean;
  readonly dbReadOnNonCallback: boolean;
  readonly cfgShell: string;
  readonly cfgOpen: boolean;
  readonly cfgHttps: boolean;
  readonly cfgOauth: boolean;
  readonly cfgChooser: string | null;
  readonly cfgSites: string[];
  readonly cfgHours: number | null;
  readonly cfgHasHealth: boolean;
  readonly cfgIdpKeys: string[];
  readonly cfgGithubClient: string | null;
  readonly cfgGithubAuthorize: string | null;
  readonly cfgTag: string;
  readonly hasSignInCookies: boolean;
  readonly callerExtraOk: boolean;
}

function evalToyCaller(plan: CallerPlan): CallerObs {
  const urlStr =
    plan.hostKind === "appProd"
      ? `https://app.example.com${plan.path}`
      : plan.hostKind === "appLocalPort"
        ? `http://localhost:4712${plan.path}`
        : plan.hostKind === "docSubdomain"
          ? `https://abcd1234-ada.pages.example.com${plan.path}`
          : `https://custom.example.org${plan.path}`;
  const url = new URL(urlStr);
  const localPort = toyIsLocal(url) && url.port ? `:${url.port}` : "";
  const content = `${toyIsLocal(url) ? "localhost" : "pages.example.com"}${localPort}`;
  const isGate = plan.mode === "gateInsideSso" || plan.mode === "gateAlb";
  const sso = plan.mode === "gateInsideSso";
  const host = url.host.toLowerCase();
  const apart = host.endsWith(`.${content}`) || url.hostname === "custom.example.org";
  const app = plan.hasDeployApp ? `app.example.com${localPort}` : "";
  const asked = url.pathname === SIGN_IN ? url.searchParams.get("idp") : null;
  const idpKeys: string[] = [];
  if (sso) idpKeys.push("sso");
  else if (!isGate) {
    if (asked === "github") idpKeys.push("github");
    if (asked === "oidc" && plan.mode === "oauthWithOidc") idpKeys.push("oidc");
  }
  const sites = ["custom.example.org"].map((d) => d + localPort);
  const githubClient =
    !sso && !isGate && asked === "github" ? (url.searchParams.get("x") === "pending" ? "Ov23liPending0001" : "Ov23liTestApp0001") : null;
  return {
    callerKind: "person",
    provider: toyProviderFor(isGate ? "gate" : "oauth", "github"),
    vouchedEmailCount: 1,
    vouchedHandle: "ada@example.com",
    askHeader: "out",
    askNoStore: true,
    content,
    signedOutUrl: plan.mode === "gateAlb" ? SIGNED_OUT_AT : isGate ? `${SIGNED_OUT_AT}?end` : "/",
    wantsGithubGroups: plan.signIn === "group" && plan.hasGithubGroup && !plan.rulesThrow,
    wantsGoogleGroups: false,
    dbReadOnNonCallback: false,
    cfgShell: apart ? app : app || host,
    cfgOpen: !sso,
    cfgHttps: url.protocol === "https:",
    cfgOauth: true,
    cfgChooser: sso ? null : "/auth/sign-in",
    cfgSites: sites,
    cfgHours: url.pathname === CALLBACK ? plan.signInDays * 24 : null,
    cfgHasHealth: sso,
    cfgIdpKeys: idpKeys.sort(),
    cfgGithubClient: githubClient,
    cfgGithubAuthorize: githubClient ? "https://github.com/login/oauth/authorize" : null,
    cfgTag: localPort.replace(":", "_"),
    hasSignInCookies: true,
    callerExtraOk: true,
  };
}

defineOracle<CallerPlan, CallerPlan, CallerObs>({
  id: "security.caller-gate-config",
  owns: ["server/identity/caller.ts"],
  law: {
    id: "caller-gate-config",
    statement:
      "callerOf strips member-only cookies without i, asking adds no-store, acceptOrigin/signedOutAt/handOff distinguish shared vs cross-site pages, a sign-in asks for its person's groups only while the rule that is set is 'group' and the one group is of its provider's kind, and gateConfig reads sign_in_days from DB ONLY on /_edge/callback (Trap invariant).",
    authority: "server/identity/caller.ts",
  },
  arbitrary: Arbitrary.schema(CallerPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("callback-reads-sign-in-days", ["callback-db-read"], () => ({
        mode: "oauth",
        hostKind: "appProd",
        path: CALLBACK,
        hasDeployApp: true,
        signIn: "group",
        hasGithubGroup: true,
        rulesThrow: false,
        memberOnlyCaller: true,
        signInDays: 7,
      })),
      con("non-callback-never-reads-db", ["non-callback-no-db"], () => ({
        mode: "gateInsideSso",
        hostKind: "docSubdomain",
        path: "/documents",
        hasDeployApp: true,
        signIn: "people",
        hasGithubGroup: false,
        rulesThrow: true,
        memberOnlyCaller: false,
        signInDays: 30,
      })),
      con("sign-in-pending-github-idp", ["sign-in-idp"], () => ({
        mode: "oauth",
        hostKind: "appLocalPort",
        path: `${SIGN_IN}?idp=github&x=pending`,
        hasDeployApp: false,
        signIn: "group",
        hasGithubGroup: true,
        rulesThrow: false,
        memberOnlyCaller: false,
        signInDays: 30,
      })),
      con("sign-in-oidc-idp-and-doc-subdomain", ["sign-in-oidc"], () => ({
        mode: "oauthWithOidc",
        hostKind: "docSubdomain",
        path: `${SIGN_IN}?idp=oidc`,
        hasDeployApp: true,
        signIn: "people",
        hasGithubGroup: false,
        rulesThrow: false,
        memberOnlyCaller: false,
        signInDays: 30,
      })),
      con("a-group-under-people-asks-no-groups", ["group-not-the-rule"], () => ({
        mode: "oauth",
        hostKind: "appProd",
        path: `${SIGN_IN}?idp=github`,
        hasDeployApp: true,
        signIn: "people",
        hasGithubGroup: true,
        rulesThrow: false,
        memberOnlyCaller: false,
        signInDays: 30,
      })),
      con("a-group-under-anyone-asks-no-groups", ["group-not-the-rule"], () => ({
        mode: "oauth",
        hostKind: "appProd",
        path: `${SIGN_IN}?idp=github`,
        hasDeployApp: true,
        signIn: "anyone",
        hasGithubGroup: true,
        rulesThrow: false,
        memberOnlyCaller: false,
        signInDays: 30,
      })),
      con("gate-alb-custom-domain", ["gate-alb"], () => ({
        mode: "gateAlb",
        hostKind: "customDomain",
        path: "/documents",
        hasDeployApp: true,
        signIn: "people",
        hasGithubGroup: false,
        rulesThrow: false,
        memberOnlyCaller: false,
        signInDays: 30,
      })),
    ],
  },
  model: (plan) => evalToyCaller(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        let dbReads = 0;
        const urlStr =
          plan.hostKind === "appProd"
            ? `https://app.example.com${plan.path}`
            : plan.hostKind === "appLocalPort"
              ? `http://localhost:4712${plan.path}`
              : plan.hostKind === "docSubdomain"
                ? `https://abcd1234-ada.pages.example.com${plan.path}`
                : `https://custom.example.org${plan.path}`;
        const url = new URL(urlStr);

        const ssoIdp = { sso: { authorize: "https://idp.example.com/auth", client: "sso-c", scope: "openid" } };
        const oidcIdp = { oidc: { authorize: "https://oidc.example.com/auth", client: "oidc-c", scope: "openid" } };
        const signIn =
          plan.mode === "oauth"
            ? {
                mode: "oauth" as const,
                apps: { github: { clientId: "Ov23liTestApp0001", secret: "sec" }, google: { clientId: "", secret: "" } },
                origins: { github: null, google: null },
                issuer: null,
                devLogin: "dev",
                encryptionKey: "enc",
              }
            : plan.mode === "oauthWithOidc"
              ? {
                  mode: "oauth" as const,
                  apps: { github: { clientId: "Ov23liTestApp0001", secret: "sec" }, google: { clientId: "", secret: "" } },
                  origins: { github: null, google: null },
                  issuer: { label: "Corp", idp: oidcIdp, exchange: async () => null },
                  devLogin: "dev",
                  encryptionKey: "enc",
                }
              : plan.mode === "gateInsideSso"
                ? { mode: "gate" as const, at: "inside" as const, sso: { idp: ssoIdp } }
                : {
                    mode: "gate" as const,
                    at: "alb" as const,
                    alb: {
                      signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
                      issuer: "https://idp.example.com",
                      client: "sso-c",
                    },
                  };

        const ownMap = new Map<string, unknown>();
        const own = {
          get: async (k: string) => ownMap.get(k),
          put: async (k: string, v: unknown) => void ownMap.set(k, v),
          delete: async (k: string) => void ownMap.delete(k),
        };
        if (plan.path.includes("x=pending")) {
          await Effect.runPromise(
            new AuthApps(own, "enc").keep("github", "pending", { clientId: "Ov23liPending0001", secret: "s".repeat(24) }, { login: "ada" })
          );
        }

        const platform = {
          secret: "caller-secret",
          dev: () => plan.hostKind === "appLocalPort",
          signIn,
          deploy: { app: plan.hasDeployApp ? "app.example.com" : null, domains: ["custom.example.org"], version: null },
          pagesDomain: (u: URL) => (toyIsLocal(u) ? "localhost" : "pages.example.com"),
          own,
          directory: {
            config: {
              get: async (k: string) => {
                dbReads++;
                return k === "sign_in_days" ? plan.signInDays : "choose";
              },
            },
            signIn: async () => plan.signIn,
            rules: {
              all: async () => {
                if (plan.rulesThrow) throw new Error("db down");
                return plan.hasGithubGroup ? [{ kind: "github_org", value: "acme" }] : [];
              },
            },
          },
        } as unknown as Platform;

        const rawCaller = plan.memberOnlyCaller
          ? ({ kind: "person" as const, p: "github", sub: "1", email: "Ada@Example.COM", name: "Ada" } as unknown as Proven)
          : { kind: "person" as const, p: "github", sub: "1", email: "Ada@Example.COM", name: "Ada", i: NOW_T, e: NOW_T / 1000 + 3600 };
        const req = withCaller(new Request(urlStr), rawCaller);
        const who = callerOf(req);
        const id: Identity = { p: "github", sub: "1", email: "Ada@Example.COM", name: "" };
        const vouched = vouchedOf(platform, id);
        const askedWeb = toWeb(asking(HttpServerResponse.empty({ status: 200 }), "out"));

        const tag = `${plan.mode}-${plan.path}-${++edgeProbe}`;
        for (let i = 0; i < 6; i++) await edgeKey(`s-${tag}-${i}`);
        const cfg = await gateConfig(platform, url);
        const cookiesList = await signInCookiesFor(platform, url, id, NOW_T);
        const vNamed = vouchedOf(platform, { p: "github", sub: "2", email: "", name: "Ada" });
        const ek1 = await edgeKey(`caller-secret-${tag}`);
        const ekExpected = await hmac(`erga-edge-key:caller-secret-${tag}`, "the gate inside the Worker");
        const nonLocalPortContent = contentDomain(platform, new URL("https://app.example.com:8443/"));
        if (plan.mode === "gateAlb" && plan.hostKind === "customDomain" && plan.path === "/documents") {
          await checkCallerSecurityBoundaries();
        }
        const callerExtraOk =
          vNamed.name === "Ada" && vNamed.emails.length === 0 && ek1 === ekExpected && nonLocalPortContent === "pages.example.com";

        observe("caller", {
          callerKind: who.kind,
          provider: providerFor(platform, id),
          vouchedEmailCount: vouched.emails.length,
          vouchedHandle: vouched.handle,
          askHeader: askedWeb.headers.get(ASK),
          askNoStore: askedWeb.headers.get("cache-control") === "no-store",
          content: contentDomain(platform, url),
          signedOutUrl: signedOutAt(platform),
          wantsGithubGroups: await wantsGroups(platform, "github"),
          wantsGoogleGroups: await wantsGroups(platform, "google"),
          dbReadOnNonCallback: url.pathname !== CALLBACK && dbReads > 0,
          cfgShell: cfg.shell,
          cfgOpen: Boolean(cfg.open),
          cfgHttps: cfg.https,
          cfgOauth: cfg.agents === "oauth",
          cfgChooser: cfg.chooser ?? null,
          cfgSites: cfg.sites ?? [],
          cfgHours: cfg.hours ?? null,
          cfgHasHealth: cfg.health === HEALTH,
          cfgIdpKeys: Object.keys(cfg.idp).sort(),
          cfgGithubClient: typeof cfg.idp === "object" && cfg.idp.github ? cfg.idp.github.client : null,
          cfgGithubAuthorize: typeof cfg.idp === "object" && cfg.idp.github ? cfg.idp.github.authorize : null,
          cfgTag: cfg.tag ?? "",
          hasSignInCookies: cookiesList.length > 0,
          callerExtraOk,
        } satisfies CallerObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("caller", evalToyCaller(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "caller")?.value as CallerObs | undefined;
    if (!obs) return violation("driver-crashed", "caller", "caller driver threw");
    if (obs.dbReadOnNonCallback) {
      return violation("trap-sign-in-days-db-read", "dbReadOnNonCallback", "gateConfig read DB outside /_edge/callback (violates Trap)");
    }
    return differs("caller-gate-config", "caller", obs, expected) ?? pass;
  },
});
