// A test instance's test sign-in, for its live checks (checks.ts): `bun erga live setup|remove <host>`. A test instance
// is one whose entry in .erga/config.json has the mark `live` (`refusal`): every other one keeps its real sign-in, and
// setup, the checks and remove refuse it, whatever its name. Only `bun erga live setup <host> --test-instance` sets the
// mark, and only remove takes it away. A new members-only instance has no entry yet: setup's command makes it, and
// then the same `live setup` command again marks it. What setup makes, and remove deletes, each by its name:
//
//   the test issuer      a Worker erga-live-<the instance's Worker>, on workers.dev: deploy/verify/idp.ts (its people
//                        ada, bob, cy and dee, @example.com), with one client, whose redirect is the instance's callback
//   where anyone may     the instance's setting OIDC_PROVIDER in its entry (a deploy with --write-spec takes it to the
//   come in (open)       instance: server/identity/mode.ts), its secret OIDC_CLIENT_SECRET on the Worker; ada as its
//                        admin, bob and cy with write, and dee only while anyone may sign in, by their accounts at the
//                        issuer (rows in its database)
//   members only (sso)   the client's secret in .erga/secrets.json (deploy/own/store.ts), where `bun erga setup`
//                        takes it for the instance's first deploy; setup's command (`setupLine`) makes the instance
//                        with the issuer as its organization's sign-in. Its people sign in by their addresses there
//
// The issuer's password and keys, and the client's secret, are in .erga/live/<host>.json (mode 600; git ignores
// .erga/), and go only to Cloudflare: never printed. Remove takes the setting out of the entry, and once the instance
// runs without it (a deploy with --write-spec), deletes the secret and the issuer; the accounts stay (an admin
// removes them on the Users page).
//
// Trap: an instance whose OIDC_PROVIDER has no OIDC_CLIENT_SECRET does not come up (mode.ts). So the secret goes on
// before the setting, and comes off after it.
//
// Trap: the issuer's Worker is uploaded with all its values at once (its vars and secrets as bindings): a new upload
// replaces each one. Setup run again keeps the file's values, so a sign-in that runs keeps working.

import * as Effect from "effect/Effect";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AwsEntry, type CloudflareEntry, ergaDir, entryOf, isAws, readConfig, writeConfig } from "../cli/config.ts";
import { awsCli } from "../hosts/aws/cli.ts";
import { albIdpSecretName } from "../hosts/aws/machine.ts";
import { putOidcSecret } from "../hosts/aws/terraform.ts";
import { Cloudflare } from "../hosts/cloudflare/deployer/cloudflare-api.ts";
import { machineCredential } from "../local-credential.ts";
import { queryOf } from "../own/first.ts";
import { callbackOf, namesOf } from "../own/plan.ts";
import { putSecret, SSO_SECRET } from "../own/store.ts";
import { ROOT } from "../root.ts";
import { OIDC } from "../../shared/sign-in.ts";

/** The issuer's people (idp.ts), with what each one is on an open test instance. */
export const PEOPLE = {
  ada: { sub: "sub-ada", email: "ada@example.com", role: "admin" },
  bob: { sub: "sub-bob", email: "bob@example.com", role: "user" },
  cy: { sub: "sub-cy", email: "cy@example.com", role: "user" },
  // No access of her own: she comes in only while anyone may sign in (live/reader-recheck.ts takes that away).
  dee: { sub: "sub-dee", email: "dee@example.com", role: "anyone" },
} as const;
export type Person = keyof typeof PEOPLE;

/** A test instance's file: what its checks need, and what remove deletes. */
export interface Live {
  host: string;
  /** open: the issuer beside the instance's own sign-in; members: the issuer is its only sign-in (SSO). */
  mode: "open" | "members";
  /** Where the instance runs (omitted in older files: cloudflare). */
  where?: "cloudflare" | "aws";
  /** AWS test instances: profile, region, stack, and optional private MCP host. */
  aws?: { profile?: string; region: string; stack: string; privateMcp?: string };
  account: string;
  issuer: { worker: string; url: string };
  client: string;
  secret: string;
  password: string;
  key: string;
  signingKey: JsonWebKey & { kid: string };
  /**
   * A server setting that a check changed and has not put back yet (reader-recheck.ts writes it before its first
   * change): the next round puts it back first (checks.ts), so a round killed in between heals on the next one.
   */
  pendingRestore?: { signIn: "anyone" | "group" | "people" };
}

