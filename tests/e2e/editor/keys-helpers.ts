// The Editor oracle's central law in a real browser (its first level, with no browser: dev/oracles/editor/keys-laws.ts):
// after any sequence of keys, the page in the editor looks as a second page does that is made anew from the saved
// file. A seed gives the keys; a person's real keys and clicks go into one tab; a second tab opens the same document;
// then the two are compared: the elements with their attributes and text, each element's box, and the pixels.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DISK_MS, editor, F, TIMESCALE, type Editor } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { agentClosed, expect, goto, settle, type Page } from "../helpers/fixtures";

export type Key =
  /** A click in the `block`th text block, `at` along its text (0 to 1), then Shift+ArrowRight `extend` times. */
  | { kind: "click"; block: number; at: number; extend: number }
  | { kind: "type"; text: string }
  | { kind: "press"; combo: string }
  | { kind: "paste"; what: keyof typeof PASTES };

const PASTES = {
  words: { text: "two words" },
  lines: { text: "first line\nsecond line\n\nnew paragraph" },
  html: {
    html: '<p style="color: red">A <b>bold</b> and <i>slanted</i> paste.</p><p>Second.</p>',
    text: "A bold and slanted paste.\n\nSecond.",
  },
  list: { html: "<ul><li>One</li><li>Two</li></ul>", text: "- One\n- Two" },
} as const;

const WORD_BACK = process.platform == "darwin" ? "Alt+Backspace" : "Control+Backspace";
const COMBOS = [
  ...["Enter", "Enter", "Enter", "Shift+Enter", "Backspace", "Backspace", "Backspace", "Delete", WORD_BACK, "Tab", "Shift+Tab"],
  ...["ControlOrMeta+b", "ControlOrMeta+i", "ControlOrMeta+e", "ControlOrMeta+u", "ControlOrMeta+Shift+x"],
  ...["ControlOrMeta+z", "ControlOrMeta+z", "ControlOrMeta+Shift+z", "ControlOrMeta+x"],
];
const TEXTS = ["a", " ", "W", "é", "<", "&", "*", "`", "#", "- ", "1. ", ". ", "word "];

/** The keys of a seed: the same keys for the same seed (mulberry32). */
export function keysOf(seed: number, n: number): Key[] {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const click = (): Key => ({ kind: "click", block: Math.floor(rnd() * 12), at: rnd(), extend: pick([0, 0, 0, 1, 3, 9, 40]) });
  const keys: Key[] = [click()];
  while (keys.length < n) {
    const r = rnd();
    keys.push(
      r < 0.18
        ? click()
        : r < 0.45
          ? { kind: "type", text: pick(TEXTS) }
          : r < 0.92
            ? { kind: "press", combo: pick(COMBOS) }
            : { kind: "paste", what: pick(Object.keys(PASTES) as (keyof typeof PASTES)[]) }
    );
  }
  return keys;
}

/** In the page: a point in the `block`th text block that shows, `at` along its text. */
const POINT = (block: number, at: number) => `(() => {
  const blocks = [...${F}.querySelectorAll("[data-erga-text]")].filter((e) => e.getClientRects().length);
  if (!blocks.length) return null;
  const el = blocks[${block} % blocks.length];
  el.scrollIntoView({ block: "center" });
  const texts = [];
  for (const w = ${F}.createTreeWalker(el, 4); w.nextNode(); )
    if (w.currentNode.parentElement.closest("[data-erga-text]") == el && w.currentNode.nodeValue.length) texts.push(w.currentNode);
  const total = texts.reduce((n, t) => n + t.nodeValue.length, 0);
  if (!total) { const r = el.getBoundingClientRect(); return { x: r.left + 2, y: r.top + r.height / 2 }; }
  let i = Math.min(total - 1, Math.floor(${at} * total));
  const t = texts.find((t) => (i < t.nodeValue.length ? true : ((i -= t.nodeValue.length), false)));
  const rg = ${F}.createRange(); rg.setStart(t, i); rg.setEnd(t, i + 1);
  const r = rg.getClientRects()[0] ?? el.getBoundingClientRect();
  return { x: r.left + (${at} > 0.97 ? r.width - 0.5 : 0.5), y: r.top + r.height / 2 };
})()`;

