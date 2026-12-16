// What a document's viewers see: its files as they are now, under a version
// that's a digest of them (so the same files are always the same version),
// and which file a page's address is. The app's viewer
// (server/documents/view.ts) asks for it in one call (Document.view); the
// answer is kept in the document's storage while no file changes, so a
// viewer's request needn't open the room. It holds no file for editors only (document/model/editors-only.ts): a reader
// finds no such page, and its version doesn't change with them.

import * as Effect from "effect/Effect";
import type { DocName } from "../../contracts/http/document.ts";
import { assets, filePaths, isTextFile, isTextPath, type DocSet } from "../model/content.ts";
import { cleanRel, resolvePage } from "../model/pages.ts";
import { editorsOnly, forReaders } from "../model/editors-only.ts";
import { headOf, type PageHead } from "../../shared/page-head.ts";
import { digest, hashText } from "../room/room.ts";
import { io, NoSuchDocument, type StoreError } from "../store/storage.ts";
import { throttle } from "../../shared/time.ts";
import type { Storage } from "../store/storage.ts";
import { byteRange } from "../store/blobs.ts";
import type { Role } from "../model/access.ts";

/** What viewers see: its version (a digest), its page, its files' paths, and each file's digest. */
export interface ViewState {
  ver: string;
  index: string;
  paths: string[];
  /** Each page's head's details (shared/page-head.ts), for the pages that have any. */
  heads: Record<string, PageHead>;
  /** Content digest of each file in the document (for per-page reconnect checks). */
  digests: Record<string, string>;
}

/** What a viewer watcher hears as it connects: the document's version and (when small enough) each file's digest. */
export interface ViewGreet {
  /** A rename can leave every file unchanged while the reader was disconnected. */
  name?: DocName;
  ver: string;
  digests?: Record<string, string>;
}

/** Max files included in a greet's digest map; larger documents fall back to conservative reloads on reconnect. */
const DIGESTS_MAX = 200;

/** Document.view's answer: what the person may do, the document's name as last told, and (if they may view) the version and file, with its text. */
export interface ViewAnswer {
  role: Role | null;
  name: DocName | null;
  ver?: string;
  /** The page's file, or null: no such page. */
  file?: string | null;
  /** The page's own address under the document's (resolvePage's canonical). */
  canonical?: string | null;
  /** The page's head's details: its title, description, icon and link picture, as its <head> says. */
  head?: PageHead;
  /** No file changed in QUIET_MS: the answer may be kept a moment (server/documents/view.ts). */
  quiet?: boolean;
}

/** How long with no file changed before a viewer's answer may be kept (ViewAnswer.quiet). */
const QUIET_MS = 60_000;

/** How often, at most, the open viewers' pages hear that what they show changed (each then shows the change: client/viewer/live.ts). */
const TELL_EVERY_MS = 2000;

/** Where what viewers see is kept in the document's storage, while no file changes. */
const VIEW = "view-readers";

/** What the view keeps of a text: its digest, and a page's head. */
export interface ViewPage {
  digest: string;
  head?: PageHead;
}

/** A text's ViewPage. */
export function viewPage(path: string, text: string): ViewPage {
  const head = /\.html?$/i.test(path) ? headOf(text) : {};
  return { digest: digest(new TextEncoder().encode(text)), ...(Object.keys(head).length ? { head } : {}) };
}

