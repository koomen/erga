// The editor oracle's clipboard half (composition-editor-file-sync.oracle.test.ts, law
// `editor-clipboard-carries-text-and-basic-formatting`): a real Page and text editor on a simulated DOM
// (../page/input-sim.ts), copied from and pasted into through the editor's own copy and paste handlers, with a
// toy model of what each should give: what the page shows, without its look.

import { Schema } from "effect";
import { mountSimEditor, SimDocument, type SimNode, SimText } from "../page/input-sim.ts";

// Pasted HTML is read with DOMParser (shared/browser/clipboard-read.ts): the simulated DOM's parser stands in for it.
(globalThis as { DOMParser?: unknown }).DOMParser ??= class {
  parseFromString(html: string) {
    return new SimDocument(html);
  }
};

/** Words with characters Markdown and HTML would read as theirs: a copy's plain text keeps each as it is. */
const WORDS = ["alpha", "beta", "2*3", "snake_case", "#1", "[note]", "x>y", "Tom & Ann", "*star*"] as const;
/** Words for a plain-text paste: no Markdown in them, so they are text alone. */
const PLAIN = ["alpha", "beta", "Ann's", "2+2", "e.g.", "done"] as const;

const Segment = Schema.Struct({
  word: Schema.Literals(WORDS),
  mark: Schema.Literals(["none", "strong", "em", "link", "code"]),
  /** How the page (or the app it comes from) dresses it: as it is, in a styled span, or with a class, data and a style. */
  dress: Schema.Literals(["bare", "span", "class"]),
});
const Inline = Schema.Array(Segment).check(Schema.isMinLength(1), Schema.isMaxLength(3));
const Block = Schema.Struct({
  kind: Schema.Literals(["p", "h2", "h3", "ul", "ol", "nested", "quote", "pre"]),
  /**
   * A paragraph's or heading's text (the first), a list's items, a quote's paragraphs; a nested list's first item with
   * the others in a list in it; a code block's words, a line each, indented.
   */
  parts: Schema.Array(Inline).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
});
export const ClipboardHistorySchema = Schema.Struct({
  blocks: Schema.Array(Block).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  /** Plain text to paste: paragraphs of lines of words. */
  plain: Schema.Array(
    Schema.Array(Schema.Array(Schema.Literals(PLAIN)).check(Schema.isMinLength(1), Schema.isMaxLength(3))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(2)
    )
  ).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
});
export type ClipboardHistory = typeof ClipboardHistorySchema.Type;
type Seg = (typeof Segment)["Type"];

const LINK = "https://example.com/link";
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ------------------------------------------------------------------ the toy model

/** A list item: its text, and the items of a list in it. */
type Item = { inline: readonly Seg[]; sub: (readonly Seg[])[] };
/** A block as the model has it: adjacent lists of one type are one list, adjacent quotes one quote (a copy has none). */
type Flat =
  | { tag: "p" | "h2" | "h3"; inline: readonly Seg[] }
  | { tag: "pre"; code: string }
  | { tag: "ul" | "ol"; items: Item[] }
  | { tag: "blockquote"; paras: (readonly Seg[])[] };

/** A code block's text: its words, a line each, the first indented (a copy keeps the spaces). */
export const codeOf = (parts: readonly (readonly Seg[])[]) => "  " + parts[0].map((s) => s.word).join("\n");

function flat(blocks: ClipboardHistory["blocks"], quotes: boolean): Flat[] {
  const out: Flat[] = [];
  for (const b of blocks) {
    const last = out.at(-1);
    if (b.kind == "quote") {
      if (quotes && last?.tag == "blockquote") last.paras.push(...b.parts);
      else if (quotes) out.push({ tag: "blockquote", paras: [...b.parts] });
      else for (const p of b.parts) out.push({ tag: "p", inline: p });
      continue;
    }
    if (b.kind == "ul" || b.kind == "ol" || b.kind == "nested") {
      const tag = b.kind == "ol" ? "ol" : "ul";
      const items: Item[] =
        b.kind == "nested" ? [{ inline: b.parts[0], sub: b.parts.slice(1) }] : b.parts.map((p) => ({ inline: p, sub: [] }));
      if (last?.tag == tag) last.items.push(...items);
      else out.push({ tag, items });
      continue;
    }
    if (b.kind == "pre") out.push({ tag: "pre", code: codeOf(b.parts) });
    else out.push({ tag: b.kind, inline: b.parts[0] });
  }
  return out;
}

