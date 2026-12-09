// The page editor's paste, cut and copy: plain text and basic formatting, in and out; pasted files go into the document.

import * as M from "../../../../shared/manuscript";
import { escapeAttr, escapeHtmlText } from "../../../../shared/html";
import * as C from "../../../../contracts/page/clipboard";
import type { Place } from "../../../../contracts/page/reader";
import { exitAnchorEnd, HEADING, standaloneUrl } from "../../../../contracts/page/source";
import * as R from "../../../../shared/browser/clipboard-read";
import { placeOf, publicHref } from "../../../../shared/browser/link-target";
import { pageUrl } from "../../../../document/model/pages";
import { editableAt } from "../api/rules";
import { insertText, pasteBlocks, replaceRange, type TextState } from "./edit";
import { setLink } from "./format";

/**
 * Paste: the clipboard's text with its basic formatting (see clipboard.ts), as one step to undo. HTML when there is
 * some, else plain text, where a blank line starts a paragraph and a line break is a line break. Into a code block,
 * plain text as it is.
 */
export function paste(ts: TextState, e: ClipboardEvent): void {
  const h = ts.host;
  e.preventDefault();
  const data = e.clipboardData;
  const text = (data?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
  const html = data?.getData("text/html") ?? "";
  // Files (a screenshot, a file copied in the Finder): into the document's files, at the caret. Not when the clipboard
  // has HTML too: an app that copies formatted text may add a picture of it.
  const files = [...(data?.files ?? [])];
  if (files.length && !html) return pasteFiles(ts, files);
  const sel = h.currentSelection();
  const u = sel ? M.unitAt(h.units, sel.from) : null;
  if (u?.tag == "pre") {
    if (text) insertText(ts, text, null, "input.paste");
    return;
  }
  // A URL pasted over selected text links the text (as the style bar's link does); where it can't, the URL replaces it.
  const bare = standaloneUrl(text);
  if (sel && !sel.empty && u && bare && setLink(ts, { url: bare.href }) == null) return;
  // An address alone, pasted at the caret, is a link (not in a link or in code).
  if (
    sel?.empty &&
    u &&
    bare &&
    !M.inlineStackAt(h.src(), u, exitAnchorEnd(h.src(), u, sel.from)).some((t) => t.tag == "a" || t.tag == "code")
  )
    return pasteBlocks(ts, [{ tag: "p", html: `<a href="${escapeAttr(bare.href)}">${escapeHtmlText(bare.url)}</a>`, text: bare.url }]);
  // A link to a place in this page, copied from it (as its public address), is #id again.
  const place = pagePlace(ts),
    self = place?.address ? pageUrl(place.address, place.page) + "#" : null;
  const link = (a: Element) => {
    const href = a.getAttribute("href")?.trim() ?? "";
    return self && href.startsWith(self) ? href.slice(self.length - 1) : href;
  };
  let blocks = html ? R.fromHtml(html, link) : [];
  if (!blocks.length) blocks = C.fromText(text);
  if (!blocks.length) return;
  const one = blocks.length == 1 && blocks[0].tag == "p" ? blocks[0] : null;
  // Text alone, in one paragraph: as typed (it can extend a link at the caret).
  if (one && !one.html.includes("<")) {
    insertText(ts, one.text, null, "input.paste");
    return;
  }
  pasteBlocks(ts, blocks);
}

/** Pasted files: to the caller, which adds them to the document's files (onDropFiles), then puts them at the caret. */
function pasteFiles(ts: TextState, files: File[]): void {
  const h = ts.host;
  const at = h.currentSelection().from,
    u = M.unitAt(h.units, at);
  if (h.rendering) return h.config.onDropRefused?.(h.loadingAgain);
  // (No caret in text that can take them: they go to the document's files, and an alert says so.)
  h.config.onDropFiles?.(files, u && h.verify(u) && editableAt(u, at) ? { at } : { point: null });
}

export function cut(ts: TextState, e: ClipboardEvent): void {
  e.preventDefault();
  const sel = ts.host.currentSelection();
  if (!sel || sel.empty) return;
  copy(ts, e);
  replaceRange(ts, sel.from, sel.to, "", "delete.cut");
}

/** Copy: the selected manuscript text (see clipboard), never the widgets around it. */
export function copy(ts: TextState, e: ClipboardEvent): void {
  const data = clipboard(ts);
  if (!data || !e.clipboardData) return;
  e.preventDefault();
  e.clipboardData.setData("text/plain", data.text);
  e.clipboardData.setData("text/html", data.html);
}

/** Where this page is, for the links and pictures in a copy (shared/browser/link-target.ts, Place). */
function pagePlace(ts: TextState): Place | null {
  const win = ts.host.doc?.defaultView;
  return win ? placeOf(win, win.__ergaReader?.config) : null;
}

/**
 * What a copy puts on the clipboard: the text of the units in the selection, without the widgets and other page parts
 * between them, nor anything in a unit that isn't editable text, with the allow-list of contracts/page/clipboard.ts:
 * paragraphs, headings, lists, quotes, code, bold, italic, links and pictures, with no classes or styles, so a paste
 * elsewhere takes the text, not this page's fonts and colours.
 */
function clipboard(ts: TextState): { text: string; html: string } | null {
  const h = ts.host;
  const doc = h.doc,
    sel = doc?.getSelection?.();
  if (!doc || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const lines: C.Line[] = [];
  const taken: Element[] = [];
  const place = pagePlace(ts),
    link = (a: Element) => publicHref(a, place);
  // Widgets and text the page doesn't let you edit, and the editor's own marks.
  const skip = (el: Element) =>
    el.getAttribute("contenteditable") == "false" || el.localName.startsWith("erga-") || el.hasAttribute("data-erga");
  for (const u of h.units) {
    const el = h.elOf(u);
    if (!el?.isConnected || !range.intersectsNode(el) || taken.some((t) => t.contains(el))) continue;
    // A list item's text beside its nested list (manuscript.ts, headOf) ends where the list starts; the list's items
    // are units of their own.
    const block =
      u.contentTo < u.node.closeFrom ? [...el.children].find((c) => !M.INLINE.has(c.localName) && !M.ATOMIC.has(c.localName)) : null;
    if (!block) taken.push(el);
    const r = doc.createRange();
    r.selectNodeContents(el);
    if (block) r.setEndBefore(block);
    if (r.comparePoint(range.startContainer, range.startOffset) == 0) r.setStart(range.startContainer, range.startOffset);
    if (r.comparePoint(range.endContainer, range.endOffset) == 0) r.setEnd(range.endContainer, range.endOffset);
    const pre = u.tag == "pre";
    // A picture's copy (cloned) is the picture on the page with the same src: that one has loaded.
    const image = (img: HTMLImageElement) => {
      const live = [...el.querySelectorAll("img")].find((i) => i.getAttribute("src") == img.getAttribute("src"));
      return live ? R.imageSrc(live) : null;
    };
    const out = R.inline(r.cloneContents(), { pre, heading: HEADING.test(u.tag), link, image, skip });
    if (!out.text.trim() && !out.html.includes("<img")) continue;
    // A list item, or the <p> that holds the text of an item with a list in it.
    const item =
      u.tag == "li" ? el : el.parentElement?.localName == "li" && el.parentElement.firstElementChild == el ? el.parentElement : null;
    const list: ("ul" | "ol")[] = [];
    if (item)
      for (let p = item.parentElement; p && p != doc.body; p = p.parentElement)
        if (p.localName == "ul" || p.localName == "ol") list.unshift(p.localName);
    const tag = item ? "li" : pre || HEADING.test(u.tag) ? (u.tag as C.Line["tag"]) : "p";
    // (A copy has no quotes: a quote's lines are lines as any other, contracts/page/clipboard.ts.)
    lines.push({ tag, list, quote: false, html: out.html, text: out.text });
  }
  return C.clipboardOf(lines);
}