/** Why `bun erga live` leaves `host` alone, or null: a test instance is one whose entry has the mark, by no name. */
export const refusal = (host: string, dir = ergaDir(ROOT)): string | null =>
  entryOf(readConfig(dir), host)?.live
    ? null
    : `${host} is not marked as a test instance in .erga/config.json, so it keeps its real sign-in. If it is one: bun erga live setup ${host} --test-instance`;
/** Sets the mark on the instance's entry, or takes it away. No other code does: a write of the entry keeps it (withEntry). */
export function mark(host: string, on: boolean, dir: string) {
  const instances = readConfig(dir).instances.map((e) => {
    if (e.host != host) return e;
    const { live: _, ...rest } = e;
    return on ? { ...rest, live: true as const } : rest;
  });
  writeConfig(dir, { instances });
}
const file = (host: string, dir: string) => join(dir, "live", `${host}.json`);
const random = (bytes = 32) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

export function loadLive(host: string, dir = ergaDir(ROOT)): Live | null {
  return existsSync(file(host, dir)) ? (JSON.parse(readFileSync(file(host, dir), "utf8")) as Live) : null;
}
/** Writes, or (null) clears, the setting to put back on `host` (Live.pendingRestore). */
export function setPending(host: string, pending: Live["pendingRestore"] | null, dir = ergaDir(ROOT)) {
  const l = loadLive(host, dir);
  if (!l) throw new Error(`${host} has no file in .erga/live/: nothing to keep its setting in.`);
  const { pendingRestore: _, ...rest } = l;
  saveLive(pending ? { ...rest, pendingRestore: pending } : rest, dir);
}

