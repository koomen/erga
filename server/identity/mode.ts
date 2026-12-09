// How people sign in on a server: one of two modes, which its deploy decides. In both, the gate (gate/core.ts) is the
// one check in front of every request, and says who calls (caller.ts); the mode is who may come in, and with it
// where the gate runs.
//
//   oauth   Anyone may come in. The gate runs inside this Worker, as its first call (mount.ts), and the OAuth
//           providers an admin turns on sign people in (providers.ts has one entry for each provider; apps.ts and
//           settings.ts keep each provider's app). The deploy may add one OIDC issuer beside them (the setting
//           OIDC_PROVIDER, with the secret OIDC_CLIENT_SECRET): one more button, always on, at /auth/oidc. A test
//           instance's test issuer is one (deploy/live/).
//   gate    Only the organization's people come in: the gate signs them in at the organization's own sign-in, and
//           lets nobody else through. It runs in one of two places:
//             alb      behind an AWS Application Load Balancer (`gate/alb.ts`), which runs `authenticate-oidc` and
//                      signs `x-amzn-oidc-data` (verified directly on EC2).
//             inside   inside this Worker, as its first call (Cloudflare: gate/sso.ts). Cloudflare Access is in
//                      front of the app's host and the gate reads its proof; or the gate runs the sign-in with an
//                      OIDC issuer itself (the setting SSO, and with an issuer the secret SSO_CLIENT_SECRET).
//
// Each sign-in ends with a `Vouched` (server/directory/identities.ts), and the steps after it are the same
// (accounts.ts). Only this folder reads the mode. The rest of the app asks it what to show: the ways to sign in
// (signInChoices, settings.ts), the status (authOps), and the providers an admin adds a person by (providersOf).

import { type Alb, ALB_SIGN_IN_DAYS_MAX, parseAlbSetting } from "../../gate/alb.ts";
import type { AgentMode } from "../../gate/core.ts";
import { oidcOf, type Sso, ssoOf } from "../../gate/sso.ts";
import { OIDC, SSO } from "../../shared/sign-in.ts";
import { type AppValues, type Provider, PROVIDERS } from "./providers.ts";

/** The OAuth mode's values from the deploy: each provider's app, and a stand-in's origin for it (the tests'; null: its own). */
export interface OAuthSignIn {
  mode: "oauth";
  /** The deploy's app at each provider (its client ID and secret); the values an admin sets on /admin/auth win while set. */
  apps: Record<Provider, AppValues>;
  origins: Record<Provider, string | null>;
  /** The deploy's OIDC issuer beside the providers, or null. */
  issuer: Issuer | null;
}

/** An OIDC issuer beside the OAuth providers: its button's label, and the gate's sign-in with it (under the name OIDC). */
export type Issuer = { label: string } & Pick<Sso, "idp" | "exchange"> & Required<Pick<Sso, "refresh">>;

/** Only the organization's people: behind AWS ALB OIDC, or inside this Worker. */
export type GateSignIn = { mode: "gate"; at: "alb"; alb: Alb; ask?: typeof fetch } | { mode: "gate"; at: "inside"; sso: Sso };

export type SignIn = OAuthSignIn | GateSignIn;

/**
 * The mode, from the deploy's values. `sso`: SSO, the organization's sign-in (AWS ALB OIDC, Cloudflare Access, or an
 * OIDC issuer with `ssoSecret` / SSO_CLIENT_SECRET); values that name no sign-in throw (gate/sso.ts). `oidc`:
 * OIDC_PROVIDER, an issuer beside the OAuth providers (JSON: {"label", "oidc": {as SSO's}}), with `oidcSecret`
 * (OIDC_CLIENT_SECRET); only where anyone may come in. A server whose values throw here does not come up (every
 * request fails, the health check's too), and its error says what to do: it never comes up as one where anyone may
 * come in.
 */
export const signInOf = (o: {
  sso: string;
  ssoSecret: string;
  gateKey?: string;
  oidc: string;
  oidcSecret: string;
  apps: Record<Provider, AppValues>;
  origins: Record<Provider, string | null>;
}): SignIn => {
  const sso = o.sso.trim(),
    gateKey = (o.gateKey ?? "").trim(),
    oidc = o.oidc.trim();
  if (gateKey && !sso)
    throw new Error(
      "GATE_KEY is retired (CloudFront SSO gate was removed) and SSO is not set. Run `bun erga setup` to migrate this instance before deploying."
    );
  if (sso && oidc) throw new Error("OIDC_PROVIDER adds a sign-in where anyone may come in: a server with SSO takes none.");
  if (sso) {
    const alb = parseAlbSetting(sso);
    if (alb) return { mode: "gate", at: "alb", alb };
    return { mode: "gate", at: "inside", sso: ssoOf(sso, o.ssoSecret.trim()) };
  }
  return { mode: "oauth", apps: o.apps, origins: o.origins, issuer: oidc ? issuerOf(oidc, o.oidcSecret.trim()) : null };
};

