// Markdown in the agent's panel and in comments: headings, rules, lists, tables, quotes, code,
// bold, italic, struck text and links. The reply's text never becomes HTML by itself: every character of it is
// escaped, and this file writes a fixed set of elements around it, with no attribute from the reply but a link's
// address and a file's tooltip. A link gets an address only when the address is a web one or a page of this Erga. A
// file's address is on the agent's machine, where the browser can not go: it shows as its label, in the code style.
// Any other address (javascript:, data:) shows as its label, plain.
//
// While the reply streams, what is still open at its end is drawn as closed (bold, code, a link whose address is on
// its way), and a line that is only the start of a mark (#, -, |) waits for its text: no mark shows half-arrived.
//
// Left as written: footnotes, reference links, a heading underlined with === or ---, code indented by four spaces,
// HTML (only <br> is a line break). An image shows as its link: the panel loads nothing that a reply names. A single
// line break stays a line break, as agents mean it.
//
// Trap: a new element or attribute here is a new way for a reply's text into the page. Escape all of it (esc), and add
// its case to tests/unit/client/agent-markdown.test.ts.

import { esc } from "../html";
import { mentionAt, messageHTML } from "./mentions";

/** A link label can have marks and mentions but never another link. */
type Prose = { comment: boolean; links: boolean; handle?: string; mention?: RegExp };

/** Marks and blocks nest this deep; a deeper one stays as written, so no reply makes the parser recurse without end. */
const DEEP = 12;

/** A link's address: "web", "page" (of this Erga), "file" (on the agent's machine), or "none" (never a link). */
export function address(url: string): { kind: "web" | "page" | "file" | "none"; href: string } {
  // (The browser drops these characters from an address before it reads it: so does the check.)
  const href = url.replace(/[\u0000- ]+/g, "");
  const kind = () => {
    if (/^(https?:\/\/|mailto:)/i.test(href)) return "web";
    if (/^file:/i.test(href)) return "file";
    // (Another scheme, nothing, a place in this page, or another host: "//host", and "/\host", which a browser reads so.)
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || !href || href[0] == "#" || /^[/\\]{2}/.test(href)) return "none";
    return href[0] == "/" ? "page" : "file";
  };
  return { kind: kind(), href };
}

/** A file address as its tooltip: the path, and the lines. */
function fileTitle(url: string) {
  let [path, frag = ""] = url.replace(/^file:\/\/(localhost)?/i, "").split("#");
  try {
    path = decodeURIComponent(path);
  } catch {
    // (As written.)
  }
  const m = /^L(\d+)(?:-L?(\d+))?$/.exec(frag);
  return path + (m ? (m[2] ? `, lines ${m[1]}–${m[2]}` : `, line ${m[1]}`) : "");
}

