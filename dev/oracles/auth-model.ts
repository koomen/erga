// Independent executable model of Erga's authentication, pages-origin, access, grants,
// agent-switch, private-listener, and documents-domain laws.
// Zero imports from Erga's gate, server, or deploy implementation.

import type { AgentsMode } from "./https-app.ts";

// ============================================================================
// 1. Frames & Pages Origin Spec Model (Phases 2-3)
// ============================================================================

export interface SpecPagesOriginInput {
  readonly path: string;
  readonly method: string;
  readonly secFetchMode: "navigate" | "cors" | "no-cors" | "same-origin" | "";
  readonly secFetchDest: "document" | "iframe" | "frame" | "script" | "style" | "image" | "empty" | "";
  readonly serviceWorkerHeader: "script" | "";
  readonly hasCookieOrPass: boolean;
}

export interface SpecPagesOriginDecision {
  readonly status: 200 | 403;
  readonly kind: "loader" | "sw" | "refused-rogue-sw" | "refused-direct-file";
  readonly setsCookie: boolean;
  readonly exposesDocumentBytes: boolean;
}

/**
 * Target pages-origin law (Phase 2/3):
 * - Serves ONLY the public loader (on navigation or /erga-loader, identical bytes for every doc, zero Set-Cookie)
 *   and /erga-sw.js (200 JS).
 * - Any Service-Worker: script request to a path other than /erga-sw.js is ALWAYS 403.
 * - Any direct non-navigation file request is ALWAYS 403, even if cookies or ?erga-pass= are attached.
 * - The loader is a GET's: any other method (HEAD, POST…) at a document's address is that same 403, not a 405.
 * (Erga's own files there, /_erga/* and /erga/*, and the clear page are not in this model.)
 */
export function specPagesOrigin(req: SpecPagesOriginInput): SpecPagesOriginDecision {
  if (req.path === "/erga-sw.js" && (req.method === "GET" || req.method === "HEAD")) {
    return { status: 200, kind: "sw", setsCookie: false, exposesDocumentBytes: false };
  }
  if (req.serviceWorkerHeader === "script") {
    return { status: 403, kind: "refused-rogue-sw", setsCookie: false, exposesDocumentBytes: false };
  }
  const isNav =
    req.method === "GET" &&
    (req.path === "/erga-loader" ||
      req.secFetchMode === "navigate" ||
      req.secFetchDest === "iframe" ||
      req.secFetchDest === "frame" ||
      req.secFetchDest === "document");
  if (isNav) {
    return { status: 200, kind: "loader", setsCookie: false, exposesDocumentBytes: false };
  }
  return { status: 403, kind: "refused-direct-file", setsCookie: false, exposesDocumentBytes: false };
}

export interface SpecShellFetchInput {
  readonly openedDocId: string;
  readonly openedPrefix: string; // e.g. "/ada/notes/"
  readonly requestPath: string;
  readonly method: string;
  readonly hasParentFetchHeader: boolean;
  readonly secFetchSite: "same-origin" | "same-site" | "cross-site" | "none" | "";
  readonly secFetchDest: "empty" | "document" | "iframe" | "";
}

export interface SpecShellFetchDecision {
  readonly allowed: boolean;
  readonly targetUrlPath: string | null;
  readonly reason: string;
}

/**
 * Target shell-fetch & /d/<id>/files/* boundary law (Phase 2):
 * - Shell only relays GET or HEAD requests.
 * - Only paths strictly inside the opened document's prefix, with no traversal (`..`, `.`), backslashes,
 *   percent-encoded traversal, or control characters.
 * - App-origin /d/<id>/files/* requires X-Erga-Parent-Fetch: 1, rejects cross-site/same-site Sec-Fetch-Site,
 *   and rejects direct navigation Sec-Fetch-Dest.
 */
