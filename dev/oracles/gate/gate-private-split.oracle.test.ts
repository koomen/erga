// Oracle: private-listener split signing key, EC2 `/oauth/authorize` handling (`handlePrivateAuthorize`),
// and CloudFront `agents: "off"` / `privateHost` folding (`x-erga-wire` removal + key isolation).

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { buildFunction, PARTS, partsFor } from "../../../gate/build.ts";
import {
  type AgentMode,
  ASK,
  CALLER,
  type Caller,
  type Config,
  EXCHANGE,
  FORM,
  FRONT,
  open,
  PRIVATE,
  SIGN_IN_DAYS,
  SIGN_IN_DAYS_MAX,
  seal,
  SERVER,
  WIRE,
} from "../../../gate/core.ts";
import { handle, handlePrivateAuthorize, writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { allowsPrivateAgent, privateAgentOf, type SignIn } from "../../../server/identity/mode.ts";
import { gated } from "../../../server/identity/mount.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./private-listener-paths.ts";

const SHELL = "erga.example.com";
const PRIV = "mcp.erga.example.com";
const CONTENT = "pages.example.net";
const TRUSTED = "https://trusted.example.org/cb";
const ALLOWED = "https://allowed.example.org/cb";
const LOOPBACK = "http://127.0.0.1:7777/cb";
const HOSTED = "https://claude.ai/api/mcp/auth_callback";
const EVIL = "https://evil.example.org/cb";
const FRAGMENT = "https://trusted.example.org/cb#frag";

const CF_KEY = "cloudfront-cookie-signing-key-distinct-from-origin-0123456789";
const EC2_KEY = "origin-private-agent-signing-key-distinct-from-cf-9876543210";
const VERIFIER = "v".repeat(48);
const CHALLENGE = await webPort.sha256(VERIFIER);
const CLIENT_ID = "Private-App.a1b2c3";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const PrivateAuthPlan = Schema.Struct({
  agents: Schema.Literals(["off", "bridge", "oauth"]),
  hostKind: Schema.Literals(["shell", "other", "empty-shell"]),
  method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "OPTIONS"]),
  callerKind: Schema.Literals(["none", "person", "person-short", "person-long", "person-no-exp", "person-no-iat", "agent"]),
  site: Schema.Literals(["same-origin", "cross-site", "none"]),
  framed: Schema.Boolean,
  dupQuery: Schema.Boolean,
  redirectKind: Schema.Literals(["trusted", "allowed", "loopback", "hosted", "evil", "fragment"]),
  pkceValid: Schema.Boolean,
  upstreamAsk: Schema.Literals(["none", "code", "code-bad-grant", "deny", "out", "token"]),
  explicitHours: Schema.Boolean,
});
type PrivateAuthPlan = typeof PrivateAuthPlan.Type;

interface PrivateAuthOutcome {
  status: number;
  body: string;
  reached: boolean;
  askPreserved: string | null;
  redirectKind: "none" | "code" | "deny";
  issMatchesPrivate: boolean;
  ec2OpensCode: boolean;
  cfRejectsCode: boolean;
  grantCapHoursOk: boolean;
  privateExchangeOk: boolean;
  cfCodeRejectedByPrivate: boolean;
}

function redirectUrlOf(kind: PrivateAuthPlan["redirectKind"]): string {
  switch (kind) {
    case "trusted":
      return TRUSTED;
    case "allowed":
      return ALLOWED;
    case "loopback":
      return LOOPBACK;
    case "hosted":
      return HOSTED;
    case "evil":
      return EVIL;
    case "fragment":
      return FRAGMENT;
  }
}