const run = (s: string, i: number) => {
  let n = 1;
  while (s[i + n] == s[i]) n++;
  return n;
};
/** The end of the code span that starts at `from` with `n` backticks, or -1. */
function codeEnd(s: string, from: number, n: number) {
  for (let k = from; k < s.length; k++) {
    if (s[k] != "`") continue;
    const r = run(s, k);
    if (r == n) return k;
    k += r - 1;
  }
  return -1;
}
/** Where `mark` closes, from `from`: not in a code span, not after a space. */
function closer(s: string, from: number, mark: string) {
  const c = mark[0];
  for (let k = from; k < s.length; k++) {
    if (s[k] == "\\") k++;
    else if (s[k] == "`") {
      const r = run(s, k);
      const end = codeEnd(s, k + r, r);
      k = end < 0 ? k + r - 1 : end + r - 1;
    } else if (s.startsWith(mark, k)) {
      if (mark.length == 1 && s[k + 1] == c) k++;
      else if (k > from && !/\s/.test(s[k - 1]) && (c != "_" || !/\w/.test(s[k + mark.length] ?? ""))) return k;
    }
  }
  return -1;
}
const codeSpan = (t: string) => `<code>${esc(t.replace(/^ (?=.*\S)| $/g, ""))}</code>`;
const anchor = (href: string, html: string) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${html}</a>`;

const BR = /<br\s*\/?>/iy;
const AUTO = /<(https?:\/\/[^\s<>]+)>/y;
const BARE = /https?:\/\/[^\s<>]+/y;
const at = (re: RegExp, s: string, i: number) => {
  re.lastIndex = i;
  return re.exec(s);
};

interface Read {
  html: string;
  end: number;
}

/**
 * A line's text with its marks: code, bold, italic, struck, links. `tail`: the text is the end of a reply that
 * streams. Read a mention against its surrounding text: the underscores in _@agent_ are part of the tag check.
 */
function inline(s: string, tail: boolean, prose: Prose, depth = 0, source = s, offset = 0): string {
  let out = "";
  /** The marks with no end in `s`: a later one of them is plain text, and is not looked for again. */
  const none = new Set<string>();
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    let m: RegExpExecArray | null, r: Read | null;
    if (c == "\\" && /[!-/:-@[-`{-~]/.test(s[i + 1] ?? "")) {
      out += esc(s[i + 1]);
      i += 2;
    } else if (c == "\n") {
      out += "<br>";
      i++;
    } else if (c == "`") {
      const n = run(s, i);
      const end = codeEnd(s, i + n, n);
      if (end >= 0) {
        out += codeSpan(s.slice(i + n, end));
        i = end + n;
      } else if (tail) {
        if (i + n < s.length) out += codeSpan(s.slice(i + n));
        break;
      } else {
        out += esc(s.slice(i, i + n));
        i += n;
      }
    } else if (c == "@" && prose.comment && (m = at(prose.mention!, source, offset + i))) {
      out += messageHTML(m[0], false, prose.handle);
      i += m[0].length;
    } else if (c == "<" && (m = at(BR, s, i))) {
      out += "<br>";
      i += m[0].length;
    } else if (prose.links && c == "<" && (m = at(AUTO, s, i))) {
      out += anchor(m[1], esc(m[1]));
      i += m[0].length;
    } else if (
      prose.links &&
      (c == "[" || (c == "!" && s[i + 1] == "[")) &&
      !none.has("[") &&
      (r = readLink(s, c == "!" ? i + 1 : i, tail, none, prose))
    ) {
      out += r.html;
      i = r.end;
    } else if (prose.links && c == "h" && !/\w/.test(s[i - 1] ?? "") && (m = at(BARE, s, i))) {
      let url = m[0].replace(/[.,;:!?'"]+$/, "");
      while (url.endsWith(")") && url.split("(").length < url.split(")").length) url = url.slice(0, -1);
      out += anchor(url, esc(url));
      i += url.length;
    } else if ((c == "*" || c == "_" || c == "~") && (r = readMark(s, i, tail, prose, depth, none))) {
      out += r.html;
      i = r.end;
    } else {
      out += esc(c);
      i++;
    }
  }
  return out;
}

/** Bold, italic or struck text that starts at `i`, or null. */
function readMark(s: string, i: number, tail: boolean, prose: Prose, depth: number, none: Set<string>): Read | null {
  const c = s[i];
  // (Three marks: italic around bold.)
  const n = run(s, i) == 2 ? 2 : 1;
  if (c == "~" && n == 1) return null;
  const from = i + n,
    mark = c.repeat(n);
  // (A lone * or _ inside a word is not a mark: 2*3*4, snake_case.)
  if (depth >= DEEP || from >= s.length || /\s/.test(s[from]) || ((c == "_" || n == 1) && /\w/.test(s[i - 1] ?? ""))) return null;
  const tag = c == "~" ? "del" : n == 2 ? "strong" : "em";
  const end = none.has(mark) ? -1 : closer(s, from, mark);
  if (end >= 0) return { html: `<${tag}>${inline(s.slice(from, end), false, prose, depth + 1, s, from)}</${tag}>`, end: end + n };
  none.add(mark);
  // Still open at the end of a reply that streams: drawn as closed.
  return tail ? { html: `<${tag}>${inline(s.slice(from), true, prose, depth + 1)}</${tag}>`, end: s.length } : null;
}

