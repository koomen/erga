// Automated Cloudflare Access configuration for an Erga instance (deploy/own/, deploy/verify/access.ts).
// Shares the Cloudflare API client (deployer/cloudflare-api.ts) and the gate's own open-path list (ACCESS_OPEN).
//
// Invariants:
//   - Never touches Zero Trust identity providers (allowed_idps preserved verbatim on existing apps).
//   - Never touches existing allow policies (who may sign in); preserves reusable policies when updating an app.
//   - Configures Managed OAuth + Dynamic Client Registration on the main host app (`accessOAuthConfig`), with
//     `https://<host>/oauth/device/done` in `allowed_uris` for remote machines and localhost/loopback enabled locally.
//   - Configures the tiny Bypass app (`<host> open paths`) for ACCESS_OPEN (`["/_edge/vouch", "/api/health"]`) only.

import { ACCESS_OPEN, DEVICE_DONE } from "../../../gate/core.ts";
import { DeployError } from "../../deployer/http.ts";
import type { Cloudflare } from "./deployer/cloudflare-api.ts";

export interface AccessOAuthConfig {
  enabled: boolean;
  grant: {
    session_duration: string;
    access_token_lifetime: string;
  };
  dynamic_client_registration: {
    enabled: boolean;
    allowed_uris: string[];
    allow_any_on_localhost: boolean;
    allow_any_on_loopback: boolean;
  };
}

interface AccessPolicyRef {
  id: string;
  precedence?: number;
  decision?: string;
  reusable?: boolean;
}

export interface AccessApp {
  id: string;
  name: string;
  type: string;
  aud: string;
  domain: string;
  self_hosted_domains?: string[];
  destinations?: Array<{ type: string; uri: string }>;
  app_launcher_visible?: boolean;
  allowed_idps?: string[];
  tags?: string[];
  auto_redirect_to_identity?: boolean;
  session_duration?: string;
  enable_binding_cookie?: boolean;
  http_only_cookie_attribute?: boolean;
  same_site_cookie_attribute?: string;
  options_preflight_bypass?: boolean;
  eager_redirect_cookie_setting?: boolean;
  policies?: AccessPolicyRef[];
  oauth_configuration?: Partial<AccessOAuthConfig>;
}

export interface AccessSetupResult {
  team: string;
  aud: string;
  mainId: string;
  bypassId: string;
  mainCreated: boolean;
  mainUpdated: boolean;
  bypassCreated: boolean;
  bypassUpdated: boolean;
  /** True when the main app was newly created and still needs an org allow policy in Zero Trust. */
  needsAllowPolicy: boolean;
}

/**
 * Desired Cloudflare Access Managed OAuth configuration for `host`, preserving any extra allowed redirect URIs. An
 * agent's grant there lasts `days`: Access asks the person again then (30: what the server shows with no --sign-in-days).
 */
export function accessOAuthConfig(host: string, existingUris: readonly string[] = [], days = 30): AccessOAuthConfig {
  const done = `https://${host}${DEVICE_DONE}`;
  const allowed_uris = [...new Set([...existingUris.filter(Boolean), done])];
  return {
    enabled: true,
    grant: { session_duration: `${days * 24}h`, access_token_lifetime: "15m" },
    dynamic_client_registration: {
      enabled: true,
      allowed_uris,
      allow_any_on_localhost: true,
      allow_any_on_loopback: true,
    },
  };
}

/** Desired Bypass app domains for `host`: the gate's ACCESS_OPEN paths (`["<host>/_edge/vouch", "<host>/api/health"]`). */
export const accessBypassDomains = (host: string): string[] => ACCESS_OPEN.map((p) => `${host}${p}`);

function sameOAuthConfig(cur: Partial<AccessOAuthConfig> | undefined, want: AccessOAuthConfig): boolean {
  if (!cur?.enabled) return false;
  const dcr = cur.dynamic_client_registration;
  if (!dcr?.enabled || !dcr.allow_any_on_localhost || !dcr.allow_any_on_loopback) return false;
  const have = new Set(dcr.allowed_uris ?? []);
  return want.dynamic_client_registration.allowed_uris.every((u) => have.has(u));
}