/** OIDC_PROVIDER's issuer; it throws on values that name none. */
function issuerOf(value: string, secret: string): Issuer {
  let o: { label?: unknown; oidc?: unknown } | null = null;
  try {
    o = JSON.parse(value);
  } catch {}
  const label = typeof o?.label == "string" ? o.label.trim() : "";
  if (!label || label.length > 40 || !o?.oidc || typeof o.oidc != "object" || Array.isArray(o.oidc))
    throw new Error('OIDC_PROVIDER must be JSON with "label" (its button\'s, 40 characters at most) and "oidc" (as SSO\'s).');
  return { label, ...oidcOf(OIDC, o.oidc as Record<string, unknown>, secret, { setting: "OIDC_PROVIDER", secret: "OIDC_CLIENT_SECRET" }) };
}

/**
 * Where Erga runs the sign-in with an issuer: that issuer's name among the identities, and the question of a sign-in's
 * refresh token to it (the silent re-check of a person who is away: server/directory/recheck.ts). Null: no issuer.
 */
export const renewalOf = (signIn: SignIn): { provider: string; ask: NonNullable<Sso["refresh"]> } | null => {
  if (signIn.mode == "oauth") return signIn.issuer ? { provider: OIDC, ask: signIn.issuer.refresh } : null;
  return signIn.at == "inside" && signIn.sso.refresh ? { provider: SSO, ask: signIn.sso.refresh } : null;
};

/** The providers whose accounts sign in here, by id (shared/sign-in.ts has each one's name): those an admin adds a person by. */
export const providersOf = (signIn: SignIn): string[] =>
  signIn.mode == "gate" ? [SSO] : [...Object.keys(PROVIDERS), ...(signIn.issuer ? [OIDC] : [])];

/** Whether Cloudflare Access is in front of this server (SSO with Access, where Access handles agent OAuth). */
export const isAccessMode = (signIn: SignIn | null | undefined): boolean =>
  signIn?.mode == "gate" && signIn.at == "inside" && signIn.sso.idp == "access";

/** Whether an AWS Application Load Balancer is in front of this server. */
export const isAlbMode = (signIn: SignIn | null | undefined): boolean => signIn?.mode == "gate" && signIn.at == "alb";

/** A new Cloudflare Access application's session, in hours (deploy/hosts/cloudflare/access.ts makes it so). */
export const ACCESS_SESSION_HOURS = 24;

/**
 * Where a front's own session is the re-check of a sign-in (Cloudflare Access, the load balancer), its hours: the
 * admins' setting sign_in_recheck_hours is locked to them, and Erga refuses nobody for the age of a check
 * (server/directory/recheck.ts). Setup writes them in SSO ("hours": deploy/own/plan.ts, ssoSetting); a setting from
 * before has what setup made then (a day at Access, the load balancer's most). Null: the sign-in is Erga's own.
 */
export function frontSessionHours(sso: string): number | null {
  let o: { access?: { hours?: unknown }; alb?: { hours?: unknown } } | null = null;
  try {
    o = JSON.parse(sso.trim() || "null");
  } catch {}
  const front = o?.access ?? o?.alb;
  if (!front || typeof front != "object") return null;
  const { hours } = front;
  if (typeof hours == "number" && Number.isInteger(hours) && hours > 0) return hours;
  return o?.access ? ACCESS_SESSION_HOURS : ALB_SIGN_IN_DAYS_MAX * 24;
}

/** Whether a sign-in mode allows the AWS PrivateLink agent listener (only AWS ALB SSO). */
export const allowsPrivateAgent = (signIn: SignIn | null | undefined): boolean => isAlbMode(signIn);

/** Resolves the AWS PrivateLink agent listener config strictly behind an AWS ALB gate. */
export const privateAgentOf = (
  signIn: SignIn,
  host: string | null,
  key: string,
  secret: string | undefined
): { host: string; key: string } | null => (allowsPrivateAgent(signIn) && host && key && secret ? { host, key } : null);

/** Parses EXTERNAL_AGENTS ("off" | "bridge" | "oauth"; unset defaults to "oauth"). Throws on invalid values. */
export function parseAgentMode(raw: string | undefined): AgentMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v) return "oauth";
  if (v == "off" || v == "bridge" || v == "oauth") return v;
  throw new Error(`EXTERNAL_AGENTS must be "off", "bridge", or "oauth" (got "${raw}").`);
}

/** The server's external agents mode (defaults to "oauth" when omitted). */
export const agentModeOf = (platform: { agents?: AgentMode } | null | undefined): AgentMode => platform?.agents ?? "oauth";

/** Whether a person may create pasted tokens on this server (off behind Access/ALB or when external agents are off). */
export const pastedTokensOn = (platform: { signIn?: SignIn; agents?: AgentMode } | null | undefined): boolean =>
  agentModeOf(platform) != "off" && !isAccessMode(platform?.signIn) && !isAlbMode(platform?.signIn);

export { parsePrivateHost, parseRedirectList, validRedirectUri } from "../../shared/oauth-redirects.ts";
