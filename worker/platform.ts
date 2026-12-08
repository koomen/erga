/// <reference types="vite/client" />
// The app's platform on Cloudflare: the directory in D1, a document a Durable
// Object named by its id, the templates and the landing project. The Worker's routes
// use it, and so does a document's host, for its agent's tools on the person's documents (agents/tools.ts: list,
// make and delete them).

import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { type Route } from "../server/directory/index.ts";
import type { DeployerSays, Platform } from "../server/platform";
import { parseAgentMode, parsePrivateHost, parseRedirectList, sessionOf, type SignIn, signInOf } from "../server/identity/index.ts";
import { directoryOf, secretsKey, grantsOf } from "./d1";
import type { Env } from "./env";
import { counted } from "./timing";
import { ERGA } from "../server/sites/index.ts";
import { agentSettingsFrom } from "../agents/models";
import { documentOf } from "./objects/document-stub";
import { blobsOf } from "./blobs";
import { kvCache, type EdgeCache } from "./kv-cache";
import { BLOB_HEADER, serveBlob } from "../document/store/blobs";
import { isLocal } from "../shared/http";

/** The templates' files, by template then path ("doc" → { "index.html": "..." }). Text files only; not what the picker shows of it (template.json), nor the shared parts. */
const TEMPLATES: Record<string, Record<string, string>> = {};
for (const [path, text] of Object.entries(
  import.meta.glob(["../templates/*/**", "!../templates/shared/**", "!../templates/*/template.json"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>
)) {
  const [, name, rel] = /^\.\.\/templates\/([^/]+)\/(.+)$/.exec(path)!;
  (TEMPLATES[name] ??= {})[rel] = text;
}

/** A setting from the Worker's vars, trimmed: "" when it isn't set. */
const text = (name: string) =>
  Config.String(name).pipe(
    Config.map((v) => v.trim()),
    Config.withDefault("")
  );
/** An origin from the vars, without a trailing slash: "" when it isn't set. */
const origin = (name: string) => text(name).pipe(Config.map((v) => v.replace(/\/+$/, "")));

/** The Worker's settings that are plain text (its vars and secrets), as the Platform takes them. */
const SETTINGS = Config.all({
  devLogin: text("DEV_LOGIN"),
  pagesDomain: text("PAGES_DOMAIN"),
  version: text("ERGA_VERSION"),
  /** Where the pipeline deployed this server (ERGA_DEPLOY, JSON: deploy/hosts/cloudflare/deployer/cloudflare.ts deployFacts), or null. */
  deployFacts: text("ERGA_DEPLOY").pipe(Config.map((v): unknown => Result.getOrNull(Result.try(() => (v ? JSON.parse(v) : null))))),
  pagesHost: text("PAGES_HOST"),
  /** The OAuth mode's app at each provider (the names are its entry's: server/identity/providers.ts), and the tests' stand-in for it. */
  apps: Config.all({
    github: Config.all({ clientId: text("GITHUB_CLIENT_ID"), secret: text("GITHUB_CLIENT_SECRET") }),
    google: Config.all({ clientId: text("GOOGLE_CLIENT_ID"), secret: text("GOOGLE_CLIENT_SECRET") }),
  }),
  origins: Config.all({ github: origin("ERGA_GITHUB_ORIGIN"), google: origin("ERGA_GOOGLE_ORIGIN") }),
  /** A gate in front of the server (server/identity/mode.ts): the key it sends with each request; any value: its sign-in is the server's. */
  gate: text("GATE_KEY"),
  /** The gate inside this Worker, with the organization's sign-in (gate/sso.ts), and its issuer's client secret. */
  sso: text("SSO"),
  ssoSecret: text("SSO_CLIENT_SECRET"),
  /** An OIDC issuer beside the OAuth providers (server/identity/mode.ts), and its client's secret. */
  oidc: text("OIDC_PROVIDER"),
  oidcSecret: text("OIDC_CLIENT_SECRET"),
  /** External agents switch ("off" | "bridge" | "oauth"); unset defaults to "oauth". */
  externalAgents: text("EXTERNAL_AGENTS"),
  /** Extra allowed OAuth redirect URIs and deploy-trusted silent redirect URIs. */
  oauthRedirects: text("OAUTH_REDIRECTS"),
  oauthTrustedRedirects: text("OAUTH_TRUSTED_REDIRECTS"),
  /** Optional AWS PrivateLink agent listener host and keys. */
  privateAgentHost: text("PRIVATE_AGENT_HOST"),
  privateAgentKey: text("PRIVATE_AGENT_KEY"),
  gateEdgeKey: text("GATE_EDGE_KEY"),
  /** How often a served site looks for a newer publish (ms); not a number: 0, every request. */
  siteRecheckMs: text("ERGA_SITE_RECHECK_MS").pipe(Config.map((v) => (v ? Number(v) || 0 : 5000))),
});

/** The Worker's settings, read from its bindings. */
const settingsOf = (env: Env) => Effect.runSync(SETTINGS.parse(ConfigProvider.fromUnknown(env)));

/** How people sign in here (server/identity/mode.ts), from the bindings. A stand-in's origin counts in local development only (the tests). */
export const signInOfEnv = (env: Env): SignIn => {
  const s = settingsOf(env);
  const standIn = (value: string) => (env.DEV_LOGIN && value ? value : null);
  return signInOf({
    gate: s.gate,
    sso: s.sso,
    ssoSecret: s.ssoSecret,
    oidc: s.oidc,
    oidcSecret: s.oidcSecret,
    apps: s.apps,
    origins: { github: standIn(s.origins.github), google: standIn(s.origins.google) },
  });
};

/** The custom domains in the deploy facts (`bun erga deploy <host> --domain <domain>`). */
const domainsOf = (facts: unknown): string[] => {
  const domains = facts && typeof facts == "object" ? (facts as { domains?: unknown }).domains : null;
  return Array.isArray(domains) ? domains.filter((d): d is string => typeof d == "string" && !!d).map((d) => d.toLowerCase()) : [];
};

/** A domain's site object (objects/site.ts: the Erga domain's is named "home"). */
export const siteOf = (env: Pick<Env, "HOME">, domain: string) => env.HOME.getByName(domain == ERGA ? "home" : domain);

/** The app's host in the deploy facts (deploy/hosts/cloudflare/deployer/cloudflare.ts, deployFacts: its domain, or its workers.dev address), or null. */
const appOf = (facts: unknown): string | null => {
  const f = (facts && typeof facts == "object" ? facts : {}) as {
    app?: { kind?: string; hostname?: unknown };
    worker?: unknown;
    subdomain?: unknown;
  };
  if (f.app?.kind == "domain" && typeof f.app.hostname == "string") return f.app.hostname.toLowerCase();
  if (f.app?.kind == "workers.dev" && typeof f.worker == "string" && typeof f.subdomain == "string")
    return `${f.worker}.${f.subdomain}.workers.dev`;
  return null;
};

const Says = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    ready: Schema.Boolean,
    head: Schema.NullOr(Schema.String),
    version: Schema.String,
    renewed: Schema.NullOr(Schema.Struct({ at: Schema.Number, version: Schema.String, why: Schema.NullOr(Schema.String) })),
  }),
  Schema.Struct({ ok: Schema.Literal(false), why: Schema.String }),
]);

