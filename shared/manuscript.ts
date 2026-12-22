// Manuscript: the hand-editable text of a page, mapped to its source.
//
// A page has two kinds of text. Manuscript is text in vanilla HTML elements
// that roughly match what Markdown can express; everything else (scripts,
// widgets, SVG, strings built at runtime) is app logic and stays out of the
// live editor. The test is mechanical: an element is a *unit* of manuscript
// when a deterministic parse of the source finds it to be a leaf block, that
// is, its content is text and inline elements only, with at least one
// non-whitespace character. Containers (elements with block children) are
// walked into; excluded elements (script, svg, button...) are never units.
// A document opts a part of itself out with the `data-erga-noedit` attribute:
// the element and everything in it are treated like app logic, never
// editable by hand (only by changing the source, say through the agent).
//
// For every unit we record the source range of each of its text nodes, in DOM
// order, so a caret in the rendered page maps to one source offset and an
// edit to the page becomes the smallest character change to the source. The
// mapping is verified at runtime (the DOM text must equal the decoded source
// text), so an element the page's JS created or changed is simply not
// editable. This module is pure and runs in the browser and under bun.

import { openAttrs } from "./html.ts";

// ------------------------------------------------------------------ types

export interface TextRun {
  /** Source range of the text node's raw text. */
  from: number;
  to: number;
  /** Decoded text, exactly as the DOM text node holds it. */
  text: string;
  /** Decoded index k -> offset from `from`; null when the two are identical. Length text.length + 1. */
  map: number[] | null;
  /** False inside script/style/svg/button and other app-logic islands. */
  editable: boolean;
  /** Its text node in the parse: the page editor's binding (page-runtime/room/mirror.ts) ties it to the live one. */
  node: TextNode;
}

export interface Unit {
  /** Index in the unit list. */
  id: number;
  tag: string;
  /** The whole element in source, open tag through close tag. */
  from: number;
  to: number;
  openFrom: number;
  openTo: number;
  /** The element's content: after the open tag, before the close tag. */
  contentFrom: number;
  contentTo: number;
  /** Text nodes in DOM order. */
  runs: TextRun[];
  /** The source-tree element, for inline-stack queries. */
  node: ElementNode;
}

export interface ElementNode {
  kind: "element";
  tag: string;
  from: number;
  openTo: number;
  closeFrom: number;
  to: number;
  selfClosing: boolean;
  children: SourceNode[];
  parent: ElementNode | null;
}
export interface TextNode {
  kind: "text";
  from: number;
  to: number;
  /** Raw text (script, style): no entity decoding. */
  raw: boolean;
}
export type SourceNode = ElementNode | TextNode;

/** Decodes one character reference (`&amp;`, `&#x27;`...), returning it unchanged if it isn't one. */
export type EntityDecoder = (ref: string) => string;

