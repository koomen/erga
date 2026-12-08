// The gate's regional Lambda Function URL handler (SSO on AWS): the two things a CloudFront Function can't do, and
// nothing else. It holds no edge key, signs nothing and decides nothing: the CloudFront Functions (cloudfront.ts) do,
// before it and after it. CloudFront reaches it as a custom origin (deploy/hosts/aws/template.ts):
//
//   /_edge/callback   one HTTPS call: the code, traded at the issuer's token endpoint with this server's client
//                     secret, for who signed in. Its answer carries that in x-erga-identity, which the viewer-response
//                     function reads, checks against the sign-in's state, and signs. CloudFront calls this Lambda
//                     Function URL with Origin Access Control (AuthType AWS_IAM): no internet caller can invoke it.
//   /oauth/token,     (only when OAuth is enabled) the POST's body, sent again to the same address in the header
//   /oauth/register   x-erga-form, where the agents CloudFront Function decides; the function's answer goes back as it
//                     is (its status, its body, and the headers the core set: CORS's among them). Because CloudFront
//                     OAC does not sign POST bodies without a viewer-supplied x-amz-content-sha256 header, the OAuth
//                     Lambda Function URL uses AuthType NONE with no SSM access and checks CloudFront's origin header
//                     (x-erga-front, verified in constant time against GateKey from Secrets Manager).
//
// The distribution passes this function one viewer header, x-erga-exchange (deploy/hosts/aws/template.ts,
// GateOriginPolicy), and no cookie or query.
//
// The client secret is in Systems Manager in the stack's own region (the parameter GATE_LAMBDA.idp.*.secret names),
// read once for each instance.

import { type Answer, CALLBACK, EXCHANGE, FORM, formOf, FRONT, IDENTITY, type Identity, REFRESH, TOKEN } from "../../core.ts";
import { same } from "../../http.ts";
import { type Oidc, oidcExchange } from "../../oidc.ts";

/** The deploy's settings, put here by the build: the issuers by name, where each client secret is, and whether OAuth is on. */
declare const GATE_LAMBDA: {
  shell: string;
  idp: Record<string, Omit<Oidc, "secret"> & { secret: string }>;
  region: string;
  oauth?: boolean;
};
/** Build-time feature flags (optional: both on when imported directly in tests without Bun.build defines). */
declare const GATE_LAMBDA_OAUTH: boolean;
declare const GATE_LAMBDA_OIDC: boolean;
const cfg = () => GATE_LAMBDA;

/** AWS Lambda Function URL request event (Payload Format Version 2.0). */
export interface UrlEvent {
  rawPath: string;
  requestContext: { http: { method: string } };
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
}

/** AWS Lambda Function URL response (Payload Format Version 2.0). */
export interface UrlResponse {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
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

let frontCache: Promise<string> | null = null;
/** The shared origin header secret (Secrets Manager GateKey), read once when ERGA_FRONT_SECRET is set. */
const frontOf = (arn: string): Promise<string> =>
  (frontCache ??= (async () => {
    const sdk = "@aws-sdk/client-secrets-manager";
    const { SecretsManagerClient, GetSecretValueCommand } = await import(sdk);
    const got = await new SecretsManagerClient({ region: cfg().region }).send(new GetSecretValueCommand({ SecretId: arn }));
    return (got.SecretString as string) || "";
  })());

/**
 * The headers of the function's answer to /oauth/token that go back to the viewer: all that the core sets there.
 * (Not every header: the answer came through the distribution, and CloudFront refuses its own headers in a Lambda's
 * response.)
 */
const KEPT = ["cache-control", "content-type", "referrer-policy", "x-content-type-options", "access-control-allow-origin"];

const b64 = (text: string) => Buffer.from(text).toString("base64url");
const said = (statusCode: number, body: string, headers: Record<string, string> = {}, cookies?: string[]): UrlResponse => ({
  statusCode,
  headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8", ...headers },
  ...(cookies?.length ? { cookies } : {}),
  body,
});

export async function handler(
  event: UrlEvent,
  _context?: unknown,
  o: { fetch?: typeof fetch; secret?: (name: string) => Promise<string>; frontSecret?: () => Promise<string> } = {}
): Promise<UrlResponse> {
  const c = cfg();
  const h = event.headers ?? {};
  const path = event.rawPath;
  const ask = o.fetch ?? fetch;
  if (typeof GATE_LAMBDA_OAUTH == "undefined" || GATE_LAMBDA_OAUTH) {
    const frontArn = process.env.ERGA_FRONT_SECRET;
    if (frontArn || o.frontSecret) {
      const expected = await (o.frontSecret ? o.frontSecret() : frontOf(frontArn!)).catch(() => "");
      const sent = h[FRONT];
      if (!expected || expected.length < 16 || !sent || !same(sent, expected)) return said(403, "Forbidden");
    }
    if (path == "/oauth/token" || path == "/oauth/register") {
      const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, "base64").toString() : event.body) : "";
      const form = b64(formOf(true, body));
      const post = (pass: string) => ask(`https://${c.shell}${path}`, { method: "POST", headers: { [FORM]: form, [EXCHANGE]: pass } });
      let answer = await post(h[EXCHANGE] ?? "");
      const check = answer.headers.get(EXCHANGE);
      if (check) {
        const ok = await ask(`https://${c.shell}${REFRESH}`, { method: "POST", headers: { authorization: `Bearer ${check}` } });
        const v = ok.status == 200 ? ok.headers.get(TOKEN) : null;
        if (!v)
          return said(400, '{"error":"invalid_grant"}', {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          });
        answer = await post(v);
      }
      const headers: Record<string, string> = {};
      for (const name of KEPT) {
        const value = answer.headers.get(name);
        if (value) headers[name] = value;
      }
      return { statusCode: answer.status, headers, body: await answer.text() };
    }
  }
  if (typeof GATE_LAMBDA_OIDC == "undefined" || GATE_LAMBDA_OIDC) {
    const wrote = h[EXCHANGE];
    if (path != CALLBACK || !wrote) return said(404, "Not found");
    let x: Extract<Answer, { do: "exchange" }> | null = null;
    try {
      x = JSON.parse(Buffer.from(wrote, "base64url").toString()) as Extract<Answer, { do: "exchange" }>;
    } catch {}
    const idp = x && Object.hasOwn(c.idp, x.idp) ? c.idp[x.idp] : null;
    const identity: Identity | null = idp
      ? await oidcExchange(x!.idp, { ...idp, secret: await (o.secret ?? secretOf)(idp.secret) }, x!, ask)
      : null;
    // CloudFront skips viewer-response on status >= 400 (server/identity/admit.ts), so clear __Host-signin here on failure.
    return identity
      ? said(200, "", { [IDENTITY]: b64(JSON.stringify(identity)) })
      : said(400, "Sign-in didn't work. Try again.", {}, ["__Host-signin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"]);
  }
  return said(404, "Not found");
}
