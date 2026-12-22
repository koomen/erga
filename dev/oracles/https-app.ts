// Shared deterministic gate fixtures and non-dev HTTPS in-memory Erga test harness (`makeHttpsApp`).

import { createHash, createHmac } from "node:crypto";
import * as Effect from "effect/Effect";
import { DocumentHost } from "../../document/api/host.ts";
import { BLOB_HEADER, serveBlob } from "../../document/store/blobs.ts";
import { type Proven, withCaller } from "../../gate/caller.ts";
import type { Config, Port, Req } from "../../gate/core.ts";
import type { Sso } from "../../gate/sso.ts";
import { app } from "../../server/app.ts";
import { Directory, type Route, type Sql } from "../../server/directory/index.ts";
import { forgetDecisions } from "../../server/documents/index.ts";
import { respond } from "../../server/http.ts";
import { Grants, sessionOf } from "../../server/identity/index.ts";
import { useAssets } from "../../server/pages/index.ts";
import type { Platform } from "../../server/platform.ts";
import { quartermasterCallback } from "../../shared/agent-service.ts";
import { MANIFEST } from "../../tests/helpers/app.ts";
import { memory, objectSql } from "../../tests/helpers/memory-sql.ts";
import { MemoryBlobs, MemoryStorage } from "../../tests/helpers/memory-store.ts";
import { promised, type Promised } from "../../tests/helpers/promised.ts";
import { testSandbox } from "../../tests/helpers/sandbox.ts";
import { memorySite, type MemorySite } from "../../tests/helpers/sites.ts";

export type AgentsMode = "off" | "bridge" | "oauth";

/** The connected agent's settings, for `defaults`, and its OAuth redirect (Directory.connectedAgent). */
export const CONNECTED = { embedded_agent: "quartermaster", agent_service_url: "https://embedded-agent.example.org" };
export const CONNECTED_URI = quartermasterCallback(CONNECTED.agent_service_url, "erga");

export const PLAN_KEY = "plan-oracle-edge-secret-key-at-least-32-bytes-long";
export const PLAN_SECRET = "plan-oracle-session-secret-0123456789abcdef";
export const PLAN_NOW_MS = 1_780_000_000_000;
export const PLAN_NOW_S = Math.floor(PLAN_NOW_MS / 1000);
export const APP_HOST = "app.example.com";
export const PAGES_DOMAIN = "pages.example.net";
export const PRIVATE_HOST = "mcp.app.example.com";

const b64u = (buf: Uint8Array | Buffer): string => Buffer.from(buf).toString("base64url");

/** Deterministic synchronous Port for gate oracles. */
export function planPort(denied?: (sub: string, p: string) => boolean): Port {
  return {
    hmac: (key, text) => b64u(createHmac("sha256", key).update(text).digest()),
    sha256: (text) => b64u(createHash("sha256").update(text).digest()),
    enc: (text) => Buffer.from(text, "utf8").toString("base64url"),
    dec: (text) => {
      if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
      return Buffer.from(text, "base64url").toString("utf8");
    },
    ...(denied ? { denied } : {}),
  };
}

export function planGateConfig(overrides: Partial<Config> = {}): Config {
  return {
    key: PLAN_KEY,
    shell: APP_HOST,
    content: PAGES_DOMAIN,
    https: true,
    open: false,
    idp: {
      sso: {
        authorize: "https://idp.example.com/authorize",
        client: "erga-client",
        scope: "openid email profile",
      },
    },
    agents: "oauth",
    grantDays: 30,
    ...overrides,
  };
}

export function planReq(overrides: Partial<Req> = {}): Req {
  return {
    method: "GET",
    host: APP_HOST,
    path: "/documents",
    query: {},
    headers: {},
    cookies: {},
    id: "plan-req-1",
    now: PLAN_NOW_MS,
    ...overrides,
  };
}

export { withCaller };
export const asCaller = (url: string, caller: Proven, init?: RequestInit): Request => withCaller(new Request(url, init), caller);

/**
 * Full HTTPS non-dev in-memory Erga server (`server/app.ts` + real `Directory`, `Grants`, `DocumentHost`).
 * Unlike `tests/helpers/app.ts`, `dev()` is false and hosts are HTTPS (`app.example.com` / `pages.example.net`)
 * so every real production access, session, removal, and pages-origin check executes without dev shortcuts.
 */
