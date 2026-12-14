// Local development's side of the dev server (vite.config.ts): what the
// Worker can't do from inside workerd because it needs this machine.
//
//   - Files on disk as documents. A file or folder (named to `bun start`,
//     or opened from /documents) is linked to a document of its own, at an
//     address that comes from its path, so it's the same every time. A
//     Mirror then serves the document its files over the document's
//     /api/mirror WebSocket: the room lists, reads and
//     writes them there, as it would a folder of its own, and hears about
//     every change made on disk, which it merges in as an edit. A single
//     file is linked on its own: only it is synced, and the document can't
//     make others. The links are kept in the state directory,
//    so they come back after a restart.
//   - The editor's own files: page.js and frame.js are built by bun
//     and served from .build/, so a change to client/,
//     client/editor.html, client/style.css, client/fonts/ or client/styles/
//     runs client/build.ts again.
//
// Its routes, before the Worker's:
//
//   POST /__erga/open    path=<file or folder>: links it for whoever's signed in and goes to it
//   POST /__erga/flush   ?link=<secret>: every linked document writes what it holds to disk now (dev/start.ts, before stopping)
//   /__github/...        a stand-in for GitHub's sign-in and API (github-mock.ts)
//   /__sso/...           a stand-in for an organization's sign-in, for a server with SSO (sso-mock.ts)
//   /__providers/<name>  a stand-in for each model provider's answer to an API key's check
//   /__deployer          a stand-in for the server's deployer (worker/platform.ts, deployerOf), for a server whose
//                        deploy facts (ERGA_DEPLOY) name an account and a Worker: it holds no token until one is
//                        pasted; it takes any token but one with "refused" in it; DELETE takes its token away; PUT
//                        sets what it says of its own code ({version, renewed}: shared/deployer.ts, Code)

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import type { Plugin, PreviewServer, ViteDevServer } from "vite";
import { ALPHABET } from "../server/directory/model.ts";
import { ignored } from "../document/model/pages.ts";
import { mockGithub } from "../tests/mocks/github-mock.ts";
import { mockSso } from "../tests/mocks/sso-mock.ts";
import type { FromDisk, ToDisk } from "../document/store/disk.ts";
import { liveReload, type LiveReload } from "./reload.ts";
import { delayRooms, latencyOf } from "./latency.ts";
import { writeAtomic } from "./write-atomic.ts";
import { sleep } from "../shared/time.ts";
import { ROOT } from "../deploy/root.ts";

/** The largest file a document on disk takes: the room reads each whole when it opens, over a WebSocket. */
const MAX_FILE = 10_000_000;
/** Fallback poll interval & watch debounce for linked disk mirrors (shorter in tests via env). */
const MIRROR_POLL_MS = Math.max(20, Number(process.env.ERGA_MIRROR_POLL_MS) || 1000);
const MIRROR_DEBOUNCE_MS = Math.max(5, Number(process.env.ERGA_MIRROR_DEBOUNCE_MS) || 60);

/** What each model provider answers to a key it doesn't know (error.message, read on 2026-11-19). */
const REFUSALS: Record<string, string> = {
  anthropic: "invalid x-api-key",
  openai: "Incorrect API key provided: refused-********0000. You can find your API key at https://platform.openai.com/account/api-keys.",
  google: "API key not valid. Please pass a valid API key.",
  openrouter: "User not found.",
};

/** A file or folder on disk, linked to one of `owner`'s documents (at /<owner>/<slug>). */
interface Link {
  owner: string;
  id: string;
  slug: string;
  folder: string;
  index: string;
  only: boolean;
}

export interface DevOptions {
  /** The Worker's local state (Durable Objects' storage), where the links are kept too. */
  stateDir: string;
  /** What the Worker knows the dev server by (ERGA_LINK_SECRET). */
  secret: string;
  /** A file or folder to open on start (dev/start.ts passes what `bun start` was given). */
  open?: string;
  /** Open it in the browser too. */
  browser?: boolean;
  /** Where relative paths start from: where `bun start` was run. */
  cwd: string;
  /** Reload open tabs when the editor is rebuilt, the Worker's code changes or the server restarts (`bun start --reload`: dev/reload.ts). */
  reload?: boolean;
}