// ------------------------------------------------------------------ element sets

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
  "keygen",
]);
/** Content is text until the matching end tag. */
const RAW_TEXT = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript"]);
/** Like raw text, but character references are decoded. */
const RCDATA = new Set(["textarea", "title"]);
/** Opening one of these closes an open <p>. */
const CLOSES_P = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "dialog",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
/** Phrasing content: lives inside a unit rather than splitting it. */
export const INLINE = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "ins",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
  "img",
  "input",
  "button",
  "select",
  "textarea",
  "label",
  "svg",
  "math",
  "picture",
  "video",
  "audio",
  "canvas",
  "iframe",
  "object",
  "embed",
  "output",
  "progress",
  "meter",
]);
/** App logic: never a unit, and its text is never editable. Rendered non-editable inside units. */
export const ATOMIC = new Set([
  "script",
  "style",
  "template",
  "svg",
  "math",
  "textarea",
  "select",
  "option",
  "optgroup",
  "button",
  "input",
  "iframe",
  "canvas",
  "video",
  "audio",
  "object",
  "noscript",
  "embed",
  "img",
  "picture",
  "progress",
  "meter",
  "xmp",
  "noembed",
  "noframes",
]);
/** Ignored when deciding whether an element is a leaf block. */
export const TRANSPARENT = new Set(["script", "style", "template", "noscript"]);
/** Never units, whatever their content. */
const NEVER_UNIT = new Set([
  "html",
  "head",
  "body",
  "title",
  "meta",
  "link",
  "base",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "colgroup",
  "col",
  "ul",
  "ol",
  "dl",
  "menu",
  "source",
  "track",
  "area",
  "map",
  "datalist",
  "hr",
  "br",
  ...ATOMIC,
]);
/** Text holders: a unit even while empty, so a paragraph you just created can take the caret. */
export const TEXT_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "dt",
  "dd",
  "td",
  "th",
  "figcaption",
  "caption",
  "summary",
  "pre",
  "legend",
]);
/** Marks an element, and everything in it, as not editable by hand. */
export const NO_EDIT_ATTR = "data-erga-noedit";
/** The roles that make any element a control: a press runs it, and its words are no text to type in. */
const CONTROL_ROLES = ["button", "link", "tab", "switch", "checkbox", "radio", "option", "menuitem", "menuitemcheckbox", "menuitemradio"];
/** An element with such a role, as a selector. */
export const CONTROL_ROLE = CONTROL_ROLES.map((role) => `[role="${role}" i]`).join(", ");
const NO_EDIT = new RegExp(
  `\\s(?:(?:${NO_EDIT_ATTR}|data-copy-key)(?=[\\s=/>])|role\\s*=\\s*(["']?)(?:${CONTROL_ROLES.join("|")})\\1(?=[\\s/>]))`,
  "i"
);
/** Outside the prose editor: a no-edit region, a control, or a phrase whose source is in JSON. */
export function noEdit(src: string, el: ElementNode): boolean {
  return NO_EDIT.test(src.slice(el.from, el.openTo));
}
/** Marks an element as a part of its own: its text stays apart from the text around it (see part). */
export const APART_ATTR = "data-erga-apart";
const APART = new RegExp(`\\s${APART_ATTR}(?=[\\s=/>])`, "i");
/** The data-erga attributes that are the page's own words, in its file. The others are the editor's, while it works. */
const PAGE_WORDS = new Set([NO_EDIT_ATTR, APART_ATTR]);
/** A data-erga attribute that is the editor's own, on a live page only: no page's file and no edit has it. */
export const editorsAttr = (name: string): boolean => name.startsWith("data-erga") && !PAGE_WORDS.has(name);
/**
 * The part of the page that holds a unit's text: the nearest element around it, or its own, that is a <figure>, a
 * <figcaption>, or marked data-erga-apart. Null: the page's flow. No key joins the text of two parts (gap).
 */
export function part(src: string, u: Unit): ElementNode | null {
  for (let el: ElementNode | null = u.node; el; el = el.parent)
    if (el.tag == "figure" || el.tag == "figcaption" || APART.test(src.slice(el.from, el.openTo))) return el;
  return null;
}
/**
 * A block that stays the one block it is: a table's cell or caption, and a block that is a part by itself (a figure's
 * caption, a marked title). It joins no other block, Enter breaks its line and does not split it, and it stays when
 * it is empty.
 */
export const fixed = (src: string, u: Unit): boolean => /^(td|th|caption)$/.test(u.tag) || part(src, u) == u.node;
/** Their content is not in the DOM tree the page shows (template) or is dropped. */
const NO_DOM_CONTENT = new Set(["template"]);

// ------------------------------------------------------------------ source tree

