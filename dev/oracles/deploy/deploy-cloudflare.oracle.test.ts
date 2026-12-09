// Oracles for deploy/hosts/cloudflare/:
//   1. `deploy.cloudflare.access-apps` (owns: deploy/hosts/cloudflare/access.ts):
//      Differential real-vs-toy law against a strict full-replacement Cloudflare PUT /access/apps/<id>
//      server model: ensures Managed OAuth + DCR (720h/15m grants, preserving extra allowed_uris and adding
//      /oauth/device/done), preserves every existing app field (allowed_idps, oauth_configuration, tags,
//      cookie/redirect flags, reusable policies) across EVERY PUT (including --recheck-hours session_duration
//      updates), narrows the open-paths Bypass app strictly to ACCESS_OPEN with an everyone bypass policy,
//      guarantees idempotence (zero writes on repeat), rejects missing/mismatched Zero Trust teams and unknown
//      explicit AUDs, and warns when session_duration != 24h without explicit hours.
//   2. `deploy.cloudflare.bindings` (owns: deploy/hosts/cloudflare/deployer/bindings.ts):
//      Differential real-vs-toy law for TARGET_KINDS classification, kebab/camel -> snake_case Cloudflare
//      binding conversion, releaseBindings filtering, passedBinding lookup, and fail-closed bindingsProblem.

import { Arbitrary, Schema } from "effect";
import type { BuiltBinding, Release } from "../../../deploy/deployer/release-format.ts";
import { type AccessApp, accessBypassDomains, accessOAuthConfig, ensureAccessApps } from "../../../deploy/hosts/cloudflare/access.ts";
import {
  bindingsProblem,
  cloudflareBinding,
  passedBinding,
  releaseBindings,
  TARGET_KINDS,
} from "../../../deploy/hosts/cloudflare/deployer/bindings.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { ACCESS_OPEN, DEVICE_DONE } from "../../../gate/core.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./cloudflare-account-steps.ts";
import "./cloudflare-deployer-core.ts";
import "./cloudflare-pipeline-deployer.ts";
import "./cloudflare-store-api.ts";
import "./cloudflare-worker-deployer.ts";

// ============================================================================
// Law 1: deploy/hosts/cloudflare/access.ts (strict full-replacement PUT model)
// ============================================================================

const HostSchema = Schema.Literals(["erga.example.com", "Docs.Example.Net"]);
const ExistingMainKindSchema = Schema.Literals([
  "none",
  "oauthDisabled",
  "oauthDisabledDcrOn",
  "oauthNoLocalhost",
  "oauthPartialDcr",
  "oauthReady",
  "oauthReadyExtraUri",
]);
const ExistingBypassKindSchema = Schema.Literals(["none", "legacyWide", "missingDomains", "exact"]);
const HoursOptSchema = Schema.Literals([0, 8, 24, 48]);

const AccessScenarioSchema = Schema.Struct({
  host: HostSchema,
  orgTeam: Schema.Literals(["acme", ""]),
  reqTeam: Schema.Literals(["", "acme", "wrong-team"]),
  existingMain: ExistingMainKindSchema,
  explicitAud: Schema.Literals(["none", "match", "missing"]),
  existingDuration: Schema.Literals(["", "12h", "24h", "48h"]),
  hours: HoursOptSchema,
  hasIdps: Schema.Boolean,
  hasReusablePolicy: Schema.Boolean,
  hasNonReusablePolicy: Schema.Boolean,
  hasExtraFlags: Schema.Boolean,
  existingBypass: ExistingBypassKindSchema,
  matchBySelfHostedAlias: Schema.Boolean,
});
type AccessScenario = typeof AccessScenarioSchema.Type;

interface AccessOutcome {
  readonly error: string | null;
  readonly mainCreated: boolean;
  readonly mainUpdated: boolean;
  readonly bypassCreated: boolean;
  readonly bypassUpdated: boolean;
  readonly needsAllowPolicy: boolean;
  readonly mainType: string | null;
  readonly mainOAuthEnabled: boolean;
  readonly mainGrantDurations: readonly [string, string] | null;
  readonly mainAllowedUris: readonly string[];
  readonly mainDuration: string | null;
  readonly mainIdps: readonly string[] | null;
  readonly mainTags: readonly string[] | null;
  readonly mainDefaultsAndFlagsOk: boolean;
  readonly mainReusablePoliciesKept: boolean;
  readonly bypassDomains: readonly string[] | null;
  readonly bypassDestsOk: boolean;
  readonly bypassDefaultsOk: boolean;
  readonly bypassIdps: readonly string[] | null;
  readonly bypassHasEveryonePolicy: boolean;
  readonly notedNonDefaultDuration: boolean;
  readonly secondRunWrites: number;
}