export function specShellFetch(req: SpecShellFetchInput): SpecShellFetchDecision {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return { allowed: false, targetUrlPath: null, reason: "method-not-allowed" };
  }
  if (!req.hasParentFetchHeader) {
    return { allowed: false, targetUrlPath: null, reason: "missing-parent-fetch-header" };
  }
  if (req.secFetchSite === "cross-site" || req.secFetchSite === "same-site") {
    return { allowed: false, targetUrlPath: null, reason: "foreign-fetch-site" };
  }
  if (req.secFetchDest === "document" || req.secFetchDest === "iframe") {
    return { allowed: false, targetUrlPath: null, reason: "navigation-dest" };
  }
  if (!req.requestPath.startsWith(req.openedPrefix)) {
    return { allowed: false, targetUrlPath: null, reason: "outside-opened-doc" };
  }
  const rel = req.requestPath.slice(req.openedPrefix.length);
  if (!rel || hasUnsafePathSegments(rel)) {
    return { allowed: false, targetUrlPath: null, reason: "unsafe-path" };
  }
  return { allowed: true, targetUrlPath: `/d/${req.openedDocId}/files/${rel}`, reason: "ok" };
}

function hasUnsafePathSegments(rel: string): boolean {
  if (rel.includes("\\") || /[\x00-\x1f\x7f]/.test(rel)) return true;
  let decoded = rel;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return true;
  }
  if (decoded.includes("\\") || /[\x00-\x1f\x7f]/.test(decoded)) return true;
  for (const raw of [rel, decoded]) {
    for (const seg of raw.split("/")) {
      if (seg === "" || seg === "." || seg === "..") return true;
    }
  }
  return false;
}

export interface SpecFrameZeroCredExpectation {
  readonly setsFrameCookie: false;
  readonly emitsPassInHtmlOrUrl: false;
  readonly usesGateHandoff: false;
  readonly mintsEditKey: false;
  readonly allowsPagesSocket: false;
}

/** Target Phase 3 invariant: holds across EVERY deployment configuration. */
export const SPEC_ZERO_FRAME_CREDS: SpecFrameZeroCredExpectation = {
  setsFrameCookie: false,
  emitsPassInHtmlOrUrl: false,
  usesGateHandoff: false,
  mintsEditKey: false,
  allowsPagesSocket: false,
};

// ============================================================================
// 2. Document & /d/<id>/files/* Access Spec Model (Phase 0 / Phase 2 / Phase 4)
// ============================================================================

export type SpecDocRole = "viewer" | "commenter" | "editor" | "owner";

export interface SpecUserState {
  readonly login: string;
  readonly isAdmin: boolean;
  readonly ownAccess: boolean;
  readonly groups: readonly string[];
}

/** Who can sign in as a user: one rule, and only it lets a user in. */
export type SpecSignInRule = "anyone" | "group" | "people";

export interface SpecAccessWorld {
  /** The one rule that is set. */
  readonly signIn: SpecSignInRule;
  /** The one group (as `kind:value`), or null: it decides only while the rule is `group`. */
  readonly group: string | null;
  /** Single sign-on: the organization's sign-in decides who is in, and the rule is not asked. */
  readonly sso: boolean;
  readonly users: ReadonlyMap<string, SpecUserState>;
  readonly doc: {
    readonly id: string;
    readonly owner: string;
    readonly shares: ReadonlyMap<string, Exclude<SpecDocRole, "owner">>; // "*": everyone on the server
  };
}

/**
 * Independent rule of who the one sign-in rule lets in, for an account or for someone at their first sign-in:
 * - An admin always, and everyone under single sign-on.
 * - `anyone`: everyone. `people`: the listed people only (a group's member who is not listed stays out).
 *   `group`: the one group's members only (a listed person outside it stays out; with no group set, nobody).
 * No rule but the one set lets a user in.
 */
export function specSignInAdmits(
  world: Pick<SpecAccessWorld, "signIn" | "group" | "sso">,
  who: { readonly isAdmin: boolean; readonly listed: boolean; readonly groups: readonly string[] }
): boolean {
  if (who.isAdmin || world.sso) return true;
  switch (world.signIn) {
    case "anyone":
      return true;
    case "people":
      return who.listed;
    case "group":
      return world.group != null && who.groups.includes(world.group);
  }
}

