// Real HTTPS SSO-gated Erga full-stack harness for dev/oracles/composition/.
// Wires real gate() (gate/mounts/web.ts + gate/core.ts via server/identity/mount.ts), real app() (server/app.ts),
// real Directory (bun:sqlite), and reloadable real DocumentHosts (MemoryStorage + CommentTables).

import { Effect } from "effect";
import { CookieJar } from "../gate/harness.ts";
import { CommentTables, placeQuote } from "../../../document/api/comments.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import { BLOB_HEADER, serveBlob } from "../../../document/store/blobs.ts";
import { app } from "../../../server/app.ts";
import { Directory, LOCAL_DEFAULTS, type Route } from "../../../server/directory/index.ts";
import { forgetDecisions } from "../../../server/documents/index.ts";
import { respond } from "../../../server/http.ts";
import { gated, Grants, sessionOf } from "../../../server/identity/index.ts";
import { useAssets } from "../../../server/pages/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { MANIFEST } from "../../../tests/helpers/app.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { promised, type Promised } from "../../../tests/helpers/promised.ts";
import { testSandbox } from "../../../tests/helpers/sandbox.ts";
import { memorySite, type MemorySite } from "../../../tests/helpers/sites.ts";

export const SHELL_HOST = "app.example.com";
export const SHELL_ORIGIN = `https://${SHELL_HOST}`;
export const DOC_HTML_INIT = "<!doctype html><html><body><h1>Initial</h1><p>Alpha quote here.</p></body></html>";

export interface HostSlot {
  storage: MemoryStorage;
  comments: CommentTables;
  commentSql: ReturnType<typeof objectSql>;
  host: Promised<DocumentHost> & { readonly self: DocumentHost };
}

