// The editor's own files, as the pages the server makes name them. The client
// build (client/build.ts) names each file by its content's hash, under
// /_erga/, and lists them in .build/manifest.json (shared/assets.ts); the
// server reads that list before it answers (app.ts: loadAssets), and the
// pages take each file's address from here.
//
// Where a deploy named the release, the list is read once for the isolate:
// its files never change under it. In local development the client is built
// again under a running server, so it is read for each request.

import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { call, ctx, fromWeb } from "../http.ts";
import { ASSET_PREFIX, type AssetManifest, LIBRARIES, SHARED_PREFIX, type SharedPart, sharedBuildOf } from "../../shared/assets.ts";
import { FETCHED } from "../../shared/fetched.ts";
import { bring } from "./fetched.ts";
import { blobPointer, serveBlob } from "../../document/store/blobs.ts";
import type { Platform } from "../platform.ts";
import type { ReaderConfig } from "../../shared/page-html.ts";

let manifest: AssetManifest | null = null;
/** Read for the isolate, once (a deployed release). */
let settled = false;

/** The files' list, from now on (tests). */
export function useAssets(m: AssetManifest | null): void {
  manifest = m;
  settled = false;
}

/** A JSON file of the static files that the server reads and never serves (manifest.json, templates.json); null: none. */
export async function staticJson<T>(platform: Pick<Platform, "assets">, path: string, base: URL | string = "https://assets.invalid") {
  const r = await platform.assets(new Request(new URL(path, base))).catch(() => null);
  return r?.ok ? ((await r.json().catch(() => null)) as T | null) : (await r?.body?.cancel(), null);
}

/** Reads the build's list of files (the Worker's static assets: manifest.json), if it hasn't for good already. */
export async function loadAssets(platform: Platform, url: URL | string = "https://assets.invalid"): Promise<void> {
  if (settled || typeof platform.assets != "function") return;
  let base: URL;
  try {
    base = typeof url == "string" ? new URL(url || "https://assets.invalid") : url;
  } catch {
    base = new URL("https://assets.invalid");
  }
  const m = await staticJson<AssetManifest>(platform, "/manifest.json", base);
  if (m?.files) useAssets(m);
  else if (!manifest) console.error("erga: the client isn't built (no manifest.json in the static assets): run bun run build");
  settled = !!m?.files && !!platform.deploy?.version;
}

/** The list as read: GET /api/release gives it out. */
export const assetManifest = () => manifest;

/** A path of the hashed files. */
export const isAssetPath = (path: string) => path.startsWith(ASSET_PREFIX);

/** A file's address, by its name ("page.js", "style.css", "editor.html"...). */
export const asset = (name: string) => manifest?.files[name] ?? `${ASSET_PREFIX}${name}`;

/** A script's address and the chunks it imports first (to preload with it), by the script's name. */
export const assetScripts = (name: string) => [asset(name), ...(manifest?.deps[name] ?? [])];

/** A script, as a module (deferred, as modules are). */
export const scriptTag = (name: string) => `<script type="module" src="${asset(name)}"></script>`;

/**
 * The app's typeface (Inter, under the family name Erga Inter) for a page: its @font-face rules in the page itself, so nothing waits for a stylesheet,
 * each with font-display: swap (the text shows at once in a system font). `preload`: the Latin face is fetched with the page.
 */
export function fontTags(preload = false): string {
  if (!manifest) return "";
  return `${preload ? `<link rel="preload" as="font" type="font/woff2" crossorigin href="${manifest.fonts.preload}">` : ""}<style id="erga-fonts">${manifest.fonts.css}</style>`;
}

/** The editor's shell (client/editor.html, as the build split it): its styles and its controls, for a document's page. */
export const editorShell = () => manifest?.shell ?? { style: "", body: "" };

/** The app's stylesheet. */
export const styleTag = () => `<link rel="stylesheet" href="${asset("style.css")}">`;

/** The library a path names (/erga/room.js, /erga/text.js, /erga/steps.js: shared/assets.ts, LIBRARIES), or null. */
export const libraryOf = (path: string) => {
  const name = path.startsWith(SHARED_PREFIX) ? path.slice(SHARED_PREFIX.length) : "";
  return Object.hasOwn(LIBRARIES, name) ? name : null;
};

/** /erga/text.js: the page asks for the text editor. It loads nothing: room sync imports the build as the page is edited. */
export const ASKS_FOR_TEXT = "window.ergaEditor?.register({ text: true });\n";

/**
 * A library's address: one line that imports its newest build (its chunks are named by their content's hash, kept for
 * a year). Asked for again each time (no-cache): a page always loads the newest. Loadable from any document's origin.
 * The text editor's is one line that asks for it (ergaEditor.register: page-runtime/inline/page-editing-api.ts): a reader's
 * page that names it loads no editor.
 */
