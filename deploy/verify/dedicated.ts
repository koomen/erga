// The verify suite runs only on infrastructure of its own (safe.ts): two Cloudflare test zones in an account that
// this machine's settings name (config.ts). A dedicated account holds nothing but what the suite makes (`whole`); a
// shared one holds other work, which the suite never touches (`shared`). This file does the IO that safe.ts decides on:
//
//   the reach    Cloudflare's API as the suite calls it (`cloudflare`): each call is asked of the suite's rule before
//                it is sent (`guarded`: safe.ts, apiProblem), a read too, and gets the token at its own time
//                (`tokenNow`)
//   the look     what the account holds (`cloudflareHeld`). It only reads.
//   the stop     `assertDedicated` stops a deploy when the zones or the account are not the suite's own
//
//   bun erga verify      shows it as a prerequisite (prereqs.ts), which blocks each setting
//   the step `deploy`    asks again itself, just before it makes anything (`assertDedicated`): the step also runs
//                        alone (bun deploy/verify/main.ts <n> deploy), with no prerequisites checked

import { ergaDir, readConfig } from "../cli/config.ts";
import { API, Cloudflare } from "../hosts/cloudflare/deployer/cloudflare-api.ts";
import type { Fetch } from "../deployer/http.ts";
import { dedicatedEnv, hostsOf, type Local, readLocal, tokenOf } from "./config.ts";
import { apiProblem, cloudflareStrangers, type Held, type Scope } from "./safe.ts";

/** This machine's settings, read now. */
const settings = (): Local => {
  const dir = ergaDir();
  return readLocal(dir, hostsOf(readConfig(dir)));
};

/** A token with less time left than this is not used: a call may take that long. */
const SPARE = 120_000;
let kept: { token: string; expires?: number } | null = null;
/**
 * The suite's Cloudflare token, at the time of a call (config.ts, tokenOf); it throws when there is none.
 * The cf CLI's login lasts an hour, and the CLI renews it only after its end: a login in its last two minutes is
 * waited out, and then read again.
 */
export function tokenNow(): string {
  const left = () => (kept?.expires || Number.POSITIVE_INFINITY) - Date.now();
  for (let reads = 0; !kept || left() < SPARE; reads++) {
    if (reads > 2) throw new Error("The cf CLI did not renew its login: bunx cf auth login");
    // (A read gave a login near its end: the CLI renews it after its end.)
    if (reads) Bun.sleepSync(Math.max(0, left()) + 1000);
    const t = tokenOf(ergaDir(), settings());
    if ("why" in t) throw new Error(t.why);
    kept = t;
  }
  return kept.token;
}

/** In the place of a token in a call's header: `guarded` puts the token there when it sends the call. */
export const LATER = "the-token-at-the-call";

/**
 * fetch for Cloudflare's API, as the suite may use it: each call is asked of the suite's rule first (safe.ts,
 * apiProblem), and a call that the rule refuses throws: nothing is sent. A call names a D1 database, an Access
 * application, an identity provider, a DNS record or a Custom Domain by its ID: its name is asked of the account first. `token`: the token at the time of a call.
 */
