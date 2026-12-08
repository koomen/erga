// The gate's Lambda@Edge function (SSO on AWS): the two things a CloudFront Function can't do, and nothing else. It
// holds no edge key, signs nothing and decides nothing: the CloudFront Function (cloudfront.ts) does, before it and
// after it. It is the origin request of three behaviors (/_edge/*, where only the callback comes this far,
// /oauth/token, and /oauth/register):
//
//   /_edge/callback   one HTTPS call: the code, traded at the issuer's token endpoint with this server's client
//                     secret, for who signed in. Its answer carries that in x-erga-identity, which the viewer-response
//                     function reads, checks against the sign-in's state, and signs.
//   /oauth/token,     the POST's body, sent again to the same address in the header x-erga-form, where the function
//   /oauth/register   decides; the function's answer goes back as it is (its status, its body, and the headers the
//                     core set: CORS's among them). The body goes as the core's `formOf` reads it (8 KB at most,
//                     as in a Worker; the function let only a form or JSON come this far), in base64url: a header's
//                     value holds no line break, and JSON has them. With it goes the pass that the function put on
//                     the request (x-erga-exchange): the function reads a body only with its own pass, never a
//                     client's header (cloudfront-agents.ts).
//
// The distribution passes this function one header of the request, x-erga-exchange (deploy/hosts/aws/template.ts,
// GateOriginPolicy), and no cookie or query.
//
// The form's header is 10,923 characters at most. CloudFront's documentation gives no limit for one header, and
// 32,768 bytes for a request without its body (not tested on a distribution).
//
// The client secret is in Systems Manager (the parameter GATE_LAMBDA.secret names), read once for each instance.

import { type Answer, EXCHANGE, FORM, formOf, IDENTITY, type Identity, REFRESH, TOKEN } from "../../core.ts";
import { type Oidc, oidcExchange } from "../../oidc.ts";

/** The deploy's settings, put here by the build: the issuers by name, and where each one's client secret is. */
declare const GATE_LAMBDA: { shell: string; idp: Record<string, Omit<Oidc, "secret"> & { secret: string }>; region: string };
const cfg = () => GATE_LAMBDA;

interface Header {
  key?: string;
  value: string;
}
interface LambdaRequest {
  method: string;
  uri: string;
  headers: Record<string, Header[]>;
  body?: { data: string; encoding: "base64" | "text" };
}
interface LambdaResponse {
  status: string;
  headers: Record<string, Header[]>;
  body?: string;
}

const secrets = new Map<string, Promise<string>>();
/** A secret parameter's value (Systems Manager), read once. */
const secretOf = (name: string): Promise<string> => {
  let s = secrets.get(name);
  if (!s) {
    s = (async () => {
      // The Lambda runtime's own SDK.
      const sdk = "@aws-sdk/client-ssm";
      const { SSMClient, GetParameterCommand } = await import(sdk);
      const got = await new SSMClient({ region: cfg().region }).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      return got.Parameter.Value as string;
    })();
    secrets.set(name, s);
  }
  return s;
};

/**
 * The headers of the function's answer to /oauth/token that go back to the viewer: all that the core sets there.
 * (Not every header: the answer came through the distribution, and CloudFront refuses its own headers in a Lambda's
 * response.)
 */
const KEPT = ["cache-control", "content-type", "referrer-policy", "x-content-type-options", "access-control-allow-origin"];

const b64 = (text: string) => Buffer.from(text).toString("base64url");
const said = (status: number, body: string, headers: Record<string, Header[]> = {}): LambdaResponse => ({
  status: String(status),
  headers: { "cache-control": [{ value: "no-store" }], "content-type": [{ value: "text/plain; charset=utf-8" }], ...headers },
  body,
});

export async function handler(
  event: { Records: [{ cf: { request: LambdaRequest } }] },
  _context?: unknown,
  o: { fetch?: typeof fetch; secret?: (name: string) => Promise<string> } = {}
): Promise<LambdaResponse> {
  const request = event.Records[0].cf.request;
  const c = cfg();
  const ask = o.fetch ?? fetch;
  if (request.uri == "/oauth/token" || request.uri == "/oauth/register") {
    const body = request.body
      ? request.body.encoding == "base64"
        ? Buffer.from(request.body.data, "base64").toString()
        : request.body.data
      : "";
    const form = b64(formOf(true, body));
    const post = (pass: string) => ask(`https://${c.shell}${request.uri}`, { method: "POST", headers: { [FORM]: form, [EXCHANGE]: pass } });
    let answer = await post(request.headers[EXCHANGE]?.[0]?.value ?? "");
    const check = answer.headers.get(EXCHANGE);
    if (check) {
      const ok = await ask(`https://${c.shell}${REFRESH}`, { method: "POST", headers: { authorization: `Bearer ${check}` } });
      const v = ok.status == 200 ? ok.headers.get(TOKEN) : null;
      if (!v)
        return said(400, '{"error":"invalid_grant"}', {
          "content-type": [{ value: "application/json" }],
          "access-control-allow-origin": [{ value: "*" }],
          "x-content-type-options": [{ value: "nosniff" }],
          "referrer-policy": [{ value: "no-referrer" }],
        });
      answer = await post(v);
    }
    const headers: Record<string, Header[]> = {};
    for (const name of KEPT) {
      const value = answer.headers.get(name);
      if (value) headers[name] = [{ value }];
    }
    return { status: String(answer.status), headers, body: await answer.text() };
  }
  const wrote = request.headers[EXCHANGE]?.[0]?.value;
  if (request.uri != "/_edge/callback" || !wrote) return said(404, "Not found");
  const clearState = { "set-cookie": [{ value: "__Host-signin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" }] };
  let x: Extract<Answer, { do: "exchange" }> | null = null;
  try {
    x = JSON.parse(Buffer.from(wrote, "base64url").toString()) as Extract<Answer, { do: "exchange" }>;
  } catch {}
  const idp = x && Object.prototype.hasOwnProperty.call(c.idp, x.idp) ? c.idp[x.idp] : null;
  const identity: Identity | null = idp
    ? await oidcExchange(x!.idp, { ...idp, secret: await (o.secret ?? secretOf)(idp.secret) }, x!, ask)
    : null;
  // CloudFront skips viewer-response on status >= 400 (server/identity/admit.ts), so clear __Host-signin here on failure.
  return identity
    ? said(200, "", { [IDENTITY]: [{ value: b64(JSON.stringify(identity)) }] })
    : said(400, "Sign-in didn't work. Try again.", clearState);
}