export const serveLibrary = (name: string, request?: Request) => {
  const file = manifest?.files[LIBRARIES[name]] ?? `${ASSET_PREFIX}${LIBRARIES[name]}`;
  const body = name == "text.js" ? ASKS_FOR_TEXT : `import ${JSON.stringify(file)};\n`;
  const etag = `"${file.replace(/[^\w.-]/g, "")}"`;
  const headers = {
    "Cache-Control": "no-cache",
    ETag: etag,
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
  };
  const has = request?.headers.get("if-none-match");
  if (has && has.split(",").some((t) => t.trim().replace(/^W\//, "") == etag))
    return HttpServerResponse.empty({ status: 304, headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" } });
  return HttpServerResponse.text(body, {
    contentType: "text/javascript; charset=utf-8",
    headers,
  });
};

/**
 * The editor's half for a document's own page (pages/reader.ts), on the page's own origin (a document's page calls
 * only its own origin: every pages origin serves these files, server/app.ts): room sync's address and its chunks, the
 * text editor's build and chunks (room sync imports it where the page takes typing: preloaded there),
 * Erga's page tools (tools.js) and theirs, the typeface of its controls (inter.css), and the integrity of every script they may load, which an editor's page gives the browser (an import map), so a script
 * that isn't this build's doesn't run there.
 */
export function frameScripts(): NonNullable<ReaderConfig["editor"]> {
  const at = (u: string) => u;
  const m = manifest;
  const script = (name: string) => {
    const src = m?.files[name] ?? `${ASSET_PREFIX}${name}`;
    return { src: at(src), integrity: m?.integrity[src] ?? "", preload: (m?.deps[name] ?? []).map(at) };
  };
  // Room sync, at its one address (serveLibrary); its build and chunks, preloaded with it and pinned by the map.
  const room = script("frame.js"),
    text = script("text.js");
  const preload = [room.src, ...room.preload];
  return {
    src: at(`${SHARED_PREFIX}room.js`),
    integrity: "",
    preload,
    text: [text.src, ...text.preload].filter((u) => !preload.includes(u)),
    map: Object.fromEntries((m?.frame ?? []).filter((u) => m?.integrity[u]).map((u) => [at(u), m!.integrity[u]])),
    tools: script("tools.js"),
    fonts: at(asset("inter.css")),
  };
}

/**
 * A hashed file, as the Worker serves it (it runs first for every path: cloudflare.config.ts): kept for a year, loadable
 * from a document's own origin; a missing one never kept, whatever headers the static assets gave it (the build's _headers).
 *
 * A shared part that is too large for the static files (an engine: the host takes no file over 25 MB) is not among
 * them: the deploy put it in the blob store, under the sha-256 of its bytes (deploy/deployer/large.ts), and it comes
 * from there, as one plain file (a Range of it too), through the edge's cache.
 *
 * Trap: the blob store holds people's files too, each under its sha-256. Only a file that this build's own list names
 * as a shared part, or a typeface of the pinned list (FETCHED: the server gets one itself the first time, fetched.ts),
 * comes from it here, with the type that the list says: never any blob by its hash.
 */
export const serveAsset = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const found = yield* call(() => platform.assets(request));
  const large = found.ok || found.status == 304 ? null : yield* call(() => largeShared(platform, request, url));
  if (large) yield* call(async () => void (await found.body?.cancel()));
  const r = large ?? found;
  return HttpServerResponse.setHeaders(
    fromWeb(r),
    r.ok || r.status == 304
      ? {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "X-Content-Type-Options": "nosniff",
        }
      : { "Cache-Control": "no-store" }
  );
});

/** The exact build of a shared part at `url`, from the blob store; null: this build names no such part, or the store lacks it. */
async function largeShared(platform: Platform, request: Request, url: URL): Promise<Response | null> {
  const hash = sharedBuildOf(url.pathname);
  const blobs = hash ? platform.blobs?.() : null;
  if (!hash || !blobs) return null;
  // (The list is not read for a hashed file's path: app.ts. Here it is needed.)
  await loadAssets(platform, url);
  const named = (p: SharedPart) => p.at == url.pathname && p.sha256 == hash;
  const pinned = Object.values(FETCHED).find(named);
  const part = Object.values(manifest?.shared ?? {}).find(named) ?? pinned;
  if (!part) return null;
  const serve = async () => {
    const answer = await Effect.runPromise(
      Effect.orElseSucceed(serveBlob(blobPointer({ hash, size: part.size, at: 0 }, part.type), request, blobs), () => null)
    );
    if (!answer || answer.ok || answer.status == 304) return answer;
    await answer.body?.cancel();
    return null;
  };
  const answer = await serve();
  if (answer || !pinned) return answer;
  // A typeface of the pinned list that the store lacks: the server gets it, one time, and keeps it (fetched.ts).
  // (Only then: no answer can also be a Range that the file has not, or a store that did not answer.)
  const lacks = await blobs.head(hash).then(
    (h) => !h,
    () => false
  );
  return lacks && (await bring(pinned, blobs)) ? serve() : null;
}
