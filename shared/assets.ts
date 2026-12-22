// The editor's own files as the client build writes them (client/build.ts):
// each one under ASSET_PREFIX with its content's hash in its name, so a
// browser keeps it for a year and never asks again, and a list of them
// (the manifest, .build/manifest.json) that the server reads to name them
// in the pages it makes (server/pages/assets.ts). Shared by the build, the
// server and the browser (client/live/live.ts compares a page's files with the
// server's by their names).

/** Only the app's script goes through the API rule. A page redirect can replace AWS's cookie during sign-in.
 * Keep this path out of the edge build inputs (including shared/offline.ts). The pages worker stays at the root. */
export const APP_WORKER_PATH = "/api/erga-sw.js";

/** Where the hashed files are, on the app's origin: the only path the Worker doesn't run first for (cloudflare.config.ts). */
export const ASSET_PREFIX = "/_erga/";

/** What the build made: the server's only source for the files' addresses. */
export interface AssetManifest {
  /** Each file by its name ("page.js", "viewer.js", "frame.js", "text.js", "clipboard.js", "style.css", "editor.html", "inter.css"): its address ("/_erga/main-1a2b3c4d.js"). */
  files: Record<string, string>;
  /** A script's static imports, all of them (the chunks it needs before it runs), by the script's name: what to preload. */
  deps: Record<string, string[]>;
  /** Every script a document's page may load (frame.js, text.js, steps.js, tools.js and clipboard.js), at once or later: the integrity map an editor's page gives the browser. */
  frame: string[];
  /** Each script's Subresource Integrity hash ("sha384-..."), by its address. */
  integrity: Record<string, string>;
  /** The app's typeface: its @font-face rules (the font files' addresses root-relative), to put in a page's own <style>. */
  fonts: { css: string; preload: string };
  /**
   * The editor's shell (client/editor.html), which the server puts into a document's page: its styles, and its controls'
   * HTML.
   */
  shell?: { style: string; body: string };
  /**
   * The shared parts, by path: the files of templates/shared/ and the built libraries, which every Erga gives out at
   * /erga/<path> (server/pages/shared.ts), and which agents read as the document /erga/shared.
   */
  shared?: Record<string, SharedPart>;
  /** The local bridge, built with the release: served at /bridge/bridge.js, named by /bridge/latest.json. */
  bridge?: {
    file: string;
    version: string;
    sha256: string;
    size: number;
  };
}

/** Where the shared parts are, on every origin Erga serves: /erga/<path>, as templates/shared/<path> in the repo. */
export const SHARED_PREFIX = "/erga/";

/**
 * Erga's libraries for a document's page: each has one address, /erga/<path>, which always gives its newest build
 * (server/pages/assets.ts, serveLibrary). By its path, the build's script:
 *
 *   room.js    room sync (page-runtime/room/frame.ts): the page in the document's room, with its undo history and its own
 *              edits (ergaEditor). Erga adds it to a page as it is edited; no page imports it.
 *   text.js    the text editor (templates/shared/text/ui/text.ts): typing, the caret, the style bar. Room sync loads its build
 *              where the page takes typing. The address itself is one line that asks for it: a page with an editor of
 *              its own imports it to have the text editor too.
 *   steps.js   a presentation's steps (templates/shared/steps/ui/library.ts), which a presentation's page imports itself.
 */
export const LIBRARIES: Record<string, string> = { "room.js": "frame.js", "text.js": "text.js", "steps.js": "steps.js" };

/**
 * The editor's scripts before it takes typing, by address: the shell's (page.js), room sync (frame.js) and the text
 * editor (text.js), with the chunks each needs before it runs. The build says their size; the typing journey holds it.
 */
export const beforeTyping = (m: Pick<AssetManifest, "files" | "deps">): string[] => [
  ...new Set(["page.js", "frame.js", "text.js"].flatMap((name) => [m.files[name], ...m.deps[name]])),
];

/** Where the exact builds of the shared files that aren't text are: /_erga/shared/<sha-256>/<name>. */
export const SHARED_BUILDS = `${ASSET_PREFIX}shared/`;

/** One shared part. Text is served as written at /erga/<path>; any other file from the address of its exact build. */
export interface SharedPart {
  /** Its size in bytes (a library: its build, with the chunks it loads first). */
  size: number;
  /** Its media type. */
  type: string;
  /** What it is: the first line of the comment that it starts with ("": it has none). */
  about: string;
  /** The sha-256 of its bytes, in hex: what a visit checks a text file by, and the name of any other file's exact build. A library has none. */
  sha256?: string;
  /** A file that isn't text: the address of its exact build (/_erga/shared/<sha-256>/<name>), kept for a year. */
  at?: string;
  /** A built library (LIBRARIES): the build's script, by its name ("steps.js"). */
  library?: string;
}

/** The sha-256 that the address of a shared file's exact build names, or null: not such an address. */
export const sharedBuildOf = (path: string) =>
  path.startsWith(SHARED_BUILDS) ? (/^([0-9a-f]{64})\/[^/]+$/.exec(path.slice(SHARED_BUILDS.length))?.[1] ?? null) : null;

/**
 * The version of what an open page and the server say to each other (the API, the room's messages, the files' names).
 * Raise it when a change means a page with the code of before can no longer work with the server: an open page then
 * reloads for the release at its first quiet moment, not when the person is away (client/live/release-state.ts).
 */
export const WIRE = 1;

/** A hashed file's address without its hash ("/_erga/main-1a2b3c4d.js" → "/_erga/main.js"): the same for every build of it, distinct across extensions. */
export const stemOf = (url: string) => url.replace(/-[a-z0-9]+(\.[a-z0-9]+)$/i, "$1");

/** Every file a manifest names (the typefaces' files too: the app's and the templates'). */
export function namedBy(m: AssetManifest): string[] {
  const out = new Set<string>([
    ...Object.values(m.files),
    ...Object.values(m.deps).flat(),
    ...m.frame,
    ...Object.keys(m.integrity),
    ...(m.bridge ? [m.bridge.file] : []),
    ...Object.values(m.shared ?? {}).flatMap((p) => (p.at ? [p.at] : [])),
  ]);
  for (const u of m.fonts.css.matchAll(/url\(([^)]+)\)/g)) out.add(u[1]);
  return [...out];
}
