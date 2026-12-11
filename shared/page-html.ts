// A document's page as its pages origin serves it (server/documents/pages-origin.ts), to readers and editors alike:
// its own HTML as written, with first in its <head> the viewer's script (server/pages/reader.ts), and, for whoever may
// edit, the scripts below. The page loads once: going into the editor loads the editor's half into it
// (page-runtime/room/frame.ts), which checks the page was made from the text it has (sourceDigest) and ties the page to
// a parse of that text (page-runtime/room/mirror.ts). Pure: the server makes the page with it, and the editor reads it
// back.
//
// Each script here goes in as a <script data-erga>: the editor's additions, which the editor's patch (page-runtime/room/mirror.ts) leaves be.

import { LIBRARIES, SHARED_PREFIX } from "./assets";

/** What the script needs: the viewer's origin, where the document's files are, its public address, and its text's digest. */
export interface ReaderConfig {
  /** The viewer's origin (the pass names it): the only one it talks to. */
  shell: string;
  /** The path the document's files are under on this origin: /<owner>/<slug>/ or /_home/. */
  prefix: string;
  /** The digest of the text the page was made from (shared/page-html.ts, sourceDigest): the editor checks it has the same. */
  src: string;
  /** The document's public address (https://<host>/<owner>/<slug> or https://<host>/_home): given synchronously at boot and updated on live renames (erga-address). */
  address: string;
  /** Whether this origin belongs exclusively to this document (so IndexedDB Yjs replicas may be kept offline). */
  worker: boolean;
  /**
   * For whoever may edit: room sync (at its address, /erga/room.js) with its build and chunks to preload, the text
   * editor's build and chunks (`text`: preloaded on a page that takes typing), the integrity of every script of Erga's the page may load, and Erga's page tools
   * (tools.js: the agent's view_page and the live page's tools). `fonts`: the stylesheet of the typeface of Erga's
   * controls (Erga Inter), which the editor links as it starts.
   */
  editor?: {
    src: string;
    integrity: string;
    preload: string[];
    text: string[];
    map: Record<string, string>;
    tools: { src: string; integrity: string; preload: string[] };
    fonts: string;
  };
}

/** A digest of a page's text (cyrb53), which the editor compares with its own text's: the page was made from the same. */
export function sourceDigest(src: string): string {
  let h1 = 0xdeadbeef,
    h2 = 0x41c6ce57;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ":" + src.length.toString(36);
}

/** Finds the first open tag `<name...>` outside HTML comments, returning its end index, or -1. */
function findOpenTagEnd(html: string, tag: "head" | "html"): number {
  const re = new RegExp(`<!--(?:[\\s\\S]*?-->|[\\s\\S]*$)|<${tag}(?:\\s[^>]*)?>`, "gi");
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (!m[0].startsWith("<!--")) return m.index + m[0].length;
  }
  return -1;
}

/**
 * `inject` at the top of the page's <head>: just inside its <head> tag, else in a <head> of its own just inside <html>,
 * else after the doctype (so the page keeps its mode), else first. The parser puts it in the head in each case, before
 * anything of the page's own.
 */
export function insertHead(html: string, inject: string): string {
  const headEnd = findOpenTagEnd(html, "head");
  if (headEnd >= 0) return html.slice(0, headEnd) + inject + html.slice(headEnd);
  const htmlEnd = findOpenTagEnd(html, "html");
  if (htmlEnd >= 0) return html.slice(0, htmlEnd) + `<head>${inject}</head>` + html.slice(htmlEnd);
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? doctype[0] + inject + html.slice(doctype[0].length) : inject + html;
}

/** The mark the editor puts on each text block's element while it edits (page-runtime/room/core.ts). */
export const TEXT_ATTR = "data-erga-text";
/** Where a press is the editor's: in a text block that takes edits, not in a widget or a form field. */
export const GUARD_TEXT = `[${TEXT_ATTR}]`;
export const GUARD_NOT_TEXT = '.erga-locked, [data-erga-noedit], [contenteditable="false"], input, textarea, select, button';
/** What keeps the browser's own press (a link, a form field, an editable part the page made itself, a video's controls). */
export const GUARD_INTERACTIVE =
  'a[href], button, input, textarea, select, label, summary, video, audio, iframe, [tabindex], [draggable="true"], [contenteditable]:not([contenteditable="false"]):not(body)';
