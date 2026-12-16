// Helpers of the list journeys (lists.e2e.ts): the caret put in an item's text with a click, and where the focus is.
import { F, type Editor } from "../helpers/editor";

/**
 * The document's text as the page's editor has it now. The shell's text (ed.source()) follows it a moment later, and
 * after keys that bring an earlier text back it may still show an older one: a step that keeps a text to compare with
 * later reads it here, and waits for the shell's with expect.poll.
 */
export const textNow = (ed: Editor) => ed.frame<string>("window.ergaFrame.page.state.doc.toString()");

/** The page's frame has the focus in the tab, with the caret in a text block. */
export const focused = async (ed: Editor) =>
  (await ed.eval<boolean>(`document.activeElement?.id == "frame"`)) &&
  (await ed.frame<boolean>(`document.hasFocus()`)) &&
  (await ed.caretIn("[data-erga-text]"));

/** Puts the caret `at` characters into an element's text, with a click. */
export const caret = async (ed: Editor, selector: string, at: number) => {
  await ed.rectOf(selector);
  const p = await ed.charAt(selector, at);
  await ed.click(p.x, p.y);
  await ed.idle();
};

/** How many items are in a list that is in another item. */
export const nested = (ed: Editor) => ed.count("li li");

/** An element that the page's source does not have, put in the page's body as a browser extension does. */
export const extension = (ed: Editor, tag: string) => ed.frame(`(${F}.body.appendChild(${F}.createElement("${tag}")), true)`);

/** How many lines an item shows: the tops of its boxes, those within a few pixels of each other (a checkbox and its text) as one. */
export const lines = (ed: Editor, selector: string) =>
  ed.frame<number>(
    `(() => { const r = ${F}.createRange(); r.selectNodeContents(${F}.querySelector(${JSON.stringify(selector)})); const tops = [...r.getClientRects()].filter((x) => x.width || x.height).map((x) => x.top).sort((a, b) => a - b); return tops.filter((t, i) => !i || t - tops[i - 1] > 4).length; })()`
  );

/** The last list in the source, with no line breaks or indents. */
export const lastList = async (ed: Editor) => {
  const src = await ed.source(),
    at = src.lastIndexOf("<ul>");
  return at < 0 ? "" : src.slice(at, src.indexOf("</ul>", at) + 5).replace(/\s*\n\s*/g, "");
};

/** Whether the page's checkbox `n` is ticked. */
export const checked = (ed: Editor, n: number) => ed.frame<boolean>(`${F}.querySelectorAll("input[type=checkbox]")[${n}].checked`);

/** A line of an item's own text (not a list's in it): where it shows in the tab, and its start and end in the source. */
export interface ItemLine {
  id: string;
  text: string;
  left: number;
  right: number;
  y: number;
  start: number;
  /** The end, and the end before a space where the line wraps (the caret shows at the line's end either way). */
  ends: number[];
}

/** Each line of each item that has an id, in the order the page shows them. */
export async function itemLines(ed: Editor): Promise<ItemLine[]> {
  const f = await ed.frameAt();
  const lines = await ed.frame<ItemLine[]>(`(() => {
    const out = [], pos = (t, i) => ergaFrame.page.posFromDOM(t, i);
    for (const li of ${F}.querySelectorAll("li[id]")) {
      const w = ${F}.createTreeWalker(li, 4), r = ${F}.createRange(), mine = [];
      for (let t; (t = w.nextNode()); ) {
        if (t.parentElement.closest("li") != li) continue;
        for (let i = 0; i < t.length; i++) {
          r.setStart(t, i), r.setEnd(t, i + 1);
          const b = r.getBoundingClientRect(), last = mine[mine.length - 1];
          if (!b.width) continue;
          if (!last || b.top > last.top + 4) mine.push({ id: li.id, text: "", top: b.top, bottom: b.bottom, left: b.left, right: b.right, start: pos(t, i), ends: [] });
          const l = mine[mine.length - 1];
          l.text += t.data[i], l.right = Math.max(l.right, b.right), l.bottom = Math.max(l.bottom, b.bottom);
          l.ends = /\\s/.test(t.data[i]) ? [l.ends[0], pos(t, i + 1)] : [pos(t, i + 1)];
        }
      }
      out.push(...mine.map((l) => ({ ...l, y: (l.top + l.bottom) / 2 })));
    }
    return out;
  })()`);
  return lines.map((l) => ({ ...l, left: l.left + f.x, right: l.right + f.x, y: l.y + f.y, ends: l.ends.filter((n) => n != null) }));
}
