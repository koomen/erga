// Self-contained offline ZIP export (`GET /d/<id>/export.zip`): streams a document's folder under `<slug>/` with
// vendored `/erga/` shared parts (rewritten to depth-relative paths), resolved intra-document `.html` links, a minimal
// offline stub when files call `window.erga` or `window.ergaLLM`, and a short README for ES-module templates.
// Comments and version history are never included so viewers never receive editor-only history.

import { relativeUrl } from "../../document/api/http.ts";
import { addressOf, HOME_OWNER } from "../../document/model/names.ts";
import { cleanPath, ignored, resolvePage, slugify } from "../../document/model/pages.ts";
import { isBlobRef } from "../../document/store/blobs.ts";
import { readersFiles } from "../../document/model/editors-only.ts";
import { LIBRARIES, SHARED_PREFIX } from "../../shared/assets.ts";
import { esc, rewriteCss, rewriteSrcset } from "../../shared/html.ts";
import { streamZip, type ZipStreamEntry } from "../../shared/zip.ts";
import { ID, roleMay } from "../directory/index.ts";
import { ASKS_FOR_TEXT, assetManifest, OWN_ACCOUNT, sharedParts, sharedText } from "../pages/index.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { reads } from "./link-reader.ts";

/** Offline stub script injected ONLY when document files reference `window.erga` or `window.ergaLLM`. */
export const OFFLINE_STUB_JS = `// Offline shim for Erga page APIs (window.erga / window.ergaLLM).
(() => {
  const s = document.currentScript;
  if (!s) return;
  const page = s.dataset.ergaPage || "index.html";
  if (s.dataset.ergaApi === "1" && !window.erga) {
    const url = (rel) => {
      const t = String(rel ?? "").trim();
      if (!t || t.startsWith("#") || t.startsWith("?") || t.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(t)) return t;
      const m = /^([^?#]*)(.*)$/.exec(t);
      const path = m ? m[1] : t, tail = m ? m[2] : "";
      if (!path) return tail;
      if (path.endsWith("/")) return path + "index.html" + tail;
      const last = path.split("/").pop() || "";
      if (last === "." || last === "..") return (path === "." ? "index.html" : path + "/index.html") + tail;
      return (last.includes(".") ? path : path + ".html") + tail;
    };
    window.erga = Object.freeze({ address: "", page, url });
  }
  if (s.dataset.ergaLlm === "1" && !window.ergaLLM) {
    window.ergaLLM = Object.freeze({
      status: () => Promise.resolve({ on: false, model: null, signedIn: false }),
      ask: () => Promise.reject(Object.assign(new Error("Offline copy: Document LLM is unavailable outside Erga."), { code: "off" })),
      signIn: () => {},
    });
  }
})();
`;

const MODULE_README = `This document uses JavaScript modules and needs a local web server to open offline:

  python3 -m http.server

Then open http://localhost:8000/ in your browser.
`;

const isHtmlPath = (p: string) => /\.html?$/i.test(p);
const isCssPath = (p: string) => /\.css$/i.test(p);
const isJsPath = (p: string) => /\.[cm]?js$/i.test(p);
const isSvgPath = (p: string) => /\.svg$/i.test(p);

/** Safe folder and archive filename stem from a document's slug (reuses `slugify`). */
export const folderSlug = (slug: string): string => slugify(slug) || "document";

/** Relative prefix from `filePath` (inside `<slug>/`) to `<slug>/erga/`. */
function ergaPrefixFor(filePath: string): string {
  if (filePath.startsWith("erga/")) {
    const subDepth = filePath.slice("erga/".length).split("/").length - 1;
    return subDepth == 0 ? "./" : "../".repeat(subDepth);
  }
  const depth = filePath.split("/").length - 1;
  return depth == 0 ? "./erga/" : `${"../".repeat(depth)}erga/`;
}

