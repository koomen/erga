// The whole app (server/app.ts) behind the gate (server/identity/mount.ts), on a Platform in memory, for the tests of
// what the server answers over HTTP: the directory and the grants on bun:sqlite, each document a real DocumentHost (document/life/document.ts) on MemoryStorage with
// MemoryBlobs, as worker/platform.ts and worker/objects/document.ts wire them on Cloudflare. No socket, no
// browser, no model. It is local development's server (DEV_LOGIN "tester", an admin; ?user=Ada and /auth/github?as=
// sign anyone in), on http://localhost.
//
// Trap: every server made here has the one origin (ROOT), so two of them alive in one test share what the app keeps
// by origin and address for a few seconds (who may see what: server/documents/view.ts). Give two servers' people
// different logins (`person` does).
//
// What it leaves out, because nothing here runs it: the news hub's sockets, each person's agent, comments, and the
// routes that live outside the app (the deploys', the dev server's). Each domain's publishing is the real one
// (server/sites/publishing.ts), on fake storage (helpers/sites.ts); `domains`: the server's custom domains.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { mockGithubId } from "../mocks/github-mock";
import { BLOB_HEADER, serveBlob } from "../../document/store/blobs";
import { MemoryBlobs, MemoryStorage } from "./memory-store";
import { type DocumentDeps } from "../../document/life/document";
import { DocumentHost } from "../../document/api/host";
import { app } from "../../server/app.ts";
import { Directory, LOCAL_DEFAULTS, type Route } from "../../server/directory/index.ts";
import { forgetDecisions } from "../../server/documents/index.ts";
import { respond } from "../../server/http.ts";
import { gated, Grants, sessionOf } from "../../server/identity/index.ts";
import { useAssets } from "../../server/pages/index.ts";
import type { Platform } from "../../server/platform";
import type { AssetManifest } from "../../shared/assets.ts";
import { type Caller, withCaller } from "../../gate/caller.ts";
import { memory } from "./memory-sql";
import { memorySite, type MemorySite } from "./sites";
import { promised, type Promised } from "./promised";
import { testSandbox } from "./sandbox";

const TEMPLATES_DIR = new URL("../../templates/", import.meta.url).pathname;

/** Every text file under `dir`, by its path there. */
function textFiles(dir: string, under = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, under))) {
    const rel = under ? `${under}/${name}` : name;
    if (statSync(join(dir, rel)).isDirectory()) Object.assign(out, textFiles(dir, rel));
    else out[rel] = readFileSync(join(dir, rel), "utf8");
  }
  return out;
}

/** The templates' files, as the Worker has them (worker/platform.ts, TEMPLATES): read one time. */
let templates: Record<string, Record<string, string>> | null = null;
const templatesOf = () =>
  (templates ??= Object.fromEntries(
    readdirSync(TEMPLATES_DIR, { withFileTypes: true })
      .filter((t) => t.isDirectory() && t.name != "shared")
      .map(({ name: t }) => {
        const { "template.json": _, "AGENTS.md": __, ...files } = textFiles(join(TEMPLATES_DIR, t));
        return [t, files];
      })
  ));

/** A build's list of the editor's files, as the pages name them (shared/assets.ts): no build is needed. */
export const MANIFEST: AssetManifest = {
  files: {
    "page.js": "/_erga/main-aaaa1111.js",
    "frame.js": "/_erga/frame-bbbb2222.js",
    "style.css": "/_erga/style-cccc3333.css",
    "editor.html": "/_erga/editor-dddd4444.html",
  },
  deps: { "page.js": ["/_erga/chunk-ffff6666.js"], "frame.js": ["/_erga/chunk-gggg7777.js"] },
  frame: ["/_erga/frame-bbbb2222.js", "/_erga/chunk-gggg7777.js"],
  integrity: {
    "/_erga/frame-bbbb2222.js": "sha384-frame",
    "/_erga/chunk-gggg7777.js": "sha384-chunk",
    "/_erga/main-aaaa1111.js": "sha384-main",
  },
  fonts: {
    css: "@font-face{font-family:'Erga Inter';src:url(/_erga/fonts/inter-iiii9999.woff2) format('woff2')}",
    preload: "/_erga/fonts/inter-iiii9999.woff2",
  },
};

