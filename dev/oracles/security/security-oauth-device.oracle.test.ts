// Erga Security Oracle 3: OAuth 2.1 Approval Page & RFC 8628 Device Authorization Flow.
// Owns: server/identity/authorize.ts, server/identity/device.ts.

import { Arbitrary, Schema } from "effect";
import { ASK, CALLER, DEVICE_DONE, type Proven } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { respond } from "../../../server/http.ts";
import {
  alreadyUsedCard,
  authorize,
  cmdBox,
  formatCountdown,
  isBridgeClient,
  parseDeadlineMs,
  timedOutCard,
} from "../../../server/identity/authorize.ts";
import { deviceDone, devicePage, devicePoll, deviceStart } from "../../../server/identity/device.ts";
import { ScopeError } from "../../../server/identity/grants.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { createToyOAuth, toyFormatCountdown, toyParseDeadlineMs } from "./toy.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const ORIGIN = "https://erga.example.com";
const CHALLENGE = "A".repeat(43);
const NOW_T = 1_800_000_000_000;
const hdr = (c: Proven) => writeCaller(c, webPort);

// ============================================================================
// Oracle 6: /oauth/authorize Single-Use, Deadline, CSRF & Scope (`authorize.ts`)
// ============================================================================

const AuthzStepSchema = Schema.Struct({
  op: Schema.Literals([
    "get",
    "head",
    "put",
    "postApproveDocs",
    "postApproveAdmin",
    "postDeny",
    "postBadOrigin",
    "postMalformedBody",
    "postScopeError",
  ]),
  actor: Schema.Literals(["adminUser", "normalUser", "agent", "view", "signedOut"]),
  deadline: Schema.Literals(["none", "future", "soon", "expired", "bad"]),
  clientKind: Schema.Literals(["bridge", "claude", "generic"]),
  redirectKind: Schema.Literals(["local", "https", "custom", "invalid"]),
});

