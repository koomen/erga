// The sign-in's code exchange with an OIDC issuer (Cognito, or any other): the one network call of a sign-in. The
// gate inside Erga's Worker makes it (sso.ts), and the core signs what this gives. And the question of a sign-in's
// refresh token to the issuer, later: whether its person is still the issuer's (server/directory/recheck.ts asks).
//
// The ID token comes straight from the issuer's token endpoint, over TLS, with this server's client secret: so its
// signature needs no check (OpenID Connect Core 3.1.3.7), and the gate needs no RS256. Its claims are still checked:
// the issuer, this client (alone, or as the authorized party), its start and its end. Its address counts only with
// the issuer's own word that it verified it.

import type { Identity } from "./core.ts";

export interface Oidc {
  /** The issuer (the `iss` of its tokens), and its token endpoint. */
  issuer: string;
  token: string;
  client: string;
  secret: string;
}

const claimsOf = (jwt: string): Record<string, unknown> | null => {
  try {
    const parts = jwt.split(".");
    if (parts.length != 3 || !parts[0] || !parts[1] || !parts[2]) return null;
    const part = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (ch) => ch.charCodeAt(0))));
    return claims && typeof claims == "object" && !Array.isArray(claims) ? claims : null;
  } catch {
    return null;
  }
};

/** What a code's exchange gives: who signed in, and the issuer's refresh token, where it gave one. */
export interface OidcSignIn {
  who: Identity;
  refresh: string | null;
}

/**
 * What the issuer answers a refresh token: its person is still the issuer's ("good", with the token to ask with next,
 * where it gave a new one), no longer ("gone"), or it gave no answer.
 */
export type Renewed = { is: "good"; refresh: string | null } | { is: "gone" } | { is: "unknown" };

/** The issuer has this long to answer a refresh token: the request that asks waits for it. */
const RENEW_MS = 5000;

/** A proof's `nbf` may be this far ahead of this server's clock (the issuer's clock is not this one). */
export const CLOCK_SKEW_MS = 60_000;

/**
 * Who the code's sign-in was, as the issuer `name`; null: the issuer refused, or its token isn't for this client.
 * `x.iss`: the issuer that the callback named, if it named one (RFC 9207): another than this one is a mix-up of two
 * issuers' answers (RFC 9700 4.4), and nothing is traded.
 */
export async function oidcExchange(
  name: string,
  o: Oidc,
  x: { code: string; verifier: string; redirect: string; iss?: string },
  ask: typeof fetch = fetch,
  now = Date.now()
): Promise<OidcSignIn | null> {
  if (x.iss != null && x.iss !== o.issuer) return null;
  const answer = await ask(o.token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: x.code,
      redirect_uri: x.redirect,
      client_id: o.client,
      client_secret: o.secret,
      code_verifier: x.verifier,
    }),
    redirect: "manual",
  }).catch(() => null);
  if (!answer?.ok) return null;
  const body = (await answer.json().catch(() => null)) as { id_token?: unknown; refresh_token?: unknown } | null;
  const c = typeof body?.id_token == "string" ? claimsOf(body.id_token) : null;
  if (!c || c.iss !== o.issuer || typeof c.sub != "string" || !c.sub) return null;
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(o.client) || typeof c.exp != "number" || !Number.isFinite(c.exp) || c.exp * 1000 <= now) return null;
  // For several audiences, the token names this client as its authorized party; a party it names is this client
  // (OpenID Connect Core 3.1.3.7, 4 and 5). And it is valid by now (RFC 7519 4.1.5).
  if (c.azp === undefined ? aud.length > 1 : c.azp !== o.client) return null;
  if (c.nbf !== undefined && (typeof c.nbf != "number" || !Number.isFinite(c.nbf) || c.nbf * 1000 > now + CLOCK_SKEW_MS)) return null;
  // An address counts only when the issuer says that it verified it (`email_verified`: true, or the text "true").
  // Trap: no claim is not a yes. Erga takes the gate's address as verified (server/identity/caller.ts), and finds a
  // person an admin added by it: an issuer that lets a person type any address would sign them in as that person.
  // An issuer that sends no such claim gives no address: its people sign in by their subject alone.
  const email = typeof c.email == "string" && (c.email_verified === true || c.email_verified === "true") ? c.email : "";
  const refresh = typeof body?.refresh_token == "string" && body.refresh_token ? body.refresh_token : null;
  return { who: { p: name, sub: c.sub, email, name: typeof c.name == "string" ? c.name : "" }, refresh };
}

/**
 * Whether the person `x.sub` of a sign-in is still the issuer's, asked with the refresh token of that sign-in. Only
 * the issuer's own no is one (`invalid_grant`, RFC 6749 5.2: the person is disabled or deleted, or the token ended):
 * an issuer that is down, or that refuses this client, gave no answer. A yes that names another person is none.
 */
export async function oidcRefresh(o: Oidc, x: { refresh: string; sub: string }, ask: typeof fetch = fetch): Promise<Renewed> {
  const answer = await ask(o.token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: x.refresh, client_id: o.client, client_secret: o.secret }),
    redirect: "manual",
    signal: AbortSignal.timeout(RENEW_MS),
  }).catch(() => null);
  if (!answer) return { is: "unknown" };
  const body = (await answer.json().catch(() => null)) as Record<string, unknown> | null;
  const said = refreshAnswer(answer.status, body);
  // A new ID token is of the same person, by the same issuer (OpenID Connect Core 12.2).
  if (said.is == "good" && body?.id_token !== undefined) {
    const c = typeof body.id_token == "string" ? claimsOf(body.id_token) : null;
    if (c?.iss !== o.issuer || c.sub !== x.sub) return { is: "unknown" };
  }
  return said;
}

/** What a token endpoint's answer to a refresh token says (RFC 6749 5.2 and 6): its own no, a new access token (with the next refresh token, if it gave one), or nothing. */
export function refreshAnswer(status: number, body: Record<string, unknown> | null): Renewed {
  if (status == 400 && body?.error === "invalid_grant") return { is: "gone" };
  if (status < 200 || status > 299 || typeof body?.access_token != "string" || !body.access_token) return { is: "unknown" };
  return { is: "good", refresh: typeof body.refresh_token == "string" && body.refresh_token ? body.refresh_token : null };
}
