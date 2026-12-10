// The sign-in's code exchange with an OIDC issuer (Cognito, or any other): the one network call of a sign-in. The
// gate inside Erga's Worker makes it (sso.ts), and the core signs what this gives.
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
): Promise<Identity | null> {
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
  const body = (await answer.json().catch(() => null)) as { id_token?: unknown } | null;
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
  return { p: name, sub: c.sub, email, name: typeof c.name == "string" ? c.name : "" };
}
