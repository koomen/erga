// Untrusted postMessage contract between the viewer/editor shell (client/) and a document's iframe (pages origin).
// Every message coming from a document frame is untrusted: a document's own script runs in the same origin and can
// post any object. Plain TypeScript only (zero Effect) so browser bundles stay small and pay 0 KB for server libraries.
//
// `FromPage` names every message a document frame may send to the shell; `decodeFromPage(raw)` validates and bounds
// every field (finite numbers, bounded strings, safe URL schemes and relative HTML paths) or returns null.
// `ToPage` names every message the shell may send to the document frame.

import type { Pending } from "../room/socket";
import type { EditMode } from "./mode";
import { endsOf } from "./opens";
import type { ToolAsk } from "./reader";

/** Keyboard shortcut reported from the document frame. */
export interface PageKeys {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * A problem reported by the document frame: a resource failed to load, an uncaught script error, or (`source`) what
 * the page's own script says is wrong in a file that it typesets (a paper's main.typ), at a line of that file.
 */
export type PageProblem =
  | { kind: "resource"; tag: string; url: string }
  | { kind: "script"; message: string; file: string; line: number; stack?: string }
  | { kind: "source"; message: string; file: string; line: number };

/** Caret and selection context reported by the page editor for agent prompts and feedback. */
export interface PageContext {
  line: number;
  endLine: number;
  selected?: string;
  lineText: string;
  near: { html: string; htmlFrom: number; line: number; column: number };
}

/** A file dropped or pasted onto the page, awaiting upload by the shell. */
export interface PageUploadFile {
  file: File;
  path: string;
  noPlace?: string;
}

/** The page's canvas backdrop description, rendered behind the frame by the viewer band. */
export interface PageCanvas {
  image?: unknown;
  color?: unknown;
  size?: unknown;
  position?: unknown;
  repeat?: unknown;
  x?: unknown;
  y?: unknown;
  w?: unknown;
  h?: unknown;
  tile?: unknown;
  fixed?: unknown;
  zoom?: unknown;
  files?: unknown[];
}