export function ergaDev(opts: DevOptions): Plugin {
  let live: LiveReload | undefined;
  return {
    name: "erga:dev",
    apply: "serve",
    // The Worker's code changed (any environment but the browser's): Vite reloads it, then the tabs reload.
    hotUpdate({ file }) {
      // The editor's own sources reload the tabs once client/build.ts has rebuilt them (watchEditor), not before.
      const editor = ["client/", "page-runtime/", "templates/shared/", "shared/", "contracts/", "document/"].some((p) =>
        file.startsWith(join(ROOT, p))
      );
      if (live && !editor && this.environment.name != "client")
        live.reload(`${file.startsWith(ROOT + sep) ? file.slice(ROOT.length + 1) : file} changed`);
    },
    configureServer(server) {
      serve(server, server);
    },
    // The tests' servers: the built Worker under `vite preview` (ERGA_PREVIEW_ROOT), with the same links, mirrors and pretend GitHub.
    configurePreviewServer(server) {
      serve(server, null);
    },
  };

  /** Sets the server up. `dev`: the dev server, with its watcher and reloads; null under `vite preview`. */
  function serve(server: ViteDevServer | PreviewServer, dev: ViteDevServer | null) {
    const log = (line: string) => server.config.logger.info(line, { timestamp: true });
    // First, so it sees every page the Worker sends.
    live = opts.reload && dev ? liveReload(dev, log) : undefined;
    // A network's delay on the rooms' sockets (latency.ts), when asked for.
    const latency = latencyOf(process.env.ERGA_DEV_LATENCY_MS);
    if (latency && server.httpServer) {
      delayRooms(server.httpServer as import("node:http").Server, latency);
      log(`rooms' sockets delayed ${latency.join("-")} ms each way (ERGA_DEV_LATENCY_MS)`);
    }
    // A change Vite restarts the server for (its config, or a file the config imports): the restarted server reloads the tabs.
    if (live && dev)
      dev.watcher.on("change", (file) => {
        if (dev.config.configFileDependencies.includes(file)) live?.restarting();
      });
    const linksFile = join(opts.stateDir, "erga-links.json");
    const mirrors = new Map<string, Mirror>();
    // Where the Worker answers (for us), and the address people use.
    let base = "",
      shown = "";

    const saveLinks = async () => {
      await mkdir(opts.stateDir, { recursive: true });
      await writeAtomic(
        linksFile,
        JSON.stringify(
          [...mirrors.values()].map((m) => m.link),
          null,
          2
        ) + "\n"
      );
    };

    /** Links a file or folder (made into a document if need be) and keeps it in sync; resolves once the document has its files. */
    const link = async (
      target: Resolved,
      as: { owner?: string; headers?: Record<string, string>; user?: string | null }
    ): Promise<Link> => {
      const query = new URLSearchParams({ link: opts.secret, ...(as.user ? { user: as.user } : {}) });
      const r = await fetch(`${base}/__erga/link?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...as.headers },
        body: JSON.stringify({
          id: target.id,
          index: target.index,
          path: target.shown,
          slug: target.slug,
          only: target.only,
          owner: as.owner,
        }),
      });
      if (!r.ok) throw new Error(`linking ${target.shown}: ${r.status} ${await r.text()}`);
      const { owner, id, slug } = (await r.json()) as { owner: string; id: string; slug: string };
      const l: Link = { owner, id, slug, folder: target.folder, index: target.index, only: target.only };
      const key = id;
      if (!mirrors.has(key)) {
        const m = new Mirror(l, base, opts.secret, log, () => {
          mirrors.delete(key);
          saveLinks().catch(() => {});
        });
        mirrors.set(key, m);
        await Promise.race([
          m.start(),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`${target.shown}: the document didn't answer`)), 20_000)),
        ]);
        await saveLinks();
      }
      return l;
    };

    // The pretend GitHub (github-mock.ts): a sign-in app the tests paste on /admin/auth, its callback on this server. The
    // person at the browser is ERGA_GITHUB_USER, or ada.
    const devOrigin = process.env.ERGA_DEV_ORIGIN || "http://127.0.0.1";
    const github = mockGithub({
      app: { slug: "erga-editor", clientId: "Iv1.mockgithubapp0", clientSecret: "mock-github-client-secret" },
      otherSecret: "mock-rotated-github-secret-1234",
      origin: devOrigin,
      callback: `${devOrigin}/_edge/callback`,
      user: process.env.ERGA_GITHUB_USER || "ada",
    });
    /** Whether the pretend deployer holds a token, and what it says of its own code: an older release's, as setup gave it. */
    let deployerHolds = false;
    let deployerCode: object = { version: "1".repeat(12), renewed: null };
    let browserMod: Promise<typeof import("./browser.ts")> | null = null;
    server.httpServer?.on("close", () => void browserMod?.then((m) => m.stopLocalBrowser()));
    server.middlewares.use((req, res, next) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method == "POST" && url.pathname == "/__erga/open") return void open(req, res, url).catch(next);
      if (url.pathname.startsWith("/__github/")) return void pretend(github.fetch, req, res, url).catch(next);
      if (url.pathname.startsWith("/__sso/")) return void pretend(mockSso, req, res, url).catch(next);
      // The pretend model providers, for an API key's check (server/directory/api-keys.ts, keyCheck). Each takes any
      // key but one with "refused" in it, which it refuses in the provider's own words (read on 2026-11-19).
      const refusal = REFUSALS[url.pathname.replace("/__providers/", "")];
      if (refusal) {
        const key = ["x-api-key", "x-goog-api-key", "authorization"].map((h) => String(req.headers[h] ?? "")).join("");
        const refused = key.includes("refused");
        return void res
          .writeHead(refused ? 401 : 200, { "Content-Type": "application/json" })
          .end(JSON.stringify(refused ? { error: { message: refusal } } : { data: [] }));
      }
      // The pretend deployer: what a deployer answers its instance (deploy/hosts/cloudflare/deployer/token.ts, DeployerAnswer).
      if (url.pathname == "/__deployer") {
        return void readBody(req).then((token) => {
          const refused = token.includes("refused");
          if (req.method == "DELETE") deployerHolds = false;
          else if (req.method == "PUT") deployerCode = JSON.parse(token);
          else if (req.method == "POST" && !refused) deployerHolds = true;
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(
              JSON.stringify(
                refused
                  ? { ok: false, why: "This token can access another Worker (other). Restrict it to erga and erga-deployer only." }
                  : { ok: true, ready: deployerHolds, head: null, ...deployerCode }
              )
            );
        }, next);
      }
      // The server's browser, for view_page (dev/browser.ts): the Worker asks for it with the link secret.
      if (req.method == "POST" && url.pathname == "/__erga/browser" && url.searchParams.get("link") == opts.secret) {
        return void (browserMod ??= import("./browser.ts"))
          .then((m) => m.localBrowser())
          .then(
            (ws) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ws })),
            (e: Error) => res.writeHead(500, { "Content-Type": "text/plain" }).end(e.message)
          );
      }
      if (req.method == "POST" && url.pathname == "/__erga/flush" && url.searchParams.get("link") == opts.secret) {
        return void Promise.all([...mirrors.values()].map((m) => m.flush())).then(() => res.end("ok"), next);
      }
      next();
    });

    /** A pretend service's pages and API, on this server: GitHub's (github-mock.ts), an organization's sign-in (sso-mock.ts). */
    async function pretend(answer: (request: Request) => Promise<Response | null>, req: IncomingMessage, res: ServerResponse, url: URL) {
      const body = req.method == "GET" || req.method == "HEAD" ? undefined : new Uint8Array(Buffer.from(await readBytes(req)));
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      // The request's own origin (localhost or 127.0.0.1, as the browser has it): the App's callback is put there.
      const r = await answer(
        new Request(`http://${req.headers.host || new URL(devOrigin).host}${url.pathname}${url.search}`, {
          method: req.method ?? "GET",
          headers,
          ...(body ? { body: body as BodyInit } : {}),
        })
      );
      if (!r) return void res.writeHead(404).end("Not found");
      res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
    }

    /** The local database brought up to date, which linking needs: set once the server's listening. */
    let migrated: Promise<void> | null = null;

    /** /__erga/open: the form on /documents (or a test) links a path for the person asking, then goes there. */
    async function open(req: IncomingMessage, res: ServerResponse, url: URL) {
      // Only this site's own pages (and clients that aren't browsers, which send no Origin).
      const origin = req.headers.origin;
      if (origin && origin != `http://${req.headers.host}`) return reply(res, 403, "Forbidden");
      const body = await readBody(req);
      const asked = (
        req.headers["content-type"]?.includes("json") ? (JSON.parse(body) as { path?: string }).path : new URLSearchParams(body).get("path")
      )?.trim();
      const user = url.searchParams.get("user");
      let target: Resolved;
      try {
        target = await resolveTarget(asked ?? "", opts.cwd);
      } catch (e) {
        return reply(res, 400, (e as Error).message, user);
      }
      const headers: Record<string, string> = req.headers.cookie ? { Cookie: req.headers.cookie } : {};
      // Asked for as soon as the server answers (a test): not before the database has its tables.
      while (!migrated) await sleep(20);
      await migrated;
      const l = await link(target, { headers, user });
      log(`opened ${target.shown}: ${shown}/${l.owner}/${l.slug}`);
      res.writeHead(303, { Location: `/${l.owner}/${l.slug}${user ? `?user=${encodeURIComponent(user)}&edit` : "?edit"}` }).end();
    }

    server.httpServer?.once("listening", () => {
      const port = (server.httpServer!.address() as AddressInfo).port;
      alsoOnV6(server.httpServer as import("node:http").Server, port);
      base = `http://127.0.0.1:${port}`;
      shown = `http://localhost:${port}`;
      migrated = (async () => {
        await workerReady(base);
        // The directory's tables, in the local D1, before anything is linked into it.
        const r = await fetch(`${base}/__erga/migrate?link=${opts.secret}`, { method: "POST" });
        if (!r.ok) throw new Error(`migrating the local database: ${r.status} ${await r.text()}`);
      })();
      (async () => {
        await migrated;
        // Last run's links first, then whatever `bun start` was given.
        const kept = await readFile(linksFile, "utf8").then(
          (t) => JSON.parse(t) as Link[],
          () => []
        );
        for (const l of kept) {
          const target = await resolveTarget(l.only ? join(l.folder, l.index) : l.folder, opts.cwd).catch(() => null);
          if (!target) {
            log(`not linking ${l.folder}: it's gone`);
            continue;
          }
          await link(target, { owner: l.owner }).catch((e) => log((e as Error).message));
        }
        if (opts.open) {
          const target = await resolveTarget(opts.open, opts.cwd);
          const l = await link(target, {});
          const at = `${shown}/${l.owner}/${l.slug}?edit`;
          log(`editing ${target.shown}${target.only ? "" : ` (${target.index})`}: ${at}`);
          if (opts.browser) openBrowser(at);
        } else if (opts.browser) openBrowser(`${shown}/documents`);
      })().catch((e) => log(`couldn't link: ${(e as Error).message}`));
    });

    const unwatch = process.env.ERGA_BUILT || !dev ? () => {} : watchEditor(log, () => live?.reload("rebuilt the editor"));
    // Started by dev/start.ts in a process group of its own: if dev/start.ts is gone (killed outright), so is this.
    const parent = Number(process.env.ERGA_PARENT);
    if (parent)
      setInterval(() => {
        try {
          process.kill(parent, 0);
        } catch {
          process.exit(1);
        }
      }, 1000).unref();
    // Closed (stopping, or Vite restarting it when its config changes): nothing of this one stays behind.
    server.httpServer?.once("close", () => {
      unwatch();
      live?.stop();
      for (const m of mirrors.values()) m.stop();
    });
  }
}