/** Parses HTML source into a tree of elements and text nodes with source ranges. Tolerant, like a browser. */
export function parseHtml(src: string): ElementNode {
  const root: ElementNode = {
    kind: "element",
    tag: "#root",
    from: 0,
    openTo: 0,
    closeFrom: src.length,
    to: src.length,
    selfClosing: false,
    children: [],
    parent: null,
  };
  const stack: ElementNode[] = [root];
  const top = () => stack[stack.length - 1];
  const n = src.length;
  let i = 0;
  let textStart = -1;
  let foreign = 0; // depth inside svg/math, where /> self-closes

  const flushText = (to: number) => {
    if (textStart >= 0 && to > textStart) top().children.push({ kind: "text", from: textStart, to, raw: false });
    textStart = -1;
  };
  const closeThrough = (idx: number, closeFrom: number, closeTo: number) => {
    // Elements above idx end where the closing tag begins.
    while (stack.length - 1 > idx) {
      const el = stack.pop()!;
      el.closeFrom = el.to = closeFrom;
      if (el.tag == "svg" || el.tag == "math") foreign--;
    }
    const el = stack.pop()!;
    el.closeFrom = closeFrom;
    el.to = closeTo;
    if (el.tag == "svg" || el.tag == "math") foreign--;
  };
  const findOpen = (tag: string, stopAt?: Set<string>): number => {
    for (let k = stack.length - 1; k > 0; k--) {
      if (stack[k].tag == tag) return k;
      if (stopAt && stopAt.has(stack[k].tag)) return -1;
    }
    return -1;
  };
  const impliedClose = (tag: string, at: number) => {
    if (CLOSES_P.has(tag)) {
      const k = findOpen("p", new Set(["table", "td", "th", "caption", "button", "template", "html"]));
      if (k > 0) closeThrough(k, at, at);
    }
    if (tag == "li") {
      const k = findOpen("li", new Set(["ul", "ol", "menu"]));
      if (k > 0) closeThrough(k, at, at);
    } else if (tag == "dt" || tag == "dd") {
      const k = Math.max(findOpen("dt", new Set(["dl"])), findOpen("dd", new Set(["dl"])));
      if (k > 0) closeThrough(k, at, at);
    } else if (tag == "tr") {
      const k = findOpen("tr", new Set(["table"]));
      if (k > 0) closeThrough(k, at, at);
    } else if (tag == "td" || tag == "th") {
      const k = Math.max(findOpen("td", new Set(["tr", "table"])), findOpen("th", new Set(["tr", "table"])));
      if (k > 0) closeThrough(k, at, at);
    } else if (tag == "thead" || tag == "tbody" || tag == "tfoot") {
      const k = Math.max(
        findOpen("thead", new Set(["table"])),
        findOpen("tbody", new Set(["table"])),
        findOpen("tfoot", new Set(["table"]))
      );
      if (k > 0) closeThrough(k, at, at);
    } else if (tag == "option") {
      if (top().tag == "option") closeThrough(stack.length - 1, at, at);
    } else if (HEADINGS.has(tag) && HEADINGS.has(top().tag)) {
      closeThrough(stack.length - 1, at, at);
    }
  };

  while (i < n) {
    if (src.charCodeAt(i) != 60 /* < */) {
      if (textStart < 0) textStart = i;
      i++;
      continue;
    }
    // A tag, comment or declaration begins, or a lone "<".
    if (src.startsWith("<!--", i)) {
      flushText(i);
      const j = src.indexOf("-->", i + 4);
      i = j < 0 ? n : j + 3;
      continue;
    }
    if (src.startsWith("<!", i) || src.startsWith("<?", i)) {
      flushText(i);
      const j = src.indexOf(">", i + 2);
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (src.startsWith("</", i)) {
      const m = /^<\/([a-zA-Z][^\s/>]*)/.exec(src.slice(i, i + 64));
      if (!m) {
        if (textStart < 0) textStart = i;
        i++;
        continue;
      }
      flushText(i);
      const j = src.indexOf(">", i + 2);
      const closeTo = j < 0 ? n : j + 1;
      const tag = m[1].toLowerCase();
      if (tag != "body" && tag != "html") {
        const k = findOpen(tag);
        if (k > 0) closeThrough(k, i, closeTo);
      }
      i = closeTo;
      continue;
    }
    const m = /^<([a-zA-Z][^\s/>]*)/.exec(src.slice(i, i + 64));
    if (!m) {
      if (textStart < 0) textStart = i;
      i++;
      continue;
    }
    flushText(i);
    const tag = m[1].toLowerCase();
    const isForeign = tag == "svg" || tag == "math";
    // Attributes: names, optional =value with quotes that may contain ">".
    let j = i + m[0].length;
    let selfClosing = false;
    for (;;) {
      while (j < n && /\s/.test(src[j])) j++;
      if (j >= n) break;
      const ch = src[j];
      if (ch == ">") {
        j++;
        break;
      }
      if (ch == "/") {
        if (src[j + 1] == ">") {
          selfClosing = true;
          j += 2;
          break;
        }
        j++;
        continue;
      }
      while (j < n && !/[\s=/>]/.test(src[j])) j++;
      while (j < n && /\s/.test(src[j])) j++;
      if (src[j] == "=") {
        j++;
        while (j < n && /\s/.test(src[j])) j++;
        const q = src[j];
        if (q == '"' || q == "'") {
          const e = src.indexOf(q, j + 1);
          j = e < 0 ? n : e + 1;
        } else {
          while (j < n && !/[\s>]/.test(src[j]) && !((foreign > 0 || isForeign) && src[j] == "/" && src[j + 1] == ">")) j++;
        }
      }
    }
    const openTo = j;
    impliedClose(tag, i);
    const el: ElementNode = {
      kind: "element",
      tag,
      from: i,
      openTo,
      closeFrom: openTo,
      to: openTo,
      selfClosing: false,
      children: [],
      parent: top(),
    };
    top().children.push(el);
    if (VOID.has(tag) || (selfClosing && (foreign > 0 || isForeign))) {
      el.selfClosing = true;
      el.closeFrom = el.to = openTo;
      i = openTo;
      continue;
    }
    stack.push(el);
    if (isForeign) foreign++;
    if (RAW_TEXT.has(tag) || RCDATA.has(tag)) {
      const re = new RegExp(`</${tag}\\s*>`, "ig");
      re.lastIndex = openTo;
      const mm = re.exec(src);
      const closeFrom = mm ? mm.index : n;
      const closeTo = mm ? mm.index + mm[0].length : n;
      if (closeFrom > openTo) el.children.push({ kind: "text", from: openTo, to: closeFrom, raw: RAW_TEXT.has(tag) });
      closeThrough(stack.length - 1, closeFrom, closeTo);
      i = closeTo;
      continue;
    }
    i = openTo;
  }
  flushText(n);
  while (stack.length > 1) {
    const el = stack.pop()!;
    el.closeFrom = el.to = n;
  }
  return root;
}

// ------------------------------------------------------------------ text decoding

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  deg: "°",
  times: "×",
  divide: "÷",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  shy: "­",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  zwj: "‍",
  zwnj: "‌",
  minus: "−",
  plusmn: "±",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  iexcl: "¡",
  iquest: "¿",
  micro: "µ",
  ouml: "ö",
  auml: "ä",
  uuml: "ü",
  Ouml: "Ö",
  Auml: "Ä",
  Uuml: "Ü",
  szlig: "ß",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  aacute: "á",
  ccedil: "ç",
  ntilde: "ñ",
  oacute: "ó",
  iacute: "í",
  uacute: "ú",
  check: "✓",
  hearts: "♥",
  star: "☆",
};