/** What the document's view needs: its storage, and its room's shared doc (opened if it isn't; null: no document). */
export interface ViewOptions {
  storage: Storage;
  /** Whether the room is open now (else a kept view saves opening it). */
  isOpen: () => boolean;
  /** The room closing: its last writes land first. */
  closing: () => Promise<void>;
  /** The room's shared doc, opened if it isn't (null: there's no such document). */
  doc: () => Effect.Effect<{ doc: DocSet; page: (path: string) => Effect.Effect<ViewPage | null, StoreError> } | null, StoreError>;
  /** The first change after a quiet while: a viewer's answer kept meanwhile is out of date. */
  changedAfterQuiet?: () => void;
  /** The document's page and where it is, now (null: no document): the version viewers see is worked out from it. */
  info: () => Promise<{ index: string; disk?: unknown; name?: DocName } | null>;
  /** Tells the open viewers' pages the version they should show, the files that changed since the last time, and their new digests (null when deleted). */
  tell: (ver: string, paths?: string[], digests?: Record<string, string | null>) => void;
  /** Min interval between viewer broadcasts (defaults to TELL_EVERY_MS = 2000; tests may shorten). */
  tellEveryMs?: number;
  log: (line: string) => void;
}

/** A document's view: what viewers see, worked out once for each change. */
export class DocumentView {
  /** What viewers see, while no file changes (null: work it out again). */
  private latest: ViewState | null = null;
  /** Whether storage may hold VIEW (so a change deletes it, once). */
  private kept = true;
  /** When a file last changed while this object ran (0: not since it started). */
  private lastChange = 0;
  /** The files that changed since the viewers' pages were last told; null: too many (>100), so each page reloads. */
  private touched: Set<string> | null = new Set();
  /** Incremented on every `changed()` call so `news()` never clears paths that arrived during `await this.current()`. */
  private changeSeq = 0;
  /** The last version broadcast to open viewers. */
  private lastToldVer: string | null = null;

  /** The open viewers' pages hear the version now, at most every tellEveryMs however fast the files change; the last always lands. */
  private news: () => void;

  constructor(private o: ViewOptions) {
    this.news = throttle(async () => {
      const before = this.changeSeq;
      const state = await this.currentState();
      if (!state) return;
      const ver = state.ver;
      // (A change to very many files, a folder uploaded again, say: no list, and each page loads again.)
      // Only clear `touched` when no new edit landed during `await this.currentState()`; otherwise keep it for the trailing tick.
      const paths = this.touched ? [...this.touched] : undefined;
      if (this.changeSeq == before) this.touched = new Set();
      if (ver == this.lastToldVer && paths && paths.length == 0) return;
      this.lastToldVer = ver;
      const digests = paths
        ? Object.fromEntries(paths.map((p) => [p, Object.hasOwn(state.digests, p) ? state.digests[p] : null]))
        : state.paths.length <= DIGESTS_MAX
          ? state.digests
          : undefined;
      this.o.tell(ver, paths, digests);
    }, o.tellEveryMs ?? TELL_EVERY_MS);
  }

  /** Storage was emptied or replaced: what was read of it is forgotten. */
  forget(): void {
    this.latest = null;
    this.kept = true;
  }

  /** Files changed (`paths`): what viewers see is worked out again. */
  changed(paths: string[]): void {
    // (What viewers see has no file for editors only: a change there is none here. document/model/editors-only.ts)
    const shown = forReaders(paths);
    if (paths.length && !shown.length) return;
    paths = shown;
    this.changeSeq++;
    if (this.touched) {
      for (const p of paths) this.touched.add(p);
      if (this.touched.size > 100) this.touched = null;
    }
    // The first change after a quiet while: a viewer's answer kept meanwhile (view's `quiet`) is out of date.
    if (Date.now() - this.lastChange > QUIET_MS) this.o.changedAfterQuiet?.();
    this.lastChange = Date.now();
    this.latest = null;
    this.news();
    if (!this.kept) return;
    this.kept = false;
    // Not forgotten: the next change tries again.
    void this.o.storage.delete(VIEW).catch((e) => {
      this.kept = true;
      this.o.log(`couldn't forget the view: ${e}`);
    });
  }

