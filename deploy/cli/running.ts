// What an instance runs now, and its health. On Cloudflare: the Worker's deployment and that version's bindings
// (Cloudflare's API, with this machine's credential), and the server's own report at its public address
// (https://<host>/api/health, which anyone may read): an instance is healthy only when its address answers, as the
// upload that the entry's Worker runs. Where something in front answers for the address (a sign-in), the reader takes
// the health row that the server writes into its database each minute. On AWS: the parameter that each deploy and
// rollback writes, and the machine's own check of its server on the loopback (the AWS CLI: Systems Manager).
// `bun erga status` and `bun erga merge` read through one reader (instanceReader);
// `bun erga register` finds an instance that has no entry yet from its platform (findInstance). The authority is the
// platform's login, which a deploy needs already: no sign-in to the instance, and no token.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Aws, Where } from "../hosts/aws/cli";
import { d1Api, healthRow, liveDeployment, liveRelease, readHealth } from "../hosts/cloudflare/deployer/cloudflare";
import { Cloudflare } from "../hosts/cloudflare/deployer/cloudflare-api";
import type { Fetch } from "../deployer/http";
import { readControl } from "../deployer/control";
import { holds, readJobs } from "../deployer/instance";
import { AwsFacts, CloudflareFacts, DEFAULT_BRANCH, DEFAULT_REPO, type Entry, isAws } from "./config";
import { mocked, netOf } from "./deploy";
import type { Answer, DeployRecord } from "./flow";
import { entryFrom, reachOf, specOn, sqlOf } from "./instance";

/** Asks one registered instance's platform what the instance runs, and for its health. */
export type Ask = (e: Entry) => Promise<Answer>;

export interface ReaderOptions {
  /** The Cloudflare API (the mock's, in a test) and the credential: default, this machine's (deploy.ts, netOf). */
  net?: Fetch;
  token?: string;
  /** The AWS CLI for a profile and a region (deploy/hosts/aws/cli.ts, awsCli), or a fake in a test. */
  aws?: (where: Where) => Aws;
  /**
   * Asks an instance's public address (default: fetch). With `net` (a test's Cloudflare) or under ERGA_DEPLOY_MOCK,
   * the default is none: the reader takes the health row, as behind a sign-in.
   */
  host?: Fetch;
  /** When polling for a target commit (watchRelease), skip EC2 SSM health checks until AWS `liveParam` reaches it. */
  expectVersion?: string;
}

/** How long an instance's address has for its health report. */
const PUBLIC_MS = 5000;

/** What an instance's public address answers to a read of its health report. */
export type PublicHealth =
  /** The server's own report. */
  | { at: "report"; ok: boolean; version: string | null; upload: string | null; failed: string }
  /** Something in front answers for the address (a sign-in): the server can't be asked here. */
  | { at: "gate" }
  /** No report: what the address answered, or that it gave no answer. */
  | { at: "down"; why: string };

/** Reads https://<host>/api/health, which the server answers to anyone. */
export async function publicHealth(host: string, ask: Fetch, ms = PUBLIC_MS): Promise<PublicHealth> {
  const answer = await ask(`https://${host}/api/health`, { redirect: "manual", signal: AbortSignal.timeout(ms) }).catch((e: Error) => e);
  if (answer instanceof Error)
    return {
      at: "down",
      why: `https://${host} gave no answer${answer.name == "TimeoutError" ? ` in ${ms / 1000} s` : `: ${answer.message}`}`,
    };
  const h = (await answer.json().catch(() => null)) as {
    ok?: unknown;
    version?: string | null;
    upload?: string | null;
    checks?: Record<string, { ok?: boolean; error?: string }>;
  } | null;
  if (typeof h?.ok != "boolean") {
    const gate = (answer.status >= 300 && answer.status < 400) || answer.status == 401 || answer.status == 403;
    return gate ? { at: "gate" } : { at: "down", why: `https://${host} answered ${answer.status}, and not the server's own report` };
  }
  const failed = Object.entries(h.checks ?? {})
    .filter(([, c]) => !c.ok)
    .map(([n, c]) => `${n}: ${c.error ?? "failed"}`)
    .join("; ");
  return { at: "report", ok: h.ok, version: h.version ?? null, upload: h.upload ?? null, failed };
}