/**
 * The instance's deployer, through the binding DEPLOYER: its fetch handler takes a token as a POST's text, and
 * answers any other request with where it is (deploy/hosts/cloudflare/deployer/token.ts). No answer, or one that this code can't read
 * (a deployer from before it had a handler), is a refusal that says what to do.
 */
const deployerOf = (env: Env, facts: unknown): Platform["deploy"]["deployer"] => {
  const f = facts as { account?: unknown; worker?: unknown } | null;
  // Local development has no binding: there the dev server's pretend deployer answers (dev/vite-plugin.ts, /__deployer).
  const dev = env.DEV_LOGIN?.trim() && env.ERGA_DEV_ORIGIN ? `${env.ERGA_DEV_ORIGIN}/__deployer` : null;
  const binding = env.DEPLOYER ?? (dev ? { fetch: (_: string, init: RequestInit) => fetch(dev, init) } : null);
  if (!binding || typeof f?.account != "string" || typeof f.worker != "string") return null;
  const none: DeployerSays = {
    ok: false,
    why: "The deployer gave no answer. Run the setup command again (bun erga setup, with --deploys cloud): it brings the deployer to this release's code.",
  };
  return {
    account: f.account,
    worker: f.worker,
    ask: (token) =>
      binding
        .fetch("https://deployer/", token == null ? {} : { method: "POST", body: token })
        .then((r) => r.json())
        .then(
          (says) => Option.getOrElse(Schema.decodeUnknownOption(Says)(says), () => none),
          () => none
        ),
  };
};