/** The default homepage's files (templates/landing/ is large: its fonts), small. */
const LANDING = { "index.html": "<!doctype html><html><head><title>Erga</title></head><body><h1>Erga</h1></body></html>" };

export const ROOT = "http://localhost";

/** Attaches a verified caller in memory to a Request: for a test that calls a route itself, with no gate in front. */
export { withCaller };
export const calling = (url: string, caller: Caller, init?: RequestInit) => withCaller(new Request(url, init), caller);

export interface ServerOptions {
  /** The documents' timers (the versions' pause, the write delay): short unless said. */
  timing?: DocumentDeps["timing"];
  /** The server's custom domains (the deploy's --domain). */
  domains?: string[];
  /** The build's list of files, when not MANIFEST, and the static files by path (the shared parts' text: "/erga/erga.css"). */
  manifest?: AssetManifest;
  assets?: Record<string, string | Uint8Array>;
  /** The documents' renderer (view_page: worker/render.ts), made one time from the server's platform and its app behind the gate. */
  render?: (server: { platform: Platform; erga: (request: Request) => Promise<Response> }) => NonNullable<DocumentDeps["render"]>;
  /** Server-side PDF renderer override (`GET /d/<id>/export.pdf`). */
  renderPdf?: Platform["renderPdf"];
  /** Settings locked by SERVER_CONFIG. */
  locked?: Record<string, unknown>;
  /** The sign-in's providers, when not GitHub and Google: ["sso"] behind a gate (server/identity/mode.ts, providersOf). */
  providers?: string[];
}

