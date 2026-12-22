// Oracle: private-listener fail-closed scope (`server/identity/mode.ts`, `server/identity/mount.ts`):
// the private agent listener activates strictly behind AWS ALB gates with host, key, and secret,
// and fails closed (404, never reaching upstream) when `deploy.app` is unset.

import { Arbitrary, Schema } from "effect";
import { ALB_HEADER } from "../../../gate/alb.ts";
import { ASK, PRIVATE, SERVER } from "../../../gate/core.ts";
import { allowsPrivateAgent, privateAgentOf, type SignIn } from "../../../server/identity/mode.ts";
import { gated } from "../../../server/identity/mount.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./private-listener-paths.ts";

const SHELL = "erga.example.com";
const PRIV = "mcp.erga.example.com";
const CONTENT = "pages.example.net";
const SERVICE = "https://service.example.org/cb";
const EC2_KEY = "origin-private-agent-signing-key-distinct-from-alb-9876543210";
const PRIV_KEY = "private-agent-listener-secret-key-32-chars-abcdef";
const ALB_SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef";

let albJwtPromise: Promise<{ ask: typeof fetch; jwt: string }> | null = null;
function albJwtFixture() {
  return (albJwtPromise ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
    const pem = `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----\n`;
    const ask = (async () => new Response(pem, { status: 200 })) as unknown as typeof fetch;
    const head = Buffer.from(
      JSON.stringify({
        alg: "ES256",
        kid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        signer: ALB_SIGNER,
        iss: "https://idp.example.com",
        client: "cid-1",
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "sub-ada", email: "ada@example.com", email_verified: true, name: "Ada" })).toString(
      "base64url"
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`))
    );
    return { ask, jwt: `${head}.${body}.${Buffer.from(sig).toString("base64url")}` };
  })());
}

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const ScopePlan = Schema.Struct({
  signInKind: Schema.Literals(["alb", "inside-access", "inside-oidc", "oauth"]),
  hasHost: Schema.Boolean,
  hasKey: Schema.Boolean,
  hasSecret: Schema.Boolean,
  deployAppSet: Schema.Boolean,
  reqHost: Schema.Literals(["shell", "other", "private"]),
});
type ScopePlan = typeof ScopePlan.Type;

interface ScopeOutcome {
  allowsPrivate: boolean;
  privateAgentResolved: boolean;
  status: number;
  reachedUpstream: boolean;
  albAuthGatedByPriv: boolean;
}

function makeSignIn(kind: ScopePlan["signInKind"]): SignIn {
  switch (kind) {
    case "alb":
      return {
        mode: "gate",
        at: "alb",
        alb: {
          signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
          issuer: "https://idp.example.com",
          client: "cid-1",
        },
      };
    case "inside-access":
      return { mode: "gate", at: "inside", sso: { idp: "access", exchange: async () => null, access: async () => null } };
    case "inside-oidc":
      return {
        mode: "gate",
        at: "inside",
        sso: {
          idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid-1", scope: "openid" } },
          exchange: async () => null,
        },
      };
    case "oauth":
      return {
        mode: "oauth",
        apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
        origins: { github: null, google: null },
        issuer: null,
      };
  }
}

function toyScope(p: ScopePlan): ScopeOutcome {
  const allowsPrivate = p.signInKind == "alb";
  const privateAgentResolved = allowsPrivate && p.hasHost && p.hasKey && p.hasSecret;
  if (allowsPrivate) {
    if (p.reqHost == "private" && p.deployAppSet)
      return { allowsPrivate, privateAgentResolved, status: 200, reachedUpstream: false, albAuthGatedByPriv: true };
    return { allowsPrivate, privateAgentResolved, status: 404, reachedUpstream: false, albAuthGatedByPriv: true };
  }
  if (p.signInKind == "oauth")
    return { allowsPrivate, privateAgentResolved, status: 404, reachedUpstream: false, albAuthGatedByPriv: true };
  const onShell = !p.deployAppSet || p.reqHost == "shell";
  return { allowsPrivate, privateAgentResolved, status: onShell ? 401 : 404, reachedUpstream: false, albAuthGatedByPriv: true };
}

defineOracle<ScopePlan, ScopePlan, ScopeOutcome>({
  id: "gate.private-listener-scope",
  owns: ["server/identity/mode.ts", "server/identity/mount.ts"],
  law: {
    id: "gate.private-listener-scope",
    statement:
      "The private agent listener activates strictly behind AWS ALB gates with host, key, and secret, and fails closed (404, never reaching upstream) when deploy.app is unset or the Host does not match privateHost.",
    authority: "server/identity/mode.ts, server/identity/mount.ts, worker/platform.ts",
  },
  arbitrary: Arbitrary.schema(ScopePlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    constructed: [
      con("private-meta-fails-closed-no-app", ["fail-closed"], () => ({
        signInKind: "alb",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: false,
        reqHost: "private",
      })),
      con("private-meta-alb-active", ["active"], () => ({
        signInKind: "alb",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
      })),
      con("private-meta-alb-other-host-404", ["active"], () => ({
        signInKind: "alb",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "other",
      })),
      con("private-disabled-in-oauth", ["disabled"], () => ({
        signInKind: "oauth",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
      })),
      con("private-disabled-in-inside-access", ["disabled"], () => ({
        signInKind: "inside-access",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
      })),
      con("private-disabled-in-inside-oidc", ["disabled"], () => ({
        signInKind: "inside-oidc",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
      })),
    ],
  },
  states: ["active", "fail-closed", "disabled"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const signIn = makeSignIn(p.signInKind);
        const allowsPrivate = allowsPrivateAgent(signIn);
        const resolved = privateAgentOf(signIn, p.hasHost ? PRIV : null, p.hasKey ? PRIV_KEY : "", p.hasSecret ? EC2_KEY : undefined);
        const privateAgentResolved = resolved != null && resolved.host == PRIV && resolved.key == PRIV_KEY;

        const state = !allowsPrivate ? "disabled" : !p.deployAppSet ? "fail-closed" : "active";
        observe("reach", state);

        const host = p.reqHost == "private" ? PRIV : p.reqHost == "shell" ? SHELL : "other.example.com";
        const platform = {
          secret: EC2_KEY,
          dev: () => false,
          pagesDomain: () => CONTENT,
          deploy: { version: "v1", domains: [], app: p.deployAppSet ? SHELL : null, deployer: null },
          signIn: { ...signIn, devLogin: null, encryptionKey: null },
          agents: "off" as const,
          oauth: { redirects: [], privateHost: allowsPrivate ? PRIV : null },
          // Deliberately attach privateAgent even in non-alb modes to prove gated() also rejects it.
          privateAgent: { host: PRIV, key: PRIV_KEY },
          directory: {
            users: { byIdentity: async () => null, removed: async () => false },
            config: { get: async () => 14 },
            connectedAgent: async () => SERVICE,
          },
        } as unknown as Platform;

        let reachedUpstream = false;
        const erga = async () => {
          reachedUpstream = true;
          return new Response("ok", { status: 200 });
        };

        const req = new Request(`https://${host}${SERVER}`, { headers: { [PRIVATE]: PRIV_KEY } });
        const res = await gated(platform, req, erga);

        // Verify ALB /oauth/authorize activates iff `priv` (`platform.privateAgent`) is configured, never from `oauth.privateHost` alone.
        let albAuthGatedByPriv = true;
        if (p.signInKind == "alb" && p.reqHost == "shell" && p.deployAppSet) {
          const { ask, jwt } = await albJwtFixture();
          const authUrl = `https://${SHELL}/oauth/authorize?response_type=code&client_id=A.1&redirect_uri=${encodeURIComponent(SERVICE)}&code_challenge=${"a".repeat(43)}&code_challenge_method=S256&state=s1`;
          const albPlatBase = { ...platform, signIn: { ...platform.signIn, ask } } as unknown as Platform;
          const noPrivRes = await gated(
            { ...albPlatBase, privateAgent: null },
            new Request(authUrl, { headers: { [ALB_HEADER]: jwt } }),
            erga
          );
          const withPrivRes = await gated(
            albPlatBase,
            new Request(authUrl, { headers: { [ALB_HEADER]: jwt } }),
            async () => new Response("ok", { status: 200, headers: { [ASK]: "code g1" } })
          );
          const loc = withPrivRes.headers.get("location") ?? "";
          albAuthGatedByPriv =
            noPrivRes.status == 404 &&
            withPrivRes.status == 302 &&
            loc.startsWith(`${SERVICE}?`) &&
            new URL(loc).searchParams.get("iss") == `https://${PRIV}`;
        }

        observe("outcome", {
          allowsPrivate,
          privateAgentResolved,
          status: res.status,
          reachedUpstream,
          albAuthGatedByPriv,
        } satisfies ScopeOutcome);
      },
    },
  ],
  model: toyScope,
  check: (plan, trace, expected) =>
    differs(
      "gate.private-listener-scope",
      `${plan.signInKind}:${plan.reqHost}:app=${plan.deployAppSet}`,
      trace.find((o) => o.checkpoint == "outcome")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "catches private listener falling back to request Host when deploy.app is unset",
      law: "gate.private-listener-scope",
      history: "private-meta-fails-closed-no-app",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as ScopeOutcome), status: 200, reachedUpstream: false } }
            : o
        ),
    },
    {
      name: "catches private listener enabling in oauth mode",
      law: "gate.private-listener-scope",
      history: "private-disabled-in-oauth",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as ScopeOutcome), allowsPrivate: true, privateAgentResolved: true } }
            : o
        ),
    },
  ],
  determinism: true,
});