/**
 * Independent server-admission rule:
 * - No `users.disabled` flag overrides the rule that is set: if someone has a company sign-in on a server and the rule
 *   admits them, they can sign in again.
 * - Admitted by the one rule that is set (specSignInAdmits), where the listed people are those with own access.
 */
export function specUserAllowed(world: SpecAccessWorld, login: string): boolean {
  const u = world.users.get(login);
  if (!u) return false;
  return specSignInAdmits(world, { isAdmin: u.isAdmin, listed: u.ownAccess, groups: u.groups });
}

/** Whether the server has an organization: single sign-on, or a rule that names who signs in. */
export const specOrganization = (world: Pick<SpecAccessWorld, "signIn" | "sso">): boolean => world.sso || world.signIn != "anyone";

/**
 * Independent document view rule; `/d/<id>/files/*` must match this decision identically.
 * - Nobody who isn't signed in views a document at its address, whatever it is shared with (a share link's reader is
 *   another model's: security/security-link-reader).
 * - A share with "*" is with everyone who can sign in, and counts only while the server has an organization: where
 *   anyone signs in it is kept and counts for nothing. Link sharing says nothing of it.
 */
export function specCanViewDocument(world: SpecAccessWorld, callerLogin: string | null): boolean {
  if (callerLogin == null) return false;
  if (!specUserAllowed(world, callerLogin)) {
    // A signed-in caller whom the rule that is set does not admit is rejected as signed-in.
    return false;
  }
  if (callerLogin === world.doc.owner) return true;
  if (world.doc.shares.has(callerLogin)) return true;
  return world.doc.shares.has("*") && specOrganization(world);
}

// ============================================================================
// 3. Agents Switch & Parity Spec Model (Phase 4)
// ============================================================================

export type SpecAgentSurface =
  | "bearer-mcp"
  | "bearer-api"
  | "mcp-cookie"
  | "tokens-new-path"
  | "tokens-new-seal"
  | "oauth-metadata"
  | "oauth-register"
  | "oauth-token"
  | "oauth-authorize";

export interface SpecAgentsDecision {
  readonly accepted: boolean;
  readonly expectedStatuses: readonly number[];
}

/**
 * Target three-way external-agent switch law (Phase 4), holding identically on Worker & CloudFront:
 * - `off` (no privateHost): NO Bearer, /oauth/*, /.well-known/oauth-*, /mcp (even with browser cookie), or /tokens/new accepted anywhere.
 * - `off` with configured `privateHost`: public shell STILL refuses Bearer, /mcp, /tokens/new, /oauth/register, /oauth/token,
 *   /.well-known/oauth-*, AND refuses loopback/hosted redirects on /oauth/authorize; ONLY browser /oauth/authorize for configured
 *   deployment redirects works behind sign-in while `privateHost` keeps serving its OAuth routes + /mcp.
 * - `bridge`: local OAuth AS ON (loopback + /oauth/device/done + configured redirects), hosted connectors' callbacks OFF (400);
 *   /tokens/new (person) and Bearer work.
 * - `oauth`: full OAuth flow (local + hosted connectors' callbacks + configured redirects) + /tokens/new + Bearer.
 */
