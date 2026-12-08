// Unified Auth Plan oracle phases, law manifest, planned config types, and shared in-memory test harnesses.
// Every oracle in `dev/oracles/plan/` declares which plan phase makes it pass so unbuilt-phase laws run as
// expected-fail on `main` today and flip automatically when their implementation phase lands.

import { createHash, createHmac } from "node:crypto";
import * as Effect from "effect/Effect";
import { DocumentHost } from "../../../document/api/host.ts";
import { BLOB_HEADER, serveBlob } from "../../../document/store/blobs.ts";
import { CALLER, type Config, type Port, type Proven, type Req } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import type { Sso } from "../../../gate/sso.ts";
import { app } from "../../../server/app.ts";
import { Directory, type Route, type Sql } from "../../../server/directory/index.ts";
import { forgetDecisions } from "../../../server/documents/index.ts";
import { respond } from "../../../server/http.ts";
import { Grants, sessionOf } from "../../../server/identity/index.ts";
import { useAssets } from "../../../server/pages/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { MANIFEST } from "../../../tests/helpers/app.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { promised, type Promised } from "../../../tests/helpers/promised.ts";
import { testSandbox } from "../../../tests/helpers/sandbox.ts";
import { memorySite, type MemorySite } from "../../../tests/helpers/sites.ts";

export type PlanPhase = "Phase 0" | "Phase 1" | "Phase 2" | "Phase 3" | "Phase 4";

export const PLAN_PHASE_LABEL: Record<PlanPhase, string> = {
  "Phase 0": "Phase 0 (holds on main today; must not regress across Phases 1-4)",
  "Phase 1": "Phase 1 (prepare internal readers, comments, and offline caching)",
  "Phase 2": "Phase 2 (app-tab document loading, /d/<id>/files/*, inline AWS pages function, regional Lambda)",
  "Phase 3": "Phase 3 (delete old frame auth, same-site/shared pages, and simplify AWS edge)",
  "Phase 4": "Phase 4 (external-agent switch, grant cap, trusted silent connect, PrivateLink listener, unified admin removal)",
};

export type AgentsMode = "off" | "bridge" | "oauth";

/**
 * Planned extensions to `gate/core.ts` Config for Phase 4. Subtype of `Config` so oracles compile cleanly
 * against `main` today and exercise the real fields directly once Phase 4 lands.
 */
export type PlannedGateConfig = Config & {
  trustedRedirects?: string[];
  privateHost?: string;
};

export interface PlanLawMeta {
  readonly id: string;
  readonly area:
    | "frames"
    | "access"
    | "agents-switch"
    | "grants"
    | "trusted-client"
    | "private-listener"
    | "aws-functions"
    | "documents-domain";
  readonly phase: PlanPhase;
  readonly activeToday: boolean;
  readonly file: string;
  readonly summary: string;
}