// ------------------------------------------------------------ the target

/** A file or folder to link, resolved. */
interface Resolved {
  /** The folder the document's files are in. */
  folder: string;
  /** The page, inside it. */
  index: string;
  /** Just that one file, not the folder. */
  only: boolean;
  /** The document's id: from its real path, so it's the same however it's named. */
  id: string;
  /** Its address: the folder's name, or the file's without its extension. */
  slug: string;
  /** Its path as /documents shows it (~ for your home). */
  shown: string;
}

/** A file (an .html page, on its own) or a folder with an index.html. */
export async function resolveTarget(asked: string, cwd: string): Promise<Resolved> {
  if (!asked) throw new Error("Name a file or folder.");
  const expanded = asked == "~" || asked.startsWith("~/") ? join(homedir(), asked.slice(1)) : asked;
  const abs = await realpath(resolve(cwd, expanded)).catch(() => {
    throw new Error(`${asked}: not found`);
  });
  const info = await stat(abs);
  let folder = abs,
    index: string | undefined,
    only = false;
  if (info.isDirectory()) {
    for (const name of ["index.html", "index.htm"]) {
      if (
        await stat(join(abs, name)).then(
          (s) => s.isFile(),
          () => false
        )
      ) {
        index = name;
        break;
      }
    }
    if (!index) throw new Error(`${asked}: no index.html here`);
  } else {
    if (![".html", ".htm"].includes(extname(abs).toLowerCase()))
      throw new Error(`${asked}: open an .html file, or a folder with an index.html`);
    folder = dirname(abs);
    index = basename(abs);
    only = true;
  }
  const hash = createHash("sha1")
    .update(only ? abs : abs + sep)
    .digest();
  const id = Array.from(hash.subarray(0, 8), (b) => ALPHABET[b % ALPHABET.length]).join("");
  const home = homedir();
  const shown = abs == home || abs.startsWith(home + sep) ? "~" + abs.slice(home.length) : abs;
  const slug = only ? basename(abs).replace(/\.[^.]+$/, "") : basename(abs);
  return { folder, index, only, id, slug, shown };
}