/** Untrusted messages sent from a document iframe to the viewer/editor shell. */
export type FromPage =
  | { type: "erga-hello"; deep: boolean }
  | { type: "erga-nav"; path: string }
  /** The page's head: its <title> and icon (the tab's), and its name (its first h1, else its <title>, else its first heading: "" if none) for the last crumb. */
  | { type: "erga-head"; title: string; icon: string; name: string }
  | { type: "erga-hash"; hash: string; push: boolean }
  | { type: "erga-go"; url: string; tab?: "new" }
  | { type: "erga-seat"; seat: "below" | "whole" | "under"; early: boolean }
  | { type: "erga-scroll"; y: number; sx: number; sy: number }
  | { type: "erga-canvas"; canvas: PageCanvas | null }
  | { type: "erga-band"; color: string }
  | { type: "erga-placed"; keep: string | number }
  | { type: "erga-problem"; problem: PageProblem; base: string }
  | { type: "erga-steps"; on: boolean }
  | { type: "erga-save"; at: "saved" | "saving" | "error" }
  | { type: "erga-reload"; reason: string }
  | { type: "erga-key"; keys: PageKeys }
  | { type: "erga-press" }
  /** The editor came on the page, or went off it (page-runtime/room/frame.ts). */
  | { type: "erga-on"; on: boolean }
  | { type: "erga-alert"; raw: Record<string, unknown> }
  | { type: "erga-upload"; files: PageUploadFile[]; point?: { x: number; y: number } }
  | { type: "erga-uploads-ask" }
  | { type: "erga-upload-act"; path: string; action: string }
  | { type: "erga-pointer"; x: number; y: number; tap: boolean; toolbar: boolean }
  /** The person in the page: a key, an edit, a focus; or reading it (`read`: a scroll, the wheel, a touch, a press), at most every few seconds. */
  | { type: "erga-activity"; kind: "focus" | "key" | "edit" | "read"; keys?: PageKeys }
  | { type: "erga-context"; path: string; context: PageContext }
  | { type: "erga-typed"; text: string }
  | { type: "erga-open"; path: string }
  /** The endings of the files of its folder that the page opens in its own editor (contracts/page/opens.ts). */
  | { type: "erga-opens"; ends: string[] }
  /** A row of keys of the page's own shows over a phone's keyboard (ergaEditor.keys): the agent's button steps aside. */
  | { type: "erga-keys"; on: boolean }
  | { type: "erga-pan"; dx: number; dy: number }
  /**
   * Where the page's content is, px of the page from its top left (shared/browser/zoom.ts, Band): its text, when it is
   * one column (null: it is not), and what its body shows (a deck's slide).
   */
  | { type: "erga-edges"; text: PageEdges | null; slide: PageEdges | null }
  | { type: "erga-zooms"; on: boolean }
  /** Whether the page makes its own PDF (window.ergaPdf), as Export opens: its first item then downloads it, rather than print. */
  | { type: "erga-pdf"; own: boolean }
  | { type: "erga-zoom-key"; dir: 1 | -1 | "reset" }
  | { type: "erga-zoom"; zoom: { step: 1 | -1 } | { by: number }; x?: number; y?: number }
  | { type: "erga-full"; on: boolean }
  | { type: "erga-full-ask" }
  | { type: "erga-edit-key" }
  | { type: "erga-quick-search" }
  | { type: "erga-commenting" }
  | { type: "erga-comment-box"; raw: Record<string, unknown> }
  | { type: "erga-comment-op"; id: number; op: "list"; page?: string }
  | { type: "erga-comment-op"; id: number; op: "resolve" | "reopen"; thread: string }
  | { type: "erga-comment-op"; id: number; op: "seen"; thread: string; replies: string[] }
  /** The editors to mention with "@" in the page's text (shared/browser/mention-state.ts). */
  | { type: "erga-comment-op"; id: number; op: "people" }
  /** A comment's picture's bytes (its id: their sha-256): the shell answers with a Blob. */
  | { type: "erga-comment-op"; id: number; op: "image"; image: string }
  | { type: "erga-keep-page"; id: number; path: string; text: string }
  /** The page asks for itself as the shell served it (`path`: its pathname): page-runtime/room/served.ts. */
  | { type: "erga-served"; id: number; path: string }
  | { type: "erga-llm"; id: number; op: "status" | "ask" | "sign-in"; raw: Record<string, unknown> }
  | { type: "erga-lived"; id: number; result: unknown }
  | { type: "erga-files-done"; id: number; result: "skip" | "restyled" | "reload" }
  | { type: "erga-patch-done"; id: number; result: "patched" | "reload" }
  | { type: "erga-find-open"; selection?: string }
  | { type: "erga-find-type"; text: string }
  | { type: "erga-find-step"; dir: 1 | -1 }
  | { type: "erga-find-state"; query: string; total: number; index: number };

/** Messages sent from the viewer/editor shell to a document iframe. */
export type ToPage =
  | EditMode
  | ToolAsk
  | { type: "erga-passage"; path: string; text: string }
  | { type: "erga-mod"; on: boolean }
  | { type: "erga-out" }
  | { type: "erga-reload-stop" }
  | { type: "erga-notes"; notes: number }
  | { type: "erga-corners"; corners: [number, number] }
  | { type: "erga-alert-act"; key: string; action: string; row?: string }
  | { type: "erga-uploads"; files: unknown[]; landed: string[] }
  | { type: "erga-uploads-of"; files: Record<string, Pending> }
  | { type: "erga-upload-remove"; path: string }
  /** A click in the file tree on a file that the page opens in its own editor: its path in the document. */
  | { type: "erga-open-file"; path: string }
  | { type: "erga-leave" }
  | { type: "erga-focus" }
  | { type: "erga-room"; px: number; inset: unknown }
  | { type: "erga-address"; address: string }
  | { type: "erga-hash"; hash: string }
  | { type: "erga-sync" }
  | { type: "erga-print" }
  /** Export opens: does the page make its own PDF now (a page may set window.ergaPdf after its load)? It says erga-pdf. */
  | { type: "erga-pdf-ask" }
  | { type: "erga-llm-answer"; id: number; answer: unknown }
  | { type: "erga-zoomed"; on: boolean; scale?: number }
  | { type: "erga-zoom-aim"; x: number; y: number; to: number; w: number }
  | { type: "erga-page-zoom"; by: number }
  | { type: "erga-full"; on: boolean }
  | { type: "erga-step-key"; key: "ArrowLeft" | "ArrowRight" | "PageUp" | "PageDown" | "Home" | "End" | " " | "o"; shift: boolean }
  | { type: "erga-warm" }
  | { type: "erga-prefetch" }
  | { type: "erga-files"; id: number; paths: string[]; files: string }
  | { type: "erga-patch"; id: number; page: string; files: string }
  | { type: "erga-comments"; shown: boolean }
  | { type: "erga-comment-height"; card: string; height: number; focus: boolean; words: boolean }
  | { type: "erga-comment-sent"; card: string; thread?: string }
  | { type: "erga-comment-cancel"; card: string; words?: true }
  | { type: "erga-comment-turn"; card: string; thread: string }
  | { type: "erga-comment-answered"; card: string; thread: string }
  | { type: "erga-comment-failed"; card: string; error: string }
  | { type: "erga-comment-op-answer"; id: number; ok: true; result: unknown }
  | { type: "erga-comment-op-answer"; id: number; ok: false; error: string }
  | { type: "erga-keep-page-done"; id: number; ok: boolean }
  | { type: "erga-served-text"; id: number; text: string | null }
  | { type: "erga-find"; query: string; index?: number }
  | { type: "erga-find-step"; dir: 1 | -1 }
  | { type: "erga-find-close" };