/** Sends the keys as a person does: the mouse for a click, the keyboard for the rest, the clipboard's event for a paste. */
export async function pressKeys(ed: Editor, keys: Key[]): Promise<void> {
  for (const k of keys) {
    if (k.kind == "click") {
      await ed.settle();
      const p = await ed.frame<{ x: number; y: number } | null>(POINT(k.block, k.at));
      if (!p) continue;
      const f = await ed.frameAt();
      await ed.click(f.x + p.x, f.y + p.y);
      for (let i = 0; i < k.extend; i++) await ed.press("Shift+ArrowRight");
    } else if (k.kind == "type") await ed.type(k.text);
    else if (k.kind == "press") await ed.press(k.combo);
    else {
      const p: { text: string; html?: string } = PASTES[k.what];
      await ed.frame(
        `(() => { const dt = new DataTransfer(); dt.setData("text/plain", ${JSON.stringify(p.text)}); ${p.html ? `dt.setData("text/html", ${JSON.stringify(p.html)});` : ""} ${F}.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); })()`
      );
    }
  }
  await ed.settle();
}

/**
 * In the page: its elements in order, each with its place in the tree, its attributes, its own text and its box on the
 * page. Not the editor's own: its layers, its attributes and its classes (page-runtime/room/check.ts leaves out the same).
 */
const ELEMENTS = `(() => {
  const own = (n) => n.hasAttribute("data-erga-caret") || n.hasAttribute("data-erga") || n.localName.startsWith("erga-");
  const OPAQUE = new Set(["script", "style", "template", "noscript", "iframe"]);
  const EDITOR = new Set(["contenteditable", "spellcheck", "data-erga-text"]);
  const round = (n) => Math.round(n * 100) / 100;
  const out = [];
  const walk = (el, path) => {
    let i = 0, text = "";
    const texts = [];
    for (const c of el.childNodes) {
      if (c.nodeType == 3) text += c.nodeValue;
      if (c.nodeType != 1 || own(c)) continue;
      texts.push(text), (text = "");
      const p = path + ">" + c.localName + ":" + i++;
      const attrs = [...c.attributes]
        .filter((a) => !EDITOR.has(a.name))
        .map((a) => a.name + "=" + (a.name == "class" ? a.value.split(/\\s+/).filter((x) => x && !x.startsWith("erga-")).join(" ") : a.value))
        .filter((a) => a != "class=")
        .sort();
      const r = c.getBoundingClientRect();
      const entry = { path: p, attrs, text: [], box: [r.left + scrollX, r.top + scrollY, r.width, r.height].map(round) };
      out.push(entry);
      if (!OPAQUE.has(c.localName)) entry.text = walk(c, p);
    }
    texts.push(text);
    return texts.map((t) => t.replace(/\\u00a0/g, " ")).filter((t) => /\\S/.test(t));
  };
  walk(${F}.body, "body");
  return out;
})()`;
type Shown = { path: string; attrs: string[]; text: string[]; box: number[] };

/**
 * For the pictures: nothing of the editor's own shows (its layers, a comment's box and the mark on its text), and no
 * caret, selection or focus ring; and the browser draws the
 * whole page again. (It draws a typed block again inside the block's box only: where a glyph's edge reaches one pixel
 * out of the box, at the left of "#", that pixel stayed as it was, lighter by up to 5 of 255 than on a page drawn
 * whole: 5 of 40 seeds.)
 */
const BARE = `(() => {
  const s = ${F}.createElement("style");
  s.setAttribute("data-erga", "");
  const marks = [...CSS.highlights.keys()].map((name) => "::highlight(" + name + ") { background-color: transparent !important; text-decoration: none !important }").join(" ");
  const bare = '[data-erga]:not(style), [data-erga-caret] { visibility: hidden !important } erga-controls, erga-comments, erga-marks, erga-peers, erga-caret, erga-undo-point, erga-slash { display: none !important } * { caret-color: transparent !important; outline: none !important } ::selection { background: transparent !important } ' + marks;
  s.textContent = bare + " html { display: none !important }";
  ${F}.head.append(s);
  ${F}.getSelection().removeAllRanges();
  const drawn = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
  return drawn().then(() => ((s.textContent = bare), scrollTo(0, 0), drawn()));
})()`;