/** The link whose label starts at `i` ("["), or null: [label](address). */
function readLink(s: string, i: number, tail: boolean, none: Set<string>, prose: Prose): Read | null {
  let depth = 0,
    j = i;
  for (; j < s.length; j++) {
    if (s[j] == "\\") j++;
    else if (s[j] == "[") depth++;
    else if (s[j] == "]" && --depth == 0) break;
  }
  if (j >= s.length) none.add("[");
  if (j >= s.length || s[j + 1] != "(") return null;
  const label = s.slice(i + 1, j);
  let k = j + 2,
    par = 1;
  for (; k < s.length; k++) {
    if (s[k] == "\\") k++;
    else if (s[k] == "(") par++;
    else if (s[k] == ")" && --par == 0) break;
  }
  // The address is still on its way: the label, as the link it will be, with no address yet.
  if (k >= s.length) return tail ? { html: link(label, s.slice(j + 2), true, prose), end: s.length } : null;
  let url = s
    .slice(j + 2, k)
    .trim()
    .replace(/\s+("[^"]*"|'[^']*')$/, "");
  if (url.startsWith("<") && url.endsWith(">")) url = url.slice(1, -1);
  return { html: link(label, url, false, prose), end: k + 1 };
}
function link(label: string, url: string, partial: boolean, prose: Prose) {
  const { kind, href } = address(url);
  if (kind == "file" && (!partial || /^file:/i.test(href))) {
    const title = partial ? "" : ` title="${esc(fileTitle(url.trim()))}"`;
    return `<code class="ref"${title}>${esc(label.replace(/`|\*\*/g, "") || url)}</code>`;
  }
  const html = inline(label, false, { ...prose, links: false }) || esc(url);
  if (partial) return /^(https?:|\/)/i.test(href) ? `<a>${html}</a>` : html;
  return kind == "web" || kind == "page" ? anchor(href, html) : html;
}

const RE = {
  fence: /^ {0,3}(`{3,}(?!.*`)|~{3,})/,
  heading: /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/,
  rule: /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  quote: /^ {0,3}>[ \t]?/,
  item: /^([ \t]*)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/,
  sep: /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/,
  /** The end of a reply that streams, with no text yet: the start of a mark, or nothing. */
  hold: /^[\s>]*(#{1,6}|[-*+]|\d{1,9}[.)]?|`{1,2}|~{1,2}|[-_=]{1,2}|\|)?\s*$/,
};
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].replace(/\t/g, "    ").length;
/** The line that closes a code block that `fence` opened. */
const closing = (fence: string) => new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
/** A heading's text, without the #s that may close it. */
function headingText(s: string) {
  const t = s.trim();
  let k = t.length;
  while (k && t[k - 1] == "#") k--;
  return k < t.length && (!k || /[ \t]/.test(t[k - 1])) ? t.slice(0, k).trimEnd() : t;
}

