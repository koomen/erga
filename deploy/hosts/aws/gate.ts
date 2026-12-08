// The gate in front of an instance on AWS (SSO: gate/mounts/aws/cloudfront.ts, gate/mounts/aws/lambda.ts): what the deploy
// does for it besides the stacks (deploy/hosts/aws/template.ts has its resources).
//
//   the code       the gate's CloudFront Functions (sign-in, request check, response signer, and OAuth when enabled)
//                  and its regional Lambda Function URLs, built for this instance (gate/build.ts): its settings are in
//                  the code, since CloudFront Functions have no environment variables. The templates carry the code
//   the edge key   one random value in the functions' KeyValueStore, which signs every cookie and token of the gate.
//                  CloudFormation can't write a store's key: the deploy puts it there one time, after the us-east-1
//                  stack made the store and before a distribution exists. It is made on this machine, goes to the
//                  store, and is kept nowhere else: Erga never holds it
//
// The gate's two other secrets are not this file's: the key that the distributions send the machine (GATE_KEY) is the
// stack's own secret, which AWS makes (template.ts, GateKey; the machine reads it at each deploy: machine.ts); the
// client secret of the organization's sign-in is a parameter in the instance's own region that the user's own page
// writes (setup.ts, putOidcSecret), and only the callback Lambda reads it.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFunction, buildLambda, buildPagesFunction, partsFor } from "../../../gate/build.ts";
import { type AgentMode, type Config, SIGN_IN_DAYS } from "../../../gate/core.ts";
import { gateParam } from "./deployer/aws";
import { gateHash } from "../../release";
import type { Aws } from "./cli";
import { type AwsShape, type GateCode, idpSecretParam, type Oidc, paramPath } from "./template";

/** SSM parameter name under /erga/<stack>/ holding CloudFront's edge signing key when the private agent listener is enabled. */
export const EDGE_KEY_VAR = "GATE_EDGE_KEY";

/** Records which gate the stacks have now (deploy/release.ts, gateHash), after setup applied them. */
export const putGateHash = (aws: Aws, stack: string, hash = gateHash()) =>
  aws("ssm", "put-parameter", "--name", gateParam(stack), "--type", "String", "--overwrite", "--value", hash);

/** The name of the organization's sign-in in the gate (one issuer: the gate's sign-in goes straight to it). */
const IDP = "sso";
/** CloudFormation's limit on a Lambda function's code in a template (ZipFile). */
export const INLINE_MAX = 4096;

/** Optional external-agent service settings embedded into the AWS gate functions. */
export interface GateAgentOptions {
  redirects?: string[];
  trustedRedirects?: string[];
  privateHost?: string;
}

/**
 * The gate's settings for an instance: its hosts, and the organization's sign-in. Only people with a proof come in.
 * `days`: how long a sign-in lasts (--sign-in-days). `agents`: external agents mode (default "bridge": zero public OAuth).
 */
export const gateSettings = (
  d: NonNullable<AwsShape["domains"]>,
  oidc: Oidc,
  days = SIGN_IN_DAYS,
  agents: AgentMode = "bridge",
  extra: GateAgentOptions = {}
): Omit<Config, "key"> => ({
  shell: d.app,
  content: d.pages,
  https: true,
  open: false,
  idp: {
    [IDP]: {
      authorize: oidc.authorize,
      client: oidc.clientId,
      scope: "openid email profile",
      ...(oidc.end ? { end: oidc.end, ...(oidc.logoutParam ? { logoutParam: oidc.logoutParam } : {}) } : {}),
    },
  },
  agents,
  ...(extra.redirects?.length ? { redirects: extra.redirects } : {}),
  ...(extra.trustedRedirects?.length ? { trustedRedirects: extra.trustedRedirects } : {}),
  ...(extra.privateHost ? { privateHost: extra.privateHost } : {}),
  hours: days * 24,
});

