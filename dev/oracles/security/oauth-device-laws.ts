// Erga Security Oracle 3: OAuth 2.1 Approval Page & Remote PKCE Callback Card.
// Owns: server/identity/authorize.ts, server/identity/device.ts.

import { Arbitrary, Effect, Schema } from "effect";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { ASK, DEVICE_DONE } from "../../../gate/core.ts";
import {
  alreadyUsedCard,
  authorize,
  cmdBox,
  formatCountdown,
  isBridgeClient,
  parseDeadlineMs,
  timedOutCard,
} from "../../../server/identity/authorize.ts";
import { deviceDone } from "../../../server/identity/device.ts";
import { ScopeError } from "../../../server/identity/grants.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { checkAuthorizeSecurityBoundaries, runRoute } from "./oauth-device-checks.ts";
import { createToyOAuth, toyFormatCountdown, toyParseDeadlineMs } from "./toy.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const ORIGIN = "https://erga.example.com";
const CHALLENGE = "A".repeat(43);
const NOW_T = 1_800_000_000_000;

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
  agentMode: Schema.Literals(["oauth", "bridge", "off"]),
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
    if (model.accessMode || plan.agentMode === "off") {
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
    if (plan.agentMode === "bridge" && step.redirectKind !== "local") {
      out.push({
        status: 400,
        ask: null,
        kind: "bad-400",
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
  owns: ["server/identity/authorize.ts", "server/identity/tokens-page.ts"],
  law: {
    id: "oauth-authorize",
    statement:
      "/oauth/authorize returns 404 in Access mode, 405 on unsupported methods, 403 on cross-origin POST or agent/view callers, 400 on malformed POST body, enforces non-admin scope downgrade, single-use handoff claim, and deadline expiry with zero duplicate grants. Failed grant writes cannot report approval, minting or a changed scope.",
    authority: "server/identity/authorize.ts",
  },
  arbitrary: Arbitrary.schema(AuthzPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("malformed-post-returns-400-not-500", ["malformed-post"], () => ({
        accessMode: false,
        agentMode: "oauth",
        steps: [{ op: "postMalformedBody", actor: "adminUser", deadline: "future", clientKind: "bridge", redirectKind: "local" }],
      })),
      con("approve-once-then-replay-blocked", ["single-use"], () => ({
        accessMode: false,
        agentMode: "oauth",
        steps: [
          { op: "get", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
          { op: "postApproveAdmin", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
          { op: "postApproveAdmin", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "adminUser", deadline: "soon", clientKind: "bridge", redirectKind: "local" },
        ],
      })),
      con("non-admin-cannot-escalate-to-admin-scope", ["no-admin-escalation"], () => ({
        accessMode: false,
        agentMode: "oauth",
        steps: [
          { op: "get", actor: "normalUser", deadline: "future", clientKind: "claude", redirectKind: "https" },
          { op: "postApproveAdmin", actor: "normalUser", deadline: "future", clientKind: "claude", redirectKind: "https" },
        ],
      })),
      con("deny-then-approve-stays-denied", ["deny-single-use"], () => ({
        accessMode: false,
        agentMode: "oauth",
        steps: [
          { op: "postDeny", actor: "normalUser", deadline: "future", clientKind: "generic", redirectKind: "custom" },
          { op: "postApproveDocs", actor: "normalUser", deadline: "future", clientKind: "generic", redirectKind: "custom" },
        ],
      })),
      con("csrf-and-method-and-agent-refused", ["csrf-403", "method-405", "maker-403"], () => ({
        accessMode: false,
        agentMode: "oauth",
        steps: [
          { op: "put", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" },
          { op: "postBadOrigin", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "agent", deadline: "none", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "signedOut", deadline: "none", clientKind: "bridge", redirectKind: "local" },
        ],
      })),
      con("expired-deadline-blocks-approve-and-scope-error", ["expired", "scope-error"], () => ({
        accessMode: false,
        agentMode: "oauth",
        steps: [
          { op: "get", actor: "adminUser", deadline: "expired", clientKind: "bridge", redirectKind: "local" },
          { op: "postApproveDocs", actor: "adminUser", deadline: "expired", clientKind: "bridge", redirectKind: "local" },
          { op: "postScopeError", actor: "adminUser", deadline: "bad", clientKind: "generic", redirectKind: "invalid" },
        ],
      })),
      con("access-mode-404", ["access-mode"], () => ({
        accessMode: true,
        agentMode: "oauth",
        steps: [{ op: "get", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" }],
      })),
      con("agents-off-404", ["agents-off"], () => ({
        accessMode: false,
        agentMode: "off",
        steps: [{ op: "get", actor: "adminUser", deadline: "none", clientKind: "bridge", redirectKind: "local" }],
      })),
      con("agents-bridge-loopback-ok-hosted-400", ["agents-bridge"], () => ({
        accessMode: false,
        agentMode: "bridge",
        steps: [
          { op: "get", actor: "adminUser", deadline: "future", clientKind: "bridge", redirectKind: "local" },
          { op: "get", actor: "adminUser", deadline: "future", clientKind: "claude", redirectKind: "https" },
        ],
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
          agents: plan.agentMode,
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
            make: (_who: unknown, _label: string, opts: { scope: string }) =>
              Effect.suspend(() => {
                if (throwScopeError) return Effect.fail(new ScopeError({ message: "scope refused" }));
                const g = { id: `g-${grantsMade.length + 1}`, scope: opts.scope };
                grantsMade.push(g);
                return Effect.succeed(g);
              }),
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
          let caller: Proven | null = null;
          if (step.actor === "adminUser" || step.actor === "normalUser") {
            caller = {
              kind: "person",
              p: "github",
              sub: step.actor === "adminUser" ? "sub-ada" : "sub-bo",
              email: `${step.actor}@example.com`,
              name: step.actor,
              i: NOW_T,
              e: NOW_T / 1000 + 3600,
            };
          } else if (step.actor === "agent") {
            caller = { kind: "agent", p: "github", sub: "sub-ada", g: "g1" };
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
          const req = new Request(`${ORIGIN}/oauth/authorize?${q}`, { method, headers, body });
          const resp = await runRoute(authorize, caller ? withCaller(req, caller) : req, platform);
          const text = method === "HEAD" ? "" : await resp.text();
          const ask = resp.headers.get(ASK);
          const loc = resp.headers.get("location");
          if (resp.status === 404 && method !== "HEAD" && text !== "Not found") {
            throw new Error("404 body mismatch");
          }
          if (resp.status === 405 && (resp.headers.get("allow") !== "GET, POST" || text !== "GET or POST.")) {
            throw new Error("405 missing Allow: GET, POST or body");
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
        if (
          plan.accessMode &&
          plan.agentMode === "oauth" &&
          plan.steps.length === 1 &&
          plan.steps[0]?.op === "get" &&
          plan.steps[0].actor === "adminUser"
        ) {
          await checkAuthorizeSecurityBoundaries();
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
// Oracle 7: Remote PKCE Callback Card (`server/identity/device.ts`)
// ============================================================================

const DevicePlanSchema = Schema.Struct({
  agentMode: Schema.Literals(["off", "bridge", "oauth"]),
  accessMode: Schema.Boolean,
  actor: Schema.Literals(["adminUser", "normalUser", "agent", "signedOut"]),
  queryKind: Schema.Literals([
    "validCode",
    "maxLenCode",
    "tooLongCode",
    "whitespaceCode",
    "controlCode",
    "trimmedCode",
    "errorOnly",
    "bothErrorAndCode",
    "whitespaceOnlyError",
    "empty",
  ]),
});
type DevicePlan = Schema.Schema.Type<typeof DevicePlanSchema>;

interface DeviceObs {
  readonly status: number;
  readonly kind: string;
  readonly noStore: boolean;
  readonly hasCodeBox: boolean;
}

function evalToyDevice(plan: DevicePlan): DeviceObs {
  if (plan.agentMode === "off") {
    return { status: 404, kind: "off-404", noStore: true, hasCodeBox: false };
  }
  if (plan.actor === "signedOut") {
    return { status: 302, kind: "sign-in-redirect", noStore: false, hasCodeBox: false };
  }
  if (plan.actor === "agent") {
    return { status: 403, kind: "maker-403", noStore: false, hasCodeBox: false };
  }
  if (plan.queryKind === "errorOnly" || plan.queryKind === "bothErrorAndCode") {
    return { status: 200, kind: "denied", noStore: true, hasCodeBox: false };
  }
  if (
    plan.queryKind === "validCode" ||
    plan.queryKind === "maxLenCode" ||
    plan.queryKind === "trimmedCode" ||
    plan.queryKind === "whitespaceOnlyError"
  ) {
    return { status: 200, kind: "copy-code", noStore: true, hasCodeBox: true };
  }
  return { status: 200, kind: "timed-out", noStore: true, hasCodeBox: false };
}

defineOracle<DevicePlan, DevicePlan, DeviceObs>({
  id: "security.oauth-device",
  owns: ["server/identity/device.ts"],
  law: {
    id: "oauth-device",
    statement:
      "GET /oauth/device/done returns 404 no-store when agents=off, requires a signed-in human maker (302 signed out, 403 agent), fails closed when error accompanies code, rejects empty/oversized (>512)/whitespace/control codes, and renders the stateless one-time PKCE copy-code card identically for bridge/oauth and Access deployments.",
    authority: "server/identity/device.ts",
  },
  arbitrary: Arbitrary.schema(DevicePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("done-off-returns-404", ["off-404"], () => ({
        agentMode: "off",
        accessMode: false,
        actor: "adminUser",
        queryKind: "validCode",
      })),
      con("done-error-takes-precedence-over-code", ["done-error-precedence"], () => ({
        agentMode: "bridge",
        accessMode: false,
        actor: "adminUser",
        queryKind: "bothErrorAndCode",
      })),
      con("done-bridge-valid-code", ["bridge-valid"], () => ({
        agentMode: "bridge",
        accessMode: false,
        actor: "normalUser",
        queryKind: "validCode",
      })),
      con("done-access-max-len-code", ["access-max-len"], () => ({
        agentMode: "oauth",
        accessMode: true,
        actor: "adminUser",
        queryKind: "maxLenCode",
      })),
      con("done-too-long-code-rejected", ["too-long"], () => ({
        agentMode: "oauth",
        accessMode: true,
        actor: "adminUser",
        queryKind: "tooLongCode",
      })),
      con("done-control-and-whitespace-rejected", ["ctrl-ws"], () => ({
        agentMode: "bridge",
        accessMode: false,
        actor: "adminUser",
        queryKind: "controlCode",
      })),
      con("done-whitespace-code-rejected", ["ws-code"], () => ({
        agentMode: "oauth",
        accessMode: false,
        actor: "adminUser",
        queryKind: "whitespaceCode",
      })),
      con("done-trimmed-and-ws-error-ok", ["trim-ok"], () => ({
        agentMode: "bridge",
        accessMode: true,
        actor: "normalUser",
        queryKind: "whitespaceOnlyError",
      })),
      con("done-agent-refused-403", ["agent-403"], () => ({
        agentMode: "oauth",
        accessMode: false,
        actor: "agent",
        queryKind: "validCode",
      })),
      con("done-signed-out-302", ["signed-out-302"], () => ({
        agentMode: "bridge",
        accessMode: false,
        actor: "signedOut",
        queryKind: "empty",
      })),
    ],
  },
  model: (plan) => evalToyDevice(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const session: Session | null =
          plan.actor === "adminUser"
            ? { login: "ada", name: "Ada", admin: true }
            : plan.actor === "normalUser"
              ? { login: "bo", name: "Bo", admin: true }
              : plan.actor === "agent"
                ? {
                    login: "ada",
                    name: "Ada",
                    agent: { id: "g1", login: "ada", label: "x", scope: "documents", docId: null, expires: 0, created: 0, lastUsed: null },
                  }
                : null;

        const platform = {
          secret: "s",
          dev: () => false,
          agents: plan.agentMode,
          signIn: plan.accessMode ? { mode: "gate", at: "inside", sso: { idp: "access" } } : { mode: "oauth", apps: {}, origins: {} },
          sessionOf: async () => session,
          directory: { users: { isAdmin: async (l: string) => l === "ada", allowed: async () => true } },
        } as unknown as Platform;

        let pCaller: Proven | null = null;
        if (plan.actor === "adminUser" || plan.actor === "normalUser") {
          pCaller = {
            kind: "person",
            p: "github",
            sub: plan.actor === "adminUser" ? "sub-ada" : "sub-bo",
            email: `${plan.actor}@example.com`,
            name: plan.actor,
            i: NOW_T,
            e: NOW_T / 1000 + 3600,
          };
        } else if (plan.actor === "agent") {
          pCaller = { kind: "agent", p: "github", sub: "sub-ada", g: "g1" };
        }

        const dParams = new URLSearchParams();
        if (plan.queryKind === "validCode") dParams.set("code", "pkce-code-123");
        else if (plan.queryKind === "maxLenCode") dParams.set("code", "a".repeat(512));
        else if (plan.queryKind === "tooLongCode") dParams.set("code", "a".repeat(513));
        else if (plan.queryKind === "whitespaceCode") dParams.set("code", "bad code");
        else if (plan.queryKind === "controlCode") dParams.set("code", "bad\ncode");
        else if (plan.queryKind === "trimmedCode") dParams.set("code", "  trimmed-code  ");
        else if (plan.queryKind === "errorOnly") dParams.set("error", "access_denied");
        else if (plan.queryKind === "bothErrorAndCode") {
          dParams.set("error", "access_denied");
          dParams.set("code", "pkce-code-should-not-win");
        } else if (plan.queryKind === "whitespaceOnlyError") {
          dParams.set("error", "   ");
          dParams.set("code", "ok-code-456");
        }

        const qs = dParams.toString();
        const dReq = new Request(`${ORIGIN}${DEVICE_DONE}${qs ? `?${qs}` : ""}`);
        const dResp = await runRoute(deviceDone, pCaller ? withCaller(dReq, pCaller) : dReq, platform);
        const dText = await dResp.text();
        if (dResp.status === 404 && dText !== "Not found") {
          throw new Error("deviceDone 404 body mismatch");
        }
        if (dResp.status === 403 && dText !== "Only a user, signed in as themselves, can let an app act for them.") {
          throw new Error("deviceDone 403 body mismatch");
        }
        if (dResp.status === 302 && !(dResp.headers.get("location") ?? "").startsWith("/auth/sign-in")) {
          throw new Error("deviceDone 302 missing /auth/sign-in redirect");
        }
        if (dResp.status === 200) {
          if (
            !dText.includes("<title>Approve an agent") ||
            !dText.includes(".copy-cmd") ||
            !dText.includes("<span>Approve an agent</span>")
          ) {
            throw new Error("deviceDone 200 missing title, tokens CSS, or breadcrumb");
          }
          if (dText.includes('id="agent-input"')) {
            throw new Error("deviceDone 200 must omit embedded agent pane");
          }
        }
        if (dResp.status === 200 && plan.queryKind === "trimmedCode" && !dText.includes(">trimmed-code<")) {
          throw new Error("deviceDone did not trim surrounding whitespace from code");
        }
        const kind =
          dResp.status === 404
            ? "off-404"
            : dResp.status === 302
              ? "sign-in-redirect"
              : dResp.status === 403
                ? "maker-403"
                : dText.includes("<h2>Copy this code to your terminal</h2>")
                  ? "copy-code"
                  : dText.includes("<h2>Denied</h2>")
                    ? "denied"
                    : dText.includes("<h2>Sign-in timed out</h2>")
                      ? "timed-out"
                      : "other";

        observe("device", {
          status: dResp.status,
          kind,
          noStore: dResp.headers.get("cache-control") === "no-store",
          hasCodeBox: dText.includes('class="copy-cmd"') && dText.includes("<h1>Approve an agent</h1>"),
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
