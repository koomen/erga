// Where a link on a document's page goes. The page is in a frame on its pages origin at the document's public path
// (/<owner>/<slug>/ or /_home/), and the viewer around it is on Erga's origin (the shell). A link names a page of this
// document when it is under that prefix, or when it is the document's Erga address or under it (/<owner>/<slug>/<page>,
// on either origin): "page". Any other path on the pages origin is an Erga address too, written root-relative
// ("/documents"), and so is any link to the shell's origin: "erga", on Erga. Another site: "out". The viewer
// (page-runtime/reader/page-links.ts), the editor (page-runtime/room/frame.ts), the copy (publicHref) and the link bar
// (templates/shared/text/ui/controls.ts) read links with it.

import type { Place } from "../../contracts/page/reader";
import { pageUrl } from "../../document/model/pages";

/** Where the page in `win` is, from the viewer's script's config; null outside a document's page. */
export function placeOf(win: Window, config: { shell: string; prefix: string; address?: string } | undefined): Place | null {
  const path = win.location.pathname;
  if (!config || !path.startsWith(config.prefix)) return null;
  const page = decode(path.slice(config.prefix.length)) ?? "";
  return { origin: win.location.origin, prefix: config.prefix, page: fileOf(page), shell: config.shell, address: config.address ?? null };
}

/**
 * page: a page of this document; `path` its path in the document as the link has it (decoded, "" for the first page),
 * `frame` its address in the frame, `public` its public address (null until the viewer has said it). Both keep the
 * link's query and hash.
 * file: another file of this document (a stylesheet, a picture): the browser follows it.
 * erga, out: an address on Erga, or on another site, to open as it is.
 * none: not a web address (mailto:, javascript:).
 */
export type LinkTarget =
  | { kind: "page"; path: string; frame: string; public: string | null }
  | { kind: "file" }
  | { kind: "erga" | "out"; url: string }
  | { kind: "none" };

export function linkTarget(url: URL, p: Place): LinkTarget {
  if (!/^https?:$/.test(url.protocol)) return { kind: "none" };
  const tail = url.search + url.hash;
  if (url.origin == p.origin && url.pathname.startsWith(p.prefix)) {
    const path = decode(url.pathname.slice(p.prefix.length));
    if (path == null) return { kind: "file" };
    return isPage(path) ? page(path, url.href, p, tail) : { kind: "file" };
  }
  if (url.origin != p.origin && url.origin != p.shell) return { kind: "out", url: url.href };
  // An Erga address, written on either origin: this document's page, or elsewhere on Erga.
  const home = p.address ? new URL(p.address).pathname.replace(/\/+$/, "") : null;
  if (home && (url.pathname == home || url.pathname.startsWith(home + "/"))) {
    const path = decode(url.pathname.slice(home.length + 1));
    if (path != null && isPage(path)) return page(path, p.origin + p.prefix + url.pathname.slice(home.length + 1) + tail, p, tail);
  }
  return { kind: "erga", url: p.shell + url.pathname + tail };
}

/** A click on a link while editing: the keys held, the button, and the link (in the text being edited; its target; "#id" as written; mailto:). */
export interface EditClick {
  mod: boolean;
  shift: boolean;
  aux: boolean;
  text: boolean;
  target: string;
  own: boolean;
  mailto: boolean;
}

/**
 * What a click on a link does while editing (page-runtime/reader/page-links.ts). In the text, only a ⌘-click (Ctrl-click) or the
 * middle button follows a link: a click puts the caret, a Shift-click selects. A ⌘-click follows it in this tab: another
 * page of the document in the editor ("page"), an address on Erga in the whole tab ("here"). A new tab ("tab"): with
 * Shift too, the middle button, and another site always. A file or mailto: opens as it is ("file"); "stay": the click is
 * taken, and nothing opens; null: the click isn't the reader's.
 */
export function editClick(to: LinkTarget, c: EditClick): "page" | "here" | "tab" | "file" | "stay" | null {
  if (c.text && !c.mod && !c.aux) return null;
  if (to.kind == "file" || to.kind == "none") return c.text ? (to.kind == "file" || c.mailto ? "file" : "stay") : null;
  const t = c.target,
    tab = c.aux || (c.mod ? c.shift : c.shift || t == "_blank");
  if (!tab && !c.mod && ((t && t != "_self" && t != "_top" && t != "_parent") || c.own)) return null;
  if (to.kind == "page") return tab ? "tab" : "page";
  return tab || to.kind == "out" || (!c.mod && !t) ? "tab" : "here";
}

function page(path: string, frame: string, p: Place, tail: string): LinkTarget {
  return { kind: "page", path, frame, public: p.address ? pageUrl(p.address, fileOf(path)) + publicTail(tail) : null };
}

/** A query and hash for a page's public address: without the viewer's own parameters for the frame (?erga-edit, ?erga-keep=). */
function publicTail(tail: string): string {
  const at = tail.indexOf("#"),
    q = (at < 0 ? tail : tail.slice(0, at))
      .replace(/^\?/, "")
      .split("&")
      .filter((x) => x && !/^erga-/.test(x));
  return (q.length ? "?" + q.join("&") : "") + (at < 0 ? "" : tail.slice(at));
}

/** A page's address: an .html file, or no extension (about, blog/, the first page). */
const isPage = (path: string) => !/\.[^./]+$/.test(path) || /\.html$/i.test(path);

/** The file a page's address names: "" and "blog/" the folder's index.html, "about" about.html. */
const fileOf = (path: string) => (!path || path.endsWith("/") ? path + "index.html" : /\.[^./]+$/.test(path) ? path : path + ".html");

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * A link's address where a copy goes. The document's files have their address under a token, which opens the
 * document to whoever has it: a link to a page goes to its public address instead (a place in it, #id, too), an Erga
 * address written root-relative to the shell's origin, and a link to any other file of the document goes. Before the viewer has
 * said the address, a place in this page stays #id, and links to other pages go.
 */
export function publicHref(a: Element, p: Place | null): string | null {
  const own = a.getAttribute("href")?.trim() ?? "";
  if (!own) return null;
  let url: URL;
  try {
    url = new URL(own, a.ownerDocument.baseURI);
  } catch {
    return null;
  }
  if (!p) return own.startsWith("#") ? own : url.href;
  const t = linkTarget(url, p);
  if (t.kind == "page") return t.public ?? (fileOf(t.path) == p.page && url.hash ? url.hash : null);
  if (t.kind == "none") return own.startsWith("#") ? own : url.href;
  return t.kind == "file" ? null : t.url;
}