/** The landing project's files. They are large (its fonts), and only the making of the default homepage needs them: they load then. */
const LANDING: NonNullable<Platform["landing"]> = { files: () => import("./landing-files.ts").then((m) => m.LANDING) };

/** The edge's cache: the Cache API, where the runtime has one, or the KV namespace a host binds in its place (kv-cache.ts). */
export const edgeCache = (env: Pick<Env, "EDGE_CACHE">): EdgeCache | null => {
  if (env.EDGE_CACHE) return kvCache(env.EDGE_CACHE);
  const caches = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (!caches) return null;
  return { match: (key) => caches.match(key), put: (key, response) => caches.put(key, response), delete: (key) => caches.delete(key) };
};

/** The Platform for one request (`ctx`: its execution context, for work after the response), or for work outside one. */
export const platform = (env: Env, ctx?: ExecutionContext): Platform => {
  const directory = directoryOf(env);
  const host = (doc: Route) => documentOf(env, doc.id);
  const settings = settingsOf(env);
  const privateHost = parsePrivateHost(settings.privateAgentHost);
  const redirects = parseRedirectList(settings.oauthRedirects, "OAUTH_REDIRECTS");
  const trustedRedirects = parseRedirectList(settings.oauthTrustedRedirects, "OAUTH_TRUSTED_REDIRECTS");
  const privateAgent =
    privateHost && settings.privateAgentKey && settings.gateEdgeKey
      ? { host: privateHost, key: settings.privateAgentKey, edgeKey: settings.gateEdgeKey }
      : null;
  // The server's own storage: its object.
  const own = () => env.OWN.getByName("own");
  const p: Platform = {
    directory,
    sessionOf: (request) => sessionOf(p, request),
    templates: TEMPLATES,
    landing: LANDING,
    assets: (request) => env.ASSETS.fetch(request),
    blobs: () => blobsOf(env, { cache: edgeCache(env), background: p.edge.background }) ?? null,
    dev: (url) => isDev(env, url),
    // Locally (vite dev) each document's page runs on <id>-<owner>.localhost, which browsers send to this machine.
    // Elsewhere an origin each under PAGES_DOMAIN, or the one PAGES_HOST: the deploy sets one of them.
    pagesDomain: (url) => (isLocal(url) || !settings.pagesDomain ? "localhost" : settings.pagesDomain),
    pagesShared: (url) => (settings.pagesHost && (!isLocal(url) || settings.pagesHost == "localhost") ? settings.pagesHost : null),
    secret: env.SESSION_SECRET,
    grants: grantsOf(env),
    deploy: {
      version: settings.version || null,
      domains: domainsOf(settings.deployFacts),
      app: appOf(settings.deployFacts),
      deployer: deployerOf(env, settings.deployFacts),
    },
    signIn: { ...signInOfEnv(env), devLogin: settings.devLogin || null, encryptionKey: secretsKey(env) },
    agents: parseAgentMode(settings.externalAgents),
    oauth: { redirects, trustedRedirects, privateHost },
    privateAgent,
    own: { get: (k) => own().get(k), put: (k, v) => own().put(k, v), delete: (k) => own().delete(k) },
    site: (domain) => siteOf(env, domain),
    news: env.NEWS.getByName("news"),
    personAgent: (login: string) => env.AGENTS.getByName(login),
    agentSettings: (login?: string) => agentSettingsFrom(env, env.DB ? directoryOf(env) : null, login),
    edge: {
      cache: edgeCache(env),
      background: (work) => {
        if (ctx) ctx.waitUntil(work);
        else work.catch(() => {});
      },
      siteRecheckMs: settings.siteRecheckMs,
    },
    docs: {
      create: (doc, files, index, opts) => counted("doc", () => host(doc).create(doc.owner, doc.id, files, index, opts)),
      keep: (doc) => counted("doc", () => host(doc).keep()),
      write: (doc, files, remove, by, writer) => counted("doc", () => host(doc).write(files, remove, by, writer)),
      paths: (doc) => counted("doc", () => host(doc).paths()),
      index: (doc) => counted("doc", () => host(doc).index()),
      snapshot: (doc) => counted("doc", () => host(doc).snapshot()),
      versions: (doc, opts) => host(doc).versionsState(opts),
      restore: (doc, ref, by, path) => host(doc).restore(ref, by, path),
      tree: (doc) => counted("doc", () => host(doc).tree()),
      treeOp: (doc, op, by) => counted("doc", () => host(doc).treeOp(op, by)),
      files: (doc) => counted("doc", () => host(doc).fileList()),
      rename: (doc, person, patch) => counted("doc", () => host(doc).rename(person, patch)),
      delete: (doc) => counted("doc", () => host(doc).delete()),
      comments: (doc, call) => counted("doc", () => host(doc).comments(call)),
      list: async (owner, o) => {
        return Promise.all(
          (await directory.lists.list(owner, o)).map(async (d) => {
            // In local development a document may be on disk: only it knows where.
            const path = env.ERGA_LINK_SECRET
              ? await documentOf(env, d.id)
                  .diskPath()
                  .catch(() => null)
              : null;
            return {
              id: d.id,
              owner: d.owner,
              slug: d.slug,
              title: d.title,
              titleSet: d.titleSet,
              slugSet: d.slugSet,
              created: d.created,
              modified: d.modified ?? d.created,
              role: d.role,
              shared: d.shared,
              pages: d.pages,
              ...(path != null ? { path } : (d.modified == null || d.scratch) && d.expires != null ? { expires: d.expires } : {}),
            };
          })
        );
      },
      // A file that is a blob comes from the edge's cache or R2, never through the document's object (document/store/blobs.ts).
      fetch: async (doc, request) => {
        const answer = await counted("doc", () => host(doc).fetch(request));
        if (!answer.headers.has(BLOB_HEADER)) return answer;
        return (
          (await Effect.runPromise(
            serveBlob(answer, request, blobsOf(env, { cache: edgeCache(env), background: p.edge.background }) ?? null)
          )) ?? answer
        );
      },
      view: (id, who, opts) => counted("doc", () => documentOf(env, id).view(who, opts)),
    },
  };
  return p;
};

/**
 * Local development (DEV_LOGIN set, on localhost): sign-in without GitHub, for trying things and for the test suite.
 * Not isLocal: this decides who is signed in, so it stays narrow. A name under localhost is a document's pages origin
 * (its authors' code), which gets no dev login.
 */
export const isDev = (env: Env, url: URL) => !!env.DEV_LOGIN && (url.hostname == "localhost" || url.hostname == "127.0.0.1");
