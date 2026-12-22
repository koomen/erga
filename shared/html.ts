// Text and values put into HTML that the server, the editor or a script writes, and text read out of it. With them,
// the one escape for a regular expression.

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escaper = (chars: RegExp) => (s: string) => s.replace(chars, (c) => ENTITIES[c]!);

/** Text as HTML: safe in an element's text and in an attribute's value, quoted either way. */
export const esc = escaper(/[&<>"']/g);
/** Text for a page's source, as an element's text: the quotes stay as typed. */
export const escapeHtmlText = escaper(/[&<>]/g);
/** A value for a page's source, or a model's prompt, in an attribute with double quotes: an apostrophe stays as typed. */
export const escapeAttr = escaper(/[&<>"]/g);

const NAMED: Record<string, string> = Object.assign(Object.create(null), {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
});
/**
 * Text with its character references decoded: the numbered ones, and the few named ones a title or a tag's value has
 * (&nbsp; as a plain space).
 */
export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] != "#") return NAMED[e.toLowerCase()] ?? m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n <= 0x10ffff ? String.fromCodePoint(n) : m; // no character has a higher number: it stays as written
  });

/** Text as a regular expression that matches it exactly. */
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A value as JSON, for inside a <script> element: no "<" in it can end the element. */
export const jsonInScript = (v: unknown) => (JSON.stringify(v) ?? "null").replace(/</g, "\\u003c");

/** A time as a <time> element that shows its UTC date ("2026-10-26"); TIMES_SCRIPT redoes it in the reader's zone. */
export const dateTag = (t: number, cls = "") =>
  `<time${cls ? ` class="${escapeAttr(cls)}"` : ""} datetime="${new Date(t).toISOString()}">${new Date(t).toISOString().slice(0, 10)}</time>`;

/** Rewrites `url(...)` and `@import "..."` in CSS through `to` (null leaves the original URL unchanged). */
export function rewriteCss(css: string, to: (v: string) => string | null): string {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi, (m, q: string, v: string) => {
      const t = to(v);
      return t ? `url(${q}${t}${q})` : m;
    })
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q: string, v: string) => {
      const t = to(v);
      return t ? `@import ${q}${t}${q}` : m;
    });
}

/** Rewrites each candidate URL in an HTML `srcset` attribute through `to` (null leaves the candidate unchanged). */
export function rewriteSrcset(srcset: string, to: (v: string) => string | null): string {
  return srcset
    .split(",")
    .map((part) => {
      const m = /^(\s*)(\S+)(.*)$/s.exec(part);
      if (!m) return part;
      const t = to(m[2]);
      return t ? `${m[1]}${t}${m[3]}` : part;
    })
    .join(",");
}

/** An attribute in an opening tag: its lower-case name, its value as written, and where it is, with the space before it. */
export type OpenAttr = { from: number; to: number; name: string; value: string };

/**
 * The attributes of an opening tag, in order. Text in a quoted value is no attribute, and a "/" between two parts them.
 * `closes`: a tag that closes itself (`<rect x=1/>`), whose "/>" ends a value with no quotes; else that "/" is the value's.
 */
export function* openAttrs(open: string, closes = false): Generator<OpenAttr> {
  const n = open.length;
  let i = /^<[a-zA-Z][^\s/>]*/.exec(open)?.[0].length ?? n;
  const spaces = () => {
    while (i < n && /\s/.test(open[i])) i++;
  };
  while (i < n) {
    const from = i;
    while (i < n && (/\s/.test(open[i]) || (open[i] == "/" && open[i + 1] != ">"))) i++;
    if (i >= n || open[i] == ">" || (open[i] == "/" && open[i + 1] == ">")) return;
    const nameFrom = i;
    while (i < n && !/[\s=/>]/.test(open[i])) i++;
    if (i == nameFrom) {
      i++;
      continue;
    }
    const name = open.slice(nameFrom, i).toLowerCase();
    const afterName = i;
    let value = "";
    spaces();
    if (open[i] == "=") {
      i++;
      spaces();
      const valueFrom = i;
      if (open[i] == '"' || open[i] == "'") {
        const end = open.indexOf(open[i], i + 1);
        i = end < 0 ? n : end + 1;
        value = open.slice(valueFrom + 1, end < 0 ? n : end);
      } else {
        while (i < n && !/[\s>]/.test(open[i]) && !(closes && open[i] == "/" && open[i + 1] == ">")) i++;
        value = open.slice(valueFrom, i);
      }
    } else i = afterName;
    yield { from, to: i, name, value };
  }
}