/** A decoder for the common character references; the browser supplies an exact one. */
export const basicDecoder: EntityDecoder = (ref) => {
  const m = /^&(#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]*));?$/i.exec(ref);
  if (!m) return ref;
  if (m[2] || m[3]) {
    const n = m[2] ? parseInt(m[2], 16) : parseInt(m[3], 10);
    return String.fromCodePoint(n > 0 && n <= 0x10ffff ? n : 0xfffd);
  }
  const named = NAMED[m[4]];
  return named != null && ref.endsWith(";") ? named : ref;
};

const ENTITY_RE = /&(?:#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);?/gi;

/**
 * The DOM text for a source text range: character references decoded (unless
 * raw), CR LF normalised to LF, and the newline right after <pre> dropped, as
 * the HTML parser does. Returns the text and its offset map (null if identity).
 */
export function decodeText(
  src: string,
  from: number,
  to: number,
  raw: boolean,
  decode: EntityDecoder,
  dropLeadingNewline = false
): { text: string; map: number[] | null } {
  const s = src.slice(from, to);
  let text = "";
  const map: number[] = [];
  let identity = true;
  const push = (piece: string, srcLen: number, at: number) => {
    // Each decoded character maps to the start of its source piece; the piece's
    // end is the next entry, so map[text.length] is always defined.
    for (let c = 0; c < piece.length; c++) map.push(at);
    text += piece;
    if (piece.length != srcLen) identity = false;
  };
  let i = 0;
  if (dropLeadingNewline) {
    if (s.startsWith("\r\n")) {
      i = 2;
      identity = false;
    } else if (s[0] == "\n" || s[0] == "\r") {
      i = 1;
      identity = false;
    }
  }
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch == 13 /* \r */) {
      const len = s.charCodeAt(i + 1) == 10 ? 2 : 1;
      push("\n", len, i);
      i += len;
      continue;
    }
    if (ch == 38 /* & */ && !raw) {
      ENTITY_RE.lastIndex = i;
      const m = ENTITY_RE.exec(s);
      if (m && m.index == i) {
        const decoded = decode(m[0]);
        if (decoded != m[0]) {
          push(decoded, m[0].length, i);
          i += m[0].length;
          continue;
        }
      }
    }
    map.push(i);
    text += s[i];
    i++;
  }
  map.push(s.length);
  return { text, map: identity ? null : map };
}

// ------------------------------------------------------------------ units

export interface Analysis {
  units: Unit[];
  tree: ElementNode;
}

/** Finds the manuscript units of an HTML document. */
export function analyzeHtml(src: string, decode: EntityDecoder = basicDecoder): Analysis {
  const tree = parseHtml(src);
  return { units: unitsIn(src, tree, decode), tree };
}

/**
 * The units of one element of a parse of `src`: the element itself if it is one, else those in it. Their ids are
 * their places in the list, from `first`. A caller that kept a child's entire subtree can reuse its decoded runs.
 * Recheck the ancestors and classification first. The caller updates reused units' positions and ids.
 */