const AuthzPlanSchema = Schema.Struct({
  accessMode: Schema.Boolean,
  steps: Schema.Array(AuthzStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});
type AuthzPlan = Schema.Schema.Type<typeof AuthzPlanSchema>;

interface AuthzStepObs {
  readonly status: number;
  readonly ask: string | null;
  readonly kind: string;
  readonly grantCount: number;
  readonly lastGrantScope: string | null;
}

function authzClient(kind: "bridge" | "claude" | "generic"): string {
  if (kind === "bridge") return "Erga-Bridge.abc123";
  if (kind === "claude") return "Claude.xyz";
  return "plain-id";
}

function authzRedirect(kind: "local" | "https" | "custom" | "invalid"): string {
  if (kind === "local") return "http://127.0.0.1:9999/cb";
  if (kind === "https") return "https://claude.ai/api/mcp/auth_callback";
  if (kind === "custom") return "vscode://erga/callback";
  return "not a uri";
}

function classifyAuthzHtml(status: number, body: string, ask: string | null, loc: string | null): string {
  if (status === 404) return "access-404";
  if (status === 405) return "method-405";
  if (status === 400) return "bad-400";
  if (status === 500) return "err-500";
  if (status === 302 && loc?.startsWith("/auth/sign-in")) return "sign-in-redirect";
  if (status === 403 && body.includes("Forbidden")) return "csrf-403";
  if (status === 403 && body.includes("Only a user")) return "maker-403";
  if (status === 403 && body.includes("notice error")) return "scope-err-403";
  if (ask?.startsWith("code ")) return "approved-code";
  if (ask === "deny") return "denied-ask";
  if (body.includes("wants to act for you")) return "approval-form";
  if (body.includes("Already approved")) return "already-approved";
  if (body.includes("Already denied")) return "already-denied";
  if (body.includes("Sign-in timed out")) return "timed-out";
  return `other-${status}`;
}

function evalToyAuthz(plan: AuthzPlan): AuthzStepObs[] {
  const model = createToyOAuth(plan.accessMode);
  const out: AuthzStepObs[] = [];
  for (const step of plan.steps) {
    if (model.accessMode) {
      out.push({ status: 404, ask: null, kind: "access-404", grantCount: model.grantsMade.length, lastGrantScope: null });
      continue;
    }
    const isPost = step.op.startsWith("post");
    const method = isPost ? "POST" : step.op === "head" ? "HEAD" : step.op === "put" ? "PUT" : "GET";
    if (!isPost && method !== "GET" && method !== "HEAD") {
      out.push({
        status: 405,
        ask: null,
        kind: "method-405",
        grantCount: model.grantsMade.length,
        lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
      });
      continue;
    }
    if (isPost && step.op === "postBadOrigin") {
      out.push({
        status: 403,
        ask: null,
        kind: "csrf-403",
        grantCount: model.grantsMade.length,
        lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
      });
      continue;
    }
    if (step.actor === "signedOut") {
      out.push({
        status: 302,
        ask: null,
        kind: "sign-in-redirect",
        grantCount: model.grantsMade.length,
        lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
      });
      continue;
    }
    if (step.actor === "agent" || step.actor === "view") {
      out.push({
        status: 403,
        ask: null,
        kind: method === "HEAD" ? "head-403" : "maker-403",
        grantCount: model.grantsMade.length,
        lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
      });
      continue;
    }
    const key = `${CHALLENGE}|${authzRedirect(step.redirectKind)}|st-1`;
    const prior = model.handoffs.get(key);
    if (prior) {
      out.push({
        status: 200,
        ask: null,
        kind: method === "HEAD" ? "head-200" : prior === "approved" ? "already-approved" : "already-denied",
        grantCount: model.grantsMade.length,
        lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
      });
      continue;
    }
    if (step.deadline === "expired") {
      out.push({
        status: 200,
        ask: null,
        kind: method === "HEAD" ? "head-200" : "timed-out",
        grantCount: model.grantsMade.length,
        lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
      });
      continue;
    }
    if (isPost) {
      if (step.op === "postMalformedBody") {
        out.push({
          status: 400,
          ask: null,
          kind: "bad-400",
          grantCount: model.grantsMade.length,
          lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
        });
        continue;
      }
      const outcome: "approved" | "denied" = step.op === "postDeny" ? "denied" : "approved";
      model.handoffs.set(key, outcome);
      if (outcome === "denied") {
        out.push({
          status: 200,
          ask: "deny",
          kind: "denied-ask",
          grantCount: model.grantsMade.length,
          lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
        });
        continue;
      }
      if (step.op === "postScopeError") {
        out.push({
          status: 403,
          ask: null,
          kind: "scope-err-403",
          grantCount: model.grantsMade.length,
          lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
        });
        continue;
      }
      const scope = step.actor === "adminUser" && step.op === "postApproveAdmin" ? "admin" : "documents";
      model.grantsMade.push({ login: step.actor === "adminUser" ? "ada" : "bo", scope, label: step.clientKind });
      out.push({
        status: 200,
        ask: `code g-${model.grantsMade.length}`,
        kind: "approved-code",
        grantCount: model.grantsMade.length,
        lastGrantScope: scope,
      });
      continue;
    }
    out.push({
      status: 200,
      ask: null,
      kind: method === "HEAD" ? "head-200" : "approval-form",
      grantCount: model.grantsMade.length,
      lastGrantScope: model.grantsMade.at(-1)?.scope ?? null,
    });
  }
  return out;
}

defineOracle<AuthzPlan, AuthzPlan, AuthzStepObs[]>({
  id: "security.oauth-authorize",
  owns: ["server/identity/authorize.ts"],
  law: {
    id: "oauth-authorize",
    statement:
      "/oauth/authorize returns 404 in Access mode, 405 on unsupported methods, 403 on cross-origin POST or agent/view callers, 400 on malformed POST body, enforces non-admin scope downgrade, single-use handoff claim, and deadline expiry with zero duplicate grants.",
    authority: "server/identity/authorize.ts",
  },
  arbitrary: Arbitrary.schema(AuthzPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("malformed-post-returns-400-not-500", ["malformed-post"], () => ({
        accessMode: false,
        steps: [{ op: "postMalformedBody", actor: "adminUser", deadline: "future", clientKind: "bridge", redirectKind: "local" }],
      })),
      con("approve-once-then-replay-blocked", ["single-use"], () => ({
        accessMode: false,
        steps: [
          { op: "get", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
          { op: "postApproveAdmin", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
          { op: "postApproveAdmin", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
        ],
      })),
      con("non-admin-cannot-escalate-to-admin-scope", ["no-admin-escalation"], () => ({
        accessMode: false,
        steps: [
          { op: "get", actor: "normalUser", deadline: "future", clientKind: "claude", redirectKind: "https" },
          { op: "postApproveAdmin", actor: "normalUser", deadline: "future", clientKind: "claude", redirectKind: "https" },
        ],
      })),
      con("deny-then-approve-stays-denied", ["deny-single-use"], () => ({
        accessMode: false,
        steps: [
          { op: "postDeny", actor: "normalUser", deadline: "future", clientKind: "generic", redirectKind: "custom" },
          { op: "postApproveDocs", actor: "normalUser", deadline: "future", clientKind: "generic", redirectKind: "custom" },
        ],
      })),
      con("csrf-and-method-and-agent-refused", ["csrf-403", "method-405", "maker-403"], () => ({
        accessMode: false,
        steps: [
          { op: "put", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" },
          { op: "postBadOrigin", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "agent", deadline: "none", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "signedOut", deadline: "none", clientKind: "bridge", redirectKind: "local" },
        ],
      })),
      con("expired-deadline-blocks-approve-and-scope-error", ["expired", "scope-error"], () => ({
        accessMode: false,
        steps: [
          { op: "get", actor: "adminUser", deadline: "expired", clientKind: "bridge", redirectKind: "local" },
          { op: "postApproveDocs", actor: "adminUser", deadline: "expired", clientKind: "bridge", redirectKind: "local" },
          { op: "postScopeError", actor: "adminUser", deadline: "bad", clientKind: "generic", redirectKind: "invalid" },
        ],
      })),
      con("access-mode-404", ["access-mode"], () => ({
        accessMode: true,
        steps: [{ op: "get", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" }],
      })),
    ],
  },
  model: (plan) => evalToyAuthz(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const handoffs = new Map<string, "approved" | "denied">();
        const grantsMade: { id: string; scope: string }[] = [];
        let throwScopeError = false;
        let currentSession: Session | null = null;

        const platform = {
          secret: "s",
          dev: () => false,
          signIn: plan.accessMode ? { mode: "gate", at: "inside", sso: { idp: "access" } } : { mode: "oauth", apps: {}, origins: {} },
          sessionOf: async () => currentSession,
          directory: {
            users: {
              isAdmin: async (login: string) => login === "ada",
              allowed: async () => true,
            },
          },
          grants: {
            maxDays: async () => 30,
            handoffOutcome: async (ch: string, red: string, st: string) => handoffs.get(`${ch}|${red}|${st}`) ?? null,
            claimHandoff: async (ch: string, red: string, st: string, outcome: "approved" | "denied") => {
              const k = `${ch}|${red}|${st}`;
              const prev = handoffs.get(k);
              if (prev) return { claimed: false as const, outcome: prev };
              handoffs.set(k, outcome);
              return { claimed: true as const };
            },
            make: async (_who: unknown, _label: string, opts: { scope: string }) => {
              if (throwScopeError) throw new ScopeError({ message: "scope refused" });
              const g = { id: `g-${grantsMade.length + 1}`, scope: opts.scope };
              grantsMade.push(g);
              return g;
            },
          },
        } as unknown as Platform;

        const baseSec = Math.floor(Date.now() / 1000);
        for (let i = 0; i < plan.steps.length; i++) {
          const step = plan.steps[i]!;
          throwScopeError = step.op === "postScopeError";
          currentSession =
            step.actor === "adminUser"
              ? { login: "ada", name: "Ada", admin: true }
              : step.actor === "normalUser"
                ? { login: "bo", name: "Bo", admin: true }
                : step.actor === "agent"
                  ? {
                      login: "ada",
                      name: "Ada",
                      agent: {
                        id: "g1",
                        login: "ada",
                        label: "x",
                        scope: "documents",
                        docId: null,
                        expires: 0,
                        created: 0,
                        lastUsed: null,
                      },
                    }
                  : step.actor === "view"
                    ? { login: "ada", name: "Ada", onlyDoc: "abcd1234", view: true }
                    : null;
          const q = new URLSearchParams({
            client_id: authzClient(step.clientKind),
            code_challenge: CHALLENGE,
            redirect_uri: authzRedirect(step.redirectKind),
            state: "st-1",
          });
          if (step.deadline === "future") q.set("expires", String(baseSec + 300));
          else if (step.deadline === "soon") q.set("expires", String(baseSec + 15));
          else if (step.deadline === "expired") q.set("expires", String(baseSec - 10));
          else if (step.deadline === "bad") q.set("expires", "abc");

          const isPost = step.op.startsWith("post");
          const method = isPost ? "POST" : step.op === "head" ? "HEAD" : step.op === "put" ? "PUT" : "GET";
          const headers = new Headers();
          if (step.actor === "adminUser" || step.actor === "normalUser") {
            headers.set(
              CALLER,
              hdr({
                kind: "person",
                p: "github",
                sub: step.actor === "adminUser" ? "sub-ada" : "sub-bo",
                email: `${step.actor}@example.com`,
                name: step.actor,
                i: NOW_T,
                e: NOW_T / 1000 + 3600,
              })
            );
          } else if (step.actor === "agent") {
            headers.set(CALLER, hdr({ kind: "agent", p: "github", sub: "sub-ada", g: "g1" }));
          }
          let body: string | undefined;
          if (isPost) {
            headers.set("origin", step.op === "postBadOrigin" ? "https://evil.example.com" : ORIGIN);
            if (step.op === "postMalformedBody") {
              headers.set("content-type", "application/json");
              body = "{not-form}";
            } else {
              headers.set("content-type", "application/x-www-form-urlencoded");
              const f = new URLSearchParams();
              f.set("answer", step.op === "postDeny" ? "deny" : "approve");
              f.set("scope", step.op === "postApproveAdmin" ? "admin" : "documents");
              body = f.toString();
            }
          }
          const resp = await respond(authorize, new Request(`${ORIGIN}/oauth/authorize?${q}`, { method, headers, body }), platform);
          const text = method === "HEAD" ? "" : await resp.text();
          const ask = resp.headers.get(ASK);
          const loc = resp.headers.get("location");
          if (resp.status === 405 && resp.headers.get("allow") !== "GET, POST") {
            throw new Error("405 missing Allow: GET, POST");
          }
          if (method === "GET" && resp.status === 200 && text.includes("wants to act for you")) {
            const expWhere =
              step.redirectKind === "local" || step.redirectKind === "invalid"
                ? "the app, on this computer"
                : step.redirectKind === "https"
                  ? "https://claude.ai"
                  : "vscode://erga";
            if (!text.includes(expWhere)) throw new Error(`whereBack mismatch: expected ${expWhere}`);
            if (step.deadline === "soon" && !text.includes('class="low"')) throw new Error("soon deadline missing class=low");
            if (step.deadline === "future" && text.includes('class="low"')) throw new Error("future deadline should not have class=low");
            if (step.actor === "adminUser" && !text.includes('value="admin"')) throw new Error("admin missing scope radio");
            if (step.actor === "normalUser" && text.includes('value="admin"')) throw new Error("non-admin should not see admin radio");
          }
          observe(`step-${i}`, {
            status: resp.status,
            ask,
            kind:
              method === "HEAD" && (resp.status === 200 || resp.status === 403)
                ? `head-${resp.status}`
                : classifyAuthzHtml(resp.status, text, ask, loc),
            grantCount: grantsMade.length,
            lastGrantScope: grantsMade.at(-1)?.scope ?? null,
          } satisfies AuthzStepObs);
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        const res = evalToyAuthz(plan);
        for (let i = 0; i < res.length; i++) observe(`step-${i}`, res[i]);
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    if (
      parseDeadlineMs("1800000000") !== toyParseDeadlineMs("1800000000") ||
      parseDeadlineMs("123") !== null ||
      parseDeadlineMs(null) !== null
    ) {
      return violation("deadline", "parseDeadlineMs", "parseDeadlineMs mismatch");
    }
    if (formatCountdown(0) !== toyFormatCountdown(0) || formatCountdown(61_001) !== toyFormatCountdown(61_001)) {
      return violation("countdown", "formatCountdown", "formatCountdown mismatch");
    }
    if (!isBridgeClient("Erga-Bridge.x", "Agent") || !isBridgeClient("other", "Erga Bridge") || isBridgeClient("other", "Claude")) {
      return violation("bridge-detect", "isBridgeClient", "isBridgeClient mismatch");
    }
    if (
      !cmdBox("x").includes("copy-cmd") ||
      !timedOutCard("A", true).includes("erga-bridge") ||
      timedOutCard("A", false).includes("erga-bridge") ||
      !alreadyUsedCard("A", "approved", true).includes("is signed in") ||
      !alreadyUsedCard("A", "approved", true).includes("erga-bridge") ||
      !alreadyUsedCard("A", "denied", false).includes("was not signed in") ||
      alreadyUsedCard("A", "denied", false).includes("erga-bridge")
    ) {
      return violation("cards", "cards", "card helper mismatch");
    }
    const actual = trace.map((t) => t.value as AuthzStepObs);
    return differs("oauth-authorize", "steps", actual, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 7: RFC 8628 Device Authorization Flow (`server/identity/device.ts`)
// ============================================================================

const DevicePlanSchema = Schema.Struct({
  accessMode: Schema.Boolean,
  startBodyKind: Schema.Literals([
    "jsonValid",
    "formValid",
    "badChallenge",
    "longClient",
    "oversized",
    "badJson",
    "wrongMethod",
    "protoForm",
  ]),
  pageActor: Schema.Literals(["adminUser", "normalUser", "agent", "signedOut"]),
  pageCodeKind: Schema.Literals(["empty", "missing", "valid", "expired", "alreadyApproved", "alreadyDenied"]),
  doneKind: Schema.Literals([
    "approve",
    "deny",
    "bothErrorAndCode",
    "missingState",
    "expiredDevice",
    "accessCodeValid",
    "accessCodeControl",
    "accessCodeLong",
    "accessErr",
    "accessEmpty",
  ]),
  pollKind: Schema.Literals(["json", "form", "badBody", "wrongClient"]),
});
type DevicePlan = Schema.Schema.Type<typeof DevicePlanSchema>;

interface DeviceObs {
  readonly startStatus: number;
  readonly startError: string | null;
  readonly pageStatus: number;
  readonly pageKind: string;
  readonly doneStatus: number;
  readonly doneKind: string;
  readonly pollStatus: number;
  readonly pollError: string | null;
  readonly pollHasCode: boolean;
}

function evalToyDevice(plan: DevicePlan): DeviceObs {
  const startOk = plan.startBodyKind === "jsonValid" || plan.startBodyKind === "formValid" || plan.startBodyKind === "protoForm";
  const startStatus = plan.accessMode ? 404 : startOk ? 200 : 400;
  const startError = plan.accessMode ? null : startOk ? null : "invalid_request";

  let pageStatus = 200;
  let pageKind = "approve-form";
  if (plan.accessMode) {
    pageStatus = 404;
    pageKind = "access-404";
  } else if (plan.pageActor === "signedOut") {
    pageStatus = 302;
    pageKind = "sign-in-redirect";
  } else if (plan.pageActor === "agent") {
    pageStatus = 403;
    pageKind = "maker-403";
  } else if (plan.pageCodeKind === "empty") pageKind = "code-form";
  else if (plan.pageCodeKind === "missing") pageKind = "invalid-code";
  else if (plan.pageCodeKind === "expired") pageKind = "expired-card";
  else if (plan.pageCodeKind === "alreadyApproved") pageKind = "approved-card";
  else if (plan.pageCodeKind === "alreadyDenied") pageKind = "denied-card";

  let state: "pending" | "approved" | "denied" | "expired" =
    plan.pageCodeKind === "expired"
      ? "expired"
      : plan.pageCodeKind === "alreadyApproved"
        ? "approved"
        : plan.pageCodeKind === "alreadyDenied"
          ? "denied"
          : "pending";

  let doneStatus = 200;
  let doneKind = "timed-out";
  if (plan.pageActor === "signedOut") {
    doneStatus = 302;
    doneKind = "sign-in-redirect";
  } else if (plan.pageActor === "agent") {
    doneStatus = 403;
    doneKind = "maker-403";
  } else if (plan.accessMode) {
    if (plan.doneKind === "deny" || plan.doneKind === "bothErrorAndCode" || plan.doneKind === "accessErr") doneKind = "denied";
    else if (plan.doneKind === "approve" || plan.doneKind === "expiredDevice" || plan.doneKind === "accessCodeValid")
      doneKind = "access-copy";
    else doneKind = "timed-out";
  } else {
    if (plan.doneKind === "approve") {
      state = "approved";
      doneKind = "connected";
    } else if (plan.doneKind === "deny" || plan.doneKind === "bothErrorAndCode") {
      state = "denied";
      doneKind = "denied";
    } else if (plan.doneKind === "expiredDevice") {
      state = "expired";
      doneKind = "timed-out";
    } else {
      doneKind = "timed-out";
    }
  }

  let pollStatus = 200;
  let pollError: string | null = null;
  let pollHasCode = false;
  if (plan.accessMode) {
    pollStatus = 404;
  } else if (plan.pollKind === "badBody") {
    pollStatus = 400;
    pollError = "invalid_request";
  } else if (plan.pollKind === "wrongClient") {
    pollStatus = 400;
    pollError = "invalid_grant";
  } else if (state === "approved") {
    pollStatus = 200;
    pollHasCode = true;
  } else {
    pollStatus = 400;
    pollError = state === "pending" ? "authorization_pending" : state === "denied" ? "access_denied" : "expired_token";
  }

  return { startStatus, startError, pageStatus, pageKind, doneStatus, doneKind, pollStatus, pollError, pollHasCode };
}

defineOracle<DevicePlan, DevicePlan, DeviceObs>({
  id: "security.oauth-device",
  owns: ["server/identity/device.ts"],
  law: {
    id: "oauth-device",
    statement:
      "Device authorization validates PKCE S256 challenge/client_id/body size in JSON or form, hides start/page/poll behind 404 in Access mode, fails closed when error accompanies code on /oauth/device/done, and returns RFC 8628 poll statuses accurately.",
    authority: "server/identity/device.ts",
  },
  arbitrary: Arbitrary.schema(DevicePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("done-error-takes-precedence-over-code", ["done-error-precedence"], () => ({
        accessMode: false,
        startBodyKind: "jsonValid",
        pageActor: "adminUser",
        pageCodeKind: "valid",
        doneKind: "bothErrorAndCode",
        pollKind: "json",
      })),
      con("full-happy-path-form-and-json", ["device-happy"], () => ({
        accessMode: false,
        startBodyKind: "formValid",
        pageActor: "normalUser",
        pageCodeKind: "valid",
        doneKind: "approve",
        pollKind: "form",
      })),
      con("access-mode-done-valid", ["access-done-valid"], () => ({
        accessMode: true,
        startBodyKind: "jsonValid",
        pageActor: "adminUser",
        pageCodeKind: "valid",
        doneKind: "accessCodeValid",
        pollKind: "json",
      })),
      con("access-mode-done-control-char-rejected", ["access-done-ctrl"], () => ({
        accessMode: true,
        startBodyKind: "jsonValid",
        pageActor: "adminUser",
        pageCodeKind: "valid",
        doneKind: "accessCodeControl",
        pollKind: "json",
      })),
      con("oversized-body-and-agent-refused", ["body-limits"], () => ({
        accessMode: false,
        startBodyKind: "oversized",
        pageActor: "agent",
        pageCodeKind: "missing",
        doneKind: "missingState",
        pollKind: "badBody",
      })),
      con("proto-form-and-expired-device", ["proto-form", "expired-device"], () => ({
        accessMode: false,
        startBodyKind: "protoForm",
        pageActor: "adminUser",
        pageCodeKind: "expired",
        doneKind: "expiredDevice",
        pollKind: "wrongClient",
      })),
      con("already-denied-card", ["already-used"], () => ({
        accessMode: false,
        startBodyKind: "badJson",
        pageActor: "normalUser",
        pageCodeKind: "alreadyDenied",
        doneKind: "deny",
        pollKind: "json",
      })),
    ],
  },
  model: (plan) => evalToyDevice(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        let deviceState: "pending" | "approved" | "denied" | "expired" =
          plan.pageCodeKind === "expired"
            ? "expired"
            : plan.pageCodeKind === "alreadyApproved"
              ? "approved"
              : plan.pageCodeKind === "alreadyDenied"
                ? "denied"
                : "pending";
        let deviceCodeVal = "";
        const session: Session | null =
          plan.pageActor === "adminUser"
            ? { login: "ada", name: "Ada", admin: true }
            : plan.pageActor === "normalUser"
              ? { login: "bo", name: "Bo", admin: true }
              : plan.pageActor === "agent"
                ? {
                    login: "ada",
                    name: "Ada",
                    agent: { id: "g1", login: "ada", label: "x", scope: "documents", docId: null, expires: 0, created: 0, lastUsed: null },
                  }
                : null;

        const platform = {
          secret: "s",
          dev: () => false,
          signIn: plan.accessMode ? { mode: "gate", at: "inside", sso: { idp: "access" } } : { mode: "oauth", apps: {}, origins: {} },
          sessionOf: async () => session,
          directory: { users: { isAdmin: async (l: string) => l === "ada", allowed: async () => true } },
          grants: {
            maxDays: async () => 30,
            startDevice: async () => ({ deviceCode: "dc-1", verifyCode: "vc-1", userCode: "ABCD-EFGH", expiresIn: 600, interval: 5 }),
            findDevice: async (_secret: string, code: string) => {
              if (code !== "vc-1" && code !== "ABCD-EFGH") return null;
              return {
                clientId: "Erga-Bridge.1",
                userCode: "ABCDEFGH",
                challenge: CHALLENGE,
                approveState: "st-dev-1",
                expires: Date.now() + 120_000,
                state: deviceState,
              };
            },
            completeDevice: async (_secret: string, state: string, res: { ok: true; code: string } | { ok: false }) => {
              if (state !== "st-dev-1") return { outcome: "missing" as const };
              if (plan.doneKind === "expiredDevice") {
                deviceState = "expired";
                return { outcome: "expired" as const, clientId: "Erga-Bridge.1" };
              }
              if (res.ok) {
                deviceState = "approved";
                deviceCodeVal = res.code;
                return { outcome: "approved" as const, clientId: "Erga-Bridge.1" };
              }
              deviceState = "denied";
              return { outcome: "denied" as const, clientId: "Erga-Bridge.1" };
            },
            pollDevice: async (_secret: string, dc: string, cid: string) => {
              if (dc !== "dc-1" || cid !== "Erga-Bridge.1") return { status: "invalid" as const };
              if (deviceState === "approved") return { status: "approved" as const, code: deviceCodeVal || "pkce-code" };
              return { status: deviceState };
            },
          },
        } as unknown as Platform;

        let startReq: Request;
        if (plan.startBodyKind === "jsonValid") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: "Erga-Bridge.1", code_challenge: CHALLENGE, code_challenge_method: "S256" }),
          });
        } else if (plan.startBodyKind === "formValid") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: "Erga-Bridge.1", code_challenge: CHALLENGE, code_challenge_method: "S256" }).toString(),
          });
        } else if (plan.startBodyKind === "badChallenge") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: "Erga-Bridge.1", code_challenge: "short", code_challenge_method: "S256" }),
          });
        } else if (plan.startBodyKind === "longClient") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: "a".repeat(201), code_challenge: CHALLENGE, code_challenge_method: "S256" }),
          });
        } else if (plan.startBodyKind === "oversized") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "x".repeat(9000),
          });
        } else if (plan.startBodyKind === "badJson") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{bad",
          });
        } else if (plan.startBodyKind === "wrongMethod") {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: "Erga-Bridge.1", code_challenge: CHALLENGE, code_challenge_method: "plain" }),
          });
        } else {
          startReq = new Request(`${ORIGIN}/oauth/device_authorization`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `__proto__=polluted&constructor=evil&client_id=Erga-Bridge.1&code_challenge=${CHALLENGE}&code_challenge_method=S256`,
          });
        }
        const sResp = await respond(deviceStart, startReq, platform);
        const sJson =
          sResp.status === 404
            ? null
            : ((await sResp.json()) as {
                error?: string;
                device_code?: string;
                user_code?: string;
                verification_uri?: string;
                verification_uri_complete?: string;
                expires_in?: number;
                interval?: number;
              });
        if (sResp.status === 200 && sJson) {
          if (
            sJson.device_code !== "dc-1" ||
            sJson.user_code !== "ABCD-EFGH" ||
            sJson.verification_uri !== `${ORIGIN}/oauth/device` ||
            sJson.verification_uri_complete !== `${ORIGIN}/oauth/device?code=vc-1` ||
            sJson.expires_in !== 600 ||
            sJson.interval !== 5 ||
            sResp.headers.get("cache-control") !== "no-store"
          ) {
            throw new Error("deviceStart response JSON or headers drifted");
          }
        }

        const pQuery =
          plan.pageCodeKind === "empty" ? "" : plan.pageCodeKind === "missing" ? "?user_code=NOPE-NOPE" : "?user_code=ABCD-EFGH";
        const pHeaders = new Headers();
        if (plan.pageActor === "adminUser" || plan.pageActor === "normalUser") {
          pHeaders.set(
            CALLER,
            hdr({
              kind: "person",
              p: "github",
              sub: plan.pageActor === "adminUser" ? "sub-ada" : "sub-bo",
              email: `${plan.pageActor}@example.com`,
              name: plan.pageActor,
              i: NOW_T,
              e: NOW_T / 1000 + 3600,
            })
          );
        } else if (plan.pageActor === "agent") {
          pHeaders.set(CALLER, hdr({ kind: "agent", p: "github", sub: "sub-ada", g: "g1" }));
        }
        const pResp = await respond(devicePage, new Request(`${ORIGIN}/oauth/device${pQuery}`, { headers: pHeaders }), platform);
        const pText = await pResp.text();
        const pageKind =
          pResp.status === 404
            ? "access-404"
            : pResp.status === 302
              ? "sign-in-redirect"
              : pResp.status === 403
                ? "maker-403"
                : pText.includes("wants to act for you")
                  ? "approve-form"
                  : pText.includes("invalid or expired")
                    ? "invalid-code"
                    : pText.includes("Open the sign-in link")
                      ? "code-form"
                      : pText.includes("Sign-in timed out")
                        ? "expired-card"
                        : pText.includes("Already approved")
                          ? "approved-card"
                          : pText.includes("Already denied")
                            ? "denied-card"
                            : "other";

        const dParams = new URLSearchParams();
        if (plan.doneKind === "approve") {
          dParams.set("state", "st-dev-1");
          dParams.set("code", "pkce-code-123");
        } else if (plan.doneKind === "deny") {
          dParams.set("state", "st-dev-1");
          dParams.set("error", "access_denied");
        } else if (plan.doneKind === "bothErrorAndCode") {
          dParams.set("state", "st-dev-1");
          dParams.set("error", "access_denied");
          dParams.set("code", "pkce-code-should-not-win");
        } else if (plan.doneKind === "expiredDevice") {
          dParams.set("state", "st-dev-1");
          dParams.set("code", "pkce-code-late");
        } else if (plan.doneKind === "accessCodeValid") {
          dParams.set("code", "cf-access-code-123");
        } else if (plan.doneKind === "accessCodeControl") {
          dParams.set("code", "bad\ncode");
        } else if (plan.doneKind === "accessCodeLong") {
          dParams.set("code", "a".repeat(513));
        } else if (plan.doneKind === "accessErr") {
          dParams.set("error", "access_denied");
        }
        const dResp = await respond(deviceDone, new Request(`${ORIGIN}${DEVICE_DONE}?${dParams}`, { headers: pHeaders }), platform);
        const dText = await dResp.text();
        const doneKind =
          dResp.status === 302
            ? "sign-in-redirect"
            : dResp.status === 403
              ? "maker-403"
              : dText.includes("<h2>Copy this code")
                ? "access-copy"
                : dText.includes("<h2>Connected</h2>")
                  ? "connected"
                  : dText.includes("<h2>Denied</h2>")
                    ? "denied"
                    : dText.includes("<h2>Sign-in timed out</h2>")
                      ? "timed-out"
                      : "other";

        let pollReq: Request;
        if (plan.pollKind === "json") {
          pollReq = new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ device_code: "dc-1", client_id: "Erga-Bridge.1" }),
          });
        } else if (plan.pollKind === "form") {
          pollReq = new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ device_code: "dc-1", client_id: "Erga-Bridge.1" }).toString(),
          });
        } else if (plan.pollKind === "wrongClient") {
          pollReq = new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ device_code: "dc-1", client_id: "Other.1" }),
          });
        } else {
          pollReq = new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ device_code: "" }),
          });
        }
        const poResp = await respond(devicePoll, pollReq, platform);
        const poJson = poResp.status === 404 ? null : ((await poResp.json()) as { error?: string; code?: string; redirect_uri?: string });
        if (poResp.status === 200 && poJson) {
          if (poJson.redirect_uri !== `${ORIGIN}${DEVICE_DONE}` || poResp.headers.get("cache-control") !== "no-store") {
            throw new Error("devicePoll 200 missing redirect_uri or no-store");
          }
        }

        observe("device", {
          startStatus: sResp.status,
          startError: sJson?.error ?? null,
          pageStatus: pResp.status,
          pageKind,
          doneStatus: dResp.status,
          doneKind,
          pollStatus: poResp.status,
          pollError: poJson?.error ?? null,
          pollHasCode: Boolean(poJson?.code),
        } satisfies DeviceObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("device", evalToyDevice(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "device")?.value as DeviceObs;
    return differs("oauth-device", "device", obs, expected) ?? pass;
  },
});