function toyPrivateAuth(p: PrivateAuthPlan): PrivateAuthOutcome {
  const base: PrivateAuthOutcome = {
    status: 200,
    body: "ok",
    reached: false,
    askPreserved: null,
    redirectKind: "none",
    issMatchesPrivate: false,
    ec2OpensCode: false,
    cfRejectsCode: false,
    grantCapHoursOk: false,
    privateExchangeOk: false,
    cfCodeRejectedByPrivate: false,
  };
  if (p.dupQuery) return { ...base, status: 400, body: "Bad request" };
  if (p.hostKind != "shell") return { ...base, status: 404, body: "Not found" };
  if (p.callerKind == "agent") return { ...base, status: 403, body: "Not for an agent." };
  if (p.method != "GET" && p.method != "HEAD" && p.method != "POST") return { ...base, status: 405, body: "GET or POST only" };
  if (p.callerKind == "none") return { ...base, status: 401, body: "Sign in first." };
  if (p.method == "POST" && p.site == "cross-site") return { ...base, status: 403, body: "Only this site's own pages may do this." };
  const redirectAllowed =
    p.redirectKind == "trusted" ||
    p.redirectKind == "allowed" ||
    (p.agents != "off" && p.redirectKind == "loopback") ||
    (p.agents == "oauth" && p.redirectKind == "hosted");
  if (!redirectAllowed || !p.pkceValid) return { ...base, status: 400, body: "This authorization request isn't valid." };

  if (p.upstreamAsk == "none") return { ...base, status: 200, reached: true };
  if (p.upstreamAsk == "out") return { ...base, status: 200, reached: true, askPreserved: "out" };
  if (p.upstreamAsk == "token") return { ...base, status: 200, reached: true, askPreserved: "token g7 9999999999" };

  const silent = p.method == "GET" && p.upstreamAsk == "code" && !p.framed;
  if (p.method != "POST" && !silent) return { ...base, status: 200, reached: true };
  if (silent && p.redirectKind != "trusted") return { ...base, status: 200, reached: true };
  if (p.upstreamAsk == "deny") {
    return { ...base, status: 302, body: "", reached: true, redirectKind: "deny", issMatchesPrivate: true };
  }
  if (p.upstreamAsk == "code-bad-grant") {
    return { ...base, status: 200, reached: true };
  }
  return {
    ...base,
    status: 302,
    body: "",
    reached: true,
    redirectKind: "code",
    issMatchesPrivate: true,
    ec2OpensCode: true,
    cfRejectsCode: true,
    grantCapHoursOk: true,
    privateExchangeOk: true,
    cfCodeRejectedByPrivate: true,
  };
}