export function unitsIn(
  src: string,
  el: ElementNode,
  decode: EntityDecoder = basicDecoder,
  first = 0,
  reuse?: (child: ElementNode) => Unit | undefined
): Unit[] {
  const units: Unit[] = [];
  let excluded = false;
  for (let a: ElementNode | null = el; a; a = a.parent) if (ATOMIC.has(a.tag) || (a.tag != "#root" && noEdit(src, a))) excluded = true;
  const isUnit = (e: ElementNode, out: boolean) => !out && !NEVER_UNIT.has(e.tag) && e.tag != "#root" && classify(src, e) == "unit";
  const visit = (e: ElementNode, out: boolean, from = 0) => {
    for (const child of e.children) {
      if (child.kind != "element" || child.from < from) continue;
      const childExcluded = out || ATOMIC.has(child.tag) || noEdit(src, child);
      if (isUnit(child, childExcluded)) {
        units.push(reuse?.(child) ?? makeUnit(src, child, first + units.length, decode));
        continue;
      }
      const head = childExcluded ? null : headOf(src, child);
      if (head) {
        units.push(makeUnit(src, child, first + units.length, decode, head.from));
        visit(child, childExcluded, head.from);
        continue;
      }
      if (!NO_DOM_CONTENT.has(child.tag)) visit(child, childExcluded);
    }
  };
  if (isUnit(el, excluded)) return [makeUnit(src, el, first, decode)];
  const head = excluded ? null : headOf(src, el);
  if (head) {
    units.push(makeUnit(src, el, first, decode, head.from));
    visit(el, excluded, head.from);
    return units;
  }
  if (!NO_DOM_CONTENT.has(el.tag)) visit(el, excluded);
  return units;
}

/**
 * A list item's text before the list nested in it (`<li>Two<ul>…</ul></li>`) is a unit of its own: it ends where the
 * first block in the item starts. Returns that block, or null if the item has no such text (or isn't an item).
 */
function headOf(src: string, el: ElementNode): ElementNode | null {
  if (el.tag != "li") return null;
  let text = false;
  for (const c of el.children) {
    if (c.kind == "text") {
      if (/\S/.test(src.slice(c.from, c.to))) text = true;
      continue;
    }
    if (INLINE.has(c.tag) || ATOMIC.has(c.tag) || TRANSPARENT.has(c.tag)) {
      if (!TRANSPARENT.has(c.tag)) text = true;
      continue;
    }
    return text ? c : null;
  }
  return null;
}

type Kind = "unit" | "container" | "none";

/**
 * Leaf block with text -> unit; has block children -> container; nothing to edit -> none. A leaf block with a <br>
 * is a unit too: it is an empty line (Enter in a <div> makes `<div><br></div>`), and the caret must go in it.
 */
function classify(src: string, el: ElementNode): Kind {
  let hasText = false,
    hasBlock = false,
    hasBr = false;
  const scan = (node: ElementNode) => {
    for (const child of node.children) {
      if (child.kind == "text") {
        if (!hasText && /\S/.test(src.slice(child.from, child.to))) hasText = true;
      } else if (TRANSPARENT.has(child.tag) || ATOMIC.has(child.tag)) {
        continue;
      } else if (child.tag == "br") {
        hasBr = true;
      } else if (INLINE.has(child.tag)) {
        // A no-edit span is part of its unit but has no editable text.
        if (!noEdit(src, child)) scan(child);
      } else {
        hasBlock = true;
      }
      if (hasBlock) return;
    }
  };
  scan(el);
  return hasBlock ? "container" : hasText || hasBr || TEXT_TAGS.has(el.tag) ? "unit" : "none";
}

/** A unit of the element `el`, to its end, or to `end` (a list item's text before its nested list: see headOf). */
function makeUnit(src: string, el: ElementNode, id: number, decode: EntityDecoder, end?: number): Unit {
  const runs: TextRun[] = [];
  const walk = (node: ElementNode, editable: boolean) => {
    for (const child of node.children) {
      if (end != null && child.from >= end) break;
      if (child.kind == "text") {
        const dropNl = (node.tag == "pre" || node.tag == "textarea" || node.tag == "listing") && child.from == node.openTo;
        const { text, map } = decodeText(src, child.from, child.to, child.raw, decode, dropNl);
        if (text.length) runs.push({ from: child.from, to: child.to, text, map, editable, node: child });
        continue;
      }
      if (NO_DOM_CONTENT.has(child.tag)) continue;
      walk(child, editable && !ATOMIC.has(child.tag) && !TRANSPARENT.has(child.tag) && !noEdit(src, child));
    }
  };
  walk(el, true);
  return {
    id,
    tag: el.tag,
    from: el.from,
    to: end ?? el.to,
    openFrom: el.from,
    openTo: el.openTo,
    contentFrom: el.openTo,
    contentTo: end ?? el.closeFrom,
    runs,
    node: el,
  };
}

/** Whether text added to a page can carry an id (or an anchor's name), so duplicateIds has something to look for. */
export const ID_ATTR = /\s(id|name)\s*=/i;