/** How long a reader keeps one Cloudflare credential: the cf CLI's login lasts an hour, and reading it starts a process. */
const CREDENTIAL_MS = 5 * 60_000;

/**
 * A reader of the registered instances. It caches the Cloudflare credential for some minutes, and each Worker's release
 * by its deployment, so that an instance whose deployment did not change costs two calls of Cloudflare's API: its
 * deployments, and its health row.
 */
export function instanceReader(o: ReaderOptions = {}): Ask {
  const client = clientOf(o);
  const cloudflare = client.get;
  const host = o.host ?? (o.net || mocked() ? null : globalThis.fetch.bind(globalThis));
  const seen = new Map<string, { deployment: string; version: string | null; database: string | null; upload: string | null }>();
  const ask = async (e: Entry): Promise<Answer> => {
    if (isAws(e)) {
      const { awsCli } = await import("../hosts/aws/cli");
      const { healthOnAws, liveOnAws } = await import("../hosts/aws/deploy");
      const aws = (o.aws ?? awsCli)({ profile: e.profile, region: e.aws.region });
      if (o.expectVersion) {
        const version = await liveOnAws(aws, e.aws.stack);
        if (!version || !o.expectVersion.startsWith(version)) {
          return {
            version,
            healthy: null,
            ...(version ? {} : { error: `no release on record yet: bun erga deploy ${e.host}` }),
          };
        }
        const h = await healthOnAws(aws, e.aws.machine);
        const healthy = h ? h.ok && h.version == version : null;
        const health = !h ? "the machine's server gave no health report" : healthy ? undefined : h.why || `it runs ${h.version ?? "?"}`;
        return { version, healthy, ...(health ? { health } : {}) };
      }
      const [version, h] = await Promise.all([liveOnAws(aws, e.aws.stack), healthOnAws(aws, e.aws.machine)]);
      const healthy = h ? h.ok && (!version || h.version == version) : null;
      const health = !h ? "the machine's server gave no health report" : healthy ? undefined : h.why || `it runs ${h.version ?? "?"}`;
      return {
        version,
        healthy,
        ...(version ? {} : { error: `no release on record yet: bun erga deploy ${e.host}` }),
        ...(health ? { health } : {}),
      };
    }
    const cf = await cloudflare();
    const live = await liveDeployment(cf, e.account, e.worker);
    if (!live)
      return { version: null, healthy: null, error: `Cloudflare has no deployment of the Worker ${e.worker}: bun erga deploy ${e.host}` };
    let release = seen.get(e.host);
    if (release?.deployment != live.id) {
      const { version, database, vars } = await liveRelease(cf, e.account, e.worker, live.versionId);
      release = { deployment: live.id, version, database, upload: vars.ERGA_UPLOAD ?? null };
      seen.set(e.host, release);
    }
    if (o.expectVersion && (!release.version || !o.expectVersion.startsWith(release.version))) {
      return { version: release.version, healthy: null };
    }
    const at = host ? await publicHealth(e.host, host) : ({ at: "gate" } as const);
    if (at.at == "down") return { version: release.version, healthy: false, health: at.why };
    if (at.at == "report") {
      // The address must answer as the upload that this entry's Worker runs. Another one: the Worker's version before,
      // for some seconds after a deploy; or another Worker has the address now, and this entry is of a Worker without it.
      const named = (version: string | null, upload: string | null) => `release ${version ?? "?"}${upload ? `, upload ${upload}` : ""}`;
      if (at.version != release.version || (release.upload && at.upload != release.upload))
        return {
          version: null,
          healthy: false,
          error: `https://${e.host} answers as ${named(at.version, at.upload)}, and the Worker ${e.worker} runs ${named(release.version, release.upload)}: if another Worker has the address now, register the instance again (bun erga register ${e.host})`,
        };
      return { version: release.version, healthy: at.ok, ...(at.ok ? {} : { health: at.failed || "its report says not ok" }) };
    }
    const h = release.database
      ? readHealth(await healthRow(d1Api(cf, `/accounts/${e.account}`, release.database)), release.version, Date.now())
      : { healthy: null, why: "the Worker binds no database" };
    return { version: release.version, healthy: h.healthy, ...(h.healthy ? {} : { health: h.why }) };
  };
  return (e) =>
    ask(e).catch((err: Error) => {
      // A credential that Cloudflare refused may be an old one: the next call reads the login again.
      client.drop();
      return { version: null, healthy: null, error: err.message };
    });
}

