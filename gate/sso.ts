// The organization's sign-in where the gate runs inside Erga's Worker (SSO on Cloudflare): what the deploy says of
// it, read and checked one time, and the two parts of it that need the network. The deploy chooses one of two:
//
//   {"access": {"team", "aud"}}                        Cloudflare Access is in front of the shell's host, and signs
//                                                      each person in. The gate reads Access's proof (access.ts),
//                                                      and has no sign-in, callback, state or client secret
//   {"oidc": {"issuer", "authorize", "token",          an OIDC issuer (the organization's own). The gate runs the
//             "client", "end"?, "logoutParam"?}}       sign-in, and trades its code (oidc.ts) with the client's
//                                                      secret, which is a secret of the Worker. "end": the issuer's
//                                                      own sign-out (end_session_endpoint), where it publishes one:
//                                                      a sign-out here goes on to it (core.ts, Idp.end).
//                                                      "logoutParam": query param for the return URL on "end"
//                                                      (default "post_logout_redirect_uri", e.g. "logout_uri").
//
// Trap: with an issuer, nothing is in front of Erga's Worker: the gate, its first call, is the only check. With
// Access, Access keeps outsiders off the shell's host, and the gate still checks every request: Access's proof on the
// shell, and its own values on the documents' hosts and on the paths that Access lets through (core.ts, ACCESS_OPEN).
// One address of the server goes on with no proof, as nobody: its health report (core.ts, Config.health), which the
// account's deployer asks after each deploy, through its binding to the Worker (never through Access). With an issuer
// the report is so anyone's to read, as on a server where anyone may come in: the release's name and its checks.

import { type Access, accessOf, type AccessProof } from "./access.ts";
import type { Answer, Config } from "./core.ts";
import { oidcExchange, type OidcSignIn, oidcRefresh, type Renewed } from "./oidc.ts";

/** The issuer's name in the gate: one issuer, so the gate's sign-in goes straight to it. */
export const ISSUER = "sso";

export interface Sso {
  /** Who signs people in, as the core takes it (Config.idp). */
  idp: Config["idp"];
  /** The callback's network call: who signed in with the code; null: the issuer refused, or there is no issuer. */
  exchange(x: Extract<Answer, { do: "exchange" }>): Promise<OidcSignIn | null>;
  /** With an issuer: whether a sign-in's person is still the issuer's, asked with that sign-in's refresh token. */
  refresh?(x: { refresh: string; sub: string }): Promise<Renewed>;
  /** Behind Access: the person (or OAuth agent) of a request's proof, checked. */
  access?(request: Request): Promise<AccessProof | null>;
}

const TEAM = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const AUD = /^[0-9a-f]{32,128}$/;
/** Valid sign-out redirect query parameter name (e.g. `post_logout_redirect_uri`, `logout_uri`). */
export const LOGOUT_PARAM = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const https = (v: unknown): v is string => {
  if (typeof v != "string" || !/^https:\/\/[^\s/\x00-\x1f\x7f][^\s\x00-\x1f\x7f]*$/.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol == "https:" && !!u.hostname;
  } catch {
    return false;
  }
};

/**
 * The sign-in of the deploy's values: `value` is the setting (JSON, see the top), `secret` the client's secret at the
 * issuer. It throws on values that name no sign-in: a server with them answers nothing, never as one where anyone
 * may come in.
 */
export function ssoOf(value: string, secret: string, ask: typeof fetch = fetch): Sso {
  let o: { access?: Partial<Access>; oidc?: Record<string, unknown> } | null = null;
  try {
    o = JSON.parse(value);
  } catch {}
  const access = o?.access,
    oidc = o?.oidc;
  if (!o || typeof o != "object" || !access == !oidc) throw new Error('SSO must be JSON with one of "access" and "oidc".');
  if (access) {
    if (typeof access.team != "string" || !TEAM.test(access.team) || typeof access.aud != "string" || !AUD.test(access.aud))
      throw new Error('SSO\'s "access" needs the Zero Trust team\'s name ("team") and the Access application\'s audience tag ("aud").');
    const a: Access = { team: access.team, aud: access.aud };
    return { idp: "access", exchange: async () => null, access: (request) => accessOf(request, a, ask) };
  }
  return oidcOf(ISSUER, oidc!, secret, { setting: "SSO", secret: "SSO_CLIENT_SECRET" }, ask);
}

/**
 * An OIDC issuer under the gate's name `name`, from its values (the "oidc" part of SSO's JSON, or of OIDC_PROVIDER's:
 * server/identity/mode.ts) and the client's secret. It throws on values that name no issuer; `setting` names the
 * setting and its secret in the error.
 */
export function oidcOf(
  name: string,
  oidc: Record<string, unknown>,
  secret: string,
  names: { setting: string; secret: string },
  ask: typeof fetch = fetch
): Pick<Sso, "idp" | "exchange"> & Required<Pick<Sso, "refresh">> {
  const { issuer, authorize, token, client, end, logoutParam } = oidc;
  const setting = names.setting;
  if (!https(issuer) || !https(authorize) || !https(token) || typeof client != "string" || !client)
    throw new Error(`${setting}'s "oidc" needs "issuer", "authorize" and "token" (each https://...), and "client".`);
  if (end != null && !https(end))
    throw new Error(`${setting}'s "oidc" has an "end" that is no https://... address (the issuer's sign-out).`);
  if (logoutParam != null && (typeof logoutParam != "string" || !LOGOUT_PARAM.test(logoutParam) || logoutParam == "client_id"))
    throw new Error(`${setting}'s "oidc" has a bad "logoutParam" (use a query parameter name like logout_uri).`);
  if (!secret)
    throw new Error(`${setting} names an OIDC issuer, and the Worker has no ${names.secret}: the client's secret at the issuer.`);
  return {
    idp: {
      [name]: {
        authorize,
        client,
        scope: "openid email profile",
        ...(end ? { end } : {}),
        ...(logoutParam ? { logoutParam } : {}),
      },
    },
    exchange: (x) => (x.idp == name ? oidcExchange(name, { issuer, token, client, secret }, x, ask) : Promise.resolve(null)),
    refresh: (x) => oidcRefresh({ issuer, token, client, secret }, x, ask),
  };
}