// ------------------------------------------------------------------ plain-TS decoders for untrusted FromPage frames

const isObj = (v: unknown): v is Record<string, unknown> => v != null && typeof v == "object" && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v == "number" && Number.isFinite(v);
/**
 * The text file that a page says it draws itself and has its comments on (page-runtime/room/comments-file.ts): a
 * file's path as the frame makes it (filePathOf: an ending, no "..", no backslash, no control character), and never a
 * page's. Of the pages, a page's code lists and adds on its own alone. (Which files are text is the server's to say:
 * for any other it finds no page.)
 */
export const drawnFile = (v: unknown): string | null =>
  typeof v == "string" &&
  v.length <= 300 &&
  /\.[a-z0-9]+$/i.test(v) &&
  !/\.html?$/i.test(v) &&
  !/(^|\/)\.\.?(\/|$)|[\\\x00-\x1f\x7f]|^\//.test(v)
    ? v
    : null;

/** Edges in a page: px from its top left. */
export type PageEdges = { l: number; t: number; r: number; b: number };

/** Edges a page sent: null as it is, undefined when they are no edges. */
function edgesOf(v: unknown): PageEdges | null | undefined {
  if (v === null) return null;
  const e = v as Partial<Record<keyof PageEdges, unknown>> | undefined,
    near = (n: unknown): n is number => num(n) && Math.abs(n) < 100000;
  if (e && near(e.l) && near(e.t) && near(e.r) && near(e.b) && e.r > e.l && e.b >= e.t) return { l: e.l, t: e.t, r: e.r, b: e.b };
  return undefined;
}
const str = (v: unknown, max: number): string | null => (typeof v == "string" ? v.slice(0, max) : null);