const EXISTING_AUD = "e".repeat(64);
const MISSING_AUD = "9".repeat(64);
const EXTRA_URI = "https://claude.ai/api/mcp/auth_callback";

function buildInitialApps(s: AccessScenario): AccessApp[] {
  const host = s.host.toLowerCase();
  // Always seed distractor apps (different type + different host) to verify lookup filters.
  const apps: AccessApp[] = [
    { id: "distractor-saas", name: "saas", type: "saas", aud: "d".repeat(64), domain: `${host}/api/health` },
    { id: "distractor-other", name: "other", type: "self_hosted", aud: "c".repeat(64), domain: "other.example.com" },
  ];
  if (s.existingMain != "none") {
    const policies = [
      ...(s.hasReusablePolicy
        ? [
            { id: "pol-reusable", decision: "allow", reusable: true, precedence: 7 },
            { id: "pol-reusable-noprec", decision: "allow", reusable: true },
          ]
        : []),
      ...(s.hasNonReusablePolicy ? [{ id: "pol-inline", decision: "allow", reusable: false, precedence: 1 }] : []),
    ];
    const done = `https://${host}${DEVICE_DONE}`;
    const oauth_configuration =
      s.existingMain == "oauthDisabled"
        ? {
            enabled: false,
            dynamic_client_registration: {
              enabled: false,
              allowed_uris: [EXTRA_URI],
              allow_any_on_localhost: false,
              allow_any_on_loopback: false,
            },
          }
        : s.existingMain == "oauthDisabledDcrOn"
          ? {
              enabled: false,
              dynamic_client_registration: {
                enabled: true,
                allowed_uris: [done],
                allow_any_on_localhost: true,
                allow_any_on_loopback: true,
              },
            }
          : s.existingMain == "oauthNoLocalhost"
            ? {
                enabled: true,
                dynamic_client_registration: {
                  enabled: true,
                  allowed_uris: [done],
                  allow_any_on_localhost: false,
                  allow_any_on_loopback: true,
                },
              }
            : s.existingMain == "oauthPartialDcr"
              ? {
                  enabled: true,
                  dynamic_client_registration: {
                    enabled: true,
                    allowed_uris: [done],
                    allow_any_on_localhost: true,
                    allow_any_on_loopback: false,
                  },
                }
              : s.existingMain == "oauthReady"
                ? accessOAuthConfig(host)
                : accessOAuthConfig(host, [EXTRA_URI]);
    const mainDomain = s.matchBySelfHostedAlias ? `alias-${host}` : host;
    apps.push({
      id: "app-main-1",
      name: host,
      type: "self_hosted",
      aud: EXISTING_AUD,
      domain: mainDomain,
      ...(s.matchBySelfHostedAlias ? { self_hosted_domains: [mainDomain, host] } : s.hasExtraFlags ? { self_hosted_domains: [host] } : {}),
      ...(s.hasIdps ? { allowed_idps: ["idp-1", "idp-2"] } : {}),
      ...(s.existingDuration ? { session_duration: s.existingDuration } : {}),
      ...(s.hasExtraFlags
        ? {
            tags: ["prod", "erga"],
            destinations: [{ type: "public", uri: host }],
            app_launcher_visible: true,
            auto_redirect_to_identity: true,
            enable_binding_cookie: true,
            http_only_cookie_attribute: false,
            same_site_cookie_attribute: "strict",
            options_preflight_bypass: true,
            eager_redirect_cookie_setting: true,
          }
        : {}),
      policies,
      oauth_configuration,
    });
  }
  if (s.existingBypass != "none") {
    const exactDomains = ACCESS_OPEN.map((p) => `${host}${p}`);
    const domains =
      s.existingBypass == "exact" ? exactDomains : [`${host}/_edge/vouch`, `${host}/mcp`, `${host}/oauth/token`, `${host}/api/health`];
    apps.push({
      id: "app-bypass-1",
      name: `${host} open paths`,
      type: "self_hosted",
      aud: "b".repeat(64),
      domain: s.matchBySelfHostedAlias && s.existingBypass == "legacyWide" ? "alias-bypass.example.com" : domains[0]!,
      ...(s.existingBypass == "missingDomains" ? {} : { self_hosted_domains: domains }),
      destinations: domains.map((uri) => ({ type: "public", uri })),
      app_launcher_visible: false,
      session_duration: "24h",
      http_only_cookie_attribute: true,
      ...(s.hasIdps ? { allowed_idps: ["idp-1", "idp-2"] } : {}),
      policies: [{ id: "pol-bypass", decision: "bypass", reusable: true, precedence: 1, include: [{ everyone: {} }] } as never],
    });
  }
  return apps;
}

