// What `bun erga setup` observes before each step of the flow (deploy/own/flow.ts, Seen): the login, the user's
// Cloudflare account, and the server as Cloudflare shows it (never a request to the server). The dry run's checks are
// these. It looks at what the answers so far name, and no further. Under ERGA_DEPLOY_MOCK=1, the account and the
// servers are a mock Cloudflare's (tests/mocks/mock-cloudflare.ts): nothing real.

import { type Entry, entryOf, isAws, readConfig } from "../cli/config";
import { mocked, netOf } from "../cli/deploy";
import { Cloudflare } from "../hosts/cloudflare/deployer/cloudflare-api";
import type { Fetch } from "../deployer/http";
import { d1, d1Api, healthRow, liveDeployment, liveRelease, readHealth, WORKER_TAG } from "../hosts/cloudflare/deployer/cloudflare";
import { keptLogin } from "../local-credential";
import { DEPLOYER_TAG, deployerName } from "../hosts/cloudflare/deployer";
import { certificateOf } from "../hosts/cloudflare/account";
import { pagesAddressOf } from "../hosts/cloudflare/pipeline";
import { nothingSeen, type Seen } from "./flow";
import { type Answers, type Endpoints, siblingPages, sso, varsOf, viaAccess, zoneOf } from "./plan";
import { accountsOf, adminOn, databaseOf } from "./first";
import { DIR, loadSecrets, namesAt, SSO_SECRET } from "./store";

export interface Connection {
  /** The API with the login as it is at each call: a login that ends during a wait for the user is read again. */
  cf: Cloudflare;
  /** The Cloudflare API: fetch, or the mock's. */
  net: Fetch;
  /** The login's token now: a step takes its connection when it starts, not before a wait. */
  token: string;
}
let mock: Connection | null = null;
const login = keptLogin();

/** The Cloudflare API with this machine's login, or why there's none. One mock for the whole process, under ERGA_DEPLOY_MOCK. */
export async function cloudflare(): Promise<Connection | { why: string }> {
  if (mock) return mock;
  if (mocked()) {
    const m = await netOf({});
    return (mock = { cf: new Cloudflare(m.token, m.net), net: m.net, token: m.token });
  }
  const c = login();
  if (!c) return { why: "Not logged in to Cloudflare: run `bunx cf auth login`." };
  return { cf: new Cloudflare(() => login()?.token ?? c.token), net: globalThis.fetch.bind(globalThis), token: c.token };
}

type SignIn = NonNullable<Seen["live"]>["signIn"];

/**
 * The sign-in's endpoints, as its issuer publishes them (OpenID Connect discovery): the gate sends each user to them,
 * so each must be https, and the document must be this issuer's.
 */