/** Resolves a relative POSIX path against `fromFile`'s directory; returns `null` if `..` escapes past root. */
function resolveRel(fromFile: string, rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  const stack = fromFile.split("/").slice(0, -1);
  for (const seg of decoded.split("/")) {
    if (!seg || seg == ".") continue;
    if (seg == "..") {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/");
}

/** Strips HTML comments (`<!-- ... -->`) so commented-out tags never trigger vendoring. */
const stripHtmlComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "");

/** Strips CSS block comments (`/* ... *\/`). */
const stripCssComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** Strips JS `//` and `/* ... *\/` comments while preserving string and template literals. */
function stripJsComments(js: string): string {
  return js.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) => str ?? "");
}

/** Extracts `/erga/<part>` URL references from HTML/CSS/JS/SVG source (never matching comments or plain prose). */
function scanDocSharedRefs(path: string, text: string, knownShared: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const take = (p: string) => {
    if (p != "room.js" && knownShared.has(p)) found.push(p);
  };
  if (isCssPath(path)) {
    const clean = stripCssComments(text);
    for (const m of clean.matchAll(/url\(\s*(['"]?)([^'")]+?)\1\s*\)|@import\s+(['"])([^'"]+)\3/gi)) {
      const v = (m[2] ?? m[4] ?? "").trim();
      if (v.startsWith(SHARED_PREFIX)) take(v.slice(SHARED_PREFIX.length).split(/[?#]/)[0]);
    }
    return found;
  }
  if (isJsPath(path)) {
    const clean = stripJsComments(text);
    for (const m of clean.matchAll(/(["'`])\/erga\/([\w.-]+(?:\/[\w.-]+)*)(?:[?#][^"'`]*)?\1/g)) take(m[2]);
    return found;
  }
  // HTML or SVG: scan attributes (href/src/data/poster/content/srcset/style), <style>, and <script> (skipping comments).
  const clean = stripHtmlComments(text);
  for (const m of clean.matchAll(/<(style|script)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const inner = m[1].toLowerCase() == "style" ? stripCssComments(m[2]) : stripJsComments(m[2]);
    for (const r of inner.matchAll(/\/erga\/([\w.-]+(?:\/[\w.-]+)*)/g)) take(r[1]);
  }
  for (const m of clean.matchAll(/\b(?:href|xlink:href|src|srcset|data|poster|content|style)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const v = m[1] ?? m[2] ?? "";
    for (const r of v.matchAll(/\/erga\/([\w.-]+(?:\/[\w.-]+)*)/g)) take(r[1]);
  }
  return found;
}

/**
 * Discovers all `/erga/` shared parts transitively referenced by `docTextFiles`, including CSS fonts/imports,
 * ES module static/dynamic imports, `new URL(..., import.meta.url | here)`, and dynamic asset packs (Typst engine).
 */
export async function collectSharedParts(
  docTextFiles: Record<string, string>,
  knownShared: ReadonlySet<string>,
  readSharedText: (path: string) => Promise<string | null>
): Promise<string[]> {
  const seen = new Set<string>();
  const queue: string[] = [];
  const add = (p: string | null) => {
    if (!p || p == "room.js" || !knownShared.has(p) || seen.has(p)) return;
    seen.add(p);
    queue.push(p);
  };

  for (const [path, text] of Object.entries(docTextFiles)) {
    if (!(isHtmlPath(path) || isCssPath(path) || isJsPath(path) || isSvgPath(path))) continue;
    for (const ref of scanDocSharedRefs(path, text, knownShared)) add(ref);
  }

  while (queue.length) {
    const cur = queue.shift()!;
    if (cur == "typst/engine.js") {
      for (const k of knownShared) if (k.startsWith("typst/")) add(k);
    }
    if (cur == "typeset.js") {
      add("erga.css");
      add("typeset.css");
    }
    if (cur == "deck/editor.js") {
      add("erga.css");
      add("deck/editor.css");
    }
    if (cur in LIBRARIES) continue;
    if (!(isCssPath(cur) || isJsPath(cur))) continue;
    const src = await readSharedText(cur);
    if (src == null) continue;

    if (isCssPath(cur)) {
      const clean = stripCssComments(src);
      for (const m of clean.matchAll(/url\(\s*(['"]?)([^'")]+?)\1\s*\)|@import\s+(['"])([^'"]+)\3/gi)) {
        const v = (m[2] ?? m[4] ?? "").trim();
        if (!v || v.startsWith("data:") || /^[a-z][a-z0-9+.-]*:/i.test(v)) continue;
        if (v.startsWith(SHARED_PREFIX)) add(v.slice(SHARED_PREFIX.length).split(/[?#]/)[0]);
        else add(resolveRel(cur, v.split(/[?#]/)[0]));
      }
    } else if (isJsPath(cur)) {
      const clean = stripJsComments(src);
      const pat =
        /(?:\b(?:from|import)\s*\(\s*|\bfrom\s+|^\s*import\s+)["']([^"']+)["']|\bnew\s+URL\(\s*["']([^"']+)["']\s*,\s*(?:import\.meta\.url|here)\s*\)/gm;
      for (const m of clean.matchAll(pat)) {
        const v = (m[1] ?? m[2] ?? "").trim().split(/[?#]/)[0];
        if (!v || /^[a-z][a-z0-9+.-]*:/i.test(v)) continue;
        if (v.startsWith(SHARED_PREFIX)) add(v.slice(SHARED_PREFIX.length));
        else if (v.startsWith(".") || m[2]) add(resolveRel(cur, v));
      }
    }
  }
  return [...seen].sort();
}

/** Detects whether any document text file calls `window.erga`, `window.ergaLLM`, or uses `<script type="module">`. */
export function detectErgaApis(docTextFiles: Record<string, string>): { erga: boolean; llm: boolean; modules: boolean } {
  let erga = false,
    llm = false,
    modules = false;
  for (const [path, text] of Object.entries(docTextFiles)) {
    if (isHtmlPath(path) && /<script\b[^>]*\btype\s*=\s*["']?module\b/i.test(stripHtmlComments(text))) modules = true;
    if (!(isHtmlPath(path) || isJsPath(path))) continue;
    const clean = isHtmlPath(path) ? stripHtmlComments(text) : stripJsComments(text);
    if (/\bwindow\.erga\b|\berga\.(?:url|address|page)\b/.test(clean)) erga = true;
    if (/\b(?:window\.)?ergaLLM\b/.test(clean)) llm = true;
  }
  return { erga, llm, modules };
}

/** Rewrites `/erga/<part>` URLs in a single attribute/URL value to depth-relative `./erga/<part>` or `../erga/<part>`. */
function rewriteSharedUrl(value: string, filePath: string, knownShared: ReadonlySet<string>): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith(SHARED_PREFIX)) return null;
  const rest = trimmed.slice(SHARED_PREFIX.length);
  const m = /^([^?#]+)(.*)$/.exec(rest);
  if (!m || !knownShared.has(m[1])) return null;
  return `${ergaPrefixFor(filePath)}${m[1]}${m[2]}`;
}

/** Resolves an intra-document HTML link (`about`, `blog/`, `/<owner>/<slug>/about`) to a relative `.html` file path. */
function rewriteDocLink(value: string, filePath: string, docFiles: ReadonlySet<string>, docAddress: string, index: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?") || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//"))
    return null;
  const m = /^([^?#]*)(.*)$/.exec(trimmed);
  const rawPath = m?.[1] ?? "";
  const tail = m?.[2] ?? "";
  let target: string | null = null;
  const normAddr = docAddress.replace(/\/+$/, "").toLowerCase();

  if (rawPath.startsWith("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return null;
    }
    const low = decoded.replace(/\/+$/, "").toLowerCase();
    if (low == normAddr) target = "";
    else if (low.startsWith(`${normAddr}/`)) target = decoded.slice(normAddr.length + 1).replace(/\/+$/, "");
    else return null;
  } else {
    if (!rawPath) return null;
    const resolved = resolveRel(filePath, rawPath);
    if (resolved == null) return null;
    target = resolved.replace(/\/+$/, "");
  }

  const resolvedFile = target && docFiles.has(target) ? target : (resolvePage((p) => docFiles.has(p), target, index)?.file ?? null);
  if (!resolvedFile) return null;
  const rel = relativeUrl(filePath, resolvedFile) + tail;
  return rel == trimmed ? null : rel;
}

/** Rewrites `/erga/` references in CSS (`url(...)` and `@import`) to depth-relative paths. */
export function rewriteOfflineCss(css: string, filePath: string, knownShared: ReadonlySet<string>): string {
  return rewriteCss(css, (v) => rewriteSharedUrl(v, filePath, knownShared));
}

/** Rewrites quoted `/erga/<part>` literals inside JS/HTML inline scripts to depth-relative paths. */
export function rewriteOfflineJs(js: string, filePath: string, knownShared: ReadonlySet<string>): string {
  const prefix = ergaPrefixFor(filePath);
  return js.replace(/(["'`])\/erga\/([\w.-]+(?:\/[\w.-]+)*)([?#][^"'`]*)?\1/g, (m, q: string, part: string, tail = "") =>
    knownShared.has(part) ? `${q}${prefix}${part}${tail}${q}` : m
  );
}

/** Rewrites `/erga/` references in standalone SVG files (`href`, `xlink:href`, `url(...)`, `@import`). */
export function rewriteOfflineSvg(svg: string, filePath: string, knownShared: ReadonlySet<string>): string {
  const prefix = ergaPrefixFor(filePath);
  return rewriteOfflineCss(svg, filePath, knownShared).replace(
    /(\b(?:href|xlink:href)\s*=\s*)(["'])\/erga\/([\w.-]+(?:\/[\w.-]+)*)([?#][^"']*)?\2/gi,
    (m, attr: string, q: string, part: string, tail = "") => (knownShared.has(part) ? `${attr}${q}${prefix}${part}${tail}${q}` : m)
  );
}

export interface OfflineHtmlOptions {
  readonly filePath: string;
  readonly docFiles: ReadonlySet<string>;
  readonly docAddress: string;
  readonly index?: string;
  readonly knownShared: ReadonlySet<string>;
  readonly stubPath: string | null;
  readonly stubErga: boolean;
  readonly stubLlm: boolean;
}

/** Rewrites an HTML page for offline opening: `/erga/` depth-relative paths, `.html` intra-doc links, and optional offline stub. */
export async function rewriteOfflineHtml(source: string, opts: OfflineHtmlOptions): Promise<string> {
  const { filePath, docFiles, docAddress, index = "index.html", knownShared, stubPath, stubErga, stubLlm } = opts;
  const toShared = (v: string) => rewriteSharedUrl(v, filePath, knownShared);
  const toLink = (v: string) => toShared(v) ?? rewriteDocLink(v, filePath, docFiles, docAddress, index);

  const attr = (name: string, fn: (v: string) => string | null): Parameters<HTMLRewriter["on"]>[1] => ({
    element(e) {
      const v = e.getAttribute(name);
      if (v == null) return;
      const t = name == "srcset" ? rewriteSrcset(v, fn) : name == "style" ? rewriteOfflineCss(v, filePath, knownShared) : fn(v);
      if (t != null && t != v) e.setAttribute(name, t);
    },
  });

  const stubTag = stubPath
    ? `<script src="${esc(stubPath)}" data-erga-page="${esc(filePath)}"${stubErga ? ' data-erga-api="1"' : ""}${stubLlm ? ' data-erga-llm="1"' : ""}></script>`
    : "";
  const hasHead = /<head[\s>]/i.test(source);
  let cssBuf = "",
    jsBuf = "";

  const rewriter = new HTMLRewriter()
    .on("a[href], area[href]", attr("href", toLink))
    .on("form[action]", attr("action", toLink))
    .on("link[href], image[href], use[href], feImage[href]", attr("href", toShared))
    .on("image[xlink\\:href], use[xlink\\:href]", attr("xlink:href", toShared))
    .on(
      "img[src], script[src], iframe[src], embed[src], source[src], track[src], audio[src], video[src], input[src]",
      attr("src", toShared)
    )
    .on("img[srcset], source[srcset]", attr("srcset", toShared))
    .on("video[poster]", attr("poster", toShared))
    .on("object[data]", attr("data", toShared))
    .on('meta[property="og:image" i][content], meta[name="twitter:image" i][content]', attr("content", toShared))
    .on("[style]", attr("style", toShared))
    .on("style", {
      text(t) {
        cssBuf += t.text;
        if (t.lastInTextNode) {
          t.replace(rewriteOfflineCss(cssBuf, filePath, knownShared), { html: true });
          cssBuf = "";
        } else t.remove();
      },
    })
    .on("script", {
      text(t) {
        jsBuf += t.text;
        if (t.lastInTextNode) {
          t.replace(rewriteOfflineJs(jsBuf, filePath, knownShared), { html: true });
          jsBuf = "";
        } else t.remove();
      },
    });

  if (stubTag && hasHead) {
    let injected = false;
    rewriter.on("head", {
      element(e) {
        if (!injected) {
          injected = true;
          e.prepend(stubTag, { html: true });
        }
      },
    });
  }

  let html = await rewriter.transform(new Response(source, { headers: { "Content-Type": "text/html; charset=utf-8" } })).text();
  if (stubTag && !hasHead) {
    const doctype = /^\s*(<!doctype[^>]*>)?/i.exec(html)![0].length;
    html = html.slice(0, doctype) + stubTag + html.slice(doctype);
  }
  return html;
}

/** Loads a vendored shared part's bytes or stream from static assets (or the blob store for large engines). */
async function loadSharedPart(
  platform: Platform,
  origin: string,
  partPath: string
): Promise<Uint8Array | ReadableStream<Uint8Array> | null> {
  const part = sharedParts()[partPath];
  if (!part) return null;
  if (part.at) {
    const res = await platform.assets(new Request(new URL(part.at, origin)));
    if (res.ok && res.body) return res.body;
    await res.body?.cancel();
    if (part.sha256) {
      const got = await platform.blobs?.()?.get(part.sha256);
      if (got) return got.body;
    }
    return null;
  }
  const file = await sharedText(platform, origin, partPath);
  if (!file) return null;
  return new Uint8Array(await file.arrayBuffer());
}

/** Picks an unused path under `erga/` for the offline stub so user-owned files are never overwritten or duplicated. */
function pickStubRel(docFiles: ReadonlySet<string>): string {
  if (!docFiles.has("erga/offline.js")) return "erga/offline.js";
  if (!docFiles.has("erga/erga-offline.js")) return "erga/erga-offline.js";
  for (let n = 2; ; n++) {
    const candidate = `erga/erga-offline-${n}.js`;
    if (!docFiles.has(candidate)) return candidate;
  }
}

/** Plain-text error response with private no-store and account-isolation headers for export routes. */
export function exportPlain(body: string, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      [OWN_ACCOUNT]: "1",
      ...extra,
    },
  });
}

/** Standard attachment response headers for document export endpoints (`export.zip` and `export.pdf`). */
export function exportHeaders(contentType: string, disposition: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Content-Disposition": disposition,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Vary: "Cookie, Authorization",
    [OWN_ACCOUNT]: "1",
  };
}

/**
 * Shared method check, read authorization (signed-in reader, doc token, signed-out `/_home`, signed-out share link),
 * and snapshot lookup for `GET|HEAD /d/<id>/export.{zip,pdf}`.
 */
export async function authorizeExport(request: Request, id: string, session: Session | null, platform: Platform) {
  if (request.method != "GET" && request.method != "HEAD") return exportPlain("Method not allowed", 405, { Allow: "GET, HEAD" });
  if (!ID.test(id)) return exportPlain("Not found", 404);
  const doc = await platform.directory.get(id);
  if (!doc) return exportPlain("Not found", 404);
  let edits = false;
  if (session) {
    const role = await platform.directory.access(whoOf(session), doc);
    if (!role) return exportPlain("Not allowed", 403);
    edits = roleMay(role, "edit");
  } else {
    if (doc.owner != HOME_OWNER && !(await reads(platform, request, doc.id))) return exportPlain("Sign in first", 401);
  }
  const all = await platform.docs.snapshot({ id: doc.id, owner: doc.owner });
  if (!all) return exportPlain("Not found", 404);
  // (Who may only read exports no file for editors only: document/model/editors-only.ts.)
  return { doc, snap: edits ? all : { ...all, files: readersFiles(all.files) } };
}

/**
 * `GET|HEAD /d/<id>/export.zip`: authorizes the caller (signed-in reader or signed-out `/_home` / share-link reader),
 * reads the document's live snapshot, vendors only referenced `/erga/` parts, rewrites links for offline opening, and
 * streams `<slug>.zip` as an attachment. Never includes comments or version history.
 */
export async function serveExportZip(
  request: Request,
  url: URL,
  id: string,
  session: Session | null,
  platform: Platform
): Promise<Response> {
  const auth = await authorizeExport(request, id, session, platform);
  if (auth instanceof Response) return auth;
  const { doc, snap } = auth;

  const slug = folderSlug(doc.slug);
  const headers = exportHeaders("application/zip", `attachment; filename="${slug}.zip"`);
  if (request.method == "HEAD") return new Response(null, { status: 200, headers });

  // Separate text files from binary/blob entries (snap.files keys are raw paths, not URL-encoded).
  const docFiles = new Set<string>();
  const textFiles: Record<string, string> = {};
  const rawEntries: { path: string; data: Uint8Array | { hash: string; size: number; at: number } }[] = [];
  for (const [rawPath, data] of Object.entries(snap.files)) {
    const path = cleanPath(rawPath);
    if (!path || ignored(path) || /[\0\\]|^[a-zA-Z]:/.test(path)) continue;
    docFiles.add(path);
    if (typeof data == "string") textFiles[path] = data;
    else if (data instanceof Uint8Array || isBlobRef(data)) rawEntries.push({ path, data });
  }

  const knownShared = new Set<string>([...Object.keys(sharedParts()), ...Object.keys(LIBRARIES).filter((k) => k != "room.js")]);
  const sharedTextCache = new Map<string, string | null>();
  const readSharedText = async (p: string): Promise<string | null> => {
    if (sharedTextCache.has(p)) return sharedTextCache.get(p)!;
    const res = await sharedText(platform, url.origin, p);
    const txt = res ? await res.text() : null;
    sharedTextCache.set(p, txt);
    return txt;
  };

  const sharedList = await collectSharedParts(textFiles, knownShared, readSharedText);
  const apis = detectErgaApis(textFiles);
  const needStub = apis.erga || apis.llm;
  const stubRel = needStub ? pickStubRel(docFiles) : null;
  const docAddress = addressOf(doc);
  const blobs = platform.blobs?.() ?? null;
  const entries: ZipStreamEntry[] = [];

  // 1. Document text files (rewritten for offline use where HTML/CSS/JS/SVG).
  for (const path of Object.keys(textFiles).sort()) {
    const raw = textFiles[path];
    let out = raw;
    if (isHtmlPath(path)) {
      const stubPath = stubRel ? `${ergaPrefixFor(path)}${stubRel.slice("erga/".length)}` : null;
      out = await rewriteOfflineHtml(raw, {
        filePath: path,
        docFiles,
        docAddress,
        index: snap.index,
        knownShared,
        stubPath,
        stubErga: apis.erga,
        stubLlm: apis.llm,
      });
    } else if (isCssPath(path)) {
      out = rewriteOfflineCss(raw, path, knownShared);
    } else if (isJsPath(path)) {
      out = rewriteOfflineJs(raw, path, knownShared);
    } else if (isSvgPath(path)) {
      out = rewriteOfflineSvg(raw, path, knownShared);
    }
    entries.push({ name: `${slug}/${path}`, data: out });
  }

  // 2. Document binary files and R2 blobs (streamed directly when available).
  for (const { path, data } of rawEntries.sort((a, b) => a.path.localeCompare(b.path))) {
    if (data instanceof Uint8Array) {
      entries.push({ name: `${slug}/${path}`, data });
    } else {
      const hash = data.hash;
      entries.push({
        name: `${slug}/${path}`,
        data: async () => {
          const got = await blobs?.get(hash);
          if (!got) throw new Error(`Missing blob ${hash} for ${path}`);
          return got.body;
        },
      });
    }
  }

  // 3. Vendored `/erga/` shared parts (skipping any path the document already owns).
  const manifest = assetManifest();
  for (const partPath of sharedList) {
    const zipRel = `erga/${partPath}`;
    if (docFiles.has(zipRel)) continue;
    if (partPath == "text.js") {
      entries.push({ name: `${slug}/${zipRel}`, data: ASKS_FOR_TEXT });
      continue;
    }
    if (partPath in LIBRARIES) {
      const libName = LIBRARIES[partPath];
      const builtPath = manifest?.files[libName];
      if (!builtPath) continue;
      const chunkDeps = manifest?.deps[libName] ?? [];
      entries.push({
        name: `${slug}/${zipRel}`,
        data: async () => {
          const res = await platform.assets(new Request(new URL(builtPath, url.origin)));
          if (!res.ok) {
            await res.body?.cancel();
            throw new Error(`Missing shared library ${builtPath}`);
          }
          let js = await res.text();
          for (const dep of chunkDeps) {
            const base = dep.split("/").pop()!;
            js = js.replaceAll(dep, `./${base}`);
          }
          return js;
        },
      });
      for (const dep of chunkDeps) {
        const base = dep.split("/").pop()!;
        const depRel = `erga/${base}`;
        if (docFiles.has(depRel)) continue;
        entries.push({
          name: `${slug}/${depRel}`,
          data: async () => {
            const res = await platform.assets(new Request(new URL(dep, url.origin)));
            if (!res.ok) {
              await res.body?.cancel();
              throw new Error(`Missing library chunk ${dep}`);
            }
            return new Uint8Array(await res.arrayBuffer());
          },
        });
      }
      continue;
    }

    if (sharedTextCache.has(partPath)) {
      const cached = sharedTextCache.get(partPath);
      if (cached == null) continue;
      const rewritten = isCssPath(partPath)
        ? rewriteOfflineCss(cached, zipRel, knownShared)
        : isJsPath(partPath)
          ? rewriteOfflineJs(cached, zipRel, knownShared)
          : cached;
      entries.push({ name: `${slug}/${zipRel}`, data: rewritten });
      continue;
    }

    entries.push({
      name: `${slug}/${zipRel}`,
      data: async () => {
        const loaded = await loadSharedPart(platform, url.origin, partPath);
        if (!loaded) throw new Error(`Missing shared part ${partPath}`);
        return loaded;
      },
    });
  }

  // 4. Optional offline stub and ES-module README.
  if (stubRel) entries.push({ name: `${slug}/${stubRel}`, data: OFFLINE_STUB_JS });
  if (apis.modules && !docFiles.has("README.txt")) entries.push({ name: `${slug}/README.txt`, data: MODULE_README });

  return new Response(streamZip(entries), { status: 200, headers });
}