export function specAgentsSwitch(
  mode: AgentsMode,
  surface: SpecAgentSurface,
  opts: { readonly privateHost?: boolean; readonly redirectKind?: "loopback" | "hosted" | "configured" } = {}
): SpecAgentsDecision {
  if (mode === "off") {
    switch (surface) {
      case "bearer-mcp":
      case "bearer-api":
        return { accepted: false, expectedStatuses: [401, 403] };
      case "mcp-cookie":
      case "tokens-new-path":
      case "tokens-new-seal":
        return { accepted: false, expectedStatuses: [403, 404] };
      case "oauth-metadata":
      case "oauth-register":
      case "oauth-token":
        return { accepted: false, expectedStatuses: [404, 401, 403] };
      case "oauth-authorize":
        if (opts.privateHost) {
          return opts.redirectKind === "configured"
            ? { accepted: true, expectedStatuses: [200, 302] }
            : { accepted: false, expectedStatuses: [400] };
        }
        return { accepted: false, expectedStatuses: [404, 401, 403] };
    }
  }
  if (mode === "bridge") {
    switch (surface) {
      case "bearer-mcp":
      case "bearer-api":
      case "mcp-cookie":
      case "tokens-new-path":
      case "tokens-new-seal":
      case "oauth-metadata":
      case "oauth-token":
        return { accepted: true, expectedStatuses: [200] };
      case "oauth-register":
        return opts.redirectKind === "hosted" ? { accepted: false, expectedStatuses: [400] } : { accepted: true, expectedStatuses: [201] };
      case "oauth-authorize":
        return opts.redirectKind === "hosted"
          ? { accepted: false, expectedStatuses: [400] }
          : { accepted: true, expectedStatuses: [200, 302] };
    }
  }
  // oauth
  switch (surface) {
    case "oauth-register":
      return { accepted: true, expectedStatuses: [201] };
    default:
      return { accepted: true, expectedStatuses: [200, 302] };
  }
}

// ============================================================================
// 4. Grants Lifecycle Spec Model (Phase 0 / Phase 4)
// ============================================================================

export interface SpecGrantCapInput {
  readonly nowSec: number;
  readonly signInDays: number;
  readonly configuredGrantDays: number;
  readonly requestedTtlSec: number | null;
}

/** Target grant expiry cap (Phase 4): never exceeds signInDays or configuredGrantDays. */
export function specCappedGrantEnd(input: SpecGrantCapInput): number {
  const maxDays = Math.min(input.signInDays, input.configuredGrantDays);
  const maxEnd = input.nowSec + maxDays * 86_400;
  if (input.requestedTtlSec == null) return maxEnd;
  return Math.min(input.nowSec + input.requestedTtlSec, maxEnd);
}

export interface SpecGrantState {
  readonly id: string;
  readonly owner: string;
  readonly label: string;
  readonly revoked: boolean;
  readonly expiresSec: number;
}

export interface SpecGrantActorOutcome {
  readonly browserSessionWorks: boolean;
  readonly grantHttpWorks: boolean;
  readonly grantRefreshWorks: boolean;
  readonly grantSocketsOpen: boolean;
  readonly otherGrantHttpWorks: boolean;
  readonly otherGrantSocketsOpen: boolean;
  readonly humanTabOpen: boolean;
}

export type SpecLifecycleAction = "active" | "revoke-grant" | "browser-sign-out";

/** Independent lifecycle model for revocation and browser sign-out. */
export function specGrantLifecycle(action: SpecLifecycleAction): SpecGrantActorOutcome {
  switch (action) {
    case "active":
      return {
        browserSessionWorks: true,
        grantHttpWorks: true,
        grantRefreshWorks: true,
        grantSocketsOpen: true,
        otherGrantHttpWorks: true,
        otherGrantSocketsOpen: true,
        humanTabOpen: true,
      };
    case "revoke-grant":
      return {
        browserSessionWorks: true,
        grantHttpWorks: false,
        grantRefreshWorks: false,
        grantSocketsOpen: false,
        otherGrantHttpWorks: true,
        otherGrantSocketsOpen: true,
        humanTabOpen: true,
      };
    case "browser-sign-out":
      return {
        browserSessionWorks: false,
        grantHttpWorks: true,
        grantRefreshWorks: true,
        grantSocketsOpen: true,
        otherGrantHttpWorks: true,
        otherGrantSocketsOpen: true,
        humanTabOpen: true,
      };
  }
}

export interface SpecReAddOutcome {
  readonly callbackSucceedsAtOnce: boolean;
  readonly followUpAdmitted: boolean;
}

/**
 * Independent fresh sign-in model after a sign-out (Phase 4):
 * A fresh sign-in succeeds at once on every mount exactly when the rule that is set admits the person. Behind single
 * sign-on it always does: at once after their sign-out (their role stays), at once for someone who is not listed and
 * with no group, and at once when an admin changes their role or the rule. No isolate holds a refusal on.
 */