/** Inline text as clean HTML: each word in its one tag (a heading's words are never bold), a space between them. */
const inlineHtml = (segs: readonly Seg[], heading: boolean) =>
  segs
    .map((s) => {
      const w = esc(s.word);
      if (s.mark == "strong") return heading ? w : `<strong>${w}</strong>`;
      if (s.mark == "em") return `<em>${w}</em>`;
      if (s.mark == "code") return `<code>${w}</code>`;
      if (s.mark == "link") return `<a href="${LINK}">${w}</a>`;
      return w;
    })
    .join(" ");
const inlineText = (segs: readonly Seg[]) => segs.map((s) => s.word).join(" ");

/** The blocks as clean HTML; `quotes` keeps a quote as one (a paste does, a copy doesn't). */
export function expectedHtml(blocks: ClipboardHistory["blocks"], quotes: boolean): string {
  const li = (i: Item) =>
    `<li>${inlineHtml(i.inline, false)}${i.sub.length ? `<ul>${i.sub.map((s) => `<li>${inlineHtml(s, false)}</li>`).join("")}</ul>` : ""}</li>`;
  return flat(blocks, quotes)
    .map((b) => {
      if ("paras" in b) return `<blockquote>${b.paras.map((p) => `<p>${inlineHtml(p, false)}</p>`).join("")}</blockquote>`;
      if ("items" in b) return `<${b.tag}>${b.items.map(li).join("")}</${b.tag}>`;
      if ("code" in b) return `<pre>${esc(b.code)}</pre>`;
      return `<${b.tag}>${inlineHtml(b.inline, b.tag != "p")}</${b.tag}>`;
    })
    .join("");
}

/** What a copy of all the blocks puts on the clipboard: clean HTML without quotes, and the text alone. */
export function expectedCopy(blocks: ClipboardHistory["blocks"]): { html: string; text: string } {
  const text = flat(blocks, false)
    .map((b) => {
      if ("items" in b)
        return b.items
          .map((i, n) =>
            [`${b.tag == "ol" ? `${n + 1}. ` : "- "}${inlineText(i.inline)}`, ...i.sub.map((s) => `  - ${inlineText(s)}`)].join("\n")
          )
          .join("\n");
      if ("code" in b) return b.code;
      return "paras" in b ? "" : inlineText(b.inline);
    })
    .join("\n\n");
  return { html: expectedHtml(blocks, false), text };
}

/** A copy of the first line alone (a paragraph, a heading, an item): its inline HTML and its text; a code block as a block. */
export function expectedFirst(blocks: ClipboardHistory["blocks"]): { html: string; text: string } {
  const b = blocks[0];
  if (b.kind == "pre") return { html: `<pre>${esc(codeOf(b.parts))}</pre>`, text: codeOf(b.parts) };
  return { html: inlineHtml(b.parts[0], b.kind == "h2" || b.kind == "h3"), text: inlineText(b.parts[0]) };
}

/** A plain-text paste: each paragraph a <p>, its lines apart by <br>. */
export const plainText = (plain: ClipboardHistory["plain"]) => plain.map((p) => p.map((l) => l.join(" ")).join("\n")).join("\n\n");
export const expectedPlainPaste = (plain: ClipboardHistory["plain"]) =>
  plain.map((p) => `<p>${p.map((l) => esc(l.join(" "))).join("<br>")}</p>`).join("");

// ------------------------------------------------------------------ the page's source and an app's clipboard

/** The blocks as a page writes them, with its fonts, colours, classes and data. */
function pageSource(blocks: ClipboardHistory["blocks"]): string {
  const seg = (s: Seg) => {
    const w = esc(s.word);
    const tag = { none: "", strong: "strong", em: "em", code: "code", link: "a" }[s.mark];
    const own = s.mark == "link" ? ` href="${LINK}"` : "";
    if (s.dress == "class") return `<${tag || "span"}${own} class="hl" data-k="1" style="background:#ff0">${w}</${tag || "span"}>`;
    const inner = tag ? `<${tag}${own}>${w}</${tag}>` : w;
    return s.dress == "span" ? `<span style="color:#a00;font-family:Georgia;font-size:19px">${inner}</span>` : inner;
  };
  const line = (segs: readonly Seg[]) => segs.map(seg).join(" ");
  return blocks
    .map((b) => {
      if (b.kind == "quote")
        return `<blockquote class="msg" style="border-left:3px solid #ccc">${b.parts.map((p) => `<p>${line(p)}</p>`).join("")}</blockquote>`;
      if (b.kind == "ul" || b.kind == "ol")
        return `<${b.kind} style="color:#234">${b.parts.map((p) => `<li class="item">${line(p)}</li>`).join("")}</${b.kind}>`;
      if (b.kind == "nested")
        return `<ul style="color:#234"><li class="item"><p>${line(b.parts[0])}</p>${
          b.parts.length > 1
            ? `\n<ul>${b.parts
                .slice(1)
                .map((p) => `<li>${line(p)}</li>`)
                .join("")}</ul>`
            : ""
        }</li></ul>`;
      if (b.kind == "pre") return `<pre class="code" style="font-family:Menlo;color:#060">${esc(codeOf(b.parts))}</pre>`;
      return `<${b.kind} class="lead" style="color:#234;font-family:Georgia" data-k="2">${line(b.parts[0])}</${b.kind}>`;
    })
    .join("\n");
}