/** Validates an `erga-nav` path sent by the frame: "" (root page) or a clean document-relative .html path, else null. */
export function validNavPath(path: unknown): string | null {
  if (typeof path != "string" || path.length > 1000) return null;
  if (!path) return "";
  if (!/\.html$/i.test(path) || /[\\?#\x00-\x1f\x7f]/.test(path)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (/[\\?#\x00-\x1f\x7f]/.test(decoded)) return null;
  const bad = (s: string) => s.split("/").some((p) => !p || p == ".." || p.startsWith(".") || p == "node_modules");
  if (bad(path) || bad(decoded)) return null;
  return path;
}

/** Decodes keyboard shortcut fields sent by an untrusted frame, or null. */
export function decodePageKeys(sent: unknown): PageKeys | null {
  if (!isObj(sent) || typeof sent.key != "string" || sent.key.length > 30) return null;
  return {
    key: sent.key,
    metaKey: !!sent.metaKey,
    ctrlKey: !!sent.ctrlKey,
    shiftKey: !!sent.shiftKey,
    altKey: !!sent.altKey,
  };
}

/** Decodes an untrusted `erga-problem` payload, or null. */
export function decodePageProblem(m: Record<string, unknown>): { problem: PageProblem; base: string } | null {
  // (The page's folder, on the pages origin: a path, never an address of its own. "0/", ".evil.example/" or
  // "//evil.example/" after the origin would name another server: oracle-layout, 2026-12-11. No control characters: the
  // address parser drops a tab or a newline, and "/<tab>/evil.example/" is "//evil.example/".)
  if (!isObj(m.problem) || typeof m.base != "string" || !/^\/(?![/\\])[^\x00-\x1f\x7f]*$/.test(m.base)) return null;
  const p = m.problem;
  const base = m.base.slice(0, 2000);
  if (p.kind == "resource") {
    const tag = str(p.tag, 50),
      url = str(p.url, 2000);
    if (!tag || !url) return null;
    return { problem: { kind: "resource", tag, url }, base };
  }
  if (p.kind == "source") {
    const message = str(p.message, 500),
      file = str(p.file, 2000);
    if (!message || !file) return null;
    return { problem: { kind: "source", message, file, line: num(p.line) ? p.line : 0 }, base };
  }
  if (p.kind == "script") {
    const message = str(p.message, 500);
    if (message == null) return null;
    const stack = str(p.stack, 4000);
    return {
      problem: {
        kind: "script",
        message,
        file: str(p.file, 2000) ?? "",
        line: num(p.line) ? p.line : 0,
        ...(stack != null ? { stack } : {}),
      },
      base,
    };
  }
  return null;
}

/** Decodes an untrusted `erga-context` payload, or null. */
export function decodePageContext(m: Record<string, unknown>): { path: string; context: PageContext } | null {
  if (typeof m.path != "string" || m.path.length >= 1000 || !isObj(m.context)) return null;
  const ctx = m.context;
  const near = ctx.near;
  if (
    !num(ctx.line) ||
    !num(ctx.endLine) ||
    typeof ctx.lineText != "string" ||
    !isObj(near) ||
    typeof near.html != "string" ||
    !num(near.htmlFrom) ||
    !num(near.line) ||
    !num(near.column)
  )
    return null;
  return {
    path: m.path,
    context: {
      line: Math.max(1, Math.floor(ctx.line)),
      endLine: Math.max(1, Math.floor(ctx.endLine)),
      ...(typeof ctx.selected == "string" ? { selected: ctx.selected.slice(0, 4100) } : {}),
      lineText: ctx.lineText.slice(0, 450),
      near: {
        html: near.html.slice(0, 4100),
        htmlFrom: Math.max(1, Math.floor(near.htmlFrom)),
        line: Math.max(1, Math.floor(near.line)),
        column: Math.max(1, Math.floor(near.column)),
      },
    },
  };
}

/** Decodes an untrusted `erga-upload` payload (up to 50 File items + optional finite drop point). */
export function decodePageUpload(m: Record<string, unknown>): { files: PageUploadFile[]; point?: { x: number; y: number } } {
  const list = (Array.isArray(m.files) ? m.files : []).slice(0, 50);
  const files: PageUploadFile[] = [];
  for (const item of list) {
    if (!isObj(item) || !(item.file instanceof File) || typeof item.path != "string") continue;
    files.push({
      file: item.file,
      path: item.path.slice(0, 500),
      ...(typeof item.noPlace == "string" ? { noPlace: item.noPlace.slice(0, 300) } : {}),
    });
  }
  const at = isObj(m.point) ? m.point : null;
  const point = at && num(at.x) && num(at.y) ? { x: Math.round(at.x), y: Math.round(at.y) } : undefined;
  return point ? { files, point } : { files };
}

/**
 * Validates and decodes one untrusted `MessageEvent.data` payload from a document frame into a typed `FromPage`
 * message, or returns null when the type is unknown or any required field fails validation.
 */
export function decodeFromPage(raw: unknown): FromPage | null {
  if (!isObj(raw) || typeof raw.type != "string") return null;
  switch (raw.type) {
    case "erga-hello":
      return { type: "erga-hello", deep: raw.deep === true };
    case "erga-nav": {
      const path = validNavPath(raw.path);
      return path != null ? { type: "erga-nav", path } : null;
    }
    case "erga-head": {
      const title = typeof raw.title == "string" ? raw.title.slice(0, 300) : "";
      const rawIcon = typeof raw.icon == "string" ? raw.icon : "";
      const icon =
        rawIcon && /^(https?:\/\/|data:image\/)/i.test(rawIcon) && !/[\x00-\x1f\x7f]/.test(rawIcon) && rawIcon.length < 100_000
          ? rawIcon
          : "";
      const name = typeof raw.name == "string" ? raw.name.replace(/\s+/g, " ").trim().slice(0, 120) : "";
      return { type: "erga-head", title, icon, name };
    }
    case "erga-hash": {
      const hash = raw.hash;
      if (typeof hash != "string" || (hash && hash[0] != "#") || hash.length > 1000) return null;
      return { type: "erga-hash", hash, push: raw.push === true };
    }
    case "erga-go": {
      const url = typeof raw.url == "string" ? raw.url : "";
      if (!/^https?:\/\//i.test(url) || /[\x00-\x1f\x7f]/.test(url) || url.length > 4000) return null;
      return { type: "erga-go", url, ...(raw.tab == "new" ? { tab: "new" as const } : {}) };
    }
    case "erga-seat": {
      const seat = raw.seat == "below" ? "below" : raw.seat == "whole" ? "whole" : "under";
      return { type: "erga-seat", seat, early: raw.early === true };
    }
    case "erga-scroll": {
      const sx = num(raw.sx) ? raw.sx : 0;
      const sy = num(raw.sy) ? raw.sy : 0;
      const y = num(raw.y) ? Math.max(0, Math.round(raw.y)) : Math.max(0, Math.round(sy));
      return { type: "erga-scroll", y, sx, sy };
    }
    case "erga-canvas":
      return { type: "erga-canvas", canvas: isObj(raw.canvas) ? (raw.canvas as PageCanvas) : null };
    case "erga-band": {
      if (
        typeof raw.color != "string" ||
        raw.color.length > 200 ||
        /[\\'"`;{}<>@\x00-\x1f\x7f]|\/\*|(?:url|image-set|image|src|cross-fade|expression|element)\s*\(/i.test(raw.color)
      )
        return null;
      return { type: "erga-band", color: raw.color };
    }
    case "erga-placed":
      if (typeof raw.keep == "string") return raw.keep.length <= 1000 ? { type: "erga-placed", keep: raw.keep } : null;
      if (num(raw.keep)) return { type: "erga-placed", keep: raw.keep };
      return null;
    case "erga-problem": {
      const decoded = decodePageProblem(raw);
      return decoded ? { type: "erga-problem", ...decoded } : null;
    }
    case "erga-steps":
      return { type: "erga-steps", on: raw.on === true };
    case "erga-save":
      if (raw.at === "saved" || raw.at === "saving" || raw.at === "error") return { type: "erga-save", at: raw.at };
      return null;
    case "erga-reload":
      return { type: "erga-reload", reason: typeof raw.reason == "string" ? raw.reason.slice(0, 120) : "" };
    case "erga-key": {
      const keys = decodePageKeys(raw.keys);
      return keys ? { type: "erga-key", keys } : null;
    }
    case "erga-press":
      return { type: "erga-press" };
    case "erga-on":
      return { type: "erga-on", on: raw.on === true };
    case "erga-alert":
      return { type: "erga-alert", raw };
    case "erga-upload":
      return { type: "erga-upload", ...decodePageUpload(raw) };
    case "erga-uploads-ask":
      return { type: "erga-uploads-ask" };
    case "erga-upload-act":
      if (typeof raw.path == "string" && typeof raw.action == "string")
        return { type: "erga-upload-act", path: raw.path.slice(0, 500), action: raw.action.slice(0, 20) };
      return null;
    case "erga-pointer":
      if (num(raw.x) && num(raw.y))
        return { type: "erga-pointer", x: raw.x, y: raw.y, tap: raw.tap === true, toolbar: raw.toolbar === true };
      return null;
    case "erga-activity": {
      if (raw.kind !== "focus" && raw.kind !== "key" && raw.kind !== "edit" && raw.kind !== "read") return null;
      const keys = raw.kind == "key" ? decodePageKeys(raw.keys) : null;
      return { type: "erga-activity", kind: raw.kind, ...(keys ? { keys } : {}) };
    }
    case "erga-context": {
      const decoded = decodePageContext(raw);
      return decoded ? { type: "erga-context", ...decoded } : null;
    }
    case "erga-typed":
      if (typeof raw.text == "string" && raw.text) return { type: "erga-typed", text: raw.text.slice(0, 200) };
      return null;
    case "erga-open":
      if (typeof raw.path == "string" && raw.path.length < 1000) return { type: "erga-open", path: raw.path };
      return null;
    case "erga-opens":
      return { type: "erga-opens", ends: endsOf(raw.ends) };
    case "erga-keys":
      return { type: "erga-keys", on: raw.on === true };
    case "erga-pan":
      if (num(raw.dx) && num(raw.dy) && Math.abs(raw.dx) < 5000 && Math.abs(raw.dy) < 5000)
        return { type: "erga-pan", dx: raw.dx, dy: raw.dy };
      return null;
    case "erga-zooms":
      return { type: "erga-zooms", on: raw.on === true };
    case "erga-pdf":
      return { type: "erga-pdf", own: raw.own === true };
    case "erga-edges": {
      const text = edgesOf(raw.text),
        slide = edgesOf(raw.slide);
      return text === undefined || slide === undefined ? null : { type: "erga-edges", text, slide };
    }
    case "erga-zoom-key":
      if (raw.dir === 1 || raw.dir === -1 || raw.dir === "reset") return { type: "erga-zoom-key", dir: raw.dir };
      return null;
    case "erga-zoom": {
      if (!isObj(raw.zoom)) return null;
      const z = raw.zoom;
      const zoom = z.step === 1 || z.step === -1 ? { step: z.step as 1 | -1 } : num(z.by) && z.by > 0.1 && z.by < 10 ? { by: z.by } : null;
      if (!zoom) return null;
      const coords = num(raw.x) && num(raw.y) ? { x: raw.x, y: raw.y } : {};
      return { type: "erga-zoom", zoom, ...coords };
    }
    case "erga-full":
      if (typeof raw.on == "boolean") return { type: "erga-full", on: raw.on };
      return null;
    case "erga-full-ask":
      return { type: "erga-full-ask" };
    case "erga-edit-key":
      return { type: "erga-edit-key" };
    case "erga-quick-search":
      return { type: "erga-quick-search" };
    case "erga-commenting":
      return { type: "erga-commenting" };
    case "erga-comment-box":
      return { type: "erga-comment-box", raw };
    case "erga-comment-op": {
      const { id, op, thread, replies, image } = raw;
      if (!num(id)) return null;
      const base = { type: "erga-comment-op", id } as const;
      if (op === "list") {
        const page = drawnFile(raw.page);
        return { ...base, op, ...(page ? { page } : {}) };
      }
      if (op === "people") return { ...base, op };
      if (op === "image" && typeof image == "string" && /^[0-9a-f]{64}$/.test(image)) return { ...base, op, image };
      const valid = (v: unknown): v is string => typeof v == "string" && v.length > 0 && v.length <= 100;
      if (!valid(thread)) return null;
      if (op === "resolve" || op === "reopen") return { ...base, op, thread };
      if (op === "seen" && Array.isArray(replies) && replies.length && replies.length <= 100 && [...replies].every(valid))
        return { ...base, op, thread, replies };
      return null;
    }
    case "erga-keep-page": {
      if (!num(raw.id) || typeof raw.text != "string" || raw.text.length > 2_000_000) return null;
      const path = validNavPath(raw.path);
      return path ? { type: "erga-keep-page", id: raw.id, path, text: raw.text } : null;
    }
    case "erga-served":
      return num(raw.id) && typeof raw.path == "string" && raw.path.startsWith("/") && raw.path.length <= 2048
        ? { type: "erga-served", id: raw.id, path: raw.path }
        : null;
    case "erga-llm":
      if (num(raw.id) && (raw.op === "status" || raw.op === "ask" || raw.op === "sign-in"))
        return { type: "erga-llm", id: raw.id, op: raw.op, raw };
      return null;
    case "erga-lived":
      if (num(raw.id)) return { type: "erga-lived", id: raw.id, result: raw.result };
      return null;
    case "erga-files-done":
      if (num(raw.id))
        return {
          type: "erga-files-done",
          id: raw.id,
          result: raw.result === "skip" || raw.result === "restyled" ? raw.result : "reload",
        };
      return null;
    case "erga-patch-done":
      if (num(raw.id)) return { type: "erga-patch-done", id: raw.id, result: raw.result === "patched" ? "patched" : "reload" };
      return null;
    case "erga-find-open": {
      const sel = typeof raw.selection == "string" && raw.selection ? raw.selection.slice(0, 200) : undefined;
      return sel ? { type: "erga-find-open", selection: sel } : { type: "erga-find-open" };
    }
    case "erga-find-type":
      return typeof raw.text == "string" && raw.text ? { type: "erga-find-type", text: raw.text.slice(0, 100) } : null;
    case "erga-find-step":
      return raw.dir === 1 || raw.dir === -1 ? { type: "erga-find-step", dir: raw.dir } : null;
    case "erga-find-state":
      if (typeof raw.query == "string" && num(raw.total) && num(raw.index))
        return {
          type: "erga-find-state",
          query: raw.query.slice(0, 500),
          total: Math.max(0, Math.min(5000, Math.floor(raw.total))),
          index: Math.max(-1, Math.min(4999, Math.floor(raw.index))),
        };
      return null;
    default:
      return null;
  }
}