/**
 * Strict Cloudflare Access API server:
 * - PUT /access/apps/<id> REPLACES all mutable fields with `body` (omitted fields like oauth_configuration,
 *   allowed_idps, tags, or reusable policies are lost, matching real Cloudflare PUT semantics).
 * - Rejects raw bodies containing explicit `undefined` properties (serialized vs absent check) or non-reusable
 *   policies sent in PUT `policies`.
 */
function makeStrictCfAccessServer(orgTeam: string, initialApps: AccessApp[]) {
  const apps: AccessApp[] = initialApps.map((a) => structuredClone(a));
  const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  let seq = 0;

  const ok = (result: unknown) =>
    new Response(JSON.stringify({ success: true, errors: [], result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input == "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/client\/v4\/accounts\/[^/]+/, "");
    const raw = init?.body ? String(init.body) : "";
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (method != "GET") writes.push({ method, path, body });

    if (method == "GET" && path == "/access/organizations") {
      return ok(orgTeam ? { auth_domain: `${orgTeam}.cloudflareaccess.com` } : {});
    }
    if (method == "GET" && path == "/access/apps") {
      return ok(apps.map((a) => structuredClone(a)));
    }
    if (method == "POST" && path == "/access/apps") {
      const id = `new-app-${++seq}`;
      const aud = `${seq}`.repeat(64).slice(0, 64);
      const created = { id, aud, policies: [], ...structuredClone(body) } as unknown as AccessApp;
      apps.push(created);
      return ok(structuredClone(created));
    }
    const appPut = /^\/access\/apps\/([^/]+)$/.exec(path);
    if (method == "PUT" && appPut) {
      const idx = apps.findIndex((a) => a.id == appPut[1]);
      if (idx < 0) return new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
      const prev = apps[idx]!;
      const prevPols = prev.policies ?? [];
      const bodyPols = Array.isArray(body.policies)
        ? (body.policies as { id: string; precedence?: number }[]).map((ref) => {
            const found = prevPols.find((p) => p.id == ref.id);
            if (!found?.reusable) throw new Error(`PUT sent non-reusable policy ${ref.id}`);
            if (typeof ref.precedence != "number" || ref.precedence < 1) throw new Error(`PUT sent bad precedence ${ref.precedence}`);
            return { ...found, precedence: ref.precedence };
          })
        : [];
      const inlinePols = prevPols.filter((p) => !p.reusable);
      const replaced = {
        id: prev.id,
        aud: prev.aud,
        ...structuredClone(body),
        policies: [...inlinePols, ...bodyPols],
      } as unknown as AccessApp;
      apps[idx] = replaced;
      return ok(structuredClone(replaced));
    }
    const polPost = /^\/access\/apps\/([^/]+)\/policies$/.exec(path);
    if (method == "POST" && polPost) {
      const app = apps.find((a) => a.id == polPost[1]);
      if (!app) return new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
      const pol = { id: `pol-${++seq}`, ...structuredClone(body) };
      app.policies = [...(app.policies ?? []), pol as NonNullable<AccessApp["policies"]>[number]];
      return ok(pol);
    }
    return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }), { status: 404 });
  }) as typeof fetch;

  return { cf: new Cloudflare("test-token", fetcher), apps, writes };
}