function sameList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length != b.length) return false;
  return b.every((v, i) => a[i] == v);
}

/** Preserves every non-mutated app setting and reusable policy attachment on PUT /access/apps/<id>. */
function putBodyOf(app: AccessApp, patch: Record<string, unknown>): Record<string, unknown> {
  const reusable = (app.policies ?? []).filter((p) => p.reusable && p.id).map((p, i) => ({ id: p.id, precedence: p.precedence ?? i + 1 }));
  return {
    name: app.name,
    type: app.type || "self_hosted",
    domain: app.domain,
    self_hosted_domains: app.self_hosted_domains ?? [app.domain],
    destinations: app.destinations ?? (app.self_hosted_domains ?? [app.domain]).map((uri) => ({ type: "public", uri })),
    app_launcher_visible: app.app_launcher_visible ?? false,
    ...(app.allowed_idps ? { allowed_idps: app.allowed_idps } : {}),
    ...(app.tags ? { tags: app.tags } : {}),
    ...(app.auto_redirect_to_identity != null ? { auto_redirect_to_identity: app.auto_redirect_to_identity } : {}),
    session_duration: app.session_duration ?? "24h",
    ...(app.enable_binding_cookie != null ? { enable_binding_cookie: app.enable_binding_cookie } : {}),
    http_only_cookie_attribute: app.http_only_cookie_attribute ?? true,
    ...(app.same_site_cookie_attribute ? { same_site_cookie_attribute: app.same_site_cookie_attribute } : {}),
    ...(app.options_preflight_bypass != null ? { options_preflight_bypass: app.options_preflight_bypass } : {}),
    ...(app.eager_redirect_cookie_setting != null ? { eager_redirect_cookie_setting: app.eager_redirect_cookie_setting } : {}),
    ...(app.oauth_configuration ? { oauth_configuration: app.oauth_configuration } : {}),
    ...(reusable.length ? { policies: reusable } : {}),
    ...patch,
  };
}

/**
 * Ensures the Cloudflare Access applications for `host` match Erga's requirements:
 * 1. Main self-hosted app for `host` with Managed OAuth + DCR enabled (preserves existing IdPs & allow policies).
 * 2. Bypass app (`<host> open paths`) narrowed to `ACCESS_OPEN` (`["/_edge/vouch", "/api/health"]`) only.
 */