  /**
   * What viewers see now, and its version: a digest of the files (their paths
   * and digests) and the page, so the same files are always the same version,
   * whatever happened between: the files as they are now (from the room, or
   * kept in storage while no file has changed: a request needn't open the room).
   */
  private now(info: { index: string; disk?: unknown }): Effect.Effect<ViewState, StoreError | NoSuchDocument> {
    const self = this;
    return Effect.gen(function* () {
      if (self.latest && self.latest.index == info.index) return self.latest;
      if (!self.o.isOpen() && !info.disk) {
        yield* Effect.promise(() => self.o.closing());
        const kept = yield* io(() => self.o.storage.get<ViewState>(VIEW));
        // (A view kept before the heads or digests were part of it is worked out again.)
        if (kept && kept.index == info.index && kept.heads && kept.digests) {
          self.kept = true;
          return (self.latest = kept);
        }
      }
      const opened = yield* self.o.doc();
      if (!opened) return yield* new NoSuchDocument({ message: "There's no such document." });
      const { doc } = opened;
      const entries: [string, string][] = [];
      const heads: Record<string, PageHead> = {};
      // (Each text's digest and head, kept till it changes: a text the room does not hold is not loaded. lazy.ts)
      for (const path of forReaders(filePaths(doc).filter((p) => isTextFile(doc, p)))) {
        const page = yield* opened.page(path);
        if (!page) continue;
        entries.push([path, page.digest]);
        if (page.head) heads[path] = page.head;
      }
      entries.push(...forReaders(assets(doc), ([p]) => p));
      entries.sort(([a], [b]) => (a < b ? -1 : 1));
      const state: ViewState = {
        ver: "l" + hashText(JSON.stringify([info.index, entries])),
        index: info.index,
        paths: entries.map(([p]) => p),
        heads,
        digests: Object.fromEntries(entries),
      };
      self.latest = state;
      self.kept = true;
      if (!info.disk) yield* io(() => self.o.storage.put(VIEW, state));
      return state;
    });
  }

  /** The version viewers see now; null if there's no document. */
  async current(): Promise<string | null> {
    return (await this.currentState())?.ver ?? null;
  }

  /** The version and file digests viewers see now (for watcher greets); null if there's no document. */
  async currentGreet(): Promise<ViewGreet | null> {
    const state = await this.currentState();
    if (!state) return null;
    const name = (await this.o.info())?.name;
    return { ver: state.ver, ...(name ? { name } : {}), ...(state.paths.length <= DIGESTS_MAX ? { digests: state.digests } : {}) };
  }

  private async currentState(): Promise<ViewState | null> {
    const info = await this.o.info();
    return info ? Effect.runPromise(this.now(info).pipe(Effect.orElseSucceed(() => null))) : null;
  }