/** The blocks as another app (a word processor, a chat, a web page) puts them on the clipboard: formatting by styles. */
function appHtml(blocks: ClipboardHistory["blocks"]): string {
  const S = "font-family:Arial;font-size:11pt;color:#000000;background-color:transparent";
  const seg = (s: Seg) => {
    const w = esc(s.word);
    if (s.mark == "strong")
      return s.dress == "bare"
        ? `<strong>${w}</strong>`
        : s.dress == "span"
          ? `<span style="${S};font-weight:700">${w}</span>`
          : `<span class="c1">${w}</span>`;
    if (s.mark == "em") return s.dress == "span" ? `<span style="${S};font-style:italic">${w}</span>` : `<i class="x">${w}</i>`;
    if (s.mark == "code") return `<code style="${S}">${w}</code>`;
    if (s.mark == "link") return `<a href="${LINK}" style="color:#15c"><span style="${S};color:#1155cc">${w}</span></a>`;
    return s.dress == "bare" ? w : s.dress == "span" ? `<span style="${S};font-weight:400">${w}</span>` : `<font color="red">${w}</font>`;
  };
  const line = (segs: readonly Seg[]) => segs.map(seg).join(" ");
  const body = blocks
    .map((b) => {
      if (b.kind == "quote")
        return `<blockquote type="cite" data-stringify-type="quote">${b.parts.map((p) => `<p dir="ltr">${line(p)}</p>`).join("")}</blockquote>`;
      const li = (p: readonly Seg[], level: number) =>
        `<li aria-level="${level}" style="${S}"><p dir="ltr" role="presentation">${line(p)}</p></li>`;
      if (b.kind == "ul" || b.kind == "ol") return `<${b.kind} style="margin:0">${b.parts.map((p) => li(p, 1)).join("")}</${b.kind}>`;
      // Google Docs' nested list: a list after the item, the depth in aria-level.
      if (b.kind == "nested")
        return `<ul style="margin:0">${li(b.parts[0], 1)}${
          b.parts.length > 1
            ? `<ul>${b.parts
                .slice(1)
                .map((p) => li(p, 2))
                .join("")}</ul>`
            : ""
        }</ul>`;
      if (b.kind == "pre") return `<pre style="${S}">${esc(codeOf(b.parts))}</pre>`;
      return `<${b.kind} dir="ltr" style="${S};line-height:1.38">${line(b.parts[0])}</${b.kind}>`;
    })
    .join("");
  return `<meta charset="utf-8"><style>.c1 { font-weight: bold; color: #c00 }</style><b style="font-weight:normal;" id="docs-internal-guid-1">${body}</b>`;
}

// ------------------------------------------------------------------ the driver

const page = (body: string) => `<!doctype html>\n<html>\n<head><title>Clipboard</title></head>\n<body>\n${body}\n</body>\n</html>`;
const EMPTY = page("<p><br></p>");

/** A clipboard, as the browser gives one to a copy or a paste event. */
function clipboard(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init));
  return { files: [], setData: (t: string, v: string) => void data.set(t, v), getData: (t: string) => data.get(t) ?? "", data };
}

const texts = (n: SimNode, out: SimText[] = []): SimText[] => {
  if (n instanceof SimText) {
    if (n.nodeValue.trim()) out.push(n);
  } else for (const c of n.childNodes) texts(c, out);
  return out;
};

/** Selects all the text of the page and copies it, through the editor's copy handler. */
function copyAll(sim: ReturnType<typeof mountSimEditor>): { html: string; text: string; handled: boolean } {
  const t = texts(sim.doc.body);
  const first = t[0]!,
    last = t.at(-1)!;
  sim.doc.getSelection().setBaseAndExtent(first, 0, last, last.length);
  const c = clipboard();
  const ev = sim.doc.dispatch({ type: "copy", target: first.parentNode, cancelable: true, clipboardData: c } as never);
  return { html: c.getData("text/html"), text: c.getData("text/plain"), handled: ev.defaultPrevented };
}