export function guarded(scope: Scope, token: () => string, inner: Fetch = fetch): Fetch {
  const json = (text: unknown): unknown => {
    try {
      return JSON.parse(String(text));
    } catch {
      return {};
    }
  };
  /** A thing's name by its ID, as the account says it: kept only when the account answered ("": it has none). */
  const named = async (names: Record<string, string>, path: string, id: string) => {
    if (id in names || !/^[0-9a-f-]{32,36}$/.test(id)) return;
    const r = await inner(`${API}/accounts/${scope.account}/${path}/${id}`, { headers: { authorization: `Bearer ${token()}` } });
    const name = ((await r.json().catch(() => null)) as { result?: { name?: string } } | null)?.result?.name;
    if (r.status == 200 && name) names[id] = name;
    else if (r.status == 404) names[id] = "";
  };
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.href.startsWith(`${API}/`)) throw new Error(`The verify suite's Cloudflare calls go to ${API} only, not to ${url.host}.`);
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.pathname.slice(new URL(API).pathname.length);
    const body =
      init.body instanceof FormData ? { metadata: json(init.body.get("metadata")) } : typeof init.body == "string" ? json(init.body) : {};
    const bound = ((body as { metadata?: { bindings?: { type?: string; id?: string; database_id?: string }[] } }).metadata?.bindings ?? [])
      .filter((b) => b?.type == "d1")
      .flatMap((b) => [b.id, b.database_id]);
    for (const id of [/\/d1\/database\/([^/]+)/.exec(path)?.[1], ...bound])
      if (typeof id == "string") await named(scope.databases, "d1/database", id);
    const access = /\/access\/(apps|identity_providers)\/([^/]+)/.exec(path);
    if (access && scope.team) await named(scope.access, `access/${access[1]}`, access[2]);
    const record = /^\/zones\/([\w-]+)\/dns_records\/([\w-]+)$/.exec(path);
    if (record && !(record[2] in scope.records)) {
      const r = await inner(`${API}${path}`, { headers: { authorization: `Bearer ${token()}` } });
      const name = ((await r.json().catch(() => null)) as { result?: { name?: string } } | null)?.result?.name;
      if (r.status == 200 && name) scope.records[record[2]] = name;
    }
    const domain = /\/workers\/domains\/([\w-]+)$/.exec(path)?.[1];
    if (domain && !(domain in scope.domains)) {
      const r = await inner(`${API}/accounts/${scope.account}/workers/domains/${domain}`, {
        headers: { authorization: `Bearer ${token()}` },
      });
      const d = ((await r.json().catch(() => null)) as { result?: { hostname?: string; service?: string } } | null)?.result;
      if (r.status == 200 && d?.hostname && d.service) scope.domains[domain] = { hostname: d.hostname, service: d.service };
    }
    const no = apiProblem(method, path, body, scope);
    if (no) throw new Error(no);
    const headers = new Headers(init.headers);
    if (headers.get("authorization") == `Bearer ${LATER}`) headers.set("authorization", `Bearer ${token()}`);
    return inner(url, { ...init, headers });
  };
}

/** What the suite's calls may name: the settings' account and its two test zones, whose IDs the account says. */
export async function scopeOf(l: Local, send: (scope: Scope) => Fetch): Promise<Scope> {
  const c = l.cloudflare;
  const scope: Scope = {
    account: c.account,
    team: c.team,
    shell: c.shell,
    content: c.content,
    zones: {},
    databases: {},
    access: {},
    records: {},
    domains: {},
  };
  const cf = new Cloudflare(LATER, send(scope));
  for (const name of [c.shell, c.content]) {
    const found =
      (await cf
        .call<{ id: string; name: string; account: { id: string } }[]>("GET", `/zones?name=${name}`, `read zone ${name}`)
        .catch(() => null)) ?? [];
    const z = found.find((x) => x.name == name && x.account.id == c.account);
    if (z) scope.zones[z.id] = name;
  }
  return scope;
}

let reach: Promise<{ local: Local; scope: Scope; cf: Cloudflare }> | null = null;
/**
 * Cloudflare's API for this process, with the suite's rule before each call: one `Cloudflare` client
 * (deploy/hosts/cloudflare/deployer/cloudflare-api.ts) for both reads and deploys. Throws when the settings can't be used, or there is no token.
 */
export const cloudflare = () =>
  (reach ??= (async () => {
    const local = settings();
    if (local.problem) throw new Error(local.problem);
    tokenNow();
    const scope = await scopeOf(local, (s) => guarded(s, tokenNow));
    const send = guarded(scope, tokenNow);
    return { local, scope, cf: new Cloudflare(LATER, send) };
  })());

/**
 * Cloudflare's API as the suite may use it, and the settings' account: the suite's rule is asked before each call
 * (`cloudflare`), and the token is the suite's own (never printed): no other sign-in of this machine.
 */
export async function account() {
  const { cf, local } = await cloudflare();
  const id = local.cloudflare.account;
  return { cf, id, acc: `/accounts/${id}` };
}

