// The verify harness on Cloudflare (deploy/verify/main.ts): a setting's real Erga (erga.ts) and, for SSO/Access, its test
// issuer Worker (idp.ts), deployed and removed again. Every Worker's name starts with erga-verify-. The gate has no
// Worker of its own: it is Erga's Worker's first call (gate/mounts/web.ts).
//
//   erga-verify-idp-N   SSO and Access: the test issuer (idp.ts), on workers.dev (a third site, as an organization's
//                       issuer is)
//   erga-verify-N       a complete Erga of this checkout (erga.ts), with its D1 database and R2 bucket, deployed by
//                       the repository's pipeline (deploy/pipeline/). Settings 2 & 3 use OIDC SSO; setting 4 puts
//                       Cloudflare Access in front of the shell (access.ts); setting 1 uses OAuth mode. Its
//                       documents' hosts exist only after the seed made the documents: they get Custom Domains then
//
// The hosts are Custom Domains: each one makes its own DNS record and gets its own certificate, which a host two
// levels under the zone needs. (An instance's content domain is a zone itself, with one wildcard record and the
// zone's own certificate; here settings share one zone.)
// Every Worker goes to the settings' Cloudflare account with the suite's token (dedicated.ts, tokenNow), has the
// suite's name, and binds nothing of the account but the suite's own; every host is a run's host, under one of the two
// test zones (safe.ts, workerProblem).
//
// A deploy is a list of parts (update.ts): the issuer (for SSO/Access), then the real Erga. The step `update`
// (`bun erga verify update`, on a setting that a run kept) deploys again each part whose built code, settings or
// secrets changed, on the Workers, the database and the bucket that are there. It makes no host: the Custom Domains
// and their certificates stay, and so do the people and the documents of the seed.

import { randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { zoneIdOf } from "../hosts/cloudflare/account.ts";
import { PAGES_RECORD } from "../hosts/cloudflare/pipeline.ts";
import { deployAccess, removeAccess } from "./access.ts";
import { account, assertDedicated, tokenNow } from "./dedicated.ts";
import { ergaName, ergaPart, healthy, removeErga, seed } from "./erga.ts";
import { CLIENT, loadRun, local, passes, type Run, type Setting, saveRun, secret, sh, until, zone } from "./run.ts";
import { mine, workerProblem } from "./safe.ts";
import { bundleHash, hashOf, type Part, redeploy } from "./update.ts";

const ROOT = resolve(import.meta.dir, "../..");
/**
 * wrangler, for one of the suite's Workers only: a deploy of settings that `deployWorker` checked and wrote, or the
 * secrets of a Worker with the suite's name. It gets the suite's token at this time, and no other.
 * Trap: just after a Worker's first upload, the API may refuse for some seconds (run.ts, passes): again.
 */
function wrangler(args: string[], tries = 4): string {
  const named = args.indexOf("--name");
  if (args[0] == "deploy" ? args.length != 3 || args[1] != "--config" || !checked.has(args[2]) : named < 0)
    throw new Error(`The verify suite does not run wrangler ${args.slice(0, 2).join(" ")} so.`);
  if (named >= 0) mine(args[named + 1] ?? "");
  try {
    return sh(["bunx", "wrangler", ...args], { cwd: ROOT, env: { CLOUDFLARE_API_TOKEN: tokenNow() } });
  } catch (e) {
    if (tries <= 1 || !passes(String(e))) throw e;
    Bun.sleepSync(3000);
    return wrangler(args, tries - 1);
  }
}
/** The settings' files that `deployWorker` wrote, after the suite's rule let them through. */
const checked = new Set<string>();
export const worker = (kind: string, s: Setting) => `erga-verify-${kind}-${s.n}`;

/** Deploys one Worker from its settings (`main`: from the repository's root) and secrets; gives what wrangler printed. */
export function deployWorker(config: Record<string, unknown> & { name: string; main: string }, secrets: Record<string, string>): string {
  // Only the suite's own Workers, with hosts under the test zones only, and bound to nothing else (safe.ts).
  const no = workerProblem(config, local().cloudflare);
  if (no) throw new Error(no);
  const dir = mkdtempSync(join(tmpdir(), "erga-verify-"));
  const at = join(dir, "wrangler.json");
  writeFileSync(
    at,
    JSON.stringify({ compatibility_date: "2026-01-01", workers_dev: false, preview_urls: false, ...config, main: join(ROOT, config.main) })
  );
  checked.add(at);
  const out = wrangler(["deploy", "--config", at]);
  writeFileSync(join(dir, "secrets.json"), JSON.stringify(secrets), { mode: 0o600 });
  wrangler(["secret", "bulk", join(dir, "secrets.json"), "--name", config.name]);
  return out;
}

/**
 * Deploys the test issuer (idp.ts) on workers.dev, with a new key for its ID tokens: its address. `redirect`: the one
 * address it sends a person back to.
 */
export async function deployIssuer(
  s: Setting,
  run: Pick<Run, "idp">,
  redirect: string,
  extraVars: Record<string, string> = {}
): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const key = { ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), kid: "verify" };
  const out = deployWorker(
    { name: worker("idp", s), main: "deploy/verify/idp.ts", workers_dev: true, vars: { CLIENT, REDIRECT: redirect, ...extraVars } },
    { CLIENT_SECRET: run.idp.secret, PASSWORD: run.idp.password, KEY: secret(), SIGNING_KEY: JSON.stringify(key) }
  );
  const url = /https:\/\/[\w.-]+\.workers\.dev/.exec(out)?.[0];
  if (!url) throw new Error(`The issuer has no workers.dev address:\n${out}`);
  // A new workers.dev address answers 404 for a while (seen: an AWS run asked at once, and stopped): wait for its
  // discovery document, three good answers in a row, at most two minutes.
  let good = 0;
  for (const end = Date.now() + 120_000; good < 3; ) {
    const ok = await fetch(`${url}/.well-known/openid-configuration`).then(
      (r) => r.ok,
      () => false
    );
    good = ok ? good + 1 : 0;
    if (good < 3 && Date.now() > end) throw new Error(`The test issuer at ${url} does not answer.`);
    if (good < 3) await Bun.sleep(2000);
  }
  return url;
}