/** Copies the first line in the page alone (all of its element), through the editor's copy handler. */
function copyFirst(sim: ReturnType<typeof mountSimEditor>): { html: string; text: string } {
  const first = texts(sim.doc.body)[0]!;
  const line = first.parentElement!.closest("p,h2,h3,li,pre")!;
  sim.doc.getSelection().setBaseAndExtent(line, 0, line, line.childNodes.length);
  const c = clipboard();
  sim.doc.dispatch({ type: "copy", target: first.parentNode, cancelable: true, clipboardData: c } as never);
  return { html: c.getData("text/html"), text: c.getData("text/plain") };
}

/** Copies from the start of the list nested in the first block to the end of the page (null: it has none). */
function copyFromNested(sim: ReturnType<typeof mountSimEditor>): { html: string; text: string } | null {
  const inner = sim.doc.body.querySelector("ul")?.querySelector("li")?.querySelector("ul");
  if (!inner) return null;
  const start = texts(inner)[0]!,
    last = texts(sim.doc.body).at(-1)!;
  sim.doc.getSelection().setBaseAndExtent(start, 0, last, last.length);
  const c = clipboard();
  sim.doc.dispatch({ type: "copy", target: start.parentNode, cancelable: true, clipboardData: c } as never);
  return { html: c.getData("text/html"), text: c.getData("text/plain") };
}

/** Pastes into an empty page's paragraph, through the editor's paste handler: the page's body as its source has it. */
function pasteIntoEmpty(data: Record<string, string>): { body: string; sim: ReturnType<typeof mountSimEditor> } {
  const sim = mountSimEditor(EMPTY);
  const p = sim.doc.querySelector("p")!;
  sim.doc.getSelection().collapse(p, 0);
  sim.doc.dispatch({ type: "paste", target: p, cancelable: true, clipboardData: clipboard(data) } as never);
  const src = sim.page.state.doc.toString();
  const body = src.slice(src.indexOf("<body>") + 6, src.indexOf("</body>"));
  // Without the source's line breaks and indents, but in a code block.
  return { body: body.replace(/(<pre>[\s\S]*?<\/pre>)|\n\s*/g, (_, pre?: string) => pre ?? ""), sim };
}

export interface ClipboardObservation {
  readonly copy: { html: string; text: string; handled: boolean };
  /** A copy of the first line alone. */
  readonly first: { html: string; text: string };
  /** A copy that starts in the list nested in the first block (null: none): those items are the top level. */
  readonly fromNested: { html: string; text: string } | null;
  /** The copy pasted back into a page, and that page copied again. */
  readonly roundTrip: { body: string; again: { html: string; text: string } };
  /** Another app's HTML pasted into the page. */
  readonly richPaste: string;
  /** Plain text pasted into the page. */
  readonly plainPaste: string;
}

export function driveEditorClipboard(plan: ClipboardHistory, observe: (cp: string, val: unknown) => void): void {
  const kinds = new Set(plan.blocks.map((b) => b.kind));
  if (kinds.has("quote")) observe("reach", "copy-quote");
  if (kinds.has("ul") || kinds.has("ol")) observe("reach", "copy-list");
  if (kinds.has("nested") && plan.blocks.some((b) => b.kind == "nested" && b.parts.length > 1)) observe("reach", "copy-nested-list");
  if (kinds.has("pre")) observe("reach", "copy-code-block");
  if (kinds.has("h2") || kinds.has("h3")) observe("reach", "copy-heading");
  const segs = plan.blocks.flatMap((b) => b.parts.flat());
  if (segs.some((s) => s.dress != "bare")) observe("reach", "copy-styled");
  if (segs.some((s) => s.mark == "link")) observe("reach", "copy-link");
  if (plan.plain.some((p) => p.length > 1)) observe("reach", "plain-line-break");

  const source = page(pageSource(plan.blocks));
  const copy = copyAll(mountSimEditor(source));
  const first = copyFirst(mountSimEditor(source));
  // (Not when a list follows it: its items are a level up, and the nested ones keep their depth below them.)
  const nested = plan.blocks[0].kind == "nested" && !["ul", "nested"].includes(plan.blocks[1].kind);
  const fromNested = nested ? copyFromNested(mountSimEditor(source)) : null;
  if (fromNested) observe("reach", "copy-from-nested");
  const back = pasteIntoEmpty({ "text/html": copy.html, "text/plain": copy.text });
  const again = copyAll(back.sim);
  const rich = pasteIntoEmpty({ "text/html": appHtml(plan.blocks), "text/plain": expectedCopy(plan.blocks).text });
  const plain = pasteIntoEmpty({ "text/plain": plainText(plan.plain) });
  observe("out", {
    copy,
    first,
    fromNested,
    roundTrip: { body: back.body, again: { html: again.html, text: again.text } },
    richPaste: rich.body,
    plainPaste: plain.body,
  } satisfies ClipboardObservation);
}