export async function ensureAccessApps(
  cf: Cloudflare,
  accountId: string,
  opts: { host: string; team?: string; aud?: string; days?: number; print?: (line: string) => void }
): Promise<AccessSetupResult> {
  const acc = `/accounts/${accountId}`;
  const host = opts.host.toLowerCase();
  const print = opts.print ?? (() => {});

  const org = await cf.call<{ auth_domain?: string }>("GET", `${acc}/access/organizations`, "read the Zero Trust team");
  const team = org?.auth_domain?.replace(/\.cloudflareaccess\.com$/i, "").toLowerCase() ?? "";
  if (!team) throw new DeployError({ message: "The Cloudflare account has no Zero Trust team configured yet." });
  if (opts.team && opts.team.toLowerCase() != team) {
    throw new DeployError({ message: `This Cloudflare account's Zero Trust team is ${team}, not ${opts.team}.` });
  }

  const apps = (await cf.call<AccessApp[]>("GET", `${acc}/access/apps?per_page=200`, "list Cloudflare Access applications")) ?? [];

  // 1. Main Access app for `host`
  let main = opts.aud
    ? apps.find((a) => a.aud == opts.aud)
    : apps.find((a) => a.type == "self_hosted" && (a.domain == host || a.self_hosted_domains?.includes(host)));
  let mainCreated = false;
  let mainUpdated = false;
  if (!main && opts.aud) {
    throw new DeployError({ message: `No Cloudflare Access application in team ${team} has Audience tag ${opts.aud}.` });
  }
  const oauthFor = (app?: AccessApp) =>
    accessOAuthConfig(host, app?.oauth_configuration?.dynamic_client_registration?.allowed_uris, opts.days);
  if (!main) {
    main = (await cf.call<AccessApp>("POST", `${acc}/access/apps`, `create the Access application for ${host}`, {
      name: host,
      type: "self_hosted",
      domain: host,
      self_hosted_domains: [host],
      destinations: [{ type: "public", uri: host }],
      app_launcher_visible: false,
      session_duration: `${(opts.days ?? 1) * 24}h`,
      http_only_cookie_attribute: true,
      same_site_cookie_attribute: "lax",
      oauth_configuration: oauthFor(),
    }))!;
    mainCreated = true;
    print(`Access: created application ${host} (Managed OAuth enabled, aud ${main.aud}).`);
  } else {
    const wantOAuth = oauthFor(main);
    if (!sameOAuthConfig(main.oauth_configuration, wantOAuth)) {
      main = (await cf.call<AccessApp>(
        "PUT",
        `${acc}/access/apps/${main.id}`,
        `enable Managed OAuth on Access application ${main.name}`,
        putBodyOf(main, { oauth_configuration: wantOAuth })
      ))!;
      mainUpdated = true;
      print(`Access: enabled Managed OAuth + DCR on ${main.name} (existing IdPs and policies preserved).`);
    }
  }

  // How long a sign-in lasts here (--sign-in-days): the application's session for a browser, and the grant's session
  // for an agent. Only a run that gives it changes them.
  const lasts = opts.days ? `${opts.days * 24}h` : "";
  if (lasts && (main.session_duration != lasts || main.oauth_configuration?.grant?.session_duration != lasts)) {
    main = (await cf.call<AccessApp>(
      "PUT",
      `${acc}/access/apps/${main.id}`,
      `set how long a sign-in lasts at Access application ${main.name}`,
      putBodyOf(main, { session_duration: lasts, oauth_configuration: oauthFor(main) })
    ))!;
    mainUpdated = true;
    print(`Access: a sign-in at ${main.name} lasts ${opts.days} ${opts.days == 1 ? "day" : "days"} now, for browsers and for agents.`);
  }

  // 2. Tiny Bypass app for ACCESS_OPEN (`["<host>/_edge/vouch", "<host>/api/health"]`)
  const wantBypass = accessBypassDomains(host);
  let bypass = apps.find(
    (a) =>
      a.id != main!.id &&
      a.type == "self_hosted" &&
      (a.domain?.startsWith(`${host}/`) || a.self_hosted_domains?.some((d) => d.startsWith(`${host}/`)))
  );
  let bypassCreated = false;
  let bypassUpdated = false;
  if (!bypass) {
    bypass = (await cf.call<AccessApp>("POST", `${acc}/access/apps`, `create the Access bypass application for ${host}`, {
      name: `${host} open paths`,
      type: "self_hosted",
      domain: wantBypass[0],
      self_hosted_domains: wantBypass,
      destinations: wantBypass.map((uri) => ({ type: "public", uri })),
      ...(main.allowed_idps?.length ? { allowed_idps: main.allowed_idps } : {}),
      app_launcher_visible: false,
      session_duration: "24h",
      http_only_cookie_attribute: true,
    }))!;
    await cf.call("POST", `${acc}/access/apps/${bypass.id}/policies`, `create the Bypass policy for ${host}`, {
      name: `${host} open paths`,
      precedence: 1,
      decision: "bypass",
      include: [{ everyone: {} }],
    });
    bypassCreated = true;
    print(`Access: created bypass application for ${ACCESS_OPEN.join(", ")}.`);
  } else if (!sameList(bypass.self_hosted_domains, wantBypass)) {
    bypass = (await cf.call<AccessApp>(
      "PUT",
      `${acc}/access/apps/${bypass.id}`,
      `update Access bypass paths for ${host}`,
      putBodyOf(bypass, {
        domain: wantBypass[0],
        self_hosted_domains: wantBypass,
        destinations: wantBypass.map((uri) => ({ type: "public", uri })),
      })
    ))!;
    bypassUpdated = true;
    print(`Access: narrowed bypass application ${bypass.name} to ${ACCESS_OPEN.join(", ")}.`);
  }

  return {
    team,
    aud: main.aud,
    mainId: main.id,
    bypassId: bypass.id,
    mainCreated,
    mainUpdated,
    bypassCreated,
    bypassUpdated,
    needsAllowPolicy: mainCreated && !(main.policies && main.policies.length > 0),
  };
}