function specAccessOutcome(s: AccessScenario): AccessOutcome {
  const host = s.host.toLowerCase();
  const empty: AccessOutcome = {
    error: null,
    mainCreated: false,
    mainUpdated: false,
    bypassCreated: false,
    bypassUpdated: false,
    needsAllowPolicy: false,
    mainType: null,
    mainOAuthEnabled: false,
    mainGrantDurations: null,
    mainAllowedUris: [],
    mainDuration: null,
    mainIdps: null,
    mainTags: null,
    mainDefaultsAndFlagsOk: true,
    mainReusablePoliciesKept: true,
    bypassDomains: null,
    bypassDestsOk: true,
    bypassDefaultsOk: true,
    bypassIdps: null,
    bypassHasEveryonePolicy: false,
    notedNonDefaultDuration: false,
    secondRunWrites: 0,
  };
  if (!s.orgTeam) return { ...empty, error: "The Cloudflare account has no Zero Trust team configured yet." };
  if (s.reqTeam && s.reqTeam != s.orgTeam) {
    return { ...empty, error: `This Cloudflare account's Zero Trust team is ${s.orgTeam}, not ${s.reqTeam}.` };
  }
  const aud = s.explicitAud == "match" ? EXISTING_AUD : s.explicitAud == "missing" ? MISSING_AUD : undefined;
  const hasMain = s.existingMain != "none";
  if (aud && (!hasMain || aud != EXISTING_AUD)) {
    return { ...empty, error: `No Cloudflare Access application in team ${s.orgTeam} has Audience tag ${aud}.` };
  }

  const mainCreated = !hasMain;
  const oauthNeedsUpdate =
    s.existingMain == "oauthDisabled" ||
    s.existingMain == "oauthDisabledDcrOn" ||
    s.existingMain == "oauthNoLocalhost" ||
    s.existingMain == "oauthPartialDcr";
  const effectiveBeforeHours = oauthNeedsUpdate ? s.existingDuration || "24h" : s.existingDuration;
  const hoursNeedUpdate = hasMain && s.hours > 0 && effectiveBeforeHours != `${s.hours}h`;
  const mainUpdated = hasMain && (oauthNeedsUpdate || hoursNeedUpdate);
  const wantDuration = mainCreated ? `${s.hours || 24}h` : hoursNeedUpdate ? `${s.hours}h` : effectiveBeforeHours || null;

  const extraUris = s.existingMain == "oauthReadyExtraUri" || s.existingMain == "oauthDisabled" ? [EXTRA_URI] : [];
  const mainAllowedUris = [...extraUris, `https://${host}${DEVICE_DONE}`];
  const bypassCreated = s.existingBypass == "none";
  const bypassUpdated = s.existingBypass == "legacyWide" || s.existingBypass == "missingDomains";
  const notedNonDefaultDuration = !s.hours && Boolean(wantDuration) && wantDuration != "24h";
  const mainIdps = hasMain && s.hasIdps ? ["idp-1", "idp-2"] : null;
  const bypassIdps = s.existingBypass != "none" ? (s.hasIdps ? ["idp-1", "idp-2"] : null) : mainIdps;

  return {
    error: null,
    mainCreated,
    mainUpdated,
    bypassCreated,
    bypassUpdated,
    needsAllowPolicy: mainCreated,
    mainType: "self_hosted",
    mainOAuthEnabled: true,
    mainGrantDurations: ["720h", "15m"],
    mainAllowedUris,
    mainDuration: wantDuration,
    mainIdps,
    mainTags: hasMain && s.hasExtraFlags ? ["prod", "erga"] : null,
    mainDefaultsAndFlagsOk: true,
    mainReusablePoliciesKept: true,
    bypassDomains: ACCESS_OPEN.map((p) => `${host}${p}`),
    bypassDestsOk: true,
    bypassDefaultsOk: true,
    bypassIdps,
    bypassHasEveryonePolicy: true,
    notedNonDefaultDuration,
    secondRunWrites: 0,
  };
}