/** A table row's cells: split at its bars, but not at one in code or after a backslash. */
function cells(line: string) {
  const out: string[] = [];
  let cur = "",
    code = false;
  const t = line.trim().replace(/^\|/, "");
  for (let k = 0; k < t.length; k++) {
    if (t[k] == "\\" && t[k + 1] == "|") cur += t[++k];
    else if (t[k] == "|" && !code) {
      out.push(cur.trim());
      cur = "";
    } else {
      if (t[k] == "`") code = !code;
      cur += t[k];
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
/** A table starts at line `i`: a row, then the line of dashes. While it streams, the row alone is enough. */
function tableAt(lines: string[], i: number, tail: boolean) {
  const last = lines.length - 1;
  if (!lines[i].includes("|")) return false;
  if (i < last && lines[i + 1].includes("|") && RE.sep.test(lines[i + 1])) return true;
  return tail && lines[i].trim().startsWith("|") && (i == last || (i + 1 == last && /^[\s|:-]*$/.test(lines[last])));
}
const startsBlock = (lines: string[], j: number, tail: boolean) =>
  RE.fence.test(lines[j]) ||
  RE.heading.test(lines[j]) ||
  RE.rule.test(lines[j]) ||
  RE.quote.test(lines[j]) ||
  RE.item.test(lines[j]) ||
  tableAt(lines, j, tail);

/** The blocks of `lines`, each as one element's HTML. `tail`: the last line is the end of a reply that streams. */
function parse(lines: string[], tail: boolean, depth: number, prose: Prose): string[] {
  const out: string[] = [];
  const last = lines.length - 1;
  for (let i = 0; i <= last; ) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if (!line.trim()) i++;
    else if ((m = RE.fence.exec(line))) {
      // A code block: to its closing fence, or to the end (a block that still streams, or one never closed).
      const close = closing(m[1]);
      let j = i + 1;
      while (j <= last && !close.test(lines[j])) j++;
      out.push(`<pre><code>${esc(lines.slice(i + 1, j).join("\n"))}</code></pre>`);
      i = j + 1;
    } else if ((m = RE.heading.exec(line))) {
      const text = headingText(m[2] ?? "");
      if (text) out.push(`<h${m[1].length}>${inline(text, tail && i == last, prose)}</h${m[1].length}>`);
      i++;
    } else if (RE.rule.test(line)) {
      out.push("<hr>");
      i++;
    } else if (tableAt(lines, i, tail)) {
      const head = cells(line);
      const align = cells(lines[i + 1] ?? "").map((c) => (/^:-+:$/.test(c) ? "c" : /-:$/.test(c) ? "r" : ""));
      let j = Math.min(i + 2, last + 1);
      const rows: string[][] = [];
      while (j <= last && lines[j].trim() && lines[j].includes("|")) rows.push(cells(lines[j++]));
      const row = (r: string[], tag: string, end: boolean) =>
        `<tr>${head.map((_, k) => `<${tag}${align[k] ? ` class="${align[k]}"` : ""}>${inline(r[k] ?? "", end && k == r.length - 1, prose)}</${tag}>`).join("")}</tr>`;
      const body = rows.map((r, k) => row(r, "td", tail && j > last && k == rows.length - 1)).join("");
      out.push(`<div class="table"><table><thead>${row(head, "th", tail && i == last)}</thead><tbody>${body}</tbody></table></div>`);
      i = j;
    } else if (depth < DEEP && RE.quote.test(line)) {
      const inner: string[] = [];
      let j = i;
      while (j <= last && RE.quote.test(lines[j])) inner.push(lines[j++].replace(RE.quote, ""));
      out.push(`<blockquote>${parse(inner, tail && j > last, depth + 1, prose).join("")}</blockquote>`);
      i = j;
    } else if (depth < DEEP && RE.item.test(line)) {
      const l = list(lines, i, tail, depth, prose);
      out.push(l.html);
      i = l.end;
    } else {
      let j = i + 1;
      while (j <= last && lines[j].trim() && !startsBlock(lines, j, tail)) j++;
      const text = lines.slice(i, j).map((l) => l.trim());
      out.push(`<p>${inline(text.join("\n"), tail && j > last, prose)}</p>`);
      i = j;
    }
  }
  return out;
}

/** The list that starts at line `i`: its items, each with the lines indented under it (a list inside, a paragraph). */
function list(lines: string[], i: number, tail: boolean, depth: number, prose: Prose): Read {
  const first = RE.item.exec(lines[i])!;
  const indent = indentOf(first[1]);
  const ordered = /\d/.test(first[2]);
  const last = lines.length - 1;
  const sibling = (line: string) => {
    const m = RE.item.exec(line);
    return m && !RE.rule.test(line) && indentOf(m[1]) < indent + 2 && /\d/.test(m[2]) == ordered ? m : null;
  };
  let html = "",
    j = i;
  for (let m; j <= last && (m = sibling(lines[j])); ) {
    const col = indent + m[2].length + 1;
    const content = [m[3] ?? ""];
    for (j++; j <= last; j++) {
      if (lines[j].trim()) {
        if (indentOf(lines[j]) < indent + 2) break;
        content.push(lines[j].replace(/\t/g, "    ").slice(Math.min(col, indentOf(lines[j]))));
      } else {
        // A blank line stays in the item when the next text is indented under it.
        let k = j;
        while (k <= last && !lines[k].trim()) k++;
        if (k > last || indentOf(lines[k]) < indent + 2) {
          j = k <= last && sibling(lines[k]) ? k : j;
          break;
        }
        content.push("");
      }
    }
    const task = /^\[([ xX])\][ \t]+(.*)$/.exec(content[0]);
    if (task) content[0] = task[2];
    const inner = parse(content, tail && j > last, depth + 1, prose)
      .join("")
      .replace(/^<p>([\s\S]*?)<\/p>/, "$1");
    html += `<li${task ? ` class="task${task[1] == " " ? "" : " done"}"` : ""}>${inner}</li>`;
  }
  const start = ordered && parseInt(first[2]) != 1 ? ` start="${parseInt(first[2])}"` : "";
  return { html: ordered ? `<ol${start}>${html}</ol>` : `<ul>${html}</ul>`, end: j };
}

/** Whether line `at` is in a code block that has no closing fence before it. */
function inCode(lines: string[], at: number) {
  let close: RegExp | null = null;
  for (let i = 0; i < at; i++) {
    const line = lines[i].replace(/^[ \t>]+/, "");
    if (close) close = close.test(line) ? null : close;
    else {
      const m = RE.fence.exec(line);
      if (m) close = closing(m[1]);
    }
  }
  return !!close;
}

const linesOf = (s: string) => s.replace(/\r\n?/g, "\n").split("\n");

/**
 * A reply's Markdown as its blocks, in order: the HTML of one element each, safe in the page. `streaming`: the reply
 * is not whole yet. Then only the last blocks change as it grows.
 */
export function markdown(src: string, streaming = false): string[] {
  const lines = linesOf(src);
  if (streaming) {
    // What the end of the reply may still become is held back: the first characters of a code block's closing fence;
    // outside code, the first characters of a closing ** or ~~, and a mark with no text yet (#, -, 1., >, |).
    const end = lines.length - 1;
    if (inCode(lines, end)) {
      if (/^\s*[`~]{1,2}$/.test(lines[end])) lines.pop();
    } else {
      let k = lines[end].length;
      while (k && "*_~".includes(lines[end][k - 1])) k--;
      lines[end] = lines[end].slice(0, k);
      if (RE.hold.test(lines[end])) lines.pop();
    }
  }
  return parse(lines, streaming, 0, { comment: false, links: true });
}

/** A posted comment or reply. Keep a lone marker visible if it would make the whole comment disappear. */
export function commentMarkdown(text: string, handle?: string): string {
  const html = parse(linesOf(text), false, 0, { comment: true, links: true, handle, mention: mentionAt(handle) }).join("");
  return html.replace(/<[^>]*>/g, "").trim() ? html : esc(text);
}
