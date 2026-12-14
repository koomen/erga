// window.erga, the document page contract: gives a page's scripts its document's public address, its own file path,
// and a URL builder for clean public links (shared by page-runtime/reader/reader.ts inside the viewer frame and
// client/inline/site-llm.ts on published sites). Plain TypeScript (zero Effect, zero document/ or shell imports).

export interface ErgaPage {
  /** The document's public address (e.g. "https://example.com/ada/notes" or "https://example.com"), with no trailing slash. */
  readonly address: string;
  /** This page's file path inside the document (e.g. "index.html", "projects/a/index.html"). */
  readonly page: string;
  /** Resolves a relative, root-relative, or absolute link against this page into a clean public URL. */
  url(rel: string): string;
}

declare global {
  interface Window {
    erga?: ErgaPage;
  }
}

/**
 * The path that the document's files are under, for a page in the viewer's frame at `pathname`. The server says the
 * document's address as it is now (`prefix`: "/ada/notes/"); the frame is at the address that the viewer loaded it
 * with, and a rename since (a new title) made that the old one. The page's files are under the frame's own: as many
 * parts of its path as the address has.
 */
export const prefixAt = (pathname: string, prefix: string): string =>
  pathname.indexOf(prefix) == 0
    ? prefix
    : `${pathname
        .split("/")
        .slice(0, prefix.split("/").length - 1)
        .join("/")}/`;

/**
 * Resolves `rel` against `page` (a file path inside the document) under `address` (the document's public address).
 * - Full URLs (`https://...`, `mailto:...`) and protocol-relative URLs (`//...`) resolve directly.
 * - Root-relative paths (`/documents`) resolve against `address`'s origin.
 * - Document-relative paths (`about.html`, `projects/a/index.html`, `../data.json`, `?x=1`, `#top`) resolve relative
 *   to `page` and canonicalize HTML page paths (`index.html` -> document root, `a/index.html` -> `a`, `a.html` -> `a`).
 */
export function resolvePageUrl(address: string, page: string, rel: string): string {
  const base = address.replace(/\/+$/, "");
  const trimmed = rel.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return new URL(trimmed, `${base}/`).href;
    if (trimmed.startsWith("/")) return new URL(trimmed, `${base}/`).href;
    const encodedPage = (page || "index.html").split("/").map(encodeURIComponent).join("/");
    const resolved = new URL(trimmed, `https://doc.invalid/${encodedPage}`);
    let rest = resolved.pathname.slice(1).replace(/\/+$/, "");
    rest = rest.replace(/\.html$/i, "");
    if (rest == "index") rest = "";
    else if (rest.endsWith("/index")) rest = rest.slice(0, -"/index".length);
    const tail = resolved.search + resolved.hash;
    if (rest) return `${base}/${rest}${tail}`;
    if (tail && !new URL(`${base}/`).pathname.slice(1)) return `${base}/${tail}`;
    return `${base}${tail}`;
  } catch {
    return rel;
  }
}

/** Builds the frozen `window.erga` API using live getters so in-place slug renames take effect immediately. */
export function makeErgaPage(getAddress: () => string, getPage: () => string): ErgaPage {
  const api = {} as ErgaPage;
  Object.defineProperties(api, {
    address: { enumerable: true, get: () => getAddress().replace(/\/+$/, "") },
    page: { enumerable: true, get: () => getPage() || "index.html" },
    url: {
      enumerable: true,
      value: (rel: string) => resolvePageUrl(getAddress(), getPage() || "index.html", String(rel ?? "")),
    },
  });
  return Object.freeze(api);
}