defineOracle<PrivateAuthPlan, PrivateAuthPlan, PrivateAuthOutcome>({
  id: "gate.private-authorize-split-key",
  owns: ["gate/mounts/web.ts", "gate/agents.ts", "server/identity/mount.ts"],
  law: {
    id: "gate.private-authorize-split-key",
    statement:
      "handlePrivateAuthorize enforces host, duplicate-query, caller, method, CSRF, and redirect/PKCE checks, strips x-erga-gate on code/deny, preserves x-erga-gate: out for CloudFront, and signs private OAuth codes exclusively under the origin's signing key (never CloudFront's cookie key).",
    authority: "gate/mounts/web.ts, gate/agents.ts, server/identity/mount.ts",
  },
  arbitrary: Arbitrary.schema(PrivateAuthPlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 80,
    constructed: [
      con("silent-trusted-off-splits-key", ["code-minted"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person-short",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("post-approve-off-splits-key", ["code-minted"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "POST",
        callerKind: "person",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "allowed",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("post-deny-off", ["deny-redirect"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "POST",
        callerKind: "person",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "allowed",
        pkceValid: true,
        upstreamAsk: "deny",
        explicitHours: true,
      })),
      con("preserves-out-for-cloudfront", ["out-preserved"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "out",
        explicitHours: false,
      })),
      con("rejects-loopback-when-off", ["refused"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "loopback",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("rejects-dup-encoded-query", ["refused"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person",
        site: "same-origin",
        framed: false,
        dupQuery: true,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("rejects-cross-site-post", ["refused"], () => ({
        agents: "bridge",
        hostKind: "shell",
        method: "POST",
        callerKind: "person",
        site: "cross-site",
        framed: false,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("person-no-exp-uses-default-hours", ["code-minted"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person-no-exp",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("empty-shell-fails-closed", ["refused"], () => ({
        agents: "off",
        hostKind: "empty-shell",
        method: "GET",
        callerKind: "person",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("person-no-iat-uses-default-hours", ["code-minted"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person-no-iat",
        site: "same-origin",
        framed: false,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("rejects-framed-silent-get", ["stripped-passthrough"], () => ({
        agents: "off",
        hostKind: "shell",
        method: "GET",
        callerKind: "person-no-exp",
        site: "same-origin",
        framed: true,
        dupQuery: false,
        redirectKind: "trusted",
        pkceValid: true,
        upstreamAsk: "code",
        explicitHours: false,
      })),
      con("strips-bad-grant-ask", ["stripped-passthrough"], () => ({
        agents: "oauth",
        hostKind: "shell",
        method: "POST",
        callerKind: "person-long",
        site: "none",
        framed: false,
        dupQuery: false,
        redirectKind: "hosted",
        pkceValid: true,
        upstreamAsk: "code-bad-grant",
        explicitHours: false,
      })),
    ],
  },
  states: ["refused", "code-minted", "deny-redirect", "out-preserved", "stripped-passthrough"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const nowMs = Date.now();
        const nowS = Math.floor(nowMs / 1000);
        const host = p.hostKind == "other" ? "other.example.com" : SHELL;
        const redirectUri = redirectUrlOf(p.redirectKind);
        const params = new URLSearchParams({
          response_type: "code",
          client_id: CLIENT_ID,
          redirect_uri: redirectUri,
          code_challenge: p.pkceValid ? CHALLENGE : "short",
          code_challenge_method: "S256",
          state: "st-oracle",
        });
        const rawSearch = p.dupQuery ? `${params.toString()}&client%5Fid=Evil.999999` : params.toString();

        let caller: Caller = { kind: "none" };
        let expectedHours = SIGN_IN_DAYS * 24;
        if (p.callerKind == "agent") {
          caller = { kind: "agent", p: "sso", sub: "sub-ada", g: "g1" };
        } else if (p.callerKind == "person") {
          caller = { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowMs, e: nowS + 14 * 24 * 3600 };
          expectedHours = 14 * 24;
        } else if (p.callerKind == "person-short") {
          caller = { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowMs, e: nowS + 6 * 3600 };
          expectedHours = 6;
        } else if (p.callerKind == "person-long") {
          caller = { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowMs, e: nowS + 120 * 24 * 3600 };
          expectedHours = SIGN_IN_DAYS_MAX * 24;
        } else if (p.callerKind == "person-no-exp") {
          caller = { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowMs, e: 0 };
          expectedHours = SIGN_IN_DAYS * 24;
        } else if (p.callerKind == "person-no-iat") {
          caller = { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: 0, e: 10 * 3600 };
          expectedHours = SIGN_IN_DAYS * 24;
        }
        if (p.explicitHours) expectedHours = 48;

        const headers = new Headers();
        headers.set(CALLER, writeCaller(caller, webPort));
        if (p.site != "none") headers.set("sec-fetch-site", p.site);
        if (p.method == "POST") headers.set("origin", p.site == "cross-site" ? "https://evil.example.org" : `https://${host}`);
        if (p.framed) headers.set("sec-fetch-dest", "iframe");

        const req = new Request(`https://${host}/oauth/authorize?${rawSearch}`, { method: p.method, headers });
        const config: Config = {
          key: EC2_KEY,
          shell: p.hostKind == "empty-shell" ? "" : SHELL,
          privateHost: PRIV,
          content: CONTENT,
          https: true,
          open: false,
          idp: {},
          agents: p.agents,
          redirects: [TRUSTED, ALLOWED],
          trustedRedirects: [TRUSTED],
          grantDays: 30,
          ...(p.explicitHours ? { hours: 48 } : {}),
        };

        let reached = false;
        const askValue =
          p.upstreamAsk == "code"
            ? "code g7"
            : p.upstreamAsk == "code-bad-grant"
              ? "code bad!grant"
              : p.upstreamAsk == "deny"
                ? "deny"
                : p.upstreamAsk == "out"
                  ? "out"
                  : p.upstreamAsk == "token"
                    ? "token g7 9999999999"
                    : null;

        const res = await handlePrivateAuthorize(req, config, webPort, async () => {
          reached = true;
          return new Response("ok", { status: 200, headers: askValue ? { [ASK]: askValue } : {} });
        });

        const loc = res.headers.get("location");
        const locUrl = loc ? new URL(loc) : null;
        const code = locUrl?.searchParams.get("code") ?? "";
        const err = locUrl?.searchParams.get("error") ?? "";
        const iss = locUrl?.searchParams.get("iss") ?? "";

        let ec2OpensCode = false;
        let cfRejectsCode = false;
        let grantCapHoursOk = false;
        let privateExchangeOk = false;
        let cfCodeRejectedByPrivate = false;

        if (res.status == 302 && code) {
          const openedEc2 = await open<{ p: string; sub: string; g: string; k: string; r: string; ch: string; u: number }>(
            webPort,
            EC2_KEY,
            "c",
            code,
            nowS
          );
          const openedCf = await open(webPort, CF_KEY, "c", code, nowS);
          ec2OpensCode = !!openedEc2 && openedEc2.g == "g7" && openedEc2.sub == "sub-ada" && openedEc2.r == redirectUri;
          cfRejectsCode = openedCf === null;
          const capHours = Math.min(30 * 24, expectedHours);
          const expectedU = nowS + capHours * 3600;
          grantCapHoursOk = !!openedEc2 && Math.abs(openedEc2.u - expectedU) <= 5;

          const privMount = {
            config: () => config,
            port: webPort,
            exchange: async () => new Response("Not found", { status: 404 }),
            upstream: async () => new Response("ok", { status: 200 }),
          };
          const tokRes = await handle(
            new Request(`https://${PRIV}/oauth/token`, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                code,
                redirect_uri: redirectUri,
                client_id: CLIENT_ID,
                code_verifier: VERIFIER,
              }).toString(),
            }),
            privMount
          );
          if (tokRes.status == 200) {
            const json = (await tokRes.json()) as { access_token?: string };
            const tokEc2 = json.access_token ? await open(webPort, EC2_KEY, "a", json.access_token, nowS) : null;
            const tokCf = json.access_token ? await open(webPort, CF_KEY, "a", json.access_token, nowS) : null;
            privateExchangeOk = !!tokEc2 && tokCf === null;
          }
          const cfSealedCode = await seal(
            webPort,
            CF_KEY,
            "c",
            { p: "sso", sub: "sub-ada", g: "g7", k: CLIENT_ID, r: redirectUri, ch: CHALLENGE, u: nowS + 3600 },
            nowS + 60
          );
          const badTokRes = await handle(
            new Request(`https://${PRIV}/oauth/token`, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                code: cfSealedCode,
                redirect_uri: redirectUri,
                client_id: CLIENT_ID,
                code_verifier: VERIFIER,
              }).toString(),
            }),
            privMount
          );
          cfCodeRejectedByPrivate = badTokRes.status == 400;
        }

        const state = !reached
          ? "refused"
          : res.status == 302 && code
            ? "code-minted"
            : res.status == 302 && err == "access_denied"
              ? "deny-redirect"
              : res.headers.get(ASK) == "out"
                ? "out-preserved"
                : "stripped-passthrough";
        observe("reach", state);

        const outcome: PrivateAuthOutcome = {
          status: res.status,
          body: await res.text(),
          reached,
          askPreserved: res.headers.get(ASK),
          redirectKind: res.status == 302 && code ? "code" : res.status == 302 && err == "access_denied" ? "deny" : "none",
          issMatchesPrivate: res.status == 302 && iss == `https://${PRIV}`,
          ec2OpensCode,
          cfRejectsCode,
          grantCapHoursOk,
          privateExchangeOk,
          cfCodeRejectedByPrivate,
        };
        observe("outcome", outcome);
      },
    },
  ],
  model: toyPrivateAuth,
  check: (_plan, trace, expected) =>
    differs("gate.private-authorize-split-key", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches shared signing key between CloudFront and EC2 private listener",
      law: "gate.private-authorize-split-key",
      history: "silent-trusted-off-splits-key",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as PrivateAuthOutcome), cfRejectsCode: false } } : o
        ),
    },
    {
      name: "catches leaked x-erga-gate header on code redirect",
      law: "gate.private-authorize-split-key",
      history: "post-approve-off-splits-key",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as PrivateAuthOutcome), askPreserved: "code g7" } }
            : o
        ),
    },
  ],
  determinism: true,
});