export function specFreshSignInOutcome(opts: { readonly allowed: boolean }): SpecReAddOutcome {
  return {
    callbackSucceedsAtOnce: opts.allowed,
    followUpAdmitted: opts.allowed,
  };
}

/** Independent attribution formatting law: every grant has a trimmed non-empty name recorded in history. */
export function specGrantLabel(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Agent";
}

export function specGrantHistoryLine(login: string, label: string): string {
  return `${login.toLowerCase()}, via a shared agent (${specGrantLabel(label)})`;
}

// ============================================================================
// 5. Connected Agent & Rule 1 Spec Model (Phase 0 / Phase 4)
// ============================================================================

export interface SpecAuthorizeInput {
  readonly callerKind: "person" | "agent" | "none";
  readonly callerIsAdmin: boolean;
  readonly method: "GET" | "POST";
  readonly redirectUri: string;
  readonly allowedRedirects: readonly string[];
  /** The connected agent's redirect (Directory.connectedAgent). */
  readonly service?: string;
  readonly requestedScope: "documents" | "admin";
  readonly agents?: AgentsMode;
}

export interface SpecAuthorizeDecision {
  readonly outcome:
    | "refused-agent-403"
    | "unauth-signin"
    | "refused-redirect-400"
    | "consent-page-200"
    | "silent-code-documents"
    | "post-code";
  readonly createsGrant: boolean;
  readonly grantedScope: "documents" | "admin" | null;
}

const LOOPBACK_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[\x21-\x7e]*)?$/;
const BUILTIN_APP_REDIRECTS = new Set([
  "https://antigravity.google/oauth-callback",
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

export function specIsAllowedRedirect(uri: string, extraAllowed: readonly string[], agents: AgentsMode = "oauth"): boolean {
  if (!uri || uri.length > 500 || uri.includes("#")) return false;
  if (agents === "off") return extraAllowed.includes(uri);
  if (agents === "bridge") return LOOPBACK_RE.test(uri) || extraAllowed.includes(uri);
  return LOOPBACK_RE.test(uri) || BUILTIN_APP_REDIRECTS.has(uri) || extraAllowed.includes(uri);
}

/**
 * Target connected-agent + Rule 1 law:
 * - Rule 1 first: an agent caller NEVER authorizes or mints a token (403/401), even for the connected agent's redirect.
 * - A redirect that is neither allowed nor the connected agent's is ALWAYS 400; when agents is `off`,
 *   loopback and built-in hosted-connector redirects are disallowed unless explicitly on `allowedRedirects`.
 * - The connected agent's redirect on GET by signed-in person silently grants STRICTLY `documents` scope (never `admin`).
 * - Any other allowed redirect on GET renders the consent page (200) and creates zero grants until explicit POST.
 */
export function specAuthorize(input: SpecAuthorizeInput): SpecAuthorizeDecision {
  if (input.callerKind === "agent") {
    return { outcome: "refused-agent-403", createsGrant: false, grantedScope: null };
  }
  if (input.callerKind === "none") {
    return { outcome: "unauth-signin", createsGrant: false, grantedScope: null };
  }
  const isService = input.redirectUri === input.service;
  if (!isService && !specIsAllowedRedirect(input.redirectUri, input.allowedRedirects, input.agents)) {
    return { outcome: "refused-redirect-400", createsGrant: false, grantedScope: null };
  }
  if (input.method === "GET") {
    if (isService) {
      return { outcome: "silent-code-documents", createsGrant: true, grantedScope: "documents" };
    }
    return { outcome: "consent-page-200", createsGrant: false, grantedScope: null };
  }
  const scope = input.callerIsAdmin && input.requestedScope === "admin" ? "admin" : "documents";
  return { outcome: "post-code", createsGrant: true, grantedScope: scope };
}

// ============================================================================
// 6. Private Listener Spec Model (Phase 4)
// ============================================================================

export const PRIVATE_LISTENER_ALLOWED_PATHS = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/token",
  "/mcp",
] as const;

export function specPrivateListenerAllowsPath(path: string): boolean {
  return (
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/mcp" ||
    path === "/.well-known/oauth-authorization-server" ||
    path === "/oauth/register" ||
    path === "/oauth/token" ||
    path === "/mcp"
  );
}

export interface SpecPrivateMetadata {
  readonly resource: string;
  readonly authorizationServers: readonly string[];
  readonly issuer: string;
  readonly registrationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly authorizationEndpoint: string;
}

/**
 * Target private-listener OAuth metadata law (Phase 4):
 * - All server-to-server endpoints (resource, authorization_servers, issuer, registration_endpoint, token_endpoint)
 *   name `https://<privateHost>`.
 * - Browser authorization_endpoint stays on `https://<shell>/oauth/authorize` and emits matching `iss=https://<privateHost>`.
 */
export function specPrivateMetadata(shellHost: string, privateHost: string): SpecPrivateMetadata {
  const priv = `https://${privateHost}`;
  const pub = `https://${shellHost}`;
  return {
    resource: `${priv}/mcp`,
    authorizationServers: [priv],
    issuer: priv,
    registrationEndpoint: `${priv}/oauth/register`,
    tokenEndpoint: `${priv}/oauth/token`,
    authorizationEndpoint: `${pub}/oauth/authorize`,
  };
}

// ============================================================================
// 7. Separate Registrable Documents Domain Spec Model (Phase 3)
// ============================================================================

/** Common multi-label public suffixes for independent eTLD+1 extraction (zero external deps). */
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "com.br",
  "com.mx",
  "com.sg",
  "workers.dev",
  "pages.dev",
  "cloudfront.net",
  "amazonaws.com",
]);