/** A server in memory: `fetch` is its answer to a request (redirects not followed, as the old tests' `getter`). */
export function server(o: ServerOptions = {}) {
  const sql = memory();
  const hosts = new Map<string, Promised<DocumentHost> & { readonly self: DocumentHost }>();
  const blobs = new MemoryBlobs();
  const log: string[] = [];
  const dir = new Directory(sql, {
    admins: ["tester"],
    local: true,
    defaults: LOCAL_DEFAULTS,
    ...(o.locked ? { locked: o.locked } : {}),
    credentialSecret: "local:secret",
    providers: o.providers ?? ["github", "google"],
    // GitHub's public users API, as the pretend GitHub answers it (tests/mocks/github-mock.ts): every login is an account.
    lookup: (_provider, login) => Effect.succeed({ subject: String(mockGithubId(login)), handle: login }),
    changed: async (key) => {
      if (key == "public_sharing" || key == "sign_in") forgetDecisions();
    },
    permissionsChanged: async (id, permissions) => {
      forgetDecisions(id);
      if (permissions.length) await hosts.get(id)?.setPermissions(permissions.map((p) => ({ login: p.login, role: p.role })));
    },
  });
  /** A document's host, made the first time it is asked for (a Durable Object named by the document's id). */
  const host = (doc: { id: string }) => {
    let h = hosts.get(doc.id);
    if (!h) {
      const storage: MemoryStorage = new MemoryStorage(() => made.wake());
      const made = promised(
        new DocumentHost({
          storage,
          directory: dir,
          tabs: { count: () => 0, closeAll: () => {} },
          sandbox: testSandbox,
          descriptionKey: async () => "",
          sites: { forget: async (id) => void (await Promise.all([...sites.values()].map((s) => s.site.forget(id)))) },
          timing: o.timing ?? { idleMs: 40, maxMs: 400, writeDelay: 10 },
          background: (work) => void work.catch(() => {}),
          log: (line) => log.push(line),
          blobs,
          viewChanged: (id) => forgetDecisions(id),
          pageTemplate: templatesOf().doc["index.html"],
          ...(o.render ? { render: (job) => (render ??= o.render!({ platform: p, erga }))(job) } : {}),
        })
      );
      hosts.set(doc.id, (h = made));
    }
    return h;
  };
  let render: DocumentDeps["render"];
  const hold = <A>(doc: Route, work: (d: DocumentHost) => Effect.Effect<A, unknown>): Promise<A> => {
    const d = host(doc).self;
    return Effect.runPromise(d.hold(work(d)));
  };
  const own = new Map<string, unknown>();
  /** Each domain's publishing, made the first time it is asked for (a Durable Object named by the domain). */
  const sites = new Map<string, MemorySite>();
  const site = (domain: string) => {
    let made = sites.get(domain);
    if (!made) {
      made = memorySite({
        auto: true,
        document: (id) => dir.get(id),
        current: async (id) => {
          const now = await Effect.runPromise(host({ id }).self.hold(host({ id }).self.currentFiles()));
          return now && { index: now.index, files: Object.fromEntries(now.files), version: now.version.n };
        },
      });
      sites.set(domain, made);
    }
    return made.site;
  };
  const p: Platform = {
    directory: dir,
    sessionOf: (request) => sessionOf(p, request),
    templates: templatesOf(),
    landing: { files: async () => LANDING },
    assets: async (request) => {
      const path = new URL(request.url).pathname;
      const file = o.assets?.[path];
      if (file != null) return new Response(file as BodyInit);
      return path == "/manifest.json" ? Response.json(o.manifest ?? MANIFEST) : new Response("Not found", { status: 404 });
    },
    blobs: () => blobs,
    ...(o.renderPdf ? { renderPdf: o.renderPdf } : {}),
    dev: (url) => url.hostname == "localhost" || url.hostname == "127.0.0.1",
    pagesDomain: () => "localhost",
    secret: "session-secret",
    grants: new Grants(sql, dir),
    deploy: { version: null, domains: o.domains ?? [], app: null, cloudflare: false, deployer: null },
    signIn: {
      mode: "oauth",
      apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
      origins: { github: null, google: null },
      issuer: null,
      devLogin: "tester",
      encryptionKey: "local:secret",
    },
    own: { get: async (k) => own.get(k) as never, put: async (k, v) => void own.set(k, v), delete: async (k) => void own.delete(k) },
    site,
    news: { fetch: async () => new Response("No news in the tests", { status: 404 }) },
    personAgent: () => {
      throw new Error("no person's agent in the tests' server");
    },
    agentSettings: async () => ({ missing: "no key in the tests" }),
    voiceSocket: () => new Response("No sockets to Google in the tests.", { status: 501 }),
    edge: { cache: null, background: (work) => void work.catch(() => {}), siteRecheckMs: 0 },
    docs: {
      create: (doc, files, index, opts) => host(doc).create(doc.owner, doc.id, files, index, opts),
      keep: (doc) => host(doc).keep(),
      write: (doc, files, remove, by, writer, from) => host(doc).write(files, remove, by, writer, from),
      paths: (doc) => hold(doc, (d) => d.paths()),
      index: (doc) => host(doc).index(),
      snapshot: (doc) => hold(doc, (d) => d.snapshot()),
      versions: (doc, opts) => hold(doc, (d) => d.versionsState(opts)),
      restore: (doc, ref, by, path) => hold(doc, (d) => d.restore(ref, by, path)),
      tree: (doc) => hold(doc, (d) => d.call((c) => c.tree())),
      treeOp: async (doc, op, by) =>
        (await hold(doc, (d) => d.call((c) => c.treeOp(op, by)))) ?? { ok: false, status: 404, error: "There's no such document." },
      files: (doc) => hold(doc, (d) => d.call((c) => c.files())),
      rename: async (doc, person, patch) =>
        (await hold(doc, (d) => d.call((c) => c.rename(person, patch)))) ?? { ok: false, error: "There's no such document." },
      comments: async () => {
        throw new Error("no comments in the tests' server");
      },
      delete: (doc) => host(doc).delete(),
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
          ...(d.modified == null && d.expires != null ? { expires: d.expires } : {}),
        })),
      fetch: async (doc, request) => {
        const answer = await host(doc).handle(request);
        if (!answer.headers.has(BLOB_HEADER)) return answer;
        return (await Effect.runPromise(serveBlob(answer, request, blobs))) ?? answer;
      },
      view: (id, who, opts) => host({ id }).view(who, opts),
    },
  };
  useAssets(o.manifest ?? MANIFEST);
  // Every server here has the same origin, and the app remembers what it decided for an address by its origin
  // (server/documents/view.ts): a new server starts with none of the last one's answers.
  forgetDecisions();
  const route = app(() => Effect.succeed(null));
  /** The app's answer behind the gate: only the gate calls it, and the render of the server's own browser (worker/render.ts). */
  const erga = (request: Request) => respond(route, request, p);
  /** The server's answer to a request (the gate's, or the app's behind it), at a path of this server or a whole address (a document's pages origin). */
  const fetch = (at: string, init: RequestInit = {}) => gated(p, new Request(at.startsWith("/") ? ROOT + at : at, init), erga);
  return { root: ROOT, platform: p, dir, sql, hosts, host, blobs, log, fetch, erga, sites };
}
export type Server = ReturnType<typeof server>;