export function makeHttpsApp(
  opts: {
    sql?: Sql;
    signInMode?: "oauth" | "gate";
    /** The deploy's defaults (SERVER_DEFAULTS), over the ones here. */
    defaults?: Record<string, unknown>;
    /** The deploy's locks (SERVER_CONFIG). */
    locked?: Record<string, unknown>;
    ssoExchange?: Sso["exchange"];
    onRevoked?: (login: string, id: string) => Promise<void>;
    appHost?: string;
    pagesDomain?: string;
    agents?: AgentsMode;
    oauth?: { redirects?: string[]; privateHost?: string | null };
    privateAgent?: { host: string; key: string } | null;
  } = {}
) {
  const appHost = opts.appHost ?? APP_HOST;
  const pagesDom = opts.pagesDomain ?? PAGES_DOMAIN;
  const sql = opts.sql ?? memory();
  const hosts = new Map<string, Promised<DocumentHost> & { readonly self: DocumentHost }>();
  const blobs = new MemoryBlobs();
  const dir = new Directory(sql, {
    admins: ["root"],
    defaults: { sign_in: "people", public_sharing: false, delete_docs_after_hours: null, ...opts.defaults },
    ...(opts.locked ? { locked: opts.locked } : {}),
    providers: opts.signInMode == "gate" ? ["sso"] : ["github", "google"],
    changed: async (key) => {
      if (key == "public_sharing" || key == "sign_in") forgetDecisions();
    },
    permissionsChanged: async (id, permissions) => {
      forgetDecisions(id);
      if (permissions.length) await hosts.get(id)?.setPermissions(permissions.map((p) => ({ login: p.login, role: p.role })));
    },
  });
  const grants = new Grants(sql, dir, opts.onRevoked ? { revoked: opts.onRevoked } : {});

  const hostOf = (doc: { id: string }) => {
    let h = hosts.get(doc.id);
    if (!h) {
      const storage = new MemoryStorage(() => made.wake());
      const made = promised(
        new DocumentHost({
          storage,
          reanchor: () => {},
          directory: dir,
          tabs: { count: () => 0, closeAll: () => {} },
          sandbox: testSandbox,
          descriptionKey: async () => "",
          sites: { forget: async () => {} },
          timing: { idleMs: 40, maxMs: 400, writeDelay: 10 },
          background: (work) => void work.catch(() => {}),
          log: () => {},
          blobs,
          viewChanged: (id) => forgetDecisions(id),
          pageTemplate: "<!doctype html><html><head><title>Doc</title></head><body><h1>Hello</h1></body></html>",
        })
      );
      hosts.set(doc.id, (h = made));
    }
    return h;
  };

  const hold = <A>(doc: Route, work: (d: DocumentHost) => Effect.Effect<A, unknown>): Promise<A> => {
    const d = hostOf(doc).self;
    return Effect.runPromise(d.hold(work(d)));
  };

  const sites = new Map<string, MemorySite>();
  const siteOf = (domain: string) => {
    let made = sites.get(domain);
    if (!made) {
      made = memorySite({
        auto: true,
        document: (id) => dir.get(id),
        current: async (id) => {
          const now = await Effect.runPromise(hostOf({ id }).self.hold(hostOf({ id }).self.currentFiles()));
          return now && { index: now.index, files: Object.fromEntries(now.files), version: now.version.n };
        },
      });
      sites.set(domain, made);
    }
    return made.site;
  };

  const platform: Platform = {
    directory: dir,
    sessionOf: (request) => sessionOf(platform, request),
    templates: async (folder) => (folder == "doc" ? { "index.html": "<!doctype html><html><body><h1>Blank</h1></body></html>" } : null),
    assets: async (request) => {
      const path = new URL(request.url).pathname;
      return path == "/manifest.json" ? Response.json(MANIFEST) : new Response("/* asset */", { status: 200 });
    },
    blobs: () => blobs,
    dev: () => false,
    pagesDomain: () => pagesDom,
    secret: PLAN_SECRET,
    grants,
    deploy: { version: null, domains: [], app: appHost, cloudflare: false, deployer: null },
    signIn:
      opts.signInMode == "gate"
        ? {
            mode: "gate",
            at: "inside",
            sso: {
              idp: {
                sso: {
                  authorize: "https://idp.example.com/authorize",
                  client: "erga-client",
                  scope: "openid email profile",
                },
              },
              exchange: opts.ssoExchange ?? (async () => null),
            },
            devLogin: null,
            encryptionKey: "test-key",
          }
        : {
            mode: "oauth",
            apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
            origins: { github: null, google: null },
            issuer: null,
            devLogin: null,
            encryptionKey: "test-key",
          },
    ...(opts.agents ? { agents: opts.agents } : {}),
    ...(opts.oauth
      ? {
          oauth: {
            redirects: opts.oauth.redirects ?? [],
            privateHost: opts.oauth.privateHost ?? null,
          },
        }
      : {}),
    ...(opts.privateAgent !== undefined ? { privateAgent: opts.privateAgent } : {}),
    own: { get: async () => undefined as never, put: async () => {}, delete: async () => {} },
    site: siteOf,
    news: { fetch: async () => new Response("no news", { status: 404 }) },
    personAgent: () => ({ trackRoom: async () => {} }) as never,
    agentSettings: async () => ({ missing: "no key" }),
    edge: { cache: null, background: (work) => void work.catch(() => {}), siteRecheckMs: 0 },
    docs: {
      create: (doc, files, index, o = { expires: null }) => hostOf(doc).create(doc.owner, doc.id, files, index, o),
      keep: (doc) => hostOf(doc).keep(),
      write: (doc, files, remove, by, writer, from) => hostOf(doc).write(files, remove, by, writer, from),
      paths: (doc) => hold(doc, (d) => d.paths()),
      index: (doc) => hostOf(doc).index(),
      snapshot: (doc) => hold(doc, (d) => d.snapshot()),
      versions: (doc, o) => hold(doc, (d) => d.versionsState(o)),
      restore: (doc, ref, by, path) => hold(doc, (d) => d.restore(ref, by, path)),
      tree: (doc) => hold(doc, (d) => d.call((c) => c.tree())),
      treeOp: async (doc, op, by) =>
        (await hold(doc, (d) => d.call((c) => c.treeOp(op, by)))) ?? { ok: false, status: 404, error: "Not found" },
      files: (doc) => hold(doc, (d) => d.call((c) => c.files())),
      rename: async (doc, person, patch) =>
        (await hold(doc, (d) => d.call((c) => c.rename(person, patch)))) ?? { ok: false, error: "Not found" },
      comments: async () => ({ ok: true, threads: [] }) as never,
      delete: (doc) => hostOf(doc).delete(),
      list: async (owner) =>
        (await dir.lists.list(owner)).map((d) => ({
          id: d.id,
          owner: d.owner,
          slug: d.slug,
          title: d.title,
          titleSet: d.titleSet,
          slugSet: d.slugSet,
          created: d.created,
          modified: d.modified ?? d.created,
          role: d.role,
          held: d.held,
          shares: d.shares,
          pages: d.pages,
          ...(d.modified == null && d.expires != null ? { expires: d.expires } : {}),
        })),
      fetch: async (doc, request) => {
        const answer = await hostOf(doc).handle(request);
        if (!answer.headers.has(BLOB_HEADER)) return answer;
        return (await Effect.runPromise(serveBlob(answer, request, blobs))) ?? answer;
      },
      view: (id, who, o) => hostOf({ id }).view(who, o),
    },
  };

  useAssets(MANIFEST);
  forgetDecisions();
  const route = app(() => Effect.succeed(null));
  const callApp = (request: Request) => respond(route, request, platform);

  const seedUser = async (
    login: string,
    optsUser: {
      role?: "user" | "admin";
      access?: boolean;
      sub?: string;
      email?: string;
      groups?: string[];
    } = {}
  ) => {
    const root = { login: "root", admin: true };
    const u = await Effect.runPromise(
      dir.users.add(root, login, {
        role: optsUser.role ?? "user",
        access: optsUser.access ?? true,
      })
    );
    const sub = optsUser.sub ?? `sub-${login}`;
    await Effect.runPromise(
      dir.identities.link(login, {
        provider: opts.signInMode == "gate" ? "sso" : "github",
        subject: sub,
        handle: login,
        name: login[0]!.toUpperCase() + login.slice(1),
        emails: [{ email: optsUser.email ?? `${login}@example.com`, verified: true }],
        groups: optsUser.groups ?? [],
      })
    );
    return { user: u, sub, provider: opts.signInMode == "gate" ? "sso" : "github" };
  };

  const seedDoc = async (owner: string, id: string, title: string, files: Record<string, string> = {}) => {
    const indexHtml =
      files["index.html"] ?? `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`;
    const allFiles = { "index.html": indexHtml, "style.css": "body { color: teal; }", ...files };
    const row = await dir.add({ id, owner, title, created: 1, expires: null });
    await platform.docs.create({ id, owner }, allFiles, "index.html", { expires: null });
    return row;
  };

  return { sql, dir, grants, platform, callApp, seedUser, seedDoc, appHost, pagesDomain: pagesDom, objectSql };
}