/**
 * An id is unique in the page. `added` are the ranges of `src` an edit wrote; the answer is the ids (and an anchor's
 * name) of the elements it added that the page has already, each as a range to delete, with the space before it. An
 * element the edit didn't add keeps its id, and of two added ones, the first. A <template>'s content isn't in the page.
 */
export function duplicateIds(src: string, added: [number, number][]): { from: number; to: number }[] {
  if (!added.some(([from, to]) => ID_ATTR.test(src.slice(from, to)))) return [];
  const isAdded = (pos: number) => added.some(([from, to]) => pos >= from && pos < to);
  const all: ElementNode[] = [];
  const walk = (e: ElementNode) => {
    for (const c of e.children)
      if (c.kind == "element") {
        all.push(c);
        if (c.tag != "template") walk(c);
      }
  };
  walk(parseHtml(src));
  const unique = (e: ElementNode) =>
    [...openAttrs(src.slice(e.from, e.openTo), e.selfClosing)].filter(
      (a) => a.value && (a.name == "id" || (a.name == "name" && e.tag == "a"))
    );
  const seen = new Set<string>();
  for (const e of all) if (!isAdded(e.from)) for (const a of unique(e)) seen.add(a.name + " " + a.value);
  const drops: { from: number; to: number }[] = [];
  for (const e of all) {
    if (!isAdded(e.from)) continue;
    for (const a of unique(e)) {
      const key = a.name + " " + a.value;
      if (seen.has(key)) drops.push({ from: e.from + a.from, to: e.from + a.to });
      else seen.add(key);
    }
  }
  return drops;
}

// ------------------------------------------------------------------ incremental analysis

/** A change to the source: [from, to) of the old text replaced by `length` characters. */
export interface Splice {
  from: number;
  to: number;
  length: number;
}

/**
 * Brings an HTML analysis up to date, in place, with changes that edit only
 * the text of text runs (typing, deleting, plain text pasted): the changed
 * runs are decoded again, and every position after a change moves by its
 * size, in the units, their runs and the source tree. The result is what
 * analyzeHtml(newSrc) would return, at the cost of the changed runs and a
 * shift of numbers (no parse, no string the size of the document).
 *
 * `splices` are in the old text's terms, in order, apart. Returns the ids of
 * the units whose text changed, or null, with nothing changed, when a change
 * can be more than text: it reaches outside a run or into markup, leaves a
 * "<" in the run (a tag, a comment), empties the run, makes the run start
 * or stop holding non-space text (which decides whether some elements are
 * units), or edits the start of a <pre>'s first line (whose first newline
 * the parser drops).
 */
export function editRuns(
  units: Unit[],
  oldSrc: string,
  newSrc: string,
  splices: Splice[],
  decode: EntityDecoder = basicDecoder
): Set<number> | null {
  if (!splices.length || newSrc.length - oldSrc.length != splices.reduce((n, s) => n + s.length - (s.to - s.from), 0)) return null;
  type Hit = { unit: Unit; run: TextRun; dropNl: boolean };
  const hits: Hit[] = [];
  /** The start of the run each splice is in: an insertion there goes after what ends there. */
  const runFrom: number[] = [];
  for (const s of splices) {
    const unit = unitAt(units, s.from);
    if (!unit?.node) return null;
    const run = unit.runs.find((r) => r.editable && r.from <= s.from && s.to <= r.to);
    if (!run) return null;
    const at = textParent(unit.node, run.from);
    if (!at) return null;
    const dropNl = (at.tag == "pre" || at.tag == "textarea" || at.tag == "listing") && run.from == at.openTo;
    if (dropNl && s.from == run.from) return null;
    runFrom.push(run.from);
    if (hits.at(-1)?.run != run) hits.push({ unit, run, dropNl });
  }
  const minTo = splices[0].to;
  /** Where a position of the old text is in the new one. */
  const one = splices.length == 1 ? splices[0] : null,
    oneD = one ? one.length - (one.to - one.from) : 0,
    oneRun = runFrom[0];
  const map = one
    ? (x: number) => (x < minTo || (x == minTo && one.from == minTo && x == oneRun) ? x : x + oneD)
    : (x: number) => {
        if (x < minTo) return x;
        let d = 0;
        for (let i = 0; i < splices.length; i++) {
          const s = splices[i];
          if (x > s.to || (x == s.to && (s.to > s.from || x > runFrom[i]))) d += s.length - (s.to - s.from);
          else break;
        }
        return x + d;
      };
  for (const { run } of hits) {
    const raw = newSrc.slice(map(run.from), map(run.to));
    if (!raw || raw.includes("<") || /\S/.test(raw) != /\S/.test(oldSrc.slice(run.from, run.to))) return null;
  }

  // From here on, in place.
  let root = hits[0].unit.node!;
  while (root.parent) root = root.parent;
  const shift = (el: ElementNode) => {
    el.from = map(el.from);
    el.openTo = map(el.openTo);
    el.closeFrom = map(el.closeFrom);
    el.to = map(el.to);
    for (const c of el.children) {
      if (c.to < minTo) continue;
      if (c.kind == "text") {
        c.from = map(c.from);
        c.to = map(c.to);
      } else shift(c);
    }
  };
  shift(root);
  let lo = 0,
    hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (units[mid].to < minTo) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < units.length; i++) {
    const u = units[i];
    u.from = map(u.from);
    u.to = map(u.to);
    u.openFrom = map(u.openFrom);
    u.openTo = map(u.openTo);
    u.contentFrom = map(u.contentFrom);
    u.contentTo = map(u.contentTo);
    for (const r of u.runs)
      if (r.to >= minTo) {
        r.from = map(r.from);
        r.to = map(r.to);
      }
  }
  const changed = new Set<number>();
  for (const { unit, run, dropNl } of hits) {
    const { text, map: m } = decodeText(newSrc, run.from, run.to, false, decode, dropNl);
    run.text = text;
    run.map = m;
    changed.add(unit.id);
  }
  return changed;
}