// ------------------------------------------------------------ the mirror

/**
 * One linked document's files on disk: the document's room asks for them
 * (list, read, write) and is told when one changes. Reconnects if the
 * socket drops, until the link goes (the document deleted, or the server stopping).
 */
class Mirror {
  private ws: WebSocket | null = null;
  private watcher: FSWatcher | null = null;
  /** What disk holds of each file, as this last read or wrote it: a change the watcher reports that matches is our own write. */
  private disk = new Map<string, string>();
  private changed = new Set<string>();
  /** Every file to be looked at, not just those named. */
  private rescan = false;
  /** Each file's modification time and size when last polled. */
  private stamps = new Map<string, string>();
  private poller: ReturnType<typeof setInterval> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushed: (() => void) | null = null;
  private stopped = false;

  constructor(
    readonly link: Link,
    private base: string,
    private secret: string,
    private log: (line: string) => void,
    private gone: () => void
  ) {}

  /** Watches the files and connects; resolves once the document has the connection. */
  async start(): Promise<void> {
    this.watch();
    await this.poll(true);
    // The watcher can miss a change (one made just as it starts, or on a busy machine): a look every second catches those.
    this.poller = setInterval(() => {
      this.poll(false).catch(() => {});
    }, MIRROR_POLL_MS);
    return this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.poller);
    clearTimeout(this.timer);
    this.watcher?.close();
    this.ws?.close();
  }

  /** Asks the document to write what it holds now, and waits until it has (or a few seconds). */
  flush(): Promise<void> {
    if (this.ws?.readyState != WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      this.flushed = () => {
        clearTimeout(timer);
        resolve();
      };
      this.send({ t: "flush" });
    });
  }

  private connect(): Promise<void> {
    const ws = (this.ws = new WebSocket(`${this.base.replace(/^http/, "ws")}/__erga/mirror/${this.link.id}?link=${this.secret}`));
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as ToDisk;
      if (m.t == "flushed") {
        this.flushed?.();
        this.flushed = null;
        return;
      }
      this.answer(m).then(
        (reply) => this.send({ t: "reply", id: m.id, ...reply }),
        (err: Error) => this.send({ t: "reply", id: m.id, error: err.message })
      );
    };
    ws.onclose = (e) => {
      if (this.ws !== ws || this.stopped) return;
      // Deleted (from /documents): the files stay as they are, and the link goes.
      if (e.code == 4404) {
        this.log(`unlinked ${this.link.folder}: the document was deleted`);
        this.stop();
        return this.gone();
      }
      setTimeout(() => {
        if (!this.stopped) this.connect().catch(() => {});
      }, 500);
    };
    return new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("close", () => reject(new Error(`${this.link.folder}: couldn't connect to its document`)), { once: true });
    });
  }

  private send(m: FromDisk): void {
    if (this.ws?.readyState == WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** The room asks for its files: what's there, what one holds, or to write one. */
  private async answer(m: Exclude<ToDisk, { t: "flushed" }>): Promise<Partial<Extract<FromDisk, { t: "reply" }>>> {
    const { folder, only, index } = this.link;
    if (m.t == "list") {
      const paths = only
        ? (await stat(join(folder, index)).then(
            (s) => s.isFile(),
            () => false
          ))
          ? [index]
          : []
        : await listFiles(folder);
      return { paths };
    }
    if (m.t == "folders") return { dirs: only ? [] : await listDirs(folder) };
    const rel = this.allowed(m.path);
    if (!rel) return m.t == "read" ? { b64: null } : { error: `${m.path} isn't one of this document's files` };
    const full = join(folder, rel);
    if (m.t == "remove") {
      this.disk.delete(rel);
      await rm(full, { force: true });
      return {};
    }
    if (m.t == "mkdir") {
      await mkdir(full, { recursive: true });
      return {};
    }
    if (m.t == "rmdir") {
      for (const k of [...this.disk.keys()]) if (k.startsWith(`${rel}/`)) this.disk.delete(k);
      await rm(full, { recursive: true, force: true });
      return {};
    }
    if (m.t == "read") {
      const bytes = await readFile(full).catch(() => null);
      if (bytes && bytes.length > MAX_FILE) {
        this.log(`${full}: too big to edit (over 10MB), left out`);
        return { b64: null };
      }
      if (bytes) this.disk.set(rel, digest(bytes));
      else this.disk.delete(rel);
      return { b64: bytes ? bytes.toString("base64") : null };
    }
    // A change on disk that the document hasn't heard of yet (the watcher's moment, longer on a busy machine) is never
    // written over: the document hears of it first, merges it in, and writes again. (The look is writeAtomic's last
    // step before the file is in place: nothing comes between the two.)
    const known = this.disk.get(rel);
    const bytes = m.b64 != null ? Buffer.from(m.b64, "base64") : new TextEncoder().encode(m.text ?? "");
    const asKnown = () => {
      let there: Buffer | null = null;
      try {
        if (known != null) there = readFileSync(full);
      } catch {
        // Gone: nothing to write over.
      }
      if (there && digest(there) != known) return false;
      this.disk.set(rel, digest(bytes));
      return true;
    };
    if (await writeAtomic(full, bytes, asKnown)) return {};
    this.changed.add(rel);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.take().catch(() => {});
    }, 0);
    return { error: `${rel} changed on disk: the document reads it first` };
  }

  /** Changes on disk, from anything (an editor, git): the document hears of each once it's settled for a moment. */
  private watch(): void {
    const { folder, only, index } = this.link;
    // A single file is watched through its folder: editors often save by replacing the file.
    this.watcher = watch(folder, { recursive: !only }, (_, name) => {
      const rel = name?.toString().split(sep).join("/");
      // A busy machine's watcher may name only a folder, or nothing: then every file is looked at.
      if (!rel) this.rescan = true;
      else if (!this.allowed(rel) || (only && rel != index)) return;
      else this.changed.add(rel);
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.take().catch(() => {});
      }, MIRROR_DEBOUNCE_MS);
    });
    this.watcher.on("error", (e) => this.log(`stopped watching ${folder}: ${e.message}`));
  }

  /** Files whose time or size moved since the last look go to `take` (the first look only notes them). */
  private async poll(first: boolean): Promise<void> {
    const { folder, only, index } = this.link;
    const now = new Map<string, string>();
    for (const rel of only ? [index] : await listFiles(folder).catch(() => [])) {
      const s = await stat(join(folder, rel)).catch(() => null);
      if (s?.isFile()) now.set(rel, `${s.mtimeMs}:${s.size}`);
    }
    if (!first) {
      for (const [rel, stamp] of now) if (this.stamps.get(rel) != stamp) this.changed.add(rel);
      for (const rel of this.stamps.keys()) if (!now.has(rel)) this.changed.add(rel);
    }
    this.stamps = now;
    if (this.changed.size)
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.take().catch(() => {});
      }, 0);
  }

  private async take(): Promise<void> {
    const { folder, only, index } = this.link;
    const paths = new Set(this.changed);
    this.changed.clear();
    for (const rel of [...paths]) {
      // A folder: what's in it (a folder moved in, or one the watcher named for its files).
      if ((await stat(join(folder, rel)).catch(() => null))?.isDirectory()) {
        paths.delete(rel);
        this.rescan = true;
      }
    }
    if (this.rescan) {
      this.rescan = false;
      for (const rel of only ? [index] : await listFiles(folder).catch(() => [])) paths.add(rel);
      for (const rel of this.disk.keys()) paths.add(rel);
    }
    for (const rel of paths) {
      const full = join(folder, rel);
      const bytes = await readFile(full).catch(() => null);
      const d = bytes ? digest(bytes) : null;
      // Our own write, or nothing new.
      if ((this.disk.get(rel) ?? null) == d) continue;
      this.send({ t: "changed", path: rel });
    }
  }

  /** A path inside the linked files (the one file, for a single file), or null. */
  private allowed(path: string): string | null {
    const parts = path.split(/[\\/]/).filter((s) => s && s != ".");
    if (!parts.length || parts.includes("..")) return null;
    const rel = parts.join("/");
    if (ignored(rel) || (this.link.only && rel != this.link.index)) return null;
    return rel;
  }
}