/**
 * Waits until a host answers over HTTPS (its certificate is there), and it is this run's gate that answers (`text`
 * null: any text). `of`: the host's zone, whose own name server is asked.
 * Trap: this machine keeps a "no such host" for the zone's 30 minutes. So the zone's own name server is asked first,
 * and the machine's resolver only when the record is there.
 */
export async function answers(
  host: string,
  path = "/_edge/ready",
  status = 404,
  text: string | null = "Not found",
  of = zone(host)
): Promise<void> {
  const servers = await dns.resolve4((await dns.resolveNs(of))[0]);
  // (A new resolver each time: a resolver keeps a "no such host" too.)
  await until(
    `${host} is in DNS`,
    async () => {
      const own = new dns.Resolver();
      own.setServers(servers);
      return (await own.resolve4(host)).length > 0;
    },
    300_000,
    2000
  );
  await steady(`https://${host}${path}`, status, text);
}

/**
 * Waits until an address gives the same good answer five times in a row.
 * Trap: one good answer is not enough. For a time after a Worker is made, some of Cloudflare's machines answer its
 * hosts with "Script not found" (a 500, error 1104), between good answers: a run's first requests then fail (seen
 * 2026-11-19, in the seed and in the first checks of five runs).
 */
async function steady(url: string, status: number, text: string | null): Promise<void> {
  let row = 0;
  await until(
    `${url} answers each time`,
    async () => {
      const r = await fetch(url, { redirect: "manual" }).catch(() => null);
      row = r && r.status == status && (text == null || (await r.text()) == text) ? row + 1 : 0;
      return row >= 5;
    },
    1_200_000,
    1500
  );
}

/**
 * The test issuer as a part of a deploy (update.ts): its code, the address it sends a person back to, and the run's
 * client secret and password. Each deploy of it makes a new key for its ID tokens. `run.idp.url` gets its address.
 */