/** Builds a real HTTPS SSO-gated Erga stack in memory with reloadable DocumentHosts and real CommentTables. */
export function buildFullStack() {
  const sql = memory();
  const blobs = new MemoryBlobs();
  const slots = new Map<string, HostSlot>();
  const sites = new Map<string, MemorySite>();
  const own = new Map<string, unknown>();

  const makeHost = (storage: MemoryStorage, dir: Directory) => {
    const made = promised(
      new DocumentHost({
        storage,
        reanchor: () => {},
        directory: dir,
        tabs: { count: () => 0, closeAll: () => {} },
        sandbox: testSandbox,
        descriptionKey: async () => "",
        sites: { forget: async (id) => void (await Promise.all([...sites.values()].map((s) => s.site.forget(id)))) },
        timing: { idleMs: 60_000, maxMs: 60_000, writeDelay: 10 },
        background: (work) => void work.catch(() => {}),
        log: () => {},
        blobs,
        viewChanged: (id) => forgetDecisions(id),
        pageTemplate: DOC_HTML_INIT,
      })
    );
    return made;
  };

  const dir = new Directory(sql, {
    admins: ["ada"],
    defaults: LOCAL_DEFAULTS,
    credentialSecret: "composition:secret",
    providers: ["github"],
    changed: async (key) => {
      if (key == "public_sharing" || key == "sign_in") forgetDecisions();
    },
    permissionsChanged: async (id, permissions) => {
      forgetDecisions(id);
      if (permissions.length) await slotOf(id).host.setPermissions(permissions.map((p) => ({ login: p.login, role: p.role })));
    },
  });

  const slotOf = (id: string): HostSlot => {
    let slot = slots.get(id);
    if (!slot) {
      let currentHost: (Promised<DocumentHost> & { readonly self: DocumentHost }) | null = null;
      const storage = new MemoryStorage(() => currentHost?.wake() ?? Promise.resolve());
      const commentSql = objectSql();
      const comments = new CommentTables(commentSql);
      currentHost = makeHost(storage, dir);
      slot = { storage, comments, commentSql, host: currentHost };
      slots.set(id, slot);
    }
    return slot;
  };

  const hold = <A>(doc: Route, work: (d: DocumentHost) => Effect.Effect<A, unknown>): Promise<A> => {
    const d = slotOf(doc.id).host.self;
    return Effect.runPromise(d.hold(work(d)));
  };

  const site = (domain: string) => {
    let made = sites.get(domain);
    if (!made) {
      made = memorySite({
        auto: true,
        document: (id) => dir.get(id),
        current: async (id) => {
          const now = await Effect.runPromise(slotOf(id).host.self.hold(slotOf(id).host.self.currentFiles()));
          return now && { index: now.index, files: Object.fromEntries(now.files), version: now.version.n };
        },
      });
      sites.set(domain, made);
    }
    return made.site;
  };

  const identities: Record<string, { p: string; sub: string; email: string; name: string }> = {
    "code-ada": { p: "oidc", sub: "sub-ada", email: "ada@example.com", name: "Ada Lovelace" },
    "code-bob": { p: "oidc", sub: "sub-bob", email: "bob@example.com", name: "Bob Builder" },
  };

  const p: Platform = {
    directory: dir,
    sessionOf: (request) => sessionOf(p, request),
    templates: async (folder) => (folder == "doc" ? { "index.html": DOC_HTML_INIT } : null),
    landing: { files: async () => ({ "index.html": "<h1>Home</h1>" }) },
    assets: async (request) =>
      new URL(request.url).pathname == "/manifest.json" ? Response.json(MANIFEST) : new Response("Not found", { status: 404 }),
    blobs: () => blobs,
    dev: () => false,
    pagesDomain: () => "pages.example.com",
    secret: "composition-server-secret-0123456789abcdef",
    grants: new Grants(sql, dir),
    deploy: { version: null, domains: [], app: SHELL_HOST, cloudflare: false, deployer: null },
    signIn: {
      mode: "gate",
      at: "inside",
      sso: {
        idp: { oidc: { authorize: "https://idp.example.com/auth", client: "erga-test", scope: "openid email profile" } },
        exchange: async (x) => identities[x.code] ?? null,
      },
      devLogin: null,
      encryptionKey: "composition:secret",
    },
    own: { get: async (k) => own.get(k) as never, put: async (k, v) => void own.set(k, v), delete: async (k) => void own.delete(k) },
    site,
    news: { fetch: async () => new Response("No news", { status: 404 }) },
    personAgent: () => {
      throw new Error("no person agent in gate-app-doc composition oracle");
    },
    agentSettings: async () => ({ missing: "no key" }),
    voiceSocket: () => new Response("No sockets to Google in the tests.", { status: 501 }),
    edge: { cache: null, background: (work) => void work.catch(() => {}), siteRecheckMs: 0 },
    docs: {
      create: (doc, files, index, opts) => slotOf(doc.id).host.create(doc.owner, doc.id, files, index, opts),
      keep: (doc) => slotOf(doc.id).host.keep(),
      write: (doc, files, remove, by, writer, from) => slotOf(doc.id).host.write(files, remove, by, writer, from),
      paths: (doc) => hold(doc, (d) => d.paths()),
      index: (doc) => slotOf(doc.id).host.index(),
      snapshot: (doc) => hold(doc, (d) => d.snapshot()),
      versions: (doc, opts) => hold(doc, (d) => d.versionsState(opts)),
      restore: (doc, ref, by, path) => hold(doc, (d) => d.restore(ref, by, path)),
      tree: (doc) => hold(doc, (d) => d.call((c) => c.tree())),
      treeOp: async (doc, op, by) =>
        (await hold(doc, (d) => d.call((c) => c.treeOp(op, by)))) ?? { ok: false, status: 404, error: "There's no such document." },
      files: (doc) => hold(doc, (d) => d.call((c) => c.files())),
      rename: async (doc, person, patch) =>
        (await hold(doc, (d) => d.call((c) => c.rename(person, patch)))) ?? { ok: false, error: "There's no such document." },
      comments: async (doc, call) => {
        const slot = slotOf(doc.id);
        const placed = call.op == "add" && call.quote != null ? placeQuote(call, await slot.host.self.roomText(call.page)) : call;
        if ("ok" in placed) return placed;
        return slot.comments.run(placed, await slot.host.self.fileNames());
      },
      delete: (doc) => slotOf(doc.id).host.delete(),
      list: async (owner, opts) =>
        (await dir.lists.list(owner, opts)).map((d) => ({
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
        })),
      fetch: async (doc, request) => {
        const answer = await slotOf(doc.id).host.handle(request);
        if (!answer.headers.has(BLOB_HEADER)) return answer;
        return (await Effect.runPromise(serveBlob(answer, request, blobs))) ?? answer;
      },
      view: (id, who, opts) => slotOf(id).host.view(who, opts),
    },
  };

  useAssets(MANIFEST);
  forgetDecisions();
  const route = app(() => Effect.succeed(null));
  const erga = (request: Request) => respond(route, request, p);
  const fetchThroughGate = (url: string, init: RequestInit = {}) =>
    gated(p, new Request(url.startsWith("/") ? SHELL_ORIGIN + url : url, init), erga);

  /** Flush journal & files, cut a version via turn-done, and reload DocumentHost over the exact same MemoryStorage + CommentTables. */
  const restartDoc = async (id: string) => {
    const slot = slotOf(id);
    await slot.host.handle(
      new Request(`${SHELL_ORIGIN}/api/turn-done`, {
        method: "POST",
        headers: {
          "x-erga-person": JSON.stringify({ id: "ada", name: "Ada Lovelace" }),
          "x-erga-who": JSON.stringify({ login: "ada", admin: true }),
        },
      })
    );
    await Effect.runPromise(slot.host.self.flush());
    slot.host = makeHost(slot.storage, dir);
    forgetDecisions(id);
  };

  const dispose = async () => {
    for (const slot of slots.values()) await slot.host.delete().catch(() => {});
    slots.clear();
  };

  return { p, dir, fetchThroughGate, restartDoc, slotOf, dispose };
}