/** Authoritative manifest of every unified-auth-plan oracle law and its target phase. */
export const PLAN_LAWS: readonly PlanLawMeta[] = [
  {
    id: "plan.frames.pages-rogue-sw-and-direct-file",
    area: "frames",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-frames-active.oracle.test.ts",
    summary: "Pages origin allows /erga-sw.js, refuses rogue Service-Worker: script (403) and unauthenticated direct file requests (403).",
  },
  {
    id: "plan.access.document-view-rules",
    area: "access",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-access-active.oracle.test.ts",
    summary:
      "Document viewing enforces owner/share/public-sharing/Anyone/domain/removal rules identically to the independent access model.",
  },
  {
    id: "plan.grants.revocation-and-removal",
    area: "grants",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-grants-active.oracle.test.ts",
    summary:
      "Grant revocation and user removal (without domain/Anyone override) immediately stop HTTP/MCP, refresh (Worker + CloudFront), and live bridge/room sockets.",
  },
  {
    id: "plan.grants.sign-out-and-history",
    area: "grants",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-grants-active.oracle.test.ts",
    summary:
      "Browser sign-out invalidates browser sessions while leaving agent grants and sockets alive; each grant is named and attributed in history.",
  },
  {
    id: "plan.agents.oauth-mode-worker-cloudfront-parity",
    area: "agents-switch",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-agents-parity-active.oracle.test.ts",
    summary:
      "In oauth mode, discovery, DCR, PKCE exchange, live refresh, /tokens/new, and Bearer checks have Worker <-> CloudFront parity.",
  },
  {
    id: "plan.trusted-client.allowed-redirects-and-rule1",
    area: "trusted-client",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-agents-parity-active.oracle.test.ts",
    summary:
      "Disallowed redirects are refused (400), allowed untrusted redirects render the consent page (200), and agents never authorize or mint tokens (Rule 1).",
  },
  {
    id: "plan.private-listener.token-decision-parity",
    area: "private-listener",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-agents-parity-active.oracle.test.ts",
    summary:
      "In-process gate/mounts/web.ts and CloudFront mount sharing GATE_KEY make identical allow/deny decisions for the same Bearer and PKCE tokens.",
  },
  {
    id: "plan.aws.cloudfront-function-budgets",
    area: "aws-functions",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-aws-domain-active.oracle.test.ts",
    summary: "Every built CloudFront Function fits under 10,240 B with refused()==0 across generated deployment configurations.",
  },
  {
    id: "plan.domain.separate-zone-open-setup",
    area: "documents-domain",
    phase: "Phase 0",
    activeToday: true,
    file: "plan-aws-domain-active.oracle.test.ts",
    summary: "Open-mode setup rejects same-zone and unknown-zone pages domains while accepting distinct registrable zones.",
  },
  {
    id: "plan.phase2.frames.loader-only-and-shell-fetch",
    area: "frames",
    phase: "Phase 2",
    activeToday: false,
    file: "plan-frames-target.oracle.test.ts",
    summary:
      "Pages origin serves only the public loader (zero Set-Cookie, identical bytes across docs) and /erga-sw.js; direct files (even with cookie/pass) are 403; shell /d/<id>/files/* accepts only GET/HEAD for the opened doc.",
  },
  {
    id: "plan.phase2.access.files-route-matches-view",
    area: "access",
    phase: "Phase 2",
    activeToday: false,
    file: "plan-frames-target.oracle.test.ts",
    summary: "Access to /d/<id>/files/* matches document viewing exactly across shares, revocations, user removal, and public documents.",
  },
  {
    id: "plan.phase3.frames.zero-frame-credentials",
    area: "frames",
    phase: "Phase 3",
    activeToday: false,
    file: "plan-frames-target.oracle.test.ts",
    summary:
      "In every configuration, document frames receive no cookie, pass, edit key (/api/key), handoff (/vouch, accept.*), or pages-origin socket.",
  },
  {
    id: "plan.phase4.agents.three-way-switch-and-parity",
    area: "agents-switch",
    phase: "Phase 4",
    activeToday: true,
    file: "plan-agents-target.oracle.test.ts",
    summary:
      "Three-way agents switch (off|bridge|oauth) governs public edge with Worker <-> CloudFront parity; off+privateHost still blocks public agents/loopback/hosted redirects while permitting configured-redirect /oauth/authorize.",
  },
  {
    id: "plan.phase4.grants.capped-at-sign-in-length",
    area: "grants",
    phase: "Phase 4",
    activeToday: true,
    file: "plan-agents-target.oracle.test.ts",
    summary: "Agent grants, OAuth codes, refresh tokens, and pasted tokens are strictly capped at the server's sign-in length.",
  },
  {
    id: "plan.phase4.grants.remove-ends-sessions-and-grants",
    area: "grants",
    phase: "Phase 4",
    activeToday: true,
    file: "plan-remove-readd-target.oracle.test.ts",
    summary:
      "Unified Remove (POST /api/admin/remove and set_user remove) clears the person's own role, ends browser sessions, revokes all agent grants and refresh tokens, clears waiting invites, and closes live bridge/room sockets at once; if a domain or Anyone rule still admits them, they may sign in again fresh with no agents connected.",
  },
  {
    id: "plan.phase4.grants.readd-callback-succeeds-at-once",
    area: "grants",
    phase: "Phase 4",
    activeToday: true,
    file: "plan-remove-readd-target.oracle.test.ts",
    summary:
      "After an admin re-adds a removed person, their fresh sign-in succeeds at once on Worker and CloudFront mounts with no cached 'removed' refusal at /_edge/callback.",
  },
  {
    id: "plan.phase4.trusted-client.silent-authorize",
    area: "trusted-client",
    phase: "Phase 4",
    activeToday: true,
    file: "plan-agents-target.oracle.test.ts",
    summary:
      "Configured trusted redirect URIs silently authorize strictly documents-scoped grants; untrusted allowed redirects still show consent; disallowed redirects are 400; agents are 403 (Rule 1).",
  },
  {
    id: "plan.phase4.private-listener.paths-and-metadata",
    area: "private-listener",
    phase: "Phase 4",
    activeToday: true,
    file: "plan-private-aws-domain-target.oracle.test.ts",
    summary:
      "Private listener stays active across off|bridge|oauth, serves only agent paths, refuses all other routes (404), advertises consistent privateHost OAuth metadata, restricts redirects to configured lists when agents=off, and verifies CloudFront-sealed codes.",
  },
  {
    id: "plan.phase2.aws.inline-pages-loader-function",
    area: "aws-functions",
    phase: "Phase 2",
    activeToday: false,
    file: "plan-private-aws-domain-target.oracle.test.ts",
    summary:
      "AWS Pages distribution builds one inline CloudFront Function under 10,240 B with refused()==0 serving only loader + /erga-sw.js and 403 on direct files and rogue SW.",
  },
  {
    id: "plan.phase3.domain.rejects-same-registrable-domain-everywhere",
    area: "documents-domain",
    phase: "Phase 3",
    activeToday: false,
    file: "plan-private-aws-domain-target.oracle.test.ts",
    summary:
      "Setup rejects every same-registrable-domain pages configuration (child, sibling, parent, multi-label eTLD+1, shared) on both clouds and both sign-in modes.",
  },
];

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