// ------------------------------------------------------------ the editor's own files

/**
 * Rebuilds the client when their sources change: reload
 * the page to see it. Only a real change counts (a file's time moved on):
 * watchers also report files merely touched. Returns the way to stop.
 */
function watchEditor(log: (line: string) => void, built: () => void): () => void {
  const SOURCES = [
    ["client", true],
    ["page-runtime", true],
    ["shared", true],
    ["contracts", true],
    ["document", true],
    // (The shared parts, templates/shared/, are in the build as written; the list of templates too.)
    ["templates", true],
  ] as const;
  /** The newest modification among the sources. */
  const newest = async () => {
    let t = 0;
    for (const [path, dir] of SOURCES) {
      const full = join(ROOT, path);
      for (const f of dir ? (await readdir(full, { recursive: true })).map((n) => join(full, n)) : [full])
        t = Math.max(t, (await stat(f).catch(() => null))?.mtimeMs ?? 0);
    }
    return t;
  };
  let seen = 0;
  newest().then((t) => {
    seen = t;
  });
  let timer: ReturnType<typeof setTimeout> | undefined,
    running = false,
    again = false;
  const build = () => {
    timer = undefined;
    if (running) {
      again = true;
      return;
    }
    running = true;
    const p = spawn("bun", [join(ROOT, "client/build.ts")], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => {
      err += c;
    });
    p.on("close", (code) => {
      running = false;
      log(code == 0 ? "rebuilt the editor: reload to see it" : `the editor didn't build:\n${err}`);
      if (code == 0 && !again) built();
      if (again) {
        again = false;
        build();
      }
    });
  };
  const changed = () => {
    timer ??= setTimeout(
      () =>
        newest().then((t) => {
          if (t > seen) {
            seen = t;
            build();
          } else timer = undefined;
        }),
      100
    );
  };
  const watchers = SOURCES.map(([path, recursive]) => watch(join(ROOT, path), { recursive }, changed).on("error", () => {}));
  return () => {
    clearTimeout(timer);
    for (const w of watchers) w.close();
  };
}