function saveLive(l: Live, dir: string) {
  mkdirSync(join(dir, "live"), { recursive: true, mode: 0o700 });
  writeFileSync(file(l.host, dir), `${JSON.stringify(l, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file(l.host, dir), 0o600);
}

/** OIDC_PROVIDER's value for the issuer at `l` (server/identity/mode.ts). */
export const providerSetting = (l: Pick<Live, "issuer" | "client">) =>
  JSON.stringify({
    label: "Test issuer",
    oidc: { issuer: l.issuer.url, authorize: `${l.issuer.url}/authorize`, token: `${l.issuer.url}/token`, client: l.client },
  });

/** `bun erga setup`'s command for a members-only test instance with the issuer as its sign-in. */
export const setupLine = (l: Pick<Live, "host" | "issuer" | "client" | "where" | "aws">, pages: string) => {
  if (l.where == "aws") {
    const profile = l.aws?.profile ? ` --profile ${l.aws.profile}` : "";
    const priv = l.aws?.privateMcp ? ` (private_agent host=${l.aws.privateMcp})` : "";
    return `Apply deploy/hosts/aws/terraform/ for ${l.host} (pages=${pages}, issuer=${l.issuer.url}, client=${l.client}${priv}), export erga_bootstrap, then: bun erga register ${l.host} --host aws${profile} --terraform erga-bootstrap.json --bootstrap`;
  }
  return `bun erga setup ${l.host} --host cloudflare --deploys cloud --auto-deploy commits --sign-in sso --issuer ${l.issuer.url} --client ${l.client} --pages ${pages}`;
};

function cloudflare(): Cloudflare {
  const c = machineCredential();
  if (!c) throw new Error("This machine has no Cloudflare login: bunx cf auth login (or CLOUDFLARE_API_TOKEN).");
  return new Cloudflare(c.token);
}
const call = <A = unknown>(cf: Cloudflare, method: string, path: string, what: string, body?: unknown, allow404 = false) =>
  Effect.runPromise(cf.request<A>(method, path, what, body, { allow404 }));

/** Uploads the issuer's Worker with all its values, and turns on its workers.dev address: that address. */
async function deployIssuer(
  cf: Cloudflare,
  l: Omit<Live, "issuer">,
  name: string,
  redirect: string,
  extraVars: Record<string, string> = {}
): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(ROOT, "deploy/verify/idp.ts")], target: "browser", format: "esm", minify: true });
  if (!built.success) throw new Error(`The issuer does not build: ${built.logs.join("\n")}`);
  const code = await built.outputs[0].text();
  const vars = { CLIENT: l.client, REDIRECT: redirect, ...extraVars };
  const secrets = { CLIENT_SECRET: l.secret, PASSWORD: l.password, KEY: l.key, SIGNING_KEY: JSON.stringify(l.signingKey) };
  const form = new FormData();
  form.append(
    "metadata",
    JSON.stringify({
      main_module: "idp.js",
      compatibility_date: "2026-01-01",
      bindings: [
        ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
        ...Object.entries(secrets).map(([name, text]) => ({ type: "secret_text", name, text })),
      ],
    })
  );
  form.append("idp.js", new File([code], "idp.js", { type: "application/javascript+module" }));
  const acc = `/accounts/${l.account}`;
  await call(cf, "PUT", `${acc}/workers/scripts/${name}`, `upload the test issuer ${name}`, form);
  await call(cf, "POST", `${acc}/workers/scripts/${name}/subdomain`, `turn on ${name}'s workers.dev address`, {
    enabled: true,
    previews_enabled: false,
  });
  const sub = await call<{ subdomain: string }>(cf, "GET", `${acc}/workers/subdomain`, "read the account's workers.dev subdomain");
  const url = `https://${name}.${sub?.subdomain}.workers.dev`;
  // A new workers.dev address answers 404 for a while: three good answers of its discovery in a row, two minutes at most.
  let good = 0;
  for (const end = Date.now() + 120_000; good < 3; ) {
    good = (await fetch(`${url}/.well-known/openid-configuration`).then(
      (r) => r.ok,
      () => false
    ))
      ? good + 1
      : 0;
    if (good < 3 && Date.now() > end) throw new Error(`The test issuer at ${url} does not answer.`);
    if (good < 3) await Bun.sleep(2000);
  }
  return url;
}

/** The instance's entry on Cloudflare; or why not. */
function entryAt(host: string, dir: string): CloudflareEntry {
  const e = entryOf(readConfig(dir), host);
  if (!e || isAws(e)) throw new Error(`${host} has no Cloudflare entry in .erga/config.json.`);
  return e;
}

export interface SetupOptions {
  members: boolean;
  pages?: string;
  mark: boolean;
  where?: "cloudflare" | "aws";
  profile?: string;
  region?: string;
  privateMcp?: string;
  privatePrincipals?: string[];
}

/**
 * `bun erga live setup <host> [--test-instance] [--members --pages <domain>] [--host aws --profile <p> --region <r>]`:
 * the issuer, and the instance's side of it. The lines it prints. `mark` (--test-instance) says that the host is a
 * test instance: without it, only a marked one is set up.
 */