const cookieOf = (r: Response, name: RegExp) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => name.test(c));

let people = 0;
/** A login no test of this process used before. */
export const freshLogin = (prefix = "w") => `${prefix}${(++people).toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** A tool's answer over HTTP (POST /api/tools/<name>). */
export interface ToolAnswer<T = any> {
  status: number;
  ok: boolean;
  result?: T;
  error?: string;
}

/** A tool's result as text, as an agent reads it: a document tool's text items, one per line; any other result as JSON. */
export function textOf(result: unknown): string {
  if (Array.isArray(result) && result.every((c) => c && typeof c == "object" && "type" in c))
    return result
      .filter((c) => c.type == "text")
      .map((c) => c.text ?? "")
      .join("\n");
  return typeof result == "string" ? result : JSON.stringify(result, null, 2);
}

/** Runs the operation `name` on `s`, as `as.cookie`, `as.user` (?user=) or `as.token`; none: the dev login, from this site. */
export async function runTool<T = any>(
  s: Server,
  name: string,
  args: Record<string, unknown> = {},
  as: { cookie?: string; user?: string; token?: string } = {}
): Promise<ToolAnswer<T>> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (as.token) headers.Authorization = `Bearer ${as.token}`;
  else headers.Origin = ROOT;
  if (as.cookie) headers.Cookie = as.cookie;
  const r = await s.fetch(`/api/tools/${name}${as.user ? `?user=${encodeURIComponent(as.user)}` : ""}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
  });
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
  return { status: r.status, ok: r.ok && body.ok !== false, result: body.result, error: body.error };
}

/** A tool with an agent token, as an outside agent calls it: its status, its result as text (or the error), and that text as JSON if it is. */
export async function tool(s: Server, token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await runTool(s, name, args, { token });
  const text = r.ok ? textOf(r.result) : (r.error ?? "");
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: r.status, ok: r.ok, text, data, result: r.result };
}

/** Makes a token as the Settings dialog does (POST /tokens/new: the token is in the answer's header), as `cookie`'s person (none: the dev login): the token, or "" and the error. */
export async function mint(s: Server, cookie: string | null, fields: Record<string, string>) {
  const r = await s.fetch("/tokens/new", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ROOT, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(fields),
  });
  const text = await r.text();
  let body: { error?: string; info?: { id: string } } = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: text };
  }
  return { token: r.headers.get("x-erga-token") ?? "", error: body.error ?? "", status: r.status, id: body.info?.id ?? "" };
}