/** The Cloudflare API with this machine's credential, kept for some minutes: one for every instance that is asked at the same time. */
function clientOf(o: ReaderOptions) {
  let client: { made: Promise<Cloudflare>; at: number } | null = null;
  return {
    get: () => {
      if (!client || Date.now() - client.at > CREDENTIAL_MS)
        client = { at: Date.now(), made: netOf(o).then(({ net, token }) => new Cloudflare(token, net)) };
      return client.made;
    },
    drop: () => void (client = null),
  };
}

/**
 * A reader of an instance's own record of its deploys, for `bun erga status` and `bun erga merge`: its auto-deploy
 * mode, its last job, and the newest release tag that its deployer saw. An instance with no table for them yet
 * deploys nothing by itself.
 */
export function recordReader(o: ReaderOptions = {}): (e: Entry) => Promise<DeployRecord> {
  const client = clientOf(o);
  return async (e) => {
    const sql = await sqlOf(e, { cf: isAws(e) ? new Cloudflare("", globalThis.fetch) : await client.get(), aws: o.aws });
    const none: DeployRecord = { mode: "off", last: null, latest: null };
    return Effect.runPromise(
      Effect.gen(function* () {
        const control = yield* readControl(sql);
        const [job] = yield* readJobs(sql, 1);
        const latest = control?.latestRelease;
        // A job that runs and wrote nothing for a long time stopped with no end.
        const at = job?.state.at == "running" && !holds(job, Date.now()) ? "failed" : job?.state.at;
        const why = job?.state.at == "failed" ? job.state.why : "its job stopped with no end";
        return {
          mode: control?.autoMode ?? "off",
          last: job && at ? { sha: job.sha, at, ...(at == "failed" ? { why } : {}) } : null,
          latest: latest ? { tag: latest.tag, sha: latest.sha } : null,
        } satisfies DeployRecord;
      }).pipe(Effect.catchTag("NoTable", () => Effect.succeed(none)))
    ).catch((err) => {
      client.drop();
      throw new Error(err instanceof Error ? err.message : String(err));
    });
  };
}

/** Where `bun erga register` looks for an instance: Cloudflare (the default), or AWS with the AWS CLI's profile and region. */
export interface FindOptions extends ReaderOptions {
  where?: "cloudflare" | "aws";
  profile?: string;
  region?: string;
}

/** An instance that runs, as its platform holds it: its deploy facts for an entry, and the release it runs. */
export interface Found {
  facts: typeof CloudflareFacts.Type | (AwsFacts & { profile?: string });
  version: string | null;
}

/** The Worker that answers at `host`, in an account that the credential reaches: by its custom domain, or its workers.dev name. */
async function workerAt(cf: Cloudflare, host: string): Promise<{ account: string; worker: string } | null> {
  const accounts = (await cf.call<{ id: string }[]>("GET", "/accounts", "list your accounts")) ?? [];
  const dev = /^([^.]+)\.([^.]+)\.workers\.dev$/.exec(host);
  for (const { id } of accounts) {
    const acc = `/accounts/${id}`;
    if (dev) {
      const sub = await cf.call<{ subdomain: string }>("GET", `${acc}/workers/subdomain`, "read the workers.dev subdomain", undefined, {
        allow404: true,
      });
      if (sub?.subdomain == dev[2]) return { account: id, worker: dev[1] };
      continue;
    }
    const domains = await cf.call<{ hostname: string; service: string }[]>(
      "GET",
      `${acc}/workers/domains?hostname=${encodeURIComponent(host)}`,
      `read ${host}'s custom domain`
    );
    const mine = domains?.find((d) => d.hostname == host);
    if (mine) return { account: id, worker: mine.service };
  }
  return null;
}