// ---------------------------------------------------------------- CloudFront folding & key-split law

const CfSplitPlan = Schema.Struct({
  agents: Schema.Literals(["off", "bridge", "oauth"]),
  privateHost: Schema.Boolean,
});
type CfSplitPlan = typeof CfSplitPlan.Type;

const cfBuiltCache = new Map<
  string,
  Promise<{
    reqCode: string;
    respCode: string;
    agentsCode: string | null;
    reqFn: (e: unknown) => Promise<Record<string, any>>;
    respFn: (e: unknown) => Promise<Record<string, any>>;
    agentsFn: ((e: unknown) => Promise<Record<string, any>>) | null;
  }>
>();

function loadBuiltCf(agents: AgentMode, privateHost: boolean) {
  const mutant = (globalThis as { __ergaMutantId?: number }).__ergaMutantId ?? -1;
  const key = `${mutant}:${agents}:${privateHost}`;
  let pending = cfBuiltCache.get(key);
  if (!pending) {
    pending = (async () => {
      const cfg: Omit<Config, "key"> = {
        shell: SHELL,
        content: CONTENT,
        https: true,
        open: false,
        idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email profile" } },
        agents,
        redirects: [TRUSTED, ALLOWED],
        trustedRedirects: [TRUSTED],
        ...(privateHost ? { privateHost: PRIV } : {}),
        hours: 24 * 14,
      };
      const reqCode = await buildFunction("request", cfg);
      const respCode = await buildFunction("response", cfg);
      const agentsCode = agents != "off" ? await buildFunction("agents", cfg) : null;
      const dir = mkdtempSync(join(realpathSync(tmpdir()), "erga-cf-split-oracle-"));
      // Import a local KVS shim so sibling tests using mock.module("cloudfront") never hijack CF_KEY.
      writeFileSync(
        join(dir, "cf-kvs.mjs"),
        `export default { kvs: () => ({ get: async (k) => (k == "key" ? ${JSON.stringify(CF_KEY)} : null) }) };`
      );
      const reqMod = join(dir, "request.mjs");
      const respMod = join(dir, "response.mjs");
      writeFileSync(reqMod, (await buildFunction("request", cfg, true)).replaceAll('"cloudfront"', '"./cf-kvs.mjs"'));
      writeFileSync(respMod, (await buildFunction("response", cfg, true)).replaceAll('"cloudfront"', '"./cf-kvs.mjs"'));
      const reqFn = (await import(reqMod)).handler;
      const respFn = (await import(respMod)).handler;
      let agentsFn: ((e: unknown) => Promise<Record<string, any>>) | null = null;
      if (agents != "off") {
        const agentsMod = join(dir, "agents.mjs");
        writeFileSync(agentsMod, (await buildFunction("agents", cfg, true)).replaceAll('"cloudfront"', '"./cf-kvs.mjs"'));
        agentsFn = (await import(agentsMod)).handler;
      }
      rmSync(dir, { recursive: true, force: true });
      return { reqCode, respCode, agentsCode, reqFn, respFn, agentsFn };
    })();
    cfBuiltCache.set(key, pending);
  }
  return pending;
}