export async function discoverOidc(issuer: string, net: Fetch = fetch): Promise<Endpoints & { issuer: string }> {
  const url = `${issuer}/.well-known/openid-configuration`;
  const r = await net(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const d = r?.ok ? ((await r.json().catch(() => null)) as Record<string, unknown> | null) : null;
  if (!d) throw new Error(`The sign-in's issuer didn't answer at ${url}${r ? ` (${r.status})` : ""}: is ${issuer} the issuer's URL?`);
  const https = (key: string) => {
    const v = d[key];
    if (typeof v != "string" || !v.startsWith("https://")) throw new Error(`${url} names no https ${key}.`);
    return v;
  };
  if (d.issuer != issuer) throw new Error(`${url} is the document of another issuer (${String(d.issuer)}).`);
  const end = d.end_session_endpoint;
  const userinfo = d.userinfo_endpoint;
  return {
    issuer,
    authorize: https("authorization_endpoint"),
    token: https("token_endpoint"),
    ...(typeof userinfo == "string" && userinfo.startsWith("https://") ? { userinfo } : {}),
    ...(typeof end == "string" && end.startsWith("https://") ? { end } : {}),
  };
}

/**
 * Whether the settings that a release runs with are the sign-in that the answers name: with single sign-on
 * the gate's setting (`oidc`: the issuer's endpoints), and the GitHub app that the instance's entry names, if it names
 * one (`githubId`). A person's own sign-in, on the setup page, proves the rest: setup asks the server nothing.
 */
export function signInOf(a: Answers, githubId: string | undefined, vars: Record<string, string>, oidc?: Endpoints | null): SignIn {
  const want: Record<string, string> = varsOf(a, githubId, oidc);
  if ((want.SSO ?? "") != (vars.SSO ?? ""))
    return { bad: "the deployed single sign-on (SSO) is not the one that the answers name: deploy again" };
  if ((want.GITHUB_CLIENT_ID ?? "") != (vars.GITHUB_CLIENT_ID ?? ""))
    return {
      bad: `it signs in with the app ${vars.GITHUB_CLIENT_ID || "(none)"}, not yours (${want.GITHUB_CLIENT_ID || "none"}): deploy again`,
    };
  return "ok";
}

/**
 * The server as Cloudflare shows it: the release of the Worker's version that serves, its health row, and its sign-in
 * settings.
 */
export async function liveOf(
  cf: Cloudflare,
  account: string,
  worker: string,
  a: Answers,
  githubId: string | undefined,
  oidc?: Endpoints | null
): Promise<Seen["live"]> {
  const live = await liveDeployment(cf, account, worker).catch(() => null);
  if (!live) return { version: null, healthy: false, signIn: null };
  const r = await liveRelease(cf, account, worker, live.versionId);
  const row = r.database ? await healthRow(d1Api(cf, `/accounts/${account}`, r.database)).catch(() => null) : null;
  return {
    version: r.version,
    healthy: readHealth(row, r.version, Date.now()).healthy === true,
    signIn: signInOf(a, githubId, r.vars, oidc),
    sso: r.vars.SSO ?? "",
    pages: r.vars.PAGES_DOMAIN || null,
  };
}

/** What the flow reads of the instance's entry: its plain settings, what it tracks, and on Cloudflare its pages and its account. */
export const entryFacts = (
  entry: Entry | null
): Pick<Seen, "vars" | "github" | "tracks"> & Partial<Pick<Seen, "pages" | "entryAccount">> => ({
  vars: entry ? { ...entry.vars } : null,
  github: entry?.vars.GITHUB_CLIENT_ID ?? "",
  tracks: entry ? { repo: entry.repo, branch: entry.branch } : null,
  ...(entry && !isAws(entry) ? { pages: entry.pages.domain ?? entry.pages.zoneName, entryAccount: entry.account } : {}),
});

/**
 * What the zone of an entry's pages has of their address (pipeline.ts, pagesAddressOf), or null when there is no Cloudflare entry.
 * A zone that gives no answer has none that this look saw: the pages step reads it again, and says why.
 */
export const addressOf = async (cf: Cloudflare, entry: Entry | null): Promise<Seen["pagesAddress"]> =>
  entry && !isAws(entry)
    ? pagesAddressOf(cf, { accountId: entry.account, workerName: entry.worker, pages: entry.pages }).then(
        ({ record, route, taken }) => ({ record, route, taken }),
        () => ({ record: false, route: false, taken: null })
      )
    : null;

/** What the flow decides from, on Cloudflare: the login, the accounts that hold the domain, and the server. */
export async function observe(a: Answers, dir = DIR, connect = cloudflare): Promise<Seen> {
  const entry = entryOf(readConfig(dir), a.host);
  const seen: Seen = { ...nothingSeen, ...entryFacts(entry) };
  if (!a.where) return seen;
  const c = await connect();
  if ("why" in c) return { ...seen, login: { ok: false, why: c.why } };
  const { cf } = c;
  // Single sign-on with an issuer: its endpoints, which the gate's setting names (the issuer publishes them).
  const issuer = sso(a) && !viaAccess(a) && !!a.issuer;
  if (issuer)
    seen.oidc = await discoverOidc(a.issuer, c.net).then(
      ({ authorize, token, end }) => ({ authorize, token, ...(end ? { end } : {}) }),
      (e: Error) => ({ why: e.message })
    );
  const oidc = seen.oidc && "authorize" in seen.oidc ? seen.oidc : null;
  const accounts = await cf.call<{ id: string; name: string }[]>("GET", "/accounts", "list your accounts").catch((e: Error) => e);
  if (accounts instanceof Error || !accounts)
    return { ...seen, login: { ok: false, why: accounts?.message ?? "Cloudflare listed no account." } };
  seen.login = { ok: true };
  const zonesOf = async (account: string) =>
    (await cf
      .call<{ id: string; name: string }[]>("GET", `/zones?account.id=${account}&per_page=50`, "list your domains")
      .catch(() => [])) ?? [];
  // The account comes from the address: each account with a domain that holds it.
  const all = await Promise.all(accounts.map(async (x) => ({ ...x, zones: await zonesOf(x.id) })));
  seen.choices = all
    .filter((x) =>
      zoneOf(
        a.host,
        x.zones.map((z) => z.name)
      )
    )
    .map(({ id, name }) => ({ id, name }));
  const account = all.find((x) => x.id == a.account);
  if (!account) return seen;
  seen.account = account.id;
  seen.zones = account.zones.map((z) => z.name);
  if (a.allowSameSitePages && siblingPages(a.host, a.pages)) {
    const pagesZone = zoneOf(a.pages, seen.zones);
    const zone = account.zones.find((z) => z.name == pagesZone);
    if (zone) seen.pagesCertificate = await certificateOf(cf, zone.id, `*.${a.pages}`);
  }
  const acc = `/accounts/${account.id}`;
  seen.subdomain =
    (
      await cf
        .call<{ subdomain: string }>("GET", `${acc}/workers/subdomain`, "read your workers.dev subdomain", undefined, { allow404: true })
        .catch(() => null)
    )?.subdomain ?? null;
  const scripts =
    (await cf
      .call<{ id: string; tags?: string[]; named_handlers?: { name?: string }[] }[]>("GET", `${acc}/workers/scripts`, "list your Workers")
      .catch(() => [])) ?? [];
  const erga = (id: string) => {
    const x = scripts.find((x) => x.id == id);
    return !!x && (!!x.tags?.includes(WORKER_TAG) || !!x.named_handlers?.some((h) => h.name == "DocumentObject"));
  };
  const domains =
    (await cf
      .call<{ hostname: string; service: string }[]>(
        "GET",
        `${acc}/workers/domains?hostname=${encodeURIComponent(a.host)}`,
        "read custom domains"
      )
      .catch(() => [])) ?? [];
  const domain = domains.find((d) => d.hostname == a.host);
  // An Erga runs at the address, and this clone has no entry for it (another clone set it up): the instance is that
  // Worker, with its own name. A Worker that isn't Erga is never the instance: the address is in use.
  if (!entry && domain && erga(domain.service)) seen.adopt = domain.service;
  const worker = seen.adopt ?? namesAt(a.host, dir).worker;
  const ours = erga(worker);
  if (!ours && scripts.some((x) => x.id == worker)) seen.taken = `a Worker called ${worker} is there, and it isn't Erga`;
  if (domain && domain.service != worker) seen.taken = `it is the address of the Worker ${domain.service}`;
  const zone = account.zones.find((z) => z.name == zoneOf(a.host, seen.zones));
  if (!domain && zone) {
    const records =
      (await cf
        .call<{ type: string; content: string }[]>(
          "GET",
          `/zones/${zone.id}/dns_records?name=${encodeURIComponent(a.host)}`,
          "read DNS records"
        )
        .catch(() => [])) ?? [];
    if (records.length) seen.taken = `DNS has ${records.map((r) => `${r.type} ${r.content}`).join(", ")} for it`;
  }
  if (ours) {
    const settings = await cf
      .call<{ bindings?: { type: string; name: string }[] }>(
        "GET",
        `${acc}/workers/scripts/${worker}/settings`,
        "read the Worker's settings"
      )
      .catch(() => null);
    seen.held = (settings?.bindings ?? []).filter((b) => b.type == "secret_text").map((b) => b.name);
    seen.bound = !!settings?.bindings?.some((b) => b.type == "service" && b.name == "DEPLOYER");
    seen.live = await liveOf(cf, account.id, worker, a, seen.github || undefined, oidc);
    seen.admin = !!(await adminOn(cf, acc, worker).catch(() => null));
    seen.deployer = !!scripts.find((x) => x.id == deployerName(worker))?.tags?.includes(DEPLOYER_TAG);
    seen.pagesAddress = await addressOf(cf, entry);
    // An instance with an admin has accounts, which a change of its sign-in must keep (flow.ts, keepsOf).
    if (seen.admin) {
      const db = await databaseOf(cf, acc, worker);
      const read = db ? await accountsOf((sql, params) => d1(cf, acc, db, sql, params, "read the accounts").then((r) => r ?? [])) : null;
      seen.accounts = read?.accounts ?? null;
      seen.keepable = !!read?.keepable;
    }
  }
  seen.app = issuer && (!!loadSecrets(dir)[a.host]?.[SSO_SECRET] || seen.held.includes(SSO_SECRET));
  if (viaAccess(a) && !a.aud) {
    const apps =
      (await cf
        .call<Array<{ aud?: string; type?: string; domain?: string; self_hosted_domains?: string[] }>>(
          "GET",
          `${acc}/access/apps?per_page=200`,
          "list Cloudflare Access applications"
        )
        .catch(() => [])) ?? [];
    const found = apps.find((x) => x.type == "self_hosted" && (x.domain == a.host || x.self_hosted_domains?.includes(a.host)));
    if (found?.aud) seen.accessAud = found.aud;
  }
  return seen;
}