function inlineLambda(built: string, name: string): string {
  // The build is a module; CloudFormation's inline code is a script (index.js).
  const code = built.replace(/export\s*\{\s*([\w$]+) as handler\s*\};?\s*$/, "exports.handler=$1;");
  if (code == built) throw new Error(`The gate's ${name} Lambda build has no handler.`);
  if (code.length > INLINE_MAX)
    throw new Error(`The gate's ${name} Lambda function is ${code.length} characters: CloudFormation takes ${INLINE_MAX} inline at most.`);
  return code;
}

/**
 * The gate's code for an instance (template.ts, GateCode). `region`: the instance's region, where the regional
 * callback Lambda reads the client's secret from Parameter Store. `days` and `agents`: gateSettings'.
 */
export async function gateCode(
  stack: string,
  d: NonNullable<AwsShape["domains"]>,
  oidc: Oidc,
  region: string,
  days?: number,
  agents?: AgentMode,
  extra?: GateAgentOptions
): Promise<GateCode> {
  const config = gateSettings(d, oidc, days, agents, extra);
  const parts = partsFor(config.agents);
  const [functions, pages, lambda, oauthLambda] = await Promise.all([
    Promise.all(parts.map(async (part) => [part, await buildFunction(part, config)] as const)).then(
      (entries) => Object.fromEntries(entries) as GateCode["functions"]
    ),
    buildPagesFunction(config),
    buildLambda({
      shell: d.app,
      region,
      idp: { [IDP]: { issuer: oidc.issuer, token: oidc.token, client: oidc.clientId, secret: idpSecretParam(stack) } },
      oauth: false,
    }).then((b) => inlineLambda(b, "callback")),
    config.agents == "oauth"
      ? buildLambda({ shell: d.app, region, idp: {}, oauth: true }).then((b) => inlineLambda(b, "OAuth"))
      : Promise.resolve(undefined),
  ]);
  return { functions, pages, lambda, ...(oauthLambda ? { oauthLambda } : {}) };
}

/**
 * Puts the edge key in the gate's KeyValueStore (`store`: its ARN, the us-east-1 stack's output), unless it has one: a
 * new key would end every sign-in and every agent's token. The key goes through a file of this user's only, never a
 * command line (a process list shows a command's words, and the CLI takes a value that starts with "-" for an option),
 * and the file goes at once.
 *
 * When `sync` is given (the optional EC2 private agent listener is enabled), writes that exact same signing key into
 * regional Parameter Store at `/erga/<stack>/GATE_EDGE_KEY` (encrypted with `alias/erga-<stack>`) so the EC2 private
 * gate mount (`gate/mounts/web.ts`) verifies CloudFront-minted OAuth codes and agent tokens with the same key.
 * The result: whether it made a new key in the KeyValueStore.
 */
export async function putEdgeKey(aws: Aws, store: string, sync?: { aws: Aws; stack: string }): Promise<boolean> {
  const existing = await aws<{ Value?: string }>("cloudfront-keyvaluestore", "get-key", "--kvs-arn", store, "--key", "key").then(
    (r) => r?.Value ?? "",
    (e: Error) => {
      if (/ResourceNotFound|not found/i.test(e.message)) return null;
      throw e;
    }
  );
  const created = existing == null;
  const value = created ? randomBytes(48).toString("base64url") : existing;
  if (!created && !sync) return false;
  const dir = mkdtempSync(join(tmpdir(), "erga-edge-key-"));
  const file = join(dir, "key");
  writeFileSync(file, value, { mode: 0o600 });
  try {
    if (created) {
      const { ETag } = await aws<{ ETag: string }>("cloudfront-keyvaluestore", "describe-key-value-store", "--kvs-arn", store);
      await aws("cloudfront-keyvaluestore", "put-key", "--kvs-arn", store, "--key", "key", "--value", `file://${file}`, "--if-match", ETag);
    }
    if (sync) {
      if (!value) throw new Error("The gate's KeyValueStore has an empty edge key: cannot sync it to the private agent listener.");
      await sync.aws(
        "ssm",
        "put-parameter",
        "--name",
        `${paramPath(sync.stack)}${EDGE_KEY_VAR}`,
        "--type",
        "SecureString",
        "--key-id",
        `alias/erga-${sync.stack}`,
        "--overwrite",
        "--value",
        `file://${file}`
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return created;
}