export async function setup(host: string, o: SetupOptions, dir = ergaDir(ROOT)): Promise<string[]> {
  const no = o.mark ? null : refusal(host, dir);
  if (no) throw new Error(no);
  const cf = cloudflare();
  const had = loadLive(host, dir);
  const existing = entryOf(readConfig(dir), host);
  const where: "cloudflare" | "aws" = o.where ?? (existing && isAws(existing) ? "aws" : (had?.where ?? "cloudflare"));
  const entry = o.members ? null : entryAt(host, dir);
  if (o.members && existing && !had) {
    if (where == "aws" && !isAws(existing)) throw new Error(`${host} is registered on Cloudflare, not AWS.`);
    if (where != "aws") throw new Error(`${host} is registered already: a members-only test instance is made new, by setup's command.`);
  }
  // A new members-only instance (or AWS instance using Cloudflare for the test OIDC issuer Worker): pick Cloudflare account.
  const registered = readConfig(dir).instances.find((e): e is CloudflareEntry => !!e.live && !isAws(e));
  const account = entry?.account ?? had?.account ?? registered?.account;
  if (!account) throw new Error("No Cloudflare account: set up the open test instance first.");
  const existingAws = existing && isAws(existing) ? (existing as AwsEntry) : null;
  const worker = entry?.worker ?? existingAws?.aws.stack ?? host.replace(/\./g, "-");
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const awsMeta =
    where == "aws"
      ? {
          profile: o.profile ?? existingAws?.profile ?? had?.aws?.profile,
          region: o.region ?? existingAws?.aws.region ?? had?.aws?.region ?? "us-west-2",
          stack: existingAws?.aws.stack ?? had?.aws?.stack ?? namesOf(host).worker,
          ...((o.privateMcp ?? existingAws?.aws.privateAgent?.host ?? had?.aws?.privateMcp)
            ? { privateMcp: o.privateMcp ?? existingAws?.aws.privateAgent?.host ?? had?.aws?.privateMcp }
            : {}),
        }
      : undefined;
  const base = had
    ? { ...had, where, ...(awsMeta ? { aws: awsMeta } : {}) }
    : {
        host,
        mode: o.members ? ("members" as const) : ("open" as const),
        where,
        ...(awsMeta ? { aws: awsMeta } : {}),
        account,
        client: "erga-live",
        secret: random(),
        password: random(18),
        key: random(),
        signingKey: { ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), kid: "live" },
      };
  const name = `erga-live-${worker}`;
  const alb = where == "aws";
  const url = await deployIssuer(cf, base, name, callbackOf(host, alb), alb ? { ALLOW_NO_PKCE: "1" } : {});
  const l: Live = { ...base, issuer: { worker: name, url } };
  saveLive(l, dir);
  const lines = [`PASS  The test issuer runs at ${url}, for ${host}: its people sign in there as ada, bob, cy and dee.`];
  if (where == "aws") {
    await putOidcSecret(
      awsCli({ profile: awsMeta!.profile && awsMeta!.profile != "default" ? awsMeta!.profile : undefined, region: awsMeta!.region }),
      awsMeta!.stack,
      l.secret,
      dir
    );
    lines.push(`PASS  The client's secret is in AWS Secrets Manager (${awsMeta!.region}) as ${albIdpSecretName(awsMeta!.stack)}.`);
    if (existing) {
      mark(host, true, dir);
      return [...lines, `PASS  ${host}'s entry has the mark of a test instance: bun erga live ${host}`];
    }
    return [
      ...lines,
      `NEXT  ${setupLine(l, o.pages ?? "<pages domain>")}`,
      `NEXT  Then this command again: it marks the new instance's entry as a test instance.`,
    ];
  }
  if (o.members) {
    putSecret(host, SSO_SECRET, l.secret, dir);
    if (existing) {
      mark(host, true, dir);
      return [...lines, `PASS  ${host}'s entry has the mark of a test instance: bun erga live ${host}`];
    }
    return [
      ...lines,
      `PASS  The client's secret is in .erga/secrets.json, for setup's first deploy of ${host}.`,
      `NEXT  ${setupLine(l, o.pages ?? "<pages domain>")}`,
      `NEXT  Then this command again: it marks the new instance's entry as a test instance.`,
    ];
  }
  // Where anyone may come in: the issuer beside the instance's own sign-in.
  const acc = `/accounts/${account}`;
  await call(cf, "PUT", `${acc}/workers/scripts/${entry!.worker}/secrets`, `set ${entry!.worker}'s ${"OIDC_CLIENT_SECRET"}`, {
    name: "OIDC_CLIENT_SECRET",
    text: l.secret,
    type: "secret_text",
  });
  const config = readConfig(dir);
  writeConfig(dir, {
    instances: config.instances.map((e) =>
      e.host == host && !isAws(e) ? { ...e, live: true as const, vars: { ...e.vars, OIDC_PROVIDER: providerSetting(l) } } : e
    ),
  });
  const q = await queryOf(cf, acc, entry!.worker, "seed the test people");
  const now = Date.now();
  for (const [login, p] of Object.entries(PEOPLE)) {
    const taken = await q("SELECT login FROM identities WHERE provider = ?1 AND subject = ?2", [OIDC, p.sub]);
    if (taken.length) continue;
    await q(
      "INSERT INTO users (login, name, role, access, created, added_via) VALUES (?1, ?2, ?3, ?4, ?5, 'bun erga live setup') ON CONFLICT (login) DO NOTHING",
      [login, login, p.role == "admin" ? "admin" : "user", p.role == "user" ? "user" : null, now]
    );
    await q("INSERT INTO identities (provider, subject, login, handle, created) VALUES (?1, ?2, ?3, ?4, ?5)", [
      OIDC,
      p.sub,
      login,
      p.email,
      now,
    ]);
  }
  return [
    ...lines,
    `PASS  ${entry!.worker} has the secret OIDC_CLIENT_SECRET; its entry has OIDC_PROVIDER and the mark of a test instance; ada is its admin, bob and cy are users.`,
    `NEXT  bun erga deploy ${host} --write-spec (the setting goes to the instance with it)`,
  ];
}