/** What the Cloudflare account holds, as the token sees it. A shared account: its two test zones only. */
export async function cloudflareHeld(l: Local, cf: Cloudflare | null): Promise<Held["cloudflare"]> {
  const none: Held["cloudflare"] = {
    accounts: null,
    zones: {},
    otherZones: null,
    workers: null,
    databases: null,
    buckets: null,
    team: null,
    apps: null,
    providers: null,
  };
  if (!cf) return none;
  /** One page of a list, `most` long at most. Null: not read, or a full page (there may be more: not all was read). */
  const list = async <T>(path: string, most: number, at = (r: unknown) => r): Promise<T[] | null> => {
    const r = await cf.call("GET", path, "read the account").catch(() => undefined);
    const rows = r !== undefined ? at(r) : null;
    return Array.isArray(rows) && rows.length < most ? (rows as T[]) : null;
  };
  const acc = `/accounts/${l.cloudflare.account}`;
  const zone = async (name: string): Promise<Held["cloudflare"]["zones"][string]> => {
    const z = (await list<{ id: string; name: string; account: { id: string } }>(`/zones?name=${name}`, 50))?.find((x) => x.name == name);
    if (!z) return null;
    const [records, routes, domains] = await Promise.all([
      list<{ type: string; name: string }>(`/zones/${z.id}/dns_records?per_page=1000`, 1000),
      list<{ pattern: string }>(`/zones/${z.id}/workers/routes`, 1000),
      list<{ hostname: string; service: string }>(`${acc}/workers/domains?zone_name=${name}`, 1000),
    ]);
    // (A list that was not read counts as one stranger: the zone is not known to be the suite's own.)
    return {
      account: z.account.id,
      records: records?.map((r) => ({ type: r.type, name: r.name })) ?? [{ type: "?", name: "(the records were not read)" }],
      routes: routes?.map((r) => r.pattern) ?? ["(the routes were not read)"],
      // (Asked for this zone; the answer's own names are checked too: the filter is Cloudflare's.)
      domains: domains
        ?.filter((d) => d.hostname == name || d.hostname.endsWith(`.${name}`))
        .map((d) => ({ hostname: d.hostname, service: d.service })) ?? [{ hostname: "(the Custom Domains were not read)", service: "?" }],
    };
  };
  const names = [l.cloudflare.shell, l.cloudflare.content].filter(Boolean);
  const [accounts, zones] = await Promise.all([
    list<{ id: string }>("/accounts?per_page=50", 50),
    Promise.all(names.map(async (n) => [n, await zone(n)] as const)),
  ]);
  const own = { ...none, accounts: accounts?.map((a) => a.id) ?? null, zones: Object.fromEntries(zones) };
  // (A 404: the account has no team.)
  const team =
    l.cloudflare.team || !l.cloudflare.shared
      ? await cf
          .call<{ auth_domain?: string }>("GET", `${acc}/access/organizations`, "read the Zero Trust team", undefined, { allow404: true })
          .then(
            (r) => (r ? (r.auth_domain ? r.auth_domain.replace(/\.cloudflareaccess\.com$/, "") : null) : ""),
            () => null
          )
      : null;
  // A shared account: the rest of it is not the suite's, and is not read.
  if (l.cloudflare.shared) return { ...own, team };
  const [all, workers, databases, buckets, apps, providers] = await Promise.all([
    list<{ name: string }>(`/zones?account.id=${l.cloudflare.account}&per_page=50`, 50),
    list<{ id: string }>(`${acc}/workers/scripts`, 10_000),
    list<{ name: string }>(`${acc}/d1/database?per_page=100`, 100),
    list<{ name: string }>(`${acc}/r2/buckets?per_page=1000`, 1000, (r) => (r as { buckets?: unknown } | null)?.buckets),
    list<{ name: string }>(`${acc}/access/apps?per_page=200`, 200),
    list<{ name: string }>(`${acc}/access/identity_providers?per_page=200`, 200),
  ]);
  const named = (rows: { name: string }[] | null) => rows?.map((r) => r.name) ?? null;
  return {
    ...own,
    otherZones: named(all)?.filter((z) => !names.includes(z)) ?? null,
    workers: workers?.map((w) => w.id) ?? null,
    databases: named(databases),
    buckets: named(buckets),
    team,
    apps: named(apps),
    providers: named(providers),
  };
}

/**
 * Stops unless this machine's settings name infrastructure that the suite may use, and the account is that: before a
 * deploy makes anything.
 */
export async function assertDedicated(): Promise<void> {
  const local = settings();
  if (local.problem) throw new Error(local.problem);
  const mine = await cloudflare().catch((e: Error) => e.message);
  const problems = typeof mine == "string" ? [mine] : cloudflareStrangers(local, await cloudflareHeld(local, mine.cf));
  if (problems.length)
    throw new Error(
      `The verify suite runs only on zones and accounts that are its own to use (.erga/verify.json). Nothing was made.\n${problems.map((p) => `  ${p}`).join("\n")}`
    );
}

/**
 * A step's process takes the suite's account for its own environment (config.ts, dedicatedEnv), and so do the commands
 * it starts: wrangler gets the suite's Cloudflare account. No Cloudflare token is in the environment: the suite's own
 * is taken at each call (tokenNow), and nothing of this machine's other sign-ins takes its place. `bun erga verify`
 * gives a step the same values; a step that runs alone reads them here.
 */
export async function useDedicated(): Promise<void> {
  const local = settings();
  if (local.problem) throw new Error(local.problem);
  for (const name of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"]) delete process.env[name];
  Object.assign(process.env, dedicatedEnv(local));
}