export const issuerPart = (s: Setting, run: Pick<Run, "idp">, redirect: string, extraVars: Record<string, string> = {}): Part => ({
  name: "idp",
  hash: async () => hashOf(await bundleHash("deploy/verify/idp.ts"), redirect, extraVars, run.idp.secret, run.idp.password),
  deploy: async () => {
    const url = await deployIssuer(s, run, redirect, extraVars);
    // (The gate's settings, and Access's, name the address.)
    if (run.idp.url && run.idp.url != url) throw new Error(`The test issuer's address was ${run.idp.url}, and is ${url} now.`);
    run.idp.url = url;
  },
});

/** Where the issuer sends a person back to: the gate's callback; behind Access, the team's own. */
const redirectOf = (run: Run) =>
  run.access ? `https://${run.access.team}.cloudflareaccess.com/cdn-cgi/access/callback` : `https://${run.shell}/_edge/callback`;

/** The hosts of a setting's Erga: the shell and the seed's documents'. */
const hostsOf = (run: Run): string[] => [run.shell, ...run.erga.docs.map((d) => d.host)];

/**
 * The real Erga's hosts besides the shell (the documents', the accept host and the warm one), each as a Custom Domain
 * of its Worker: the pipeline gave it the shell's address and the wildcard route of the documents' domain, and a host
 * two levels under the zone needs a certificate of its own.
 */
async function putHosts(run: Run): Promise<void> {
  const { cf, id, acc } = await account();
  const there = new Set(
    (
      (await cf.call<{ hostname: string }[]>("GET", `${acc}/workers/domains?service=${ergaName(run)}`, "read Erga's Custom Domains")) ?? []
    ).map((d) => d.hostname)
  );
  for (const hostname of hostsOf(run).filter((h) => h != run.shell && !there.has(h)))
    await cf.call("PUT", `${acc}/workers/domains`, `put Erga on ${hostname} (a Custom Domain)`, {
      hostname,
      service: ergaName(run),
      zone_id: await zoneIdOf(cf, id, zone(hostname)),
    });
}

/** Removes the wildcard DNS record that the pipeline made for a real Erga's documents (its route goes with the Worker). */
async function removePagesRecord(s: Setting): Promise<void> {
  const { cf, id } = await account();
  const name = `*.${s.content}`;
  const at = `/zones/${await zoneIdOf(cf, id, zone(s.content))}/dns_records`;
  const found =
    (await cf.call<{ id: string; content: string }[]>(
      "GET",
      `${at}?type=${PAGES_RECORD.type}&name=${encodeURIComponent(name)}`,
      "read the documents' DNS record"
    )) ?? [];
  for (const r of found.filter((r) => r.content == PAGES_RECORD.content))
    await cf.call("DELETE", `${at}/${r.id}`, `delete the DNS record ${name}`);
  console.log(found.length ? `Removed the DNS record ${name}` : `The DNS record ${name}: none`);
}

/** Waits until the shell answers as this run's gate. (Behind Access, only /api/health passes Access unauthenticated.) */
const shellAnswers = (run: Run) => (run.access ? answers(run.shell, "/api/health", 200, null) : answers(run.shell));