export function planGateConfig(overrides: Partial<PlannedGateConfig> = {}): PlannedGateConfig {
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

export const callerHeader = (caller: Proven) => ({ [CALLER]: writeCaller(caller, webPort) });

/**
 * Full HTTPS non-dev in-memory Erga server (`server/app.ts` + real `Directory`, `Grants`, `DocumentHost`).
 * Unlike `tests/helpers/app.ts`, `dev()` is false and hosts are HTTPS (`app.example.com` / `pages.example.net`)
 * so every real production access, session, removal, and pages-origin check executes without dev shortcuts.
 */
export function makeHttpsApp(
  opts: {
    sql?: Sql;
    signInMode?: "oauth" | "gate";
    signInAt?: "front" | "inside";
    gateKey?: string;
    ssoExchange?: Sso["exchange"];
    onRevoked?: (login: string, id: string) => Promise<void>;
    onUserRemoved?: (login: string) => Promise<void>;
    appHost?: string;
    pagesDomain?: string;
    agents?: AgentsMode;
    oauth?: { redirects?: string[]; trustedRedirects?: string[]; privateHost?: string | null };
    privateAgent?: { host: string; key: string; edgeKey: string } | null;
  } = {}
) {
  const appHost = opts.appHost ?? APP_HOST;
  const pagesDom = opts.pagesDomain ?? PAGES_DOMAIN;
  const sql = opts.sql ?? memory();
  const hosts = new Map<string, Promised<DocumentHost> & { readonly self: DocumentHost }>();
  const blobs = new MemoryBlobs();
  const dir = new Directory(sql, {
    admins: ["root"],
    defaults: { anyone_access: "none", public_sharing: false, delete_docs_after_hours: null },
    providers: opts.signInMode == "gate" ? ["sso"] : ["github", "google"],
    changed: async (key) => {
      if (key == "public_sharing" || key == "anyone_access") forgetDecisions();
    },
    permissionsChanged: async (id, permissions) => {
      forgetDecisions(id);
      if (permissions.length) await hosts.get(id)?.setPermissions(permissions.map((p) => ({ login: p.login, role: p.role })));
    },
    ...(opts.onUserRemoved ? { userRemoved: opts.onUserRemoved } : {}),
  });
  const grants = new Grants(sql, dir, opts.onRevoked ? { revoked: opts.onRevoked } : {});

  const hostOf = (doc: { id: string }) => {
    let h = hosts.get(doc.id);
    if (!h) {
      const storage = new MemoryStorage(() => made.wake());
      const made = promised(
        new DocumentHost({
          storage,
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
    templates: { doc: { "index.html": "<!doctype html><html><body><h1>Blank</h1></body></html>" } },
    assets: async (request) => {
      const path = new URL(request.url).pathname;
      return path == "/manifest.json" ? Response.json(MANIFEST) : new Response("/* asset */", { status: 200 });
    },
    blobs: () => blobs,
    dev: () => false,
    pagesDomain: () => pagesDom,
    secret: PLAN_SECRET,
    grants,
    deploy: { version: null, domains: [], app: appHost, deployer: null },
    signIn:
      opts.signInMode == "gate"
        ? opts.signInAt == "inside"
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
              mode: "gate",
              at: "front",
              key: opts.gateKey ?? PLAN_KEY,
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
            trustedRedirects: opts.oauth.trustedRedirects ?? [],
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
      write: (doc, files, remove, by, writer) => hostOf(doc).write(files, remove, by, writer),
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
          shared: d.shared,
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
      access?: "write" | "read" | null;
      sub?: string;
      email?: string;
      groups?: string[];
    } = {}
  ) => {
    const root = { login: "root", admin: true };
    const u = await dir.users.add(root, login, {
      role: optsUser.role ?? "user",
      access: optsUser.access === undefined ? "write" : optsUser.access,
    });
    const sub = optsUser.sub ?? `sub-${login}`;
    await dir.identities.link(login, {
      provider: opts.signInMode == "gate" ? "sso" : "github",
      subject: sub,
      handle: login,
      name: login[0]!.toUpperCase() + login.slice(1),
      emails: [{ email: optsUser.email ?? `${login}@example.com`, verified: true }],
      groups: optsUser.groups ?? [],
    });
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