  /**
   * A file asked for at a version (x-erga-ver: a reader's address names it, server/documents/pages-origin.ts): the
   * answer says the version viewers see now, worked out after the file was read. So an answer whose version is the
   * one asked for holds that version's bytes, and the browser may keep it.
   */
  async stamp(request: Request, answer: Response): Promise<Response> {
    if (request.method != "GET" || !request.headers.has("x-erga-ver") || (answer.status != 200 && answer.status != 304)) return answer;
    // (A file for editors only is in no version: its bytes are never kept as a version's.)
    if (editorsOnly(cleanRel(new URL(request.url).pathname.replace(/^\/doc\//, "")) ?? "")) return answer;
    const ver = await this.current().catch(() => null);
    if (!ver) return answer;
    const headers = new Headers(answer.headers);
    headers.set("x-erga-ver", ver);
    return new Response(answer.body, { status: answer.status, headers });
  }

  /** A viewer's page that just opened (or came back) hears the version and file digests it should show, so it catches up. */
  greet(send: (msg: ViewGreet) => void): void {
    void this.currentGreet().then(
      (msg) => msg && send(msg),
      () => {}
    );
  }

  /** The answer for someone who may view (`role`, or anyone): which file the address `page` is, in what viewers see now, and that version. */
  answer(
    info: { index: string; disk?: unknown },
    role: Role | null,
    name: DocName | null,
    page: string
  ): Effect.Effect<ViewAnswer, StoreError | NoSuchDocument> {
    return Effect.map(this.now(info), (state) => this.answerFrom(state, role, name, page));
  }

  private answerFrom(state: ViewState, role: Role | null, name: DocName | null, page: string): ViewAnswer {
    const paths = new Set(state.paths);
    const found = page
      ? resolvePage((p) => paths.has(p), page, state.index)
      : paths.has(state.index)
        ? { file: state.index, canonical: "" }
        : null;
    // Quiet: no file changed in a while, so the app may keep this answer a moment. A document being edited is
    // asked each time.
    const quiet = Date.now() - this.lastChange > QUIET_MS;
    const head = found ? state.heads[found.file] : undefined;
    return {
      role,
      name,
      ver: state.ver,
      file: found?.file ?? null,
      canonical: found?.canonical ?? null,
      quiet,
      ...(head ? { head } : {}),
    };
  }
}

// ---------------------------------------------------------------- a file as it is served

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".typ": "text/plain; charset=utf-8",
  ".tex": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg; codecs=opus",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".csv": "text/csv; charset=utf-8",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".otf": "font/otf",
};
export const mimeOf = (path: string) => MIME[/\.[^./]+$/.exec(path.toLowerCase())?.[0] ?? ""];

/**
 * A document's file as served under /doc/: always checked with the server
 * before it's used (no-cache), so a page always loads the latest version, but
 * by its digest (ETag), so a file that hasn't changed since the browser last
 * had it comes back as a 304 with no body. Shared by the host's route and the
 * Durable Object's own (worker/objects/document.ts, which serves stored files before
 * the room is open).
 *
 * A Range request (`range`, one range of bytes, as audio and video ask: Safari
 * plays none without) gets those bytes (206), or 416 if they're past the end.
 * `serverTiming` says which store it came from (Server-Timing's file, which the
 * page's Resource Timing reads, for page_log network); the bytes sent and the type
 * are added to it.
 */
/** A file's type as it's served, from its name. */
export const typeOf = (rel: string) => mimeOf(rel) ?? (isTextPath(rel) ? "text/plain; charset=utf-8" : "application/octet-stream");

export function docFile(
  rel: string,
  bytes: Uint8Array,
  ifNoneMatch?: string | null,
  range?: string | null,
  store = "room"
): { status: number; type: string; headers: Record<string, string>; body: Uint8Array | null } {
  const etag = `"${digest(bytes)}"`;
  const type = typeOf(rel);
  const timing = (more: string) => `file;desc="${store}${more} type ${type.split(";")[0]}"`;
  const headers: Record<string, string> = { "Cache-Control": "no-cache", ETag: etag, "Accept-Ranges": "bytes" };
  const fresh = !!ifNoneMatch && ifNoneMatch.split(",").some((t) => t.trim().replace(/^W\//, "") == etag);
  if (fresh) return { status: 304, type, headers: { ...headers, "Server-Timing": timing(" not modified") }, body: null };
  const r = range ? byteRange(range, bytes.length) : null;
  if (r == "unsatisfiable")
    return {
      status: 416,
      type,
      headers: { ...headers, "Content-Range": `bytes */${bytes.length}`, "Server-Timing": timing(` bytes */${bytes.length}`) },
      body: new Uint8Array(),
    };
  if (r) {
    const cr = `bytes ${r.start}-${r.end}/${bytes.length}`;
    return {
      status: 206,
      type,
      headers: { ...headers, "Content-Range": cr, "Server-Timing": timing(` ${cr}`) },
      body: bytes.subarray(r.start, r.end + 1),
    };
  }
  return {
    status: 200,
    type,
    headers: { ...headers, "Server-Timing": timing(` bytes 0-${Math.max(0, bytes.length - 1)}/${bytes.length}`) },
    body: bytes,
  };
}