/** The cursors that say a drag here moves the page. */
export const GUARD_GRAB = "^(grab|grabbing|move|all-scroll)$";
/** The press, its moves and its release, for the mouse, a pen and a touch. */
export const GUARD_DOWN = ["pointerdown", "mousedown", "touchstart"];
export const GUARD_MOVE = ["pointermove", "mousemove", "touchmove"];
export const GUARD_UP = ["pointerup", "pointercancel", "mouseup", "touchend", "touchcancel"];
/** The release that ends a press: a mouse's (a pen's and a tap's come as mouse events too, last), or a touch's. */
export const GUARD_END = ["mouseup", "touchend", "touchcancel"];

/**
 * A page imports Erga's libraries by their path alone (<script type="module" src="/erga/steps.js">: shared/assets.ts,
 * LIBRARIES): its text names no server, so a copy of the document works on any. Each server serves its own
 * (serveLibrary), the build its editor runs, on the app's origin and on every document's pages origin: there the path
 * is right as written. A published site on a custom domain has nothing of Erga's: its page as served names them at
 * the app's origin, `shell`. The text the editor reads stays as written.
 */
export const localLibraries = (html: string, shell: string) =>
  html.replace(LIBRARY_SRC, (_whole, before: string, path: string) => before + shell + path);
const LIBRARY_SRC = new RegExp(
  `(<script\\b[^>]*\\bsrc\\s*=\\s*["']?)(${SHARED_PREFIX}(?:${Object.keys(LIBRARIES).join("|").replace(/\./g, "\\.")}))(?=["'\\s>])`,
  "gi"
);

/** A document's page as its pages origin serves it: its text, with Erga's `head` first in its <head> (server/pages/reader.ts). */
export const pageOf = (text: string, head: string) => insertHead(text, head);

/**
 * Erga's head of a page the pages origin made (what `pageOf` put first in its <head>): its scripts and styles, each a
 * <script data-erga> or <style data-erga> whose text holds no closing tag (inline.ts, jsonInScript). Null if it has none.
 */
export function headIn(served: string): string | null {
  const headEnd = findOpenTagEnd(served, "head");
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(served);
  const at = headEnd >= 0 ? headEnd : doctype ? doctype[0].length : 0;
  return (
    /^(?:<script\b[^>]*\bdata-erga\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*\bdata-erga\b[^>]*>[\s\S]*?<\/style>)+/i.exec(
      served.slice(at)
    )?.[0] ?? null
  );
}

/**
 * The text a page the pages origin served was made from (`pageOf`, less Erga's head), if its digest is `digest`. Null
 * if it is no such page. (A page with no <head> of its own has one of Erga's: its text has neither.)
 */
export function textIn(served: string, digest: string): string | null {
  const head = headIn(served);
  if (head == null) return null;
  const at = served.indexOf(head),
    text = served.slice(0, at) + served.slice(at + head.length);
  return [text, text.replace("<head></head>", "")].find((t) => sourceDigest(t) == digest) ?? null;
}

/**
 * The page the pages origin makes from `text`, given Erga's `head` of a page it made from any text of the same document
 * (headIn): the same head, with the new text's digest (the page's editor puts it in the browser's copy, for a reload
 * offline: page-runtime/room/offline-page.ts). Null if the head names no text.
 */
export function pageAgain(head: string, text: string): string | null {
  let replaced = false;
  const next = head.replace(
    /(<script\b(?![^>]*\btype\s*=\s*["']?importmap\b)[^>]*\bdata-erga\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
    (whole, open: string, body: string, close: string) => {
      if (replaced) return whole;
      const updated = body.replace(/([{,]"prefix":"(?:[^"\\]|\\.)*",)"src":"(?:[^"\\]|\\.)*"/, (_, before: string) => {
        replaced = true;
        return `${before}"src":${JSON.stringify(sourceDigest(text))}`;
      });
      return open + updated + close;
    }
  );
  return replaced ? pageOf(text, next) : null;
}