// ------------------------------------------------------------ helpers

/**
 * The server on ::1 too, beside 127.0.0.1 (vite.config.ts). `localhost`, and each document's <id>-<owner>.localhost,
 * is both addresses, and a browser tries ::1 first. Was a bug, with nothing there: on a port in the range that the
 * system gives to outgoing connections (a test's server has one), that try got the server's own port number as its
 * own now and then, and so connected to itself. The browser read its own request as the answer
 * (net::ERR_INVALID_HTTP_RESPONSE, for a file or a socket's handshake).
 */
function alsoOnV6(http: import("node:http").Server, port: number) {
  // (Its sockets as the server's own: http.Server sets both.)
  const six = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => http.emit("connection", socket));
  six.on("error", (e: NodeJS.ErrnoException) => {
    // A machine with no ::1: its browsers don't try it. Taken: a browser would ask the other program.
    if (e.code != "EADDRINUSE") return;
    console.error(`port ${port} is taken on ::1: is another server running? Pick another with --port`);
    process.exit(2);
  });
  six.listen(port, "::1");
  http.once("close", () => six.close());
}

/** Waits for the Worker to answer (it starts a moment after the server listens). */
async function workerReady(base: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      // (A members-only server's gate refuses a request with no sign-in: the Worker answered.)
      const r = await fetch(`${base}/logo.png`);
      if (r.ok || r.status == 401) return;
    } catch {
      /* not yet */
    }
    await sleep(50);
  }
}

function openBrowser(url: string): void {
  const cmd = process.platform == "darwin" ? "open" : process.platform == "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

function reply(res: ServerResponse, status: number, message: string, user?: string | null): void {
  const back = `/documents${user ? `?user=${encodeURIComponent(user)}` : ""}`;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8"><title>Erga</title>
<p style="font:17px/1.6 system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 16px">${message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)} <a href="${back}">Back to your documents</a>.</p>`);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 10_000) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function readBytes(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** A short content hash, to tell our own writes from changes made by anything else. */
const digest = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex").slice(0, 16);

/** Every file in a folder, relative and "/"-separated, skipping what a document never holds (dotfiles, node_modules). */
async function listFiles(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (ignored(path)) continue;
    if (e.isDirectory()) out.push(...(await listFiles(root, path)));
    else if (
      e.isFile() ||
      (e.isSymbolicLink() &&
        (await stat(join(root, path)).then(
          (s) => s.isFile(),
          () => false
        )))
    )
      out.push(path);
  }
  return out;
}

/** Every folder under a root (relative paths), empty ones included. */
async function listDirs(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (ignored(path) || !e.isDirectory()) continue;
    out.push(path, ...(await listDirs(root, path)));
  }
  return out;
}