async function driveRealAccess(s: AccessScenario, observe: (cp: string, v: unknown) => void): Promise<void> {
  const host = s.host.toLowerCase();
  const srv = makeStrictCfAccessServer(s.orgTeam, buildInitialApps(s));
  const lines: string[] = [];
  const aud = s.explicitAud == "match" ? EXISTING_AUD : s.explicitAud == "missing" ? MISSING_AUD : undefined;
  const opts = {
    host: s.host,
    ...(s.reqTeam ? { team: s.reqTeam } : {}),
    ...(aud ? { aud } : {}),
    ...(s.hours ? { hours: s.hours } : {}),
    print: (l: string) => lines.push(l),
  };

  try {
    const res = await ensureAccessApps(srv.cf, "acct-1", opts);
    const main = srv.apps.find((a) => a.id == res.mainId)!;
    const bypass = srv.apps.find((a) => a.id == res.bypassId)!;
    const wantBypass = accessBypassDomains(host);
    if (JSON.stringify(bypass.self_hosted_domains) != JSON.stringify(wantBypass)) {
      throw new Error("bypass domains diverged from accessBypassDomains(host)");
    }
    const dcr = main.oauth_configuration?.dynamic_client_registration;
    const grant = main.oauth_configuration?.grant;

    let mainDefaultsAndFlagsOk = true;
    if (s.existingMain == "none") {
      mainDefaultsAndFlagsOk =
        JSON.stringify(main.self_hosted_domains) == JSON.stringify([host]) &&
        JSON.stringify(main.destinations) == JSON.stringify([{ type: "public", uri: host }]) &&
        main.app_launcher_visible === false &&
        main.http_only_cookie_attribute === true &&
        main.same_site_cookie_attribute === "lax";
    } else if (s.hasExtraFlags) {
      mainDefaultsAndFlagsOk =
        main.app_launcher_visible === true &&
        main.auto_redirect_to_identity === true &&
        main.enable_binding_cookie === true &&
        main.http_only_cookie_attribute === false &&
        main.same_site_cookie_attribute === "strict" &&
        main.options_preflight_bypass === true &&
        main.eager_redirect_cookie_setting === true &&
        JSON.stringify(main.destinations) == JSON.stringify([{ type: "public", uri: host }]);
    } else if (res.mainUpdated) {
      const wantDomains = s.matchBySelfHostedAlias ? [`alias-${host}`, host] : [host];
      mainDefaultsAndFlagsOk =
        JSON.stringify(main.self_hosted_domains) == JSON.stringify(wantDomains) &&
        JSON.stringify(main.destinations) == JSON.stringify(wantDomains.map((uri) => ({ type: "public", uri }))) &&
        main.app_launcher_visible === false &&
        main.http_only_cookie_attribute === true &&
        !("tags" in main) &&
        !("same_site_cookie_attribute" in main);
    }

    const mainReusablePoliciesKept =
      s.existingMain == "none" || !s.hasReusablePolicy
        ? true
        : (main.policies ?? []).some((p) => p.id == "pol-reusable" && p.reusable && p.precedence == 7) &&
          (main.policies ?? []).some((p) => p.id == "pol-reusable-noprec" && p.reusable && (!res.mainUpdated || p.precedence == 2));

    const bypassDestsOk = JSON.stringify(bypass.destinations) == JSON.stringify(wantBypass.map((uri) => ({ type: "public", uri })));
    const bypassDefaultsOk =
      bypass.type == "self_hosted" &&
      bypass.app_launcher_visible === false &&
      bypass.session_duration == "24h" &&
      bypass.http_only_cookie_attribute === true;
    const bypassHasEveryonePolicy = (bypass.policies ?? []).some((p) => {
      const inc = (p as { include?: { everyone?: unknown }[] }).include;
      return p.decision == "bypass" && Array.isArray(inc) && inc.some((r) => r && "everyone" in r);
    });

    // Repeat run MUST be completely idempotent (0 writes).
    const writesBefore = srv.writes.length;
    await ensureAccessApps(srv.cf, "acct-1", { ...opts, aud: res.aud });
    const secondRunWrites = srv.writes.length - writesBefore;

    observe("outcome", {
      error: null,
      mainCreated: res.mainCreated,
      mainUpdated: res.mainUpdated,
      bypassCreated: res.bypassCreated,
      bypassUpdated: res.bypassUpdated,
      needsAllowPolicy: res.needsAllowPolicy,
      mainType: main.type,
      mainOAuthEnabled: Boolean(
        main.oauth_configuration?.enabled && dcr?.enabled && dcr?.allow_any_on_localhost && dcr?.allow_any_on_loopback
      ),
      mainGrantDurations: grant ? [grant.session_duration, grant.access_token_lifetime] : null,
      mainAllowedUris: dcr?.allowed_uris ?? [],
      mainDuration: main.session_duration ?? null,
      mainIdps: main.allowed_idps ?? null,
      mainTags: main.tags ?? null,
      mainDefaultsAndFlagsOk,
      mainReusablePoliciesKept,
      bypassDomains: bypass.self_hosted_domains ?? null,
      bypassDestsOk,
      bypassDefaultsOk,
      bypassIdps: bypass.allowed_idps ?? null,
      bypassHasEveryonePolicy,
      notedNonDefaultDuration: lines.some((l) => l.includes("NOTE: the session of")),
      secondRunWrites,
    } satisfies AccessOutcome);
  } catch (e) {
    observe("outcome", {
      error: e instanceof Error ? e.message : String(e),
      mainCreated: false,
      mainUpdated: false,
      bypassCreated: false,
      bypassUpdated: false,
      needsAllowPolicy: false,
      mainType: null,
      mainOAuthEnabled: false,
      mainGrantDurations: null,
      mainAllowedUris: [],
      mainDuration: null,
      mainIdps: null,
      mainTags: null,
      mainDefaultsAndFlagsOk: true,
      mainReusablePoliciesKept: true,
      bypassDomains: null,
      bypassDestsOk: true,
      bypassDefaultsOk: true,
      bypassIdps: null,
      bypassHasEveryonePolicy: false,
      notedNonDefaultDuration: false,
      secondRunWrites: 0,
    } satisfies AccessOutcome);
  }
}