export async function deployCloudflare(s: Setting): Promise<Run> {
  // Only on zones of the suite's own, in an account that it may use: asked here, before anything is made.
  await assertDedicated({ cloudflare: true, aws: false });
  // A Worker that runs keeps its secrets' meaning: a second deploy of the run sends the same ones.
  const had = loadRun(s.n)?.erga;
  const key = () => randomBytes(32).toString("hex");
  const run: Run = {
    ...s,
    key: secret(),
    parts: {},
    idp: { url: "", secret: secret(), password: secret(12) },
    // (The documents get their hosts below, after the seed.)
    erga: { database: had?.database ?? "", version: "", session: had?.session ?? key(), factory: had?.factory ?? key(), docs: [] },
  };
  // (Kept after each part: a deploy that fails leaves the run's values for `check` and `remove`.)
  const keep = (parts: Record<string, string>) => {
    run.parts = parts;
    saveRun(run);
  };
  // Access: the issuer sends a person back to the team's own callback, and the gate has no issuer: it reads Access's proof.
  if (s.who == "access") {
    run.access = await deployAccess(s, run, deployIssuer);
    keep({ idp: await issuerPart(s, run, redirectOf(run)).hash() });
  } else if (s.who == "sso") {
    await redeploy([issuerPart(s, run, redirectOf(run))], run.parts, keep, console.log);
  }
  // The address the origin would have on workers.dev: the issuer's, with Erga's Worker name.
  if (run.idp.url) run.originAddress = run.idp.url.replace(worker("idp", s), ergaName(s));
  await redeploy([ergaPart(run)], run.parts, keep, console.log);
  // (The hosts besides the shell: the accept host and warm host now; the documents' after the seed.)
  await putHosts(run);

  const hosts = hostsOf(run);
  console.log(`Waiting for ${hosts.length} hosts' certificates...`);
  for (const h of hosts) await (h == s.shell ? shellAnswers(run) : answers(h));
  // (The issuer is a new Worker too.)
  if (run.idp.url) await steady(`${run.idp.url}/.well-known/openid-configuration`, 200, null);
  await seed(run);
  // The documents' hosts, which exist now.
  await putHosts(run);
  const docs = run.erga.docs.map((d) => d.host);
  console.log(`Waiting for the ${docs.length} documents' hosts' certificates...`);
  for (const h of docs) await answers(h);
  await healthy(run);
  return run;
}

/**
 * The step `update`, on a setting that a run kept: each part whose code, settings or secrets changed, again (see the
 * top). The run's values, its hosts and its seed stay. The parts it deployed.
 */
export async function updateCloudflare(s: Setting): Promise<string[]> {
  await assertDedicated({ cloudflare: true, aws: false });
  const run = loadRun(s.n);
  if (!run) throw new Error(`Setting ${s.n} is not deployed: bun erga verify ${s.n} --keep deploys it, and keeps it.`);
  if (run.shell != s.shell || run.content != s.content)
    throw new Error(`The deploy on record is of ${run.shell}, not of this machine's settings (${s.shell}): remove it.`);
  const keep = (parts: Record<string, string>) => {
    run.parts = parts;
    saveRun(run);
  };
  const did = await redeploy(
    [...(s.who == "oauth" ? [] : [issuerPart(s, run, redirectOf(run))]), ergaPart(run)],
    run.parts,
    keep,
    console.log
  );
  await shellAnswers(run);
  if (run.idp.url) await steady(`${run.idp.url}/.well-known/openid-configuration`, 200, null);
  await healthy(run);
  return did;
}

/**
 * Removes one of the suite's Workers, and says what it found. Through the API, as removeErga: `wrangler delete` lists
 * the account's KV namespaces after it, which the suite's token does not read (an error after each removal).
 */
export async function removeWorker(name: string) {
  const { cf, acc } = await account();
  const at = `${acc}/workers/scripts/${mine(name)}`;
  try {
    if (!(await cf.call("GET", `${at}/settings`, "look for the Worker", undefined, { allow404: true })))
      return console.log(`${name}: none`);
    await cf.call("DELETE", `${at}?force=true`, `delete the Worker ${name}`);
    console.log(`Removed ${name}`);
  } catch (e) {
    console.log(`${name}: NOT removed: ${(e as Error).message}`);
  }
}

export async function removeCloudflare(s: Setting) {
  // ("gate" / "stub": legacy Worker names kept here so remove cleans them up if any remain.)
  for (const kind of ["gate", "stub", "idp"]) await removeWorker(worker(kind, s));
  if (s.who == "access") await removeAccess(s);
  await removeErga(s).catch((e: Error) => console.log(`${ergaName(s)}: not looked for: ${e.message}`));
  await removePagesRecord(s).catch((e: Error) => console.log(`The DNS record *.${s.content}: not looked for: ${e.message}`));
}