/**
 * The instance at `host`, found on its platform. Cloudflare: the Worker that answers at the host, and the deploy facts
 * in the bindings of the version that serves. AWS: the stack named after the host, and the facts of the release that
 * its machine runs. An error says what is missing.
 */
export async function findInstance(host: string, o: FindOptions = {}): Promise<Found> {
  if (o.where == "aws") {
    const { awsCli, configured } = await import("../hosts/aws/cli");
    const { factsOnAws } = await import("../hosts/aws/deploy");
    const { namesOf } = await import("../own/plan");
    const profile = o.profile && o.profile != "default" ? o.profile : undefined;
    const region = o.region || configured("region", o.profile ?? "default") || "us-east-1";
    const stack = namesOf(host).worker;
    const aws = (o.aws ?? awsCli)({ profile, region });
    const [inst, buckets] = await Promise.all([
      aws<{ Reservations?: { Instances?: { InstanceId: string }[] }[] }>(
        "ec2",
        "describe-instances",
        "--filters",
        `Name=tag:erga,Values=${stack}`,
        `Name=tag:Name,Values=${stack}-machine`,
        "Name=instance-state-name,Values=running,pending,stopped"
      ).catch(() => null),
      aws<{ Buckets?: { Name: string }[] }>("s3api", "list-buckets").catch(() => null),
    ]);
    const machine = inst?.Reservations?.[0]?.Instances?.[0]?.InstanceId;
    const prefix = `${stack.toLowerCase()}-bucket-`.slice(0, 37);
    const matches = (buckets?.Buckets ?? []).map((b) => b.Name).filter((n) => n.startsWith(prefix));
    const bucket = matches.length == 1 ? matches[0] : undefined;
    if (!machine || !bucket)
      throw new Error(`AWS has no tagged machine/bucket for ${stack} in ${region}: pass --terraform <file> from Terraform outputs.`);
    const { version, facts } = await factsOnAws(aws, stack, { bucket, machine, region });
    return { facts: { ...Schema.decodeUnknownSync(AwsFacts)(facts), ...(profile ? { profile } : {}) }, version };
  }
  const { net, token } = await netOf(o);
  const cf = new Cloudflare(token, net);
  const at = await workerAt(cf, host);
  if (!at) throw new Error(`No Worker answers at ${host} in the Cloudflare accounts that this machine's login reaches.`);
  const live = await liveDeployment(cf, at.account, at.worker);
  if (!live) throw new Error(`The Worker ${at.worker} has no deployment.`);
  const { version, facts } = await liveRelease(cf, at.account, at.worker, live.versionId);
  if (!facts)
    throw new Error(`The Worker ${at.worker} at ${host} holds no deploy facts (ERGA_DEPLOY): no deploy from the pipeline set them.`);
  return { facts: Schema.decodeUnknownSync(CloudflareFacts)(facts), version };
}

/**
 * The entry of the instance that runs at `host`, for .erga/config.json: `bun erga register`, and `bun erga setup` for
 * an instance that another clone set up. Its facts are its platform's. Its spec, when the instance has one (`spec`),
 * says what it tracks and what deploys: the entry takes it. With none, the entry tracks the default.
 */
export async function entryAt(host: string, o: FindOptions = {}) {
  const found = await findInstance(host, o);
  const e: Entry = { host, repo: DEFAULT_REPO, branch: DEFAULT_BRANCH, ...found.facts };
  const spec = await specOn(await sqlOf(e, await reachOf(e, o)));
  return { ...found, spec, entry: spec ? entryFrom(spec, e) : e };
}
