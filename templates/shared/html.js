// html.js: what a page's own edits (<meta name="erga-api">, api.js) read and write in the page's HTML, as text: an open
// tag's attributes, a style's declarations, and text as HTML. Pure: no DOM. An api.js imports it by its path:
//   import { attrOf, esc, styled } from "/erga/html.js";

/** An element with no end tag, by its name. */
export const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

/** Text as HTML; and with its quotes escaped too, for a double-quoted attribute. */
export const escText = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const esc = (s) => escText(s).replace(/"/g, "&quot;");
const ENTITY = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };
/** The text that HTML (or an attribute) says. */
export const unesc = (s) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos|nbsp);/gi, (m, e) => {
    const name = e.toLowerCase();
    if (name[0] != "#") return ENTITY[name];
    const code = name[1] == "x" ? parseInt(name.slice(2), 16) : +name.slice(1);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });

export const num = (v) => typeof v == "number" && Number.isFinite(v);

/** The HTML with each comment, script and style blanked: they hold no elements. Each place in the text stays where it is. */
export const elementsOnly = (html) =>
  html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, (m) => " ".repeat(m.length));

/**
 * An attribute in an open tag (or in its attributes alone): where it is written, and its value; null if it has none.
 * (Attribute by attribute: a name in another one's value is no attribute.)
 */
function attrAt(open, name) {
  const re = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  re.lastIndex = /^<[a-zA-Z][\w:-]*/.exec(open)?.[0].length ?? 0;
  for (let m; (m = re.exec(open)); )
    if (m[1].toLowerCase() == name) return { from: m.index, to: re.lastIndex, value: unesc(m[2] ?? m[3] ?? m[4] ?? "") };
  return null;
}
/** An attribute's value ("" for one with none); null if the tag has no such attribute. */
export const attrOf = (open, name) => attrAt(open, name)?.value ?? null;
export const hasClass = (open, name) => (attrOf(open, "class") ?? "").split(/\s+/).includes(name);
/** An open tag with an attribute set, in its place or last, or taken off (null). */
export function withAttr(open, name, value) {
  const at = attrAt(open, name),
    written = value == null ? "" : `${name}="${esc(value)}"`;
  if (at) return (written ? open.slice(0, at.from) : open.slice(0, at.from).trimEnd()) + written + open.slice(at.to);
  if (!written) return open;
  const end = open.endsWith("/>") ? open.length - 2 : open.length - 1;
  return `${open.slice(0, end).trimEnd()} ${written}${open.slice(end)}`;
}

/** A style's declarations, in order: [name, value]. A ";" in brackets or quotes (a data: address) ends nothing. */
export function declarations(style) {
  const parts = [""];
  let depth = 0,
    quote = "";
  for (const ch of style ?? "") {
    if (quote) quote = ch == quote ? "" : quote;
    else if (ch == '"' || ch == "'") quote = ch;
    else if (ch == "(") depth++;
    else if (ch == ")") depth = Math.max(0, depth - 1);
    if (ch == ";" && !quote && !depth) parts.push("");
    else parts[parts.length - 1] += ch;
  }
  return parts
    .map((d) => [d.slice(0, Math.max(0, d.indexOf(":"))).trim(), d.slice(d.indexOf(":") + 1).trim()])
    .filter(([name, value]) => name && value)
    .map(([name, value]) => [name.startsWith("--") ? name : name.toLowerCase(), value]);
}
/** A style with the declarations of `set`, each in its place or last (null: taken out); the others stay as they are. */
export function styled(style, set) {
  let all = declarations(style);
  for (const [name, value] of Object.entries(set)) {
    const at = all.findIndex((d) => d[0] == name);
    all = all.filter((d) => d[0] != name);
    if (value != null) all.splice(at < 0 ? all.length : at, 0, [name, value]);
  }
  return all.map(([name, value]) => `${name}: ${value}`).join("; ");
}