export function cookieHeader(jar: CookieJar, url: string): string {
  const pairs: string[] = [];
  for (const [k, vals] of Object.entries(jar.forHost(new URL(url).host))) {
    for (const v of vals) pairs.push(`${k}=${v}`);
  }
  return pairs.join("; ");
}

/** Sends a request through the real gate using `jar` and applies any returned Set-Cookie headers to `jar`. */
export async function sendWithJar(
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  jar: CookieJar,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const full = url.startsWith("/") ? SHELL_ORIGIN + url : url;
  const headers = new Headers(init.headers);
  const existing = cookieHeader(jar, full);
  if (existing && !headers.has("cookie")) headers.set("cookie", existing);
  const res = await fetchFn(full, { ...init, headers });
  jar.apply(new URL(full).host, res.headers.getSetCookie());
  return res;
}

/** Performs the real gate OIDC sign-in flow: /_edge/sign-in -> /_edge/callback. */
export async function realGateSignIn(
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  jar: CookieJar,
  code: string
): Promise<{ status: number; hasShellCookie: boolean; hasMemberCookie: boolean }> {
  const start = await sendWithJar(fetchFn, jar, "/_edge/sign-in?idp=oidc&next=/documents");
  const loc = new URL(start.headers.get("location") ?? "");
  const state = loc.searchParams.get("state") ?? "";
  const cb = await sendWithJar(fetchFn, jar, `/_edge/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
  const names = jar.namesFor(SHELL_HOST);
  return {
    status: cb.status,
    hasShellCookie: names.some((n) => n.endsWith("erga")),
    hasMemberCookie: names.includes("member"),
  };
}

/** Extracts parent-fetch frame metadata from the viewer HTML (must never include legacy erga-pass). */
export function extractFrameMeta(html: string): { pages: string; page: string; hasLegacyPass: boolean } | null {
  const meta = (name: string) => {
    const m = new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`, "i").exec(html);
    return m ? m[1]!.replace(/&amp;/g, "&") : null;
  };
  const pages = meta("erga-pages");
  const page = meta("erga-page");
  if (!pages || !page) return null;
  return { pages, page, hasLegacyPass: meta("erga-pass") !== null };
}