/** A picture of the document's page in the tab, as PNG bytes in base64: the page alone, with nothing of Erga's window over it. */
async function picture(page: Page): Promise<string> {
  const clip = await page.evaluate(async () => {
    const frame = document.getElementById("frame")!;
    for (let el: Element = frame; el.parentElement; el = el.parentElement)
      for (const beside of el.parentElement.children)
        if (beside != el) (beside as HTMLElement).style.setProperty("visibility", "hidden", "important");
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
    const r = frame.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  });
  return (await page.screenshot({ clip })).toString("base64");
}

/** How many pixels of two pictures differ, and the box around them; decoded in the tab. */
const pixelsApart = (page: Page, a: string, b: string) =>
  page.evaluate(
    async ({ a, b }) => {
      const data = async (png: string) => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext("2d")!;
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, c.width, c.height);
      };
      const [x, y] = [await data(a), await data(b)];
      if (x.width != y.width || x.height != y.height) return { apart: -1, box: [x.width, x.height, y.width, y.height] };
      let apart = 0;
      const box = [x.width, x.height, 0, 0];
      for (let i = 0; i < x.data.length; i += 4) {
        if (x.data[i] == y.data[i] && x.data[i + 1] == y.data[i + 1] && x.data[i + 2] == y.data[i + 2]) continue;
        apart++;
        const px = (i / 4) % x.width,
          py = Math.floor(i / 4 / x.width);
        box[0] = Math.min(box[0]!, px);
        box[1] = Math.min(box[1]!, py);
        box[2] = Math.max(box[2]!, px);
        box[3] = Math.max(box[3]!, py);
      }
      return { apart, box };
    },
    { a, b }
  );

/**
 * The page in the editor beside a second page, made anew of the saved file in a tab of its own: the same elements,
 * attributes and text; each element's box the same; the same pixels. `name` names the pictures kept when they differ
 * (.e2e/shots/).
 */
export async function looksAsItsFile(ed: Editor, name: string): Promise<void> {
  await ed.settle();
  const source = await ed.source();
  await expect.poll(() => ed.disk(), { timeout: DISK_MS, message: "the file has what the editor has" }).toBe(source);

  const page = await ed.page.context().newPage();
  try {
    await page.addInitScript((timescale) => {
      if (window.top != window) return;
      (window as any).__ergaTimescale = timescale;
      (window as any).__ergaCheck = true;
    }, TIMESCALE);
    await agentClosed(page);
    await goto(page, `${ed.address}?edit`);
    const fresh = editor(page, { address: ed.address, dir: ed.dir, file: ed.file });
    await fresh.loaded();
    await fresh.frame(`${F}.fonts.ready.then(() => true)`);
    await settle(page);
    expect(await fresh.source(), "the second page has the file's text").toBe(source);

    const [live, anew] = [await ed.frame<Shown[]>(ELEMENTS), await fresh.frame<Shown[]>(ELEMENTS)];
    const bare = (xs: Shown[]) => xs.map(({ path, attrs, text }) => ({ path, attrs, text }));
    expect(bare(live), "the page's elements, attributes and text are the file's").toEqual(bare(anew));
    expect(live, "each element's box is where the file's page has it").toEqual(anew);

    await ed.frame(BARE);
    await fresh.frame(BARE);
    await ed.page.bringToFront();
    await settle(ed.page);
    const a = await picture(ed.page);
    await page.bringToFront();
    await settle(page);
    const b = await picture(page);
    const d = await pixelsApart(page, a, b);
    if (d.apart) {
      const dir = join(ROOT, ".e2e", "shots");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}-live.png`), Buffer.from(a, "base64"));
      writeFileSync(join(dir, `${name}-file.png`), Buffer.from(b, "base64"));
    }
    expect(d, `the page's pixels are the file's page's (pictures: .e2e/shots/${name}-live.png, -file.png)`).toEqual({
      apart: 0,
      box: d.box,
    });
  } finally {
    await page.close();
    await ed.page.bringToFront();
  }
}