/** Extracts the registrable domain (eTLD+1) of a lowercase hostname, or null if invalid. */
export function registrableDomain(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const parts = host.split(".");
  if (parts.length < 2 || parts.some((p) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p))) return null;
  if (parts.length >= 3) {
    const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (MULTI_LABEL_SUFFIXES.has(lastTwo)) {
      return `${parts[parts.length - 3]}.${lastTwo}`;
    }
  }
  return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
}

export interface SpecDomainSetupInput {
  readonly appHost: string;
  readonly pagesDomain: string;
  readonly zones: readonly string[];
}

export interface SpecDomainSetupDecision {
  readonly accepted: boolean;
  readonly reason: "ok" | "shared-disallowed" | "invalid-host" | "not-in-zones" | "same-registrable-domain";
}

/**
 * Target documents' domain law (Phase 3):
 * - Documents' domain MUST be a separate registrable domain (different eTLD+1) from the app host.
 * - Same-site configurations (exact, child subdomain, parent domain, sibling subdomain, shared) are ALWAYS rejected
 *   regardless of cloud (Cloudflare/AWS) or sign-in mode (OAuth/OIDC/Access).
 */
export function specDocumentsDomain(input: SpecDomainSetupInput): SpecDomainSetupDecision {
  const pages = input.pagesDomain.trim().toLowerCase();
  if (!pages || pages === "shared") {
    return { accepted: false, reason: "shared-disallowed" };
  }
  const appSite = registrableDomain(input.appHost);
  const pagesSite = registrableDomain(pages);
  if (!appSite || !pagesSite) {
    return { accepted: false, reason: "invalid-host" };
  }
  // (A whole domain of the account: a name under one of its zones is not one, deploy/own/plan.ts pagesProblem.)
  if (!input.zones.some((z) => pages === z.toLowerCase())) {
    return { accepted: false, reason: "not-in-zones" };
  }
  // (An app under the pages' own domain shares it, also where the two are sites apart: a domain that is a public suffix.)
  const app = input.appHost.trim().toLowerCase();
  const under = input.zones.map((z) => z.toLowerCase()).filter((z) => app === z || app.endsWith(`.${z}`));
  if (appSite === pagesSite || under.sort((x, y) => y.length - x.length)[0] === pages) {
    return { accepted: false, reason: "same-registrable-domain" };
  }
  return { accepted: true, reason: "ok" };
}