defineOracle<CfSplitPlan, CfSplitPlan, { ok: true }>({
  id: "gate.cloudfront-private-split",
  owns: ["gate/build.ts", "gate/mounts/aws/cloudfront-request.ts", "gate/mounts/aws/cloudfront-response.ts", "gate/core.ts"],
  law: {
    id: "gate.cloudfront-private-split",
    statement:
      "Built CloudFront Functions never embed privateHost or private redirect lists, drop x-erga-wire sealing when agents is off, reject cookies signed with the origin's private key, and enforce /oauth/authorize method and sign-in gates before forwarding.",
    authority: "gate/build.ts, gate/mounts/aws/cloudfront-request.ts, gate/mounts/aws/cloudfront-response.ts",
  },
  arbitrary: Arbitrary.schema(CfSplitPlan),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    constructed: [
      con("off-with-private", ["off:true"], () => ({ agents: "off", privateHost: true })),
      con("off-without-private", ["off:false"], () => ({ agents: "off", privateHost: false })),
      con("bridge-with-private", ["bridge:true"], () => ({ agents: "bridge", privateHost: true })),
      con("bridge-without-private", ["bridge:false"], () => ({ agents: "bridge", privateHost: false })),
      con("oauth-with-private", ["oauth:true"], () => ({ agents: "oauth", privateHost: true })),
      con("oauth-without-private", ["oauth:false"], () => ({ agents: "oauth", privateHost: false })),
    ],
  },
  states: ["off:true", "off:false", "bridge:true", "bridge:false", "oauth:true", "oauth:false"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        observe("reach", `${p.agents}:${p.privateHost}`);
        const { reqCode, respCode, agentsFn, reqFn, respFn } = await loadBuiltCf(p.agents, p.privateHost);
        const partsOk = partsFor(p.agents).length == (p.agents == "off" ? PARTS.length - 1 : PARTS.length);
        const nowS = Math.floor(Date.now() / 1000);
        const cfCookie = await seal(
          webPort,
          CF_KEY,
          "s",
          { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
          nowS + 3600
        );
        const ec2Cookie = await seal(
          webPort,
          EC2_KEY,
          "s",
          { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
          nowS + 3600
        );

        const noPrivHost = !reqCode.includes(PRIV) && !respCode.includes(PRIV);
        const wireFolded = p.agents != "off" || (!reqCode.includes('"w"') && !respCode.includes(WIRE) && !respCode.includes('"w"'));
        const redirectsFolded =
          p.privateHost || p.agents == "off"
            ? !reqCode.includes(TRUSTED) && !respCode.includes(TRUSTED) && (!p.privateHost || !respCode.includes("/oauth/authorize"))
            : reqCode.includes(TRUSTED) && respCode.includes(TRUSTED);

        const docReq = await reqFn({
          context: { requestId: "cf-doc" },
          request: {
            method: "GET",
            uri: "/documents",
            querystring: {},
            headers: { host: { value: SHELL }, "sec-fetch-dest": { value: "document" } },
            cookies: { "__Host-erga": { value: cfCookie } },
          },
        });
        const wireRuntimeOk =
          docReq.statusCode === undefined &&
          !!docReq.headers[CALLER]?.value &&
          (p.agents == "off" ? docReq.headers[WIRE] === undefined : !!docReq.headers[WIRE]?.value);

        const forgedRes = await reqFn({
          context: { requestId: "cf-forged" },
          request: {
            method: "GET",
            uri: "/api/tools/whoami",
            querystring: {},
            headers: { host: { value: SHELL } },
            cookies: { "__Host-erga": { value: ec2Cookie } },
          },
        });
        const forgedRejected = forgedRes.statusCode == 401;

        const unauthAuth = await reqFn({
          context: { requestId: "cf-unauth-auth" },
          request: {
            method: "GET",
            uri: "/oauth/authorize",
            querystring: {},
            headers: { host: { value: SHELL }, "sec-fetch-dest": { value: "document" } },
            cookies: {},
          },
        });
        const unauthOptAuth = await reqFn({
          context: { requestId: "cf-opt-auth" },
          request: {
            method: "OPTIONS",
            uri: "/oauth/authorize",
            querystring: {},
            headers: { host: { value: SHELL } },
            cookies: {},
          },
        });
        const expectAuthOpen = p.agents != "off" || p.privateHost;
        const authGateOk = unauthAuth.statusCode == 302 && unauthOptAuth.statusCode == (expectAuthOpen ? 405 : 401);

        let agentsPartOk = true;
        if (agentsFn) {
          const fPass = await seal(webPort, CF_KEY, "f", {}, nowS + 60);
          const cfReg = (uri: string) =>
            agentsFn({
              context: { requestId: "cf-reg" },
              request: {
                method: "POST",
                uri: "/oauth/register",
                querystring: {},
                headers: {
                  host: { value: SHELL },
                  [EXCHANGE]: { value: fPass },
                  [FORM]: { value: webPort.enc(JSON.stringify({ client_name: "App", redirect_uris: [uri] })) },
                },
                cookies: {},
              },
            });
          const [rLocal, rHosted, rConf] = await Promise.all([
            cfReg("http://127.0.0.1:4321/cb"),
            cfReg("https://claude.ai/api/mcp/auth_callback"),
            cfReg(TRUSTED),
          ]);
          agentsPartOk = rLocal.statusCode == 201 && rHosted.statusCode == (p.agents == "oauth" ? 201 : 400) && rConf.statusCode == 201;
        }

        const outResp = await respFn({
          context: { requestId: "cf-out" },
          request: docReq,
          response: { statusCode: 200, headers: { [ASK]: { value: "out" } }, cookies: {} },
        });
        const outClears =
          !!outResp.cookies?.["__Host-erga"]?.attributes?.includes("Max-Age=0") && outResp.cookies?.["__Host-out"]?.value == "1";

        observe(
          "ok",
          partsOk &&
            noPrivHost &&
            wireFolded &&
            redirectsFolded &&
            wireRuntimeOk &&
            forgedRejected &&
            authGateOk &&
            agentsPartOk &&
            outClears
        );
      },
    },
  ],
  model: () => ({ ok: true as const }),
  check: (plan, trace, expected) =>
    differs(
      "gate.cloudfront-private-split",
      `${plan.agents}:${plan.privateHost}`,
      trace.find((o) => o.checkpoint == "ok")?.value,
      expected.ok
    ) ?? pass,
  calibrations: [
    {
      name: "catches CloudFront leaking x-erga-wire when agents=off",
      law: "gate.cloudfront-private-split",
      history: "off-with-private",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: privateAgentOf & mount.ts fail-closed scope (front/alb only, no Host fallback)
// ============================================================================

const FRONT_KEY = "front-gate-secret-key-at-least-32-chars-0123456789";
const PRIV_KEY = "private-agent-listener-secret-key-32-chars-abcdef";

const ScopePlan = Schema.Struct({
  signInKind: Schema.Literals(["front", "alb", "inside-access", "inside-oidc", "oauth"]),
  hasHost: Schema.Boolean,
  hasKey: Schema.Boolean,
  hasSecret: Schema.Boolean,
  deployAppSet: Schema.Boolean,
  reqHost: Schema.Literals(["shell", "other", "private"]),
  reqKind: Schema.Literals(["private-meta", "front-authorize", "front-other"]),
});
type ScopePlan = typeof ScopePlan.Type;

interface ScopeOutcome {
  allowsPrivate: boolean;
  privateAgentResolved: boolean;
  status: number;
  reachedUpstream: boolean;
}

function makeSignIn(kind: ScopePlan["signInKind"]): SignIn {
  switch (kind) {
    case "front":
      return { mode: "gate", at: "front", key: FRONT_KEY };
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
  const allowsPrivate = p.signInKind == "front" || p.signInKind == "alb";
  const privateAgentResolved = allowsPrivate && p.hasHost && p.hasKey && p.hasSecret;
  if (p.reqKind == "private-meta") {
    if (allowsPrivate) {
      if (p.reqHost == "private" && p.deployAppSet) return { allowsPrivate, privateAgentResolved, status: 200, reachedUpstream: false };
      return { allowsPrivate, privateAgentResolved, status: 404, reachedUpstream: false };
    }
    // With agents="off" and private listener disabled in oauth/inside modes, metadata never answers 200:
    // oauth returns 404; inside-access/inside-oidc return 404 for unknown hosts (when deploy.app is set) or 401 on shell.
    if (p.signInKind == "oauth") return { allowsPrivate, privateAgentResolved, status: 404, reachedUpstream: false };
    const onShell = !p.deployAppSet || p.reqHost == "shell";
    return { allowsPrivate, privateAgentResolved, status: onShell ? 401 : 404, reachedUpstream: false };
  }
  if (p.signInKind != "front") {
    // Only test front-authorize / front-other directly on front mode; other modes return deterministic status.
    return { allowsPrivate, privateAgentResolved, status: -1, reachedUpstream: false };
  }
  if (p.reqKind == "front-other") return { allowsPrivate, privateAgentResolved, status: 200, reachedUpstream: true };
  // front-authorize with priv set:
  if (!p.deployAppSet) return { allowsPrivate, privateAgentResolved, status: 404, reachedUpstream: false };
  if (p.reqHost == "shell") return { allowsPrivate, privateAgentResolved, status: 302, reachedUpstream: true };
  return { allowsPrivate, privateAgentResolved, status: 200, reachedUpstream: true };
}

defineOracle<ScopePlan, ScopePlan, ScopeOutcome>({
  id: "gate.private-listener-scope",
  owns: ["server/identity/mode.ts", "server/identity/mount.ts"],
  law: {
    id: "gate.private-listener-scope",
    statement:
      "The private agent listener activates strictly behind AWS front/alb gates with host, key, and secret, and both :8082 and front /oauth/authorize fail closed (404, never reaching upstream) when deploy.app is unset.",
    authority: "server/identity/mode.ts, server/identity/mount.ts, worker/platform.ts",
  },
  arbitrary: Arbitrary.schema(ScopePlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    constructed: [
      con("front-authorize-fails-closed-no-app", ["fail-closed"], () => ({
        signInKind: "front",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: false,
        reqHost: "shell",
        reqKind: "front-authorize",
      })),
      con("front-authorize-shell-with-app", ["active"], () => ({
        signInKind: "front",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "shell",
        reqKind: "front-authorize",
      })),
      con("front-authorize-other-host-passes-through", ["active"], () => ({
        signInKind: "front",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "other",
        reqKind: "front-authorize",
      })),
      con("private-meta-fails-closed-no-app", ["fail-closed"], () => ({
        signInKind: "front",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: false,
        reqHost: "private",
        reqKind: "private-meta",
      })),
      con("private-meta-alb-active", ["active"], () => ({
        signInKind: "alb",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
        reqKind: "private-meta",
      })),
      con("private-disabled-in-oauth", ["disabled"], () => ({
        signInKind: "oauth",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
        reqKind: "private-meta",
      })),
      con("private-disabled-in-inside-access", ["disabled"], () => ({
        signInKind: "inside-access",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
        reqKind: "private-meta",
      })),
      con("private-disabled-in-inside-oidc", ["disabled"], () => ({
        signInKind: "inside-oidc",
        hasHost: true,
        hasKey: true,
        hasSecret: true,
        deployAppSet: true,
        reqHost: "private",
        reqKind: "private-meta",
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

        if (p.reqKind != "private-meta" && p.signInKind != "front") {
          observe("outcome", { allowsPrivate, privateAgentResolved, status: -1, reachedUpstream: false } satisfies ScopeOutcome);
          return;
        }

        const host = p.reqHost == "private" ? PRIV : p.reqHost == "shell" ? SHELL : "other.example.com";
        const platform = {
          secret: EC2_KEY,
          dev: () => false,
          pagesDomain: () => CONTENT,
          deploy: { version: "v1", domains: [], app: p.deployAppSet ? SHELL : null, deployer: null },
          signIn: { ...signIn, devLogin: null, encryptionKey: null },
          agents: "off" as const,
          oauth: { redirects: [TRUSTED], trustedRedirects: [TRUSTED], privateHost: allowsPrivate ? PRIV : null },
          // Deliberately attach privateAgent even in non-front/alb modes to prove gated() also rejects it.
          privateAgent: { host: PRIV, key: PRIV_KEY },
          directory: {
            users: { byIdentity: async () => null, removed: async () => false },
            config: { get: async () => 14 },
          },
        } as unknown as Platform;

        let reachedUpstream = false;
        const erga = async () => {
          reachedUpstream = true;
          return new Response("ok", { status: 200, headers: p.reqKind == "front-authorize" ? { [ASK]: "code g1" } : {} });
        };

        let req: Request;
        if (p.reqKind == "private-meta") {
          req = new Request(`https://${host}${SERVER}`, { headers: { [PRIVATE]: PRIV_KEY } });
        } else {
          const nowMs = Date.now();
          const nowS = Math.floor(nowMs / 1000);
          const caller: Caller = {
            kind: "person",
            p: "sso",
            sub: "sub-ada",
            email: "ada@example.com",
            name: "Ada",
            i: nowMs,
            e: nowS + 14 * 86400,
          };
          const url =
            p.reqKind == "front-authorize"
              ? `https://${host}/oauth/authorize?response_type=code&client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(TRUSTED)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=s1`
              : `https://${host}/documents`;
          req = new Request(url, {
            method: "GET",
            headers: { [FRONT]: FRONT_KEY, [CALLER]: writeCaller(caller, webPort), "sec-fetch-site": "same-origin" },
          });
        }

        const res = await gated(platform, req, erga);
        observe("outcome", {
          allowsPrivate,
          privateAgentResolved,
          status: res.status,
          reachedUpstream,
        } satisfies ScopeOutcome);
      },
    },
  ],
  model: toyScope,
  check: (plan, trace, expected) =>
    differs(
      "gate.private-listener-scope",
      `${plan.signInKind}:${plan.reqKind}:${plan.reqHost}:app=${plan.deployAppSet}`,
      trace.find((o) => o.checkpoint == "outcome")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "catches /oauth/authorize falling back to request Host when deploy.app is unset",
      law: "gate.private-listener-scope",
      history: "front-authorize-fails-closed-no-app",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as ScopeOutcome), status: 302, reachedUpstream: true } }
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