defineOracle<AccessScenario, AccessScenario, AccessOutcome>({
  id: "deploy.cloudflare.access-apps",
  owns: ["deploy/hosts/cloudflare/access.ts"],
  law: {
    id: "deploy.cloudflare.access-apps.law",
    statement:
      "ensureAccessApps creates or reconciles Cloudflare Access main and bypass apps under strict full-replacement PUT semantics: enabling Managed OAuth + DCR (720h/15m grants, preserving extra allowed_uris), preserving allowed_idps, oauth_configuration, extra flags, and reusable policies across every PUT (including session_duration updates), narrowing bypass strictly to ACCESS_OPEN with an everyone policy, staying idempotent on repeat runs, and failing cleanly on missing/mismatched team or unknown explicit AUD.",
    authority: "deploy/hosts/cloudflare/access.ts",
  },
  arbitrary: Arbitrary.schema(AccessScenarioSchema),
  histories: {
    fixedSeeds: [801, 802],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "recheck-hours-update-preserves-oauth-configuration-on-strict-put",
        history: {
          host: "erga.example.com",
          orgTeam: "acme",
          reqTeam: "acme",
          existingMain: "oauthReadyExtraUri",
          explicitAud: "match",
          existingDuration: "24h",
          hours: 48,
          hasIdps: true,
          hasReusablePolicy: true,
          hasNonReusablePolicy: false,
          hasExtraFlags: true,
          existingBypass: "exact",
          matchBySelfHostedAlias: false,
        },
      },
      {
        name: "simultaneous-oauth-enable-and-hours-update-keeps-both",
        history: {
          host: "Docs.Example.Net",
          orgTeam: "acme",
          reqTeam: "acme",
          existingMain: "oauthDisabled",
          explicitAud: "none",
          existingDuration: "12h",
          hours: 48,
          hasIdps: true,
          hasReusablePolicy: true,
          hasNonReusablePolicy: true,
          hasExtraFlags: true,
          existingBypass: "legacyWide",
          matchBySelfHostedAlias: true,
        },
      },
      {
        name: "oauth-disabled-with-dcr-on-and-missing-bypass-domains-reconciles",
        history: {
          host: "erga.example.com",
          orgTeam: "acme",
          reqTeam: "acme",
          existingMain: "oauthDisabledDcrOn",
          explicitAud: "none",
          existingDuration: "",
          hours: 0,
          hasIdps: false,
          hasReusablePolicy: false,
          hasNonReusablePolicy: false,
          hasExtraFlags: false,
          existingBypass: "missingDomains",
          matchBySelfHostedAlias: true,
        },
      },
      {
        name: "fresh-creation-with-explicit-hours-and-default-bypass",
        history: {
          host: "erga.example.com",
          orgTeam: "acme",
          reqTeam: "",
          existingMain: "none",
          explicitAud: "none",
          existingDuration: "24h",
          hours: 8,
          hasIdps: false,
          hasReusablePolicy: false,
          hasNonReusablePolicy: false,
          hasExtraFlags: false,
          existingBypass: "none",
          matchBySelfHostedAlias: false,
        },
      },
      {
        name: "existing-main-missing-localhost-dcr-reconciles",
        history: {
          host: "erga.example.com",
          orgTeam: "acme",
          reqTeam: "acme",
          existingMain: "oauthNoLocalhost",
          explicitAud: "match",
          existingDuration: "24h",
          hours: 0,
          hasIdps: false,
          hasReusablePolicy: true,
          hasNonReusablePolicy: false,
          hasExtraFlags: false,
          existingBypass: "exact",
          matchBySelfHostedAlias: false,
        },
      },
      {
        name: "existing-main-with-idps-creates-bypass-copying-idps",
        history: {
          host: "erga.example.com",
          orgTeam: "acme",
          reqTeam: "acme",
          existingMain: "oauthPartialDcr",
          explicitAud: "match",
          existingDuration: "48h",
          hours: 0,
          hasIdps: true,
          hasReusablePolicy: false,
          hasNonReusablePolicy: false,
          hasExtraFlags: false,
          existingBypass: "none",
          matchBySelfHostedAlias: false,
        },
      },
      {
        name: "errors-on-missing-team-wrong-team-and-missing-aud",
        history: {
          host: "erga.example.com",
          orgTeam: "",
          reqTeam: "acme",
          existingMain: "none",
          explicitAud: "missing",
          existingDuration: "24h",
          hours: 0,
          hasIdps: false,
          hasReusablePolicy: false,
          hasNonReusablePolicy: false,
          hasExtraFlags: false,
          existingBypass: "none",
          matchBySelfHostedAlias: false,
        },
      },
    ],
  },
  model: specAccessOutcome,
  targets: [
    { name: "real", kind: "real", drive: driveRealAccess },
    { name: "toy", kind: "toy", drive: async (s, obs) => obs("outcome", specAccessOutcome(s)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "outcome")?.value },
  check: (_s, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "outcome")?.value as AccessOutcome | undefined;
    if (!actual) return violation("deploy.cloudflare.access-apps.law", "outcome", "missing outcome");
    return differs("deploy.cloudflare.access-apps.law", "outcome", actual, expected, "Cloudflare Access outcome diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-dropped-oauth-on-hours-put",
      law: "deploy.cloudflare.access-apps.law",
      difference: /diverged/,
      history: "recheck-hours-update-preserves-oauth-configuration-on-strict-put",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as AccessOutcome), mainOAuthEnabled: false, mainAllowedUris: [] } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: deploy/hosts/cloudflare/deployer/bindings.ts