/** Signs in as `login` by local development's sign-in (none: the dev login, an admin): the gate's cookie that names them. */
export async function signIn(s: Server, login: string | null, next = "/documents") {
  const r = await s.fetch(`/auth/github?${login ? `as=${login}&` : ""}next=${encodeURIComponent(next)}`);
  const cookie = cookieOf(r, /^erga=/);
  if (!cookie) throw new Error(`signing in as ${login}: ${r.status}`);
  return { cookie, location: r.headers.get("location") };
}

/** The headers of a browser that signed out (local development: nobody, not the dev login). */
export const signedOut = () => ({ Cookie: "erga_signed_out=1" });

/** A fresh person on `s`, signed in by cookie, and what they do with their documents (the old tests' `person`). */
export async function person(s: Server, login = freshLogin()) {
  const { cookie } = await signIn(s, login);
  const get = (path: string, init: RequestInit = {}) =>
    s.fetch(path, { ...init, headers: { Cookie: cookie, ...(init.headers as Record<string, string>) } });
  const p = {
    login,
    cookie,
    origin: ROOT,
    get,
    /** Their list (/documents), without what is new at each answer (the script nonce, the live pages' time). */
    docs: async () => (await (await get("/documents")).text()).replace(/ nonce="[^"]*"/g, "").replace(/ data-live-at="\d+"/g, ""),
    /** Makes a document with /new: its id. */
    async make(query = ""): Promise<string> {
      const r = await get(`/new${query}`);
      const at = r.headers.get("location") ?? "";
      if (r.status != 302 || !at.startsWith(`/${login}/`)) throw new Error(`/new${query}: ${r.status} ${at}`);
      const name = ((await (await get(`${at.replace(/[?&]edit=?$/, "")}/api/doc`)).json()) as { docName: { id: string; address: string } })
        .docName;
      if (`${name.address}?edit` != at) throw new Error(`/new went to ${at}, and the document is at ${name.address}`);
      return name.id;
    },
    /** Shares a document (as its owner, or `as` someone) with someone; role "none" stops sharing it. */
    async share(id: string, who: string, role: "editor" | "commenter" | "viewer" | "none", as?: string) {
      const r = await runTool<{ permissions: { login: string; role: string }[] }>(
        s,
        "share_document",
        { document: id, login: who, role },
        as ? { user: as } : { cookie }
      );
      return { status: r.status, body: { permissions: r.result?.permissions, error: r.error } };
    },
    /** Runs an operation as this person, as their pages do; `as` someone else by ?user=. */
    tool: <T = any>(name: string, args: Record<string, unknown> = {}, as?: string) =>
      runTool<T>(s, name, args, as ? { user: as } : { cookie }),
    exists: async (id: string) => [200, 302].includes((await get(`/d/${id}`)).status),
    /** Where a path redirects to, or its status in brackets. */
    location: async (path: string) => {
      const r = await get(path);
      return r.status == 302 ? r.headers.get("location") : `(${r.status})`;
    },
    /** A document's row on the list (/documents), or "(not listed)". */
    row: (id: string, html: string) => html.split(/<li[ >]/).find((li) => li.includes(`value="${id}"`)) ?? "(not listed)",
    /** An agent token of theirs, made as Settings makes one. */
    async token(label = "Test token", scope = "documents") {
      const { token, error } = await mint(s, cookie, { label, scope });
      if (!token) throw new Error(`no token: ${error}`);
      return token;
    },
  };
  // Their first request with the cookie gives them a user's row, as opening their list does.
  if (!(await get("/documents")).ok) throw new Error(`${login} has no list`);
  return p;
}
export type Person = Awaited<ReturnType<typeof person>>;

/** An MCP request (POST /mcp) with a token, or none: its status, the 401's header, and the answer's body. */
export async function mcp(s: Server, token: string | null, body: unknown) {
  const r = await s.fetch("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, auth: r.headers.get("www-authenticate"), body: r.status == 200 ? ((await r.json()) as any) : null };
}