/** The element whose text node starts at `pos`, inside `el`. */
function textParent(el: ElementNode, pos: number): ElementNode | null {
  for (const c of el.children) {
    if (c.kind == "text") {
      if (c.from == pos) return el;
      continue;
    }
    if (c.openTo <= pos && pos < c.closeFrom) return textParent(c, pos);
  }
  return null;
}

// ------------------------------------------------------------------ positions

/** Source offset of decoded index `k` in a run. */
export function runPos(run: TextRun, k: number): number {
  return run.from + (run.map ? run.map[Math.max(0, Math.min(run.text.length, k))] : Math.max(0, Math.min(run.text.length, k)));
}

/** Decoded index in a run for a source offset, snapping forward out of an undecodable middle. */
export function runOffset(run: TextRun, pos: number): number {
  const rel = Math.max(0, Math.min(run.to - run.from, pos - run.from));
  if (!run.map) return rel;
  let lo = 0,
    hi = run.text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (run.map[mid] < rel) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The unit whose content contains `pos` (inclusive of both ends), if any. */
export function unitAt(units: Unit[], pos: number): Unit | null {
  let lo = 0,
    hi = units.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1,
      u = units[mid];
    if (pos < u.contentFrom) hi = mid - 1;
    else if (pos > u.contentTo) lo = mid + 1;
    else return u;
  }
  return null;
}

/** The run containing `pos`; prefers the run that starts at pos, else the one ending there. */
export function runAt(unit: Unit, pos: number, preferBefore = false): number {
  const runs = unit.runs;
  let before = -1,
    after = -1;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.from < pos && pos < r.to) return i;
    if (pos == r.from && after < 0) after = i;
    if (pos == r.to) before = i;
  }
  if (preferBefore) return before >= 0 ? before : after;
  return after >= 0 ? after : before;
}

/**
 * Whitespace at the ends of a unit's text: the source's formatting when it
 * holds a line break or a tab. The page collapses it, so it holds no caret.
 * A run of spaces only is text someone typed: the editor shows it
 * (contracts/page/source.ts, balanceWhitespace), and the caret stops in it.
 */
const FORMATTING = /[\t\n\r\f]/;
/** Characters the page can collapse; U+00A0 is not one. */
const COLLAPSIBLE = /^[ \t\n\r\f]$/;

/** One end of a unit's text (see FORMATTING), or `fallback` if it has none. */
function textEdge(unit: Unit, fromEnd: boolean, fallback: number): number {
  const runs = unit.runs.filter((r) => r.editable && r.text.length);
  if (fromEnd) runs.reverse();
  let space = "";
  for (const r of runs) {
    const chars = Array.from({ length: r.text.length }, (_, i) => i);
    if (fromEnd) chars.reverse();
    const k = chars.find((i) => !COLLAPSIBLE.test(r.text[i]));
    if (k == null) {
      space += r.text;
      continue;
    }
    space += fromEnd ? r.text.slice(k + 1) : r.text.slice(0, k);
    if (space && !FORMATTING.test(space)) return fromEnd ? runPos(runs[0], runs[0].text.length) : runPos(runs[0], 0);
    return runPos(r, fromEnd ? k + 1 : k);
  }
  return space && !FORMATTING.test(space) ? runPos(runs[0], fromEnd ? runs[0].text.length : 0) : fallback;
}

/** The first caret position in the unit's text (see FORMATTING), or contentFrom. */
export function textStart(unit: Unit): number {
  return textEdge(unit, false, unit.contentFrom);
}