// ============================================================================

const BindingEntrySchema = Schema.Struct({
  name: Schema.Literals(["DB", "BLOBS", "ROOM", "LOADER", "ASSETS", "AI", "KV_NS", "SECRET_KEY"]),
  type: Schema.Literals(["d1", "r2", "durable-object", "text", "secret", "worker-loader", "assets", "ai-binding"]),
  extraKey: Schema.Literals(["none", "exportName", "class-name", "bindingDir2"]),
  extraVal: Schema.Literals(["MyWorker", "dist/client"]),
  carriedInRelease: Schema.Boolean,
});

const BindingsCaseSchema = Schema.Struct({
  version: Schema.Literals(["1.0.0", "2.3.4"]),
  entries: Schema.Array(BindingEntrySchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type BindingsCase = typeof BindingsCaseSchema.Type;

interface BindingsOutcome {
  readonly releaseBindings: Record<string, Record<string, unknown>>;
  readonly passed: Record<string, Record<string, unknown> | null>;
  readonly problem: string | null;
}

const specSnake = (s: string) =>
  s
    .replace(/-/g, "_")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();

const SPEC_TARGET_KINDS = new Set(["durable-object", "d1", "text", "secret", "r2"]);

function specBindingsCase(c: BindingsCase): BindingsOutcome {
  const env = new Map<string, { type: string; extra?: [string, string]; carried: boolean }>();
  for (const e of c.entries) {
    env.set(e.name, {
      type: e.type,
      ...(e.extraKey != "none" ? { extra: [e.extraKey, e.extraVal] as [string, string] } : {}),
      carried: e.carriedInRelease,
    });
  }
  const relBindings: Record<string, Record<string, unknown>> = {};
  const carried: Record<string, Record<string, unknown>> = {};
  const missing: string[] = [];
  for (const [name, b] of env) {
    if (!SPEC_TARGET_KINDS.has(b.type)) {
      const converted: Record<string, unknown> = {
        type: specSnake(b.type),
        name,
        ...(b.extra ? { [specSnake(b.extra[0])]: b.extra[1] } : {}),
      };
      relBindings[name] = converted;
      if (b.carried) carried[name] = converted;
      else missing.push(`${name} (${b.type})`);
    }
  }
  const passed: Record<string, Record<string, unknown> | null> = {};
  for (const [name] of env) passed[name] = carried[name] ?? null;
  const problem = missing.length
    ? `Release ${c.version} has a binding that the deploy pipeline must make for each target, and it can't: ${missing.join(", ")}. Nothing changed. Teach the pipeline (deploy/hosts/cloudflare/deployer/cloudflare.ts, workerMetadata) to make it.`
    : null;
  return { releaseBindings: relBindings, passed, problem };
}

async function driveRealBindings(c: BindingsCase, observe: (cp: string, v: unknown) => void): Promise<void> {
  const env: Record<string, BuiltBinding> = {};
  const carriedNames = new Set<string>();
  for (const e of c.entries) {
    const b: BuiltBinding = { type: e.type, ...(e.extraKey != "none" ? { [e.extraKey]: e.extraVal } : {}) };
    env[e.name] = b;
    if (e.carriedInRelease) carriedNames.add(e.name);
    else carriedNames.delete(e.name);
  }
  if (TARGET_KINDS.length != 5) throw new Error("unexpected TARGET_KINDS length");
  const allRel = releaseBindings(env);
  const subsetBindings = Object.fromEntries(Object.entries(allRel).filter(([k]) => carriedNames.has(k)));
  const release = {
    version: c.version,
    worker: { env },
    bindings: subsetBindings,
  } as unknown as Release;

  const passed: Record<string, Record<string, unknown> | null> = {};
  for (const [name, b] of Object.entries(env)) {
    const direct = cloudflareBinding(name, b);
    if (!TARGET_KINDS.includes(b.type) && JSON.stringify(allRel[name]) != JSON.stringify(direct)) {
      throw new Error(`releaseBindings mismatch for ${name}`);
    }
    passed[name] = passedBinding(release, name);
  }
  observe("outcome", {
    releaseBindings: allRel,
    passed,
    problem: bindingsProblem(release),
  } satisfies BindingsOutcome);
}

defineOracle<BindingsCase, BindingsCase, BindingsOutcome>({
  id: "deploy.cloudflare.bindings",
  owns: ["deploy/hosts/cloudflare/deployer/bindings.ts"],
  law: {
    id: "deploy.cloudflare.bindings.law",
    statement:
      "cloudflareBinding converts binding type and field names from kebab/camelCase to snake_case while preserving name; releaseBindings includes strictly non-TARGET_KINDS bindings; passedBinding returns carried release metadata or null; and bindingsProblem refuses any uncarried non-TARGET_KINDS binding before deploy mutates anything.",
    authority: "deploy/hosts/cloudflare/deployer/bindings.ts",
  },
  arbitrary: Arbitrary.schema(BindingsCaseSchema),
  histories: {
    fixedSeeds: [811, 812],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "mixed-target-and-carried-and-missing-bindings",
        history: {
          version: "2.3.4",
          entries: [
            { name: "DB", type: "d1", extraKey: "none", extraVal: "MyWorker", carriedInRelease: false },
            { name: "LOADER", type: "worker-loader", extraKey: "exportName", extraVal: "MyWorker", carriedInRelease: true },
            { name: "ASSETS", type: "assets", extraKey: "bindingDir2", extraVal: "dist/client", carriedInRelease: false },
          ],
        },
      },
      {
        name: "all-target-kinds-have-no-problem",
        history: {
          version: "1.0.0",
          entries: [
            { name: "DB", type: "d1", extraKey: "none", extraVal: "MyWorker", carriedInRelease: false },
            { name: "BLOBS", type: "r2", extraKey: "none", extraVal: "MyWorker", carriedInRelease: false },
            { name: "ROOM", type: "durable-object", extraKey: "class-name", extraVal: "MyWorker", carriedInRelease: false },
            { name: "SECRET_KEY", type: "secret", extraKey: "none", extraVal: "MyWorker", carriedInRelease: false },
          ],
        },
      },
    ],
  },
  model: specBindingsCase,
  targets: [
    { name: "real", kind: "real", drive: driveRealBindings },
    { name: "toy", kind: "toy", drive: async (c, obs) => obs("outcome", specBindingsCase(c)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "outcome")?.value },
  check: (_c, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "outcome")?.value as BindingsOutcome | undefined;
    if (!actual) return violation("deploy.cloudflare.bindings.law", "outcome", "missing outcome");
    return differs("deploy.cloudflare.bindings.law", "outcome", actual, expected, "Cloudflare bindings outcome diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-missing-binding-allowed-through",
      law: "deploy.cloudflare.bindings.law",
      difference: /diverged/,
      history: "mixed-target-and-carried-and-missing-bindings",
      corrupt: (t) => t.map((o) => (o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as BindingsOutcome), problem: null } } : o)),
    },
  ],
  determinism: true,
});
