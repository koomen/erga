// A pretend organization's sign-in (an OIDC issuer, the setting SSO: gate/sso.ts), for the tests and local development
// of a members-only server. One origin, the dev server's, under /__sso: the gate's exchange of a code goes there in
// local development (worker/platform.ts), and a test's browser reaches its page at the issuer's address through its
// own route (tests/e2e/access/members.e2e.ts).
//
//   GET  /authorize   its sign-in page: the person types their address
//   POST /authorize   back to the redirect with a code that names them
//   POST /token       the code for an ID token: their address, verified, and a subject from it
//
// It checks nothing and signs nothing: the gate reads the token straight from the token endpoint (gate/oidc.ts).

import { esc } from "../../shared/html.ts";

/** The issuer's address and client, as the setting SSO names them. */
export const MOCK_SSO = { issuer: "https://sso.example.com", client: "erga-local" };
/** SSO's value for the pretend issuer, and the client's secret. */
export const MOCK_SSO_SETTING = JSON.stringify({
  oidc: { ...MOCK_SSO, authorize: `${MOCK_SSO.issuer}/authorize`, token: `${MOCK_SSO.issuer}/token` },
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** The pretend issuer's answer to a request under /__sso (or at its own address); null: not one of its paths. */
export async function mockSso(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/__sso/, "");
  if (path == "/authorize" && request.method == "GET") {
    const q = url.searchParams;
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>Your organization's sign-in</title>
<form method="post"><label>Address <input name="email" autofocus></label>
<input type="hidden" name="redirect" value="${esc(q.get("redirect_uri") ?? "")}"><input type="hidden" name="state" value="${esc(q.get("state") ?? "")}">
<button>Sign in</button></form>`,
      { headers: { "content-type": "text/html; charset=utf-8" } }
    );
  }
  if (path == "/authorize" && request.method == "POST") {
    const f = new URLSearchParams(await request.text());
    const back = new URL(f.get("redirect") ?? "");
    back.searchParams.set("code", (f.get("email") ?? "").trim().toLowerCase());
    back.searchParams.set("state", f.get("state") ?? "");
    return new Response(null, { status: 302, headers: { location: back.toString() } });
  }
  if (path == "/token" && request.method == "POST") {
    const email = new URLSearchParams(await request.text()).get("code") ?? "";
    const claims = {
      iss: MOCK_SSO.issuer,
      aud: MOCK_SSO.client,
      exp: Math.floor(Date.now() / 1000) + 300,
      sub: `sub-${email}`,
      email,
      email_verified: true,
      name: email.split("@")[0],
    };
    return Response.json({ id_token: `${b64({ alg: "RS256" })}.${b64(claims)}.unsigned` });
  }
  return null;
}