/** The last caret position in the unit's text (see FORMATTING), or contentTo. */
export function textEnd(unit: Unit): number {
  return textEdge(unit, true, unit.contentTo);
}

/** A table's structure: a join never takes text into a table or out of one. */
const TABLE = new Set(["table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup"]);
/** Elements that show nothing on the page. */
const UNSEEN = new Set(["script", "style", "template", "noscript", "link", "meta", "base", "source", "track", "param", "col", "colgroup"]);

/** Whether an element shows something on the page: text, a picture, a widget, a rule, a line break. */
function shows(src: string, el: ElementNode): boolean {
  if (UNSEEN.has(el.tag)) return false;
  if (ATOMIC.has(el.tag) || el.tag == "hr" || el.tag == "br" || el.tag.includes("-")) return true;
  return el.children.some((c) => (c.kind == "text" ? /\S/.test(src.slice(c.from, c.to)) : shows(src, c)));
}

/** What lies between two units, for Backspace and Delete at their edges (see gap). */
export type Gap = { kind: "join" } | { kind: "rule"; from: number; to: number } | { kind: "apart" };

/**
 * What lies in the source between unit `a` and a later unit `b`. "join": nothing the page shows (whitespace,
 * comments, the tags of the blocks around them, empty elements), so the two can become one. "rule": an <hr> and
 * nothing else that shows. "apart": text, a picture, a widget, a locked part, a table's edge, or the edge of a part (part).
 */
export function gap(src: string, a: Unit, b: Unit): Gap {
  if (a.to > b.from || part(src, a) != part(src, b)) return { kind: "apart" };
  let root = a.node;
  while (root.parent) root = root.parent;
  const from = a.to,
    to = b.from;
  let rule: ElementNode | null = null,
    apart = false;
  const walk = (el: ElementNode) => {
    for (const c of el.children) {
      if (apart) return;
      if (c.to <= from || c.from >= to) continue;
      if (c.kind == "text") {
        if (/\S/.test(src.slice(Math.max(c.from, from), Math.min(c.to, to)))) apart = true;
        continue;
      }
      if (c.from >= from && c.to <= to) {
        // Wholly between the two.
        if (!shows(src, c)) continue;
        if (c.tag == "hr" && !rule) rule = c;
        else apart = true;
        continue;
      }
      // Around one of them or both: its open or close tag is between them, unless it holds both.
      if (TABLE.has(c.tag) && (c.from >= from || c.to <= to)) apart = true;
      walk(c);
    }
  };
  walk(root);
  if (apart) return { kind: "apart" };
  const r = rule as ElementNode | null;
  return r ? { kind: "rule", from: r.from, to: r.to } : { kind: "join" };
}

/** Whether the source between two units is only whitespace (they are adjacent siblings). */
export function adjacent(src: string, a: Unit, b: Unit): boolean {
  return a.to <= b.from && /^\s*$/.test(src.slice(a.to, b.from));
}

// ------------------------------------------------------------------ inline structure (HTML)

export interface OpenTag {
  tag: string;
  open: string;
}

/** Inline elements open at `pos` inside a unit, outermost first, with their open tags as written. */
export function inlineStackAt(src: string, unit: Unit, pos: number): OpenTag[] {
  const out: OpenTag[] = [];
  let node = unit.node;
  while (node) {
    let next: ElementNode | undefined;
    for (const child of node.children) {
      if (child.kind == "element" && !child.selfClosing && child.openTo <= pos && pos <= child.closeFrom) {
        next = child;
        break;
      }
    }
    if (!next) break;
    out.push({ tag: next.tag, open: src.slice(next.from, next.openTo) });
    node = next;
  }
  return out;
}

export const closeTags = (stack: OpenTag[]) =>
  stack
    .map((t) => `</${t.tag}>`)
    .reverse()
    .join("");
export const openTags = (stack: OpenTag[]) => stack.map((t) => t.open).join("");

/** Leading whitespace of the line `pos` is on. */
export function lineIndent(src: string, pos: number): string {
  const start = src.lastIndexOf("\n", pos - 1) + 1;
  return /^[ \t]*/.exec(src.slice(start, pos))![0];
}

/** Whether every tag opened in a source slice is closed in it (safe to wrap). */
export function balanced(src: string, from: number, to: number): boolean {
  const slice = src.slice(from, to);
  const stack: string[] = [];
  const re = /<(\/?)([a-zA-Z][^\s/>]*)[^>]*?(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(slice))) {
    const tag = m[2].toLowerCase();
    if (VOID.has(tag) || m[3]) continue;
    if (m[1]) {
      if (stack.pop() != tag) return false;
    } else stack.push(tag);
  }
  return stack.length == 0;
}