/**
 * `bun erga live remove <host>`: deletes what setup made, but the accounts, in two runs where the instance has the
 * setting; the mark goes last. A host with no entry (a members-only instance that setup's command never made) has only
 * the issuer and the file to delete.
 */
export async function remove(host: string, dir = ergaDir(ROOT)): Promise<string[]> {
  const e = entryOf(readConfig(dir), host);
  const no = e ? refusal(host, dir) : null;
  if (no) throw new Error(no);
  const l = loadLive(host, dir);
  if (!l) {
    if (e) mark(host, false, dir);
    return [`PASS  ${host} has no test sign-in${e ? ", and its entry has no mark of a test instance now" : ""}.`];
  }
  const cf = cloudflare();
  const acc = `/accounts/${l.account}`;
  const lines: string[] = [];
  if (l.mode == "open" && e && !isAws(e)) {
    if (e.vars?.OIDC_PROVIDER) {
      const { OIDC_PROVIDER: _, ...vars } = e.vars;
      const config = readConfig(dir);
      writeConfig(dir, { instances: config.instances.map((x) => (x.host == host && !isAws(x) ? { ...x, vars } : x)) });
      lines.push(`PASS  ${host}'s entry has no OIDC_PROVIDER.`);
    }
    const q = await queryOf(cf, acc, e.worker, "read the instance's spec");
    const [spec] = await q("SELECT spec FROM deploy_spec ORDER BY id DESC LIMIT 1", []);
    if (spec && String(spec.spec).includes("OIDC_PROVIDER"))
      return [
        ...lines,
        `NEXT  bun erga deploy ${host} --write-spec, then bun erga live remove ${host} again: the instance still has the setting.`,
      ];
    await call(
      cf,
      "DELETE",
      `${acc}/workers/scripts/${e.worker}/secrets/OIDC_CLIENT_SECRET`,
      "delete the secret OIDC_CLIENT_SECRET",
      undefined,
      true
    );
    lines.push(`PASS  ${e.worker} has no OIDC_CLIENT_SECRET. Its test accounts stay, for an admin to remove.`);
  }
  await call(cf, "DELETE", `${acc}/workers/scripts/${l.issuer.worker}`, `delete the test issuer ${l.issuer.worker}`, undefined, true);
  rmSync(file(host, dir), { force: true });
  if (e) mark(host, false, dir);
  return [
    ...lines,
    `PASS  The test issuer ${l.issuer.worker} is deleted, and .erga/live/${host}.json${e ? "; the entry has no mark of a test instance now" : ""}.`,
  ];
}
