// A deck's edits: slides (add, duplicate, delete, move, give a layout), the boxes on them (add, place, style,
// duplicate, order, line up, move to another slide, delete, split in two slides, an image) and the deck's theme. Each deck's own api.js imports them from here (<meta name="erga-api"
// content="api.js">, templates/slides/api.js), so every deck has the newest. The deck's editor calls them for every
// button and every drag (erga/deck/editor.js), Erga calls add_image when a person drops an image on a slide, and agents
// call them (call_edit). So what a person does by hand, an agent can do. Not all of the reverse: order_box, move_box,
// align_boxes, duplicate_box's `onto` and set_box's `tone` and `fill` have no button, as an agent does what is more
// than typing and moving a box by hand. `several` makes edits of several boxes one step (the editor's, for boxes selected together).
// This file imports nothing: where an agent's call runs it (worker/sandbox.ts), a page's module has the shared modules
// that it names, and not what those import.
//
// A slide is a <section class="slide"> in <body>, numbered from 1. Each element directly in a slide is a box, numbered
// from 1 in the slide's order (the last one is on top). A slide and a box that these edits make have an id
// (slide-k3f9, box-0a2x), and every edit takes the id in place of the number: a number is another slide after a person
// moves one, and an id is not. A text box is
//   <div class="box body" id="box-0a2x" style="left: 6%; top: 30%; width: 88%"><p>Words</p></div>
// with its place in percent of the slide (left and width of its width, top of its height; its height fits its text),
// its text style as a class (title, heading or body; a title's first line is an h1, a heading's an h2), text-align in
// its style, and data-hint for the grey words an empty box shows in the editor. A slide's layout is its data-layout
// (LAYOUTS: where its text boxes go, and the page's styles say how such a slide looks). The deck's theme is six
// properties in the page's <style id="theme"> (THEMES), which its other styles use.
// Pure, with no page: it reads the HTML as written and answers Erga's operations.

const ROLES = ["title", "heading", "body"];
const ALIGNS = ["left", "center", "right"];
/** How align_boxes lines boxes up: on an edge, on their middle, or with even room between them. */
const LINES = ["left", "center", "right", "top", "columns", "rows"];
/** A box's ink and its fill, in the theme's colours: what set_box writes in its style (null: nothing, the slide's own). */
const TONES = { ink: null, muted: "var(--muted)", accent: "var(--accent)", paper: "var(--paper)" };
const FILLS = { none: null, tint: "color-mix(in srgb, var(--accent) 12%, var(--paper))", accent: "var(--accent)", ink: "var(--ink)" };
/** What a filled box has with its fill: round corners, and more room around its text. */
const FILLED = { "border-radius": "1.2cqw", padding: "1.6cqw 2cqw" };
/** The slide's margins, where a new box starts: percent of its width, and of its height. */
const MX = 6,
  MY = 10;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** Boxes with no text of their own: a text style says nothing about them. */
const PICTURE = new Set([...VOID, "svg", "video", "audio", "canvas", "iframe", "object", "picture"]);
/** What ends an open paragraph, as a browser reads it. */
const BLOCK = /^(address|article|aside|blockquote|div|dl|fieldset|figure|footer|form|h[1-6]|header|hr|main|nav|ol|p|pre|section|table|ul)$/;

/**
 * The layouts: each its name for a person and its text boxes, in the order that a slide's words go to them
 * (set_layout). A box: its text style, its place (x, y and w, in percent), the grey words it shows while empty, and
 * how its text lines up. The editor draws its menu of layouts from this list.
 */
const slot = (role, x, y, w, hint, align = "left") => ({ role, x, y, w, hint, align });
export const LAYOUTS = {
  title: { name: "Title", boxes: [slot("title", MX, 32, 88, "Title", "center"), slot("body", MX, 52, 88, "Subtitle", "center")] },
  section: { name: "Section", boxes: [slot("title", MX, 34, 70, "Section"), slot("body", MX, 56, 70, "What comes next")] },
  content: { name: "Title and text", boxes: [slot("heading", MX, MY, 88, "Title"), slot("body", MX, 30, 88, "Text")] },
  two: {
    name: "Two columns",
    boxes: [slot("heading", MX, MY, 88, "Title"), slot("body", MX, 30, 42, "Text"), slot("body", 52, 30, 42, "Text")],
  },
  picture: { name: "Text and picture", boxes: [slot("heading", MX, MY, 42, "Title"), slot("body", MX, 30, 42, "Text")] },
  quote: { name: "Quote", boxes: [slot("heading", 12, 24, 76, "A quote"), slot("body", 12, 66, 76, "Who said it")] },
  statement: { name: "Big statement", boxes: [slot("title", 8, 34, 84, "One big idea", "center")] },
  blank: { name: "Blank", boxes: [] },
};
const LAYOUT = {
  type: "string",
  enum: Object.keys(LAYOUTS),
  description:
    "content: a heading and text. title: a title and a line, in the middle. section: a new part's title. two: a heading and two columns. picture: a heading and text at the left, room for a picture at the right. quote: a quote and who said it. statement: one large line. blank: no boxes.",
};

/** The themes: each its name for a person and the six properties of a deck's look. */
const SANS = '"Erga Inter", system-ui, sans-serif';
const theme = (name, paper, ink, muted, accent, display = `"Instrument Sans", ${SANS}`, text = SANS) => ({
  name,
  paper,
  ink,
  muted,
  accent,
  display,
  text,
});
export const THEMES = {
  erga: theme("Erga", "#fdfcf9", "#1c1c1f", "#6b6b73", "#2457c5"),
  paper: theme("Warm paper", "#f4ecdf", "#2a2118", "#7b6b58", "#b3471d", '"Literata", Georgia, serif'),
  studio: theme("Studio dark", "#17181c", "#f1f0ec", "#9c9ca6", "#f2b84b"),
  blueprint: theme("Blueprint", "#10335c", "#edf4ff", "#a9c1e0", "#7fd4ff", 'ui-monospace, "SF Mono", Menlo, Consolas, monospace'),
  signal: theme("Signal", "#ffffff", "#111113", "#66666e", "#e23a2e"),
};
/** A theme as the page holds it: its <style id="theme">. */
export const themeStyle = (t) =>
  `<style id="theme">\n  .slide { --paper: ${t.paper}; --ink: ${t.ink}; --muted: ${t.muted}; --accent: ${t.accent}; --display: ${t.display}; --text: ${t.text}; }\n</style>`;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s) => esc(s).replace(/"/g, "&quot;");
const r1 = (v) => Math.round(v * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const slideSel = (n) => `body > section:nth-of-type(${n})`;
const boxSel = (n, k) => `${slideSel(n)} > *:nth-child(${k})`;

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

/**
 * The elements directly in a piece of the HTML (from, to): each one's tag, open tag, id and place (from; `end`, where
 * its content ends; to). A <style>, a <script> or an <aside> (a slide's notes) is in the list too (`aside`); comments are not. A tag left open is
 * closed where a browser closes it: by the end of the element around it, and a paragraph by the next block.
 */
function kids(html, from, to) {
  const re = new RegExp(TOKEN.source, "g"),
    out = [],
    open = [];
  let el = null;
  /** The elements open from `depth` on end at `end`, and their end tag at `at`. */
  const close = (depth, end, at) => {
    open.length = depth;
    if (depth == 0 && el) (el.end = end), (el.to = at), (el = null);
  };
  re.lastIndex = from;
  for (let m; (m = re.exec(html)) && m.index < to; ) {
    if (!m[3]) {
      if (m[1] && !open.length)
        out.push({ tag: m[1].toLowerCase(), open: /^<[^>]*>/.exec(m[0])[0], id: null, from: m.index, to: re.lastIndex, aside: true });
      continue;
    }
    const tag = m[3].toLowerCase(),
      alone = VOID.has(tag) || /\/\s*$/.test(m[4]);
    if (m[2]) {
      const depth = open.lastIndexOf(tag);
      if (depth >= 0) close(depth, m.index, re.lastIndex);
      continue;
    }
    if (open.at(-1) == "p" && BLOCK.test(tag)) close(open.length - 1, m.index, m.index);
    if (!open.length) {
      out.push(
        (el = { tag, open: m[0], id: attrOf(m[0], "id"), from: m.index, end: re.lastIndex, to: re.lastIndex, aside: tag == "aside" })
      );
      if (alone) el = null;
    }
    if (!alone) open.push(tag);
  }
  close(0, to, to);
  return out;
}

/**
 * The deck as written: each slide, with its boxes. A <style> or a <script> directly in a slide is among them
 * (`aside`), so a box's number is its place among the slide's elements, as the page counts them (:nth-child).
 */
function read(html) {
  // The <body> tag itself: not those words in a comment or a style before it. (A piece of HTML with no <body>: all of it.)
  const re = new RegExp(TOKEN.source, "g");
  let start = 0;
  for (let m; (m = re.exec(html)); )
    if (m[3]?.toLowerCase() == "body" && !m[2]) {
      start = re.lastIndex;
      break;
    }
  return kids(html, start, html.length)
    .filter((s) => s.tag == "section")
    .map((s) => ({ ...s, boxes: kids(html, s.from + s.open.length, s.end) }));
}

/** The one element that a piece of HTML is, when `ok` says it is the right one (false: it is not that, or not alone). */
function alone(piece, ok) {
  if (typeof piece != "string") return false;
  const [el] = kids(piece, 0, piece.length);
  return el && ok(el) && !piece.slice(0, el.from).trim() && !piece.slice(el.to).trim() ? el : false;
}
const hasClass = (el, name) => !el.aside && new RegExp(`(^|\\s)${name}(\\s|$)`).test(attrOf(el.open, "class") ?? "");

/** An attribute of an open tag, as written (null: it has none). */
function attrOf(open, name) {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(open);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3])
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
/** A style attribute as its declarations, in order. */
function styleOf(text) {
  const out = new Map();
  for (const d of String(text ?? "").split(";")) {
    const i = d.indexOf(":");
    if (i > 0 && d.slice(i + 1).trim()) out.set(d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim());
  }
  return out;
}
/** An open tag with an attribute set: in the attribute's place, or last. */
function withAttr(open, name, value) {
  const quoted = ` ${name}="${escAttr(value)}"`,
    had = new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`, "i");
  return had.test(open) ? open.replace(had, () => quoted) : open.replace(/\s*\/?>$/, (end) => quoted + end.trimStart());
}
/**
 * New ids for a page: ids("box") is "box-0a2x". Made from the page as written (the same page gives the same ids:
 * apply is pure), and never one that the page has.
 */
function newIds(html) {
  const used = new Set();
  for (const m of html.matchAll(/\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) used.add(m[1] ?? m[2] ?? m[3]);
  let h = 2166136261;
  for (let i = 0; i < html.length; i++) h = Math.imul(h ^ html.charCodeAt(i), 16777619);
  return (kind) => {
    for (;;) {
      h ^= h << 13;
      h ^= h >>> 17;
      h ^= h << 5;
      h ||= 1;
      const id = `${kind}-${(h >>> 0).toString(36).padStart(4, "0").slice(-4)}`;
      if (!used.has(id)) return (used.add(id), id);
    }
  };
}
const styleText = (map) => [...map].map(([k, v]) => `${k}: ${v}`).join("; ");
const pct = (v) => `${r1(v)}%`;
const num = (v) => (typeof v == "number" && Number.isFinite(v) ? v : null);

/**
 * A text box's HTML. Its text is plain: each line a paragraph. A title's first line is a heading (h1), and a
 * heading's an h2: a document is named after its first h1, and a reader's tools find the headings.
 */
function textBox({ id, role, x, y, w, align, hint, text }) {
  const style = `left: ${pct(x)}; top: ${pct(y)}; width: ${pct(w)}` + (align && align != "left" ? `; text-align: ${align}` : "");
  const lines = String(text ?? "").split("\n"),
    first = role == "title" ? "h1" : role == "heading" ? "h2" : "p";
  return (
    `<div class="box ${role}" id="${id}"${hint ? ` data-hint="${escAttr(hint)}"` : ""} style="${style}">` +
    lines.map((l, i) => `<${i ? "p" : first}>${esc(l)}</${i ? "p" : first}>`).join("") +
    `</div>`
  );
}
/** A new slide's HTML, in a layout: `title` is the words of its first box, `text` of its first box of text. */
function slideHtml(ids, layout, title, text) {
  const boxes = LAYOUTS[layout].boxes,
    body = boxes.findIndex((b, i) => i && b.role == "body");
  return (
    `<section class="slide" data-layout="${layout}" id="${ids("slide")}">\n` +
    boxes.map((b, i) => `  ${textBox({ id: ids("box"), ...b, text: i == 0 ? title : i == body ? text : "" })}\n`).join("") +
    `</section>`
  );
}

const obj = (properties, required) => ({ type: "object", properties, required });
// A slide or a box: by its number, or by its id.
const REF = { anyOf: [{ type: "integer", minimum: 1 }, { type: "string" }] };
const SLIDE = {
  ...REF,
  description: "The slide: its number, from 1, in the deck's order, or its id (the same after slides move).",
};
const BOX = {
  ...REF,
  description: "The box: its number on its slide, from 1, in the slide's order (the last is on top), or its id (then slide is not needed).",
};
const ONTO = {
  ...REF,
  description: "The slide it goes to: its number or its id. There it is the last box.",
};
const X = { type: "number", description: "Its left edge, in percent of the slide's width (the margin is 6)." };
const Y = { type: "number", description: "Its top edge, in percent of the slide's height (the margin is 10)." };
const W = {
  type: "number",
  description: "Its width, in percent of the slide's width (text: 8 to 100; a picture may be narrower). Its height fits its content.",
};
const ROLE = { type: "string", enum: ROLES, description: "Its text style: title, heading or body. The page's styles say how each looks." };
const ALIGN = { type: "string", enum: ALIGNS, description: "How its text lines up." };
const SIZE = {
  type: "number",
  description:
    "Its text's size, in hundredths of the slide's width (by the page's styles a body's is 2.8, a heading's 4.4, a title's 6.4); 0 for its text style's own size.",
};
const TONE = {
  type: "string",
  enum: Object.keys(TONES),
  description:
    "Its text's colour, one of the theme's: ink (the slide's own), muted, accent, or paper (for text on a fill of accent or ink).",
};
const FILL = {
  type: "string",
  enum: Object.keys(FILLS),
  description:
    "Its background, from the theme: none, tint (a light wash of the accent), accent or ink. A filled box has round corners and more room around its text.",
};

const EDITS = [
  {
    name: "add_slide",
    description: "Adds a slide after another: in a layout, or a whole slide from its HTML.",
    input: obj(
      {
        after: {
          anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }],
          description: "The slide it comes after, by number or id; 0 for the start.",
        },
        layout: { ...LAYOUT, description: `Default content. ${LAYOUT.description}` },
        title: { type: "string", description: "The words of its first box, plain text (else an empty box with a hint)." },
        text: { type: "string", description: "The words of its first box of text, plain; each line is a paragraph." },
        html: {
          type: "string",
          description:
            'In place of a layout and words: the whole slide as HTML, one <section class="slide"> with its boxes (a copy of a slide). It and its boxes get new ids.',
        },
      },
      ["after"]
    ),
  },
  {
    name: "duplicate_slide",
    description: "Puts a copy of a slide after it.",
    input: obj({ slide: SLIDE }, ["slide"]),
  },
  { name: "delete_slide", description: "Deletes a slide.", input: obj({ slide: SLIDE }, ["slide"]) },
  {
    name: "set_layout",
    description:
      "Gives a slide another layout. Its words stay: each text box goes to the layout's place for it, an empty box with no place goes, and a place with no box gets an empty one.",
    input: obj({ slide: SLIDE, layout: LAYOUT }, ["slide", "layout"]),
  },
  {
    name: "set_theme",
    description:
      "Gives the deck a theme: the six properties of its look in the page's <style id=\"theme\"> (--paper, --ink, --muted, --accent, --display, --text). For a look of your own, edit that style's text.",
    input: obj(
      {
        theme: {
          type: "string",
          enum: Object.keys(THEMES),
          description: Object.entries(THEMES)
            .map(([k, t]) => `${k}: ${t.name}`)
            .join(". "),
        },
      },
      ["theme"]
    ),
  },
  {
    name: "move_slide",
    description: "Moves a slide to another place in the deck.",
    input: obj({ slide: SLIDE, to: { type: "integer", minimum: 1, description: "Its number after the move." } }, ["slide", "to"]),
  },
  {
    name: "add_box",
    description: "Adds a box to a slide: a text box, or a whole box from its HTML. It becomes the slide's last box.",
    input: obj(
      {
        slide: SLIDE,
        text: { type: "string", description: "Its text, plain; each line is a paragraph." },
        role: ROLE,
        align: ALIGN,
        x: X,
        y: Y,
        w: W,
        html: {
          type: "string",
          description:
            "In place of text, role, align and w: the whole box as HTML, one element with class box and its place in its style (a copy of a box, a table, a drawing). It gets a new id. Without x and y it keeps its place, a little lower and to the right where a box is there already.",
        },
      },
      ["slide"]
    ),
  },
  {
    name: "set_box",
    description:
      "Moves a box, sets its width, its text style, its text's size, how its text lines up, its text's colour or its fill. Give only what changes.",
    input: obj({ slide: SLIDE, box: BOX, x: X, y: Y, w: W, role: ROLE, align: ALIGN, size: SIZE, tone: TONE, fill: FILL }, ["box"]),
  },
  {
    name: "duplicate_box",
    description:
      "Puts a copy of a box on its slide, a little lower and to the right, or on another slide. It becomes that slide's last box.",
    input: obj(
      {
        slide: SLIDE,
        box: BOX,
        onto: { ...ONTO, description: `${ONTO.description} On another slide the copy is at the same place. Without it: its own slide.` },
      },
      ["box"]
    ),
  },
  {
    name: "order_box",
    description: "Puts a box over or under its slide's other boxes: the last box of a slide is on top.",
    input: obj(
      {
        slide: SLIDE,
        box: BOX,
        to: {
          anyOf: [
            { type: "integer", minimum: 1 },
            { type: "string", enum: ["front", "back"] },
          ],
          description: 'Its number after the move (1 is at the back, the last is on top), or "front", or "back".',
        },
      },
      ["box", "to"]
    ),
  },
  {
    name: "move_box",
    description: "Moves a box to another slide, at the same place, with its id.",
    input: obj({ slide: SLIDE, box: BOX, onto: ONTO }, ["box", "onto"]),
  },
  {
    name: "align_boxes",
    description: "Lines up two or more boxes of a slide on one edge, or spaces them evenly.",
    input: obj(
      {
        slide: SLIDE,
        boxes: {
          type: "array",
          minItems: 2,
          items: REF,
          description: "The boxes: each one's number on the slide, or its id (with ids, slide is not needed).",
        },
        to: {
          type: "string",
          enum: LINES,
          description:
            "left, right, top: on that edge of the one furthest out. center: on the middle of the room they take, left to right. columns: the same gap between them, left to right, in the room they take now. rows: their top edges the same distance apart, from the highest to the lowest. (A box's height fits its content: the source has no bottom edge to line up.)",
        },
      },
      ["boxes", "to"]
    ),
  },
  {
    name: "delete_box",
    description: "Deletes a box.",
    input: obj({ slide: SLIDE, box: BOX }, ["box"]),
  },
  {
    name: "set_notes",
    description: "A slide's speaker's notes: plain text, a paragraph for each line. They show in the editor, never on stage.",
    input: obj({ slide: SLIDE, text: { type: "string" } }, ["slide", "text"]),
  },
  {
    name: "split_box",
    description: "Moves the end of a box's text to a copy of its slide, put after it: for text that runs off the slide.",
    input: obj(
      {
        slide: SLIDE,
        box: BOX,
        keep: {
          type: "integer",
          minimum: 1,
          description: "How many of its lines stay: its paragraphs and headings, and each item of a list among them.",
        },
      },
      ["box", "keep"]
    ),
  },
  {
    name: "add_image",
    description: "Puts an image on a slide, as a box that a person can move and size.",
    input: obj(
      {
        slide: SLIDE,
        box: { ...BOX, description: "A picture of the slide that the image takes the place of: where it is, and as wide." },
        file: {
          type: "object",
          description: "The image: its address from the page (images/…), its name, and its size in px if known.",
          properties: { src: { type: "string" }, name: { type: "string" }, width: { type: "number" }, height: { type: "number" } },
          required: ["src"],
        },
        x: X,
        y: Y,
        w: W,
        index: {
          type: "integer",
          minimum: 0,
          description: "One of several images at once: which (from 0). Each sits a little further down and right.",
        },
      },
      ["slide", "file"]
    ),
  },
  {
    name: "several",
    description: "Makes two or more of Erga's deck edits (not one of the deck's own) as one step, which one Undo takes back.",
    input: obj(
      {
        edits: {
          type: "array",
          minItems: 2,
          items: obj({ edit: { type: "string" }, input: { type: "object" } }, ["edit"]),
          description:
            "Each one's name and its input, as given alone. A number is a slide's or a box's as the deck is before the first of them, and each changes another box or slide.",
        },
      },
      ["edits"]
    ),
  },
];

const deck = {
  name: "slides",
  description:
    "The deck: its slides (add, duplicate, delete, move, layout), the boxes on them (add, place, style, duplicate, order, line up, move, delete, split) and its theme. A box that runs off its slide is cut on stage: eval_in_page with editor: true and `return await deckOverflow()` lists each one, with the size (set_box) and the lines to keep (split_box) that mend text.",
  edits: EDITS,
  apply(html, edit, input, ids = newIds(html)) {
    const slides = read(html),
      count = slides.length;
    input = input && typeof input == "object" ? { ...input } : {};
    // What the edit does not take, it says: a key it would pass over is a change its caller thinks was made.
    const takes = Object.keys(EDITS.find((e) => e.name == edit)?.input.properties ?? input),
      extra = Object.keys(input).filter((k) => !takes.includes(k));
    if (extra.length)
      return {
        refused:
          `${edit} takes ${takes.join(", ")}: not ${extra.join(", ")}.` + (extra.includes("h") ? " A box's height fits its content." : ""),
      };
    // A slide or a box by its id: its number.
    for (const key of ["slide", "after", "onto"]) {
      if (typeof input[key] != "string") continue;
      const found = slides.flatMap((s, i) => (s.id == input[key] ? [i + 1] : []));
      if (found.length != 1)
        return {
          refused: found.length
            ? `${found.length} slides have the id "${input[key]}": give the slide's number.`
            : `No slide has the id "${input[key]}": the page's HTML has each slide's id, or give its number (1 to ${count}).`,
        };
      input[key] = found[0];
    }
    /** A box by its id: its slide's number and its own (else why not, in `refused`). */
    const byId = (id) => {
      const found = slides.flatMap((s, i) => s.boxes.flatMap((b, k) => (b.id == id ? [[i + 1, k + 1]] : [])));
      if (found.length == 1) return found[0];
      return {
        refused: found.length
          ? `${found.length} boxes have the id "${id}": give the slide's and the box's numbers.`
          : `No box has the id "${id}": the page's HTML has each box's id, or give the slide's and the box's numbers.`,
      };
    };
    if (typeof input.box == "string") {
      const found = byId(input.box);
      if (found.refused) return found;
      [input.slide, input.box] = found;
    }
    const noSlide = (n) =>
      !Number.isInteger(n) || n < 1 || n > count
        ? count
          ? `There's no slide ${n}: the deck has slides 1 to ${count}.`
          : "The deck has no slides."
        : null;
    const noBox = (n, k) => {
      if (noSlide(n)) return noSlide(n);
      const boxes = slides[n - 1].boxes.length;
      if (!Number.isInteger(k) || k < 1 || k > boxes)
        return boxes ? `There's no box ${k} on slide ${n}: it has boxes 1 to ${boxes}.` : `Slide ${n} has no boxes.`;
      const b = slides[n - 1].boxes[k - 1];
      return b.aside ? `Element ${k} of slide ${n} is a <${b.tag}>, not a box.` : null;
    };
    /** A copy of a slide with ids of its own, the slide and each box. `inner`: what box `swap` holds in it, in place of its content. */
    const copyOf = (s, swap, inner, src = html) => {
      let out = "",
        at = s.from + s.open.length;
      for (const b of s.boxes) {
        out += src.slice(at, b.from);
        if (b.aside) out += src.slice(b.from, b.to);
        else
          out +=
            withAttr(b.open, "id", ids("box")) + (b == swap ? inner + src.slice(b.end, b.to) : src.slice(b.from + b.open.length, b.to));
        at = b.to;
      }
      return withAttr(s.open, "id", ids("slide")) + out + src.slice(at, s.to);
    };
    const noLayout = `A slide's layout is one of ${Object.keys(LAYOUTS).join(", ")}.`;
    /** What gives box k of slide n a text style: its class, and its first line (a title's is an h1, a heading's an h2, a body's a p). */
    const roleOps = (n, k, box, role) => {
      const ops = [],
        was = (attrOf(box.open, "class") ?? "").split(/\s+/).filter(Boolean),
        now = ["box", role, ...was.filter((c) => !ROLES.includes(c) && c != "box")];
      if (now.join(" ") != was.join(" ")) ops.push({ op: "attr", el: boxSel(n, k), name: "class", value: now.join(" ") });
      const inner = html.slice(box.from + box.open.length, box.to),
        first = /^\s*<(h1|h2|p)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i.exec(inner),
        tag = role == "title" ? "h1" : role == "heading" ? "h2" : "p",
        end = first ? inner.toLowerCase().indexOf(`</${first[1].toLowerCase()}`, first[0].length) : -1;
      if (end >= 0 && first[1].toLowerCase() != tag)
        ops.push({
          op: "replace",
          el: `${boxSel(n, k)} > *:nth-child(1)`,
          html: `<${tag}${first[2]}>${inner.slice(first[0].length, end)}</${tag}>`,
        });
      return ops;
    };
    const NO_PLACE = { refused: "x, y and w are numbers: percent of the slide." };
    const place = (name, lo, hi) => (input[name] == null ? null : num(input[name]) == null ? NaN : clamp(input[name], lo, hi));

    if (edit == "add_slide") {
      const { after, layout = "content", title = "", text = "" } = input;
      // A whole slide, from its HTML: one <section class="slide">, with its boxes as read() gives a slide's.
      const sec = input.html == null ? null : alone(input.html, (el) => el.tag == "section" && hasClass(el, "slide")),
        given = sec && { ...sec, boxes: kids(input.html, sec.from + sec.open.length, sec.end) };
      if (sec === false || (given && (input.layout != null || title || text)))
        return {
          refused:
            'html is the whole slide and nothing else, one <section class="slide"> with its boxes: leave layout, title and text out.',
        };
      if (!Object.hasOwn(LAYOUTS, layout)) return { refused: noLayout };
      if (typeof title != "string" || typeof text != "string") return { refused: "title and text are plain text." };
      // Words with no box to go in: a slide made without them is a change its caller thinks was made.
      const places = LAYOUTS[layout].boxes;
      if (title && !places.length) return { refused: `The layout ${layout} has no box for a title: leave title out, then add_box.` };
      if (text && !places.some((b, i) => i && b.role == "body"))
        return { refused: `The layout ${layout} has no box for text: leave text out, then add_box.` };
      if (!count) return { refused: 'The page has no slides to put one beside: add a <section class="slide"> to its <body> with edit.' };
      if (!Number.isInteger(after) || after < 0 || after > count)
        return { refused: `after is a slide's number, 1 to ${count}, or 0 for the start.` };
      const slide = given ? copyOf(given, null, null, input.html) : slideHtml(ids, layout, title.replace(/\n/g, " "), text);
      return [after == 0 ? { op: "insert", html: slide, before: slideSel(1) } : { op: "insert", html: slide, after: slideSel(after) }];
    }
    if (edit == "duplicate_slide") {
      const n = input.slide;
      if (noSlide(n)) return { refused: noSlide(n) };
      return [{ op: "insert", html: copyOf(slides[n - 1]), after: slideSel(n) }];
    }
    if (edit == "delete_slide") {
      const n = input.slide;
      if (noSlide(n)) return { refused: noSlide(n) };
      if (count == 1) return { refused: "A deck keeps at least one slide." };
      return [{ op: "remove", el: slideSel(n) }];
    }
    if (edit == "move_slide") {
      const { slide: n, to } = input;
      if (noSlide(n) || noSlide(to)) return { refused: noSlide(n) || noSlide(to) };
      if (n == to) return { refused: `Slide ${n} is there already.` };
      return [to > n ? { op: "move", el: slideSel(n), after: slideSel(to) } : { op: "move", el: slideSel(n), before: slideSel(to) }];
    }
    if (edit == "set_layout") {
      const { slide: n, layout } = input;
      if (noSlide(n)) return { refused: noSlide(n) };
      if (!Object.hasOwn(LAYOUTS, layout)) return { refused: noLayout };
      const s = slides[n - 1],
        ops = [],
        fresh = [];
      if (attrOf(s.open, "data-layout") != layout) ops.push({ op: "attr", el: slideSel(n), name: "data-layout", value: layout });
      // Its text boxes, in order: one with a title's or a heading's style goes to such a place, the others to the
      // places for text.
      const texts = s.boxes
          .map((b, i) => ({ b, k: i + 1 }))
          .filter(({ b }) => !b.aside && b.tag == "div" && !/\sdata-erga-noedit\b/i.test(b.open)),
        head = ({ b }) => /(^|\s)(title|heading)(\s|$)/.test(attrOf(b.open, "class") ?? "");
      for (const to of LAYOUTS[layout].boxes) {
        const i = texts.findIndex((t) => head(t) == (to.role != "body"));
        if (i < 0) {
          fresh.push(textBox({ id: ids("box"), ...to }));
          continue;
        }
        const [{ b, k }] = texts.splice(i, 1),
          before = attrOf(b.open, "style") ?? "",
          style = styleOf(before);
        style.set("left", pct(to.x)).set("top", pct(to.y)).set("width", pct(to.w));
        to.align == "left" ? style.delete("text-align") : style.set("text-align", to.align);
        if (styleText(style) != styleText(styleOf(before)))
          ops.push({ op: "attr", el: boxSel(n, k), name: "style", value: styleText(style) });
        ops.push(...roleOps(n, k, b, to.role));
        if (attrOf(b.open, "data-hint") != to.hint) ops.push({ op: "attr", el: boxSel(n, k), name: "data-hint", value: to.hint });
      }
      // A box with no place in the layout: an empty one that showed its grey words goes; one with words stays where it is.
      for (const { b, k } of texts) {
        const inner = html.slice(b.from + b.open.length, b.end);
        if (attrOf(b.open, "data-hint") != null && !inner.replace(/<[^>]*>/g, "").trim() && !/<(img|svg|video|canvas|table)\b/i.test(inner))
          ops.push({ op: "remove", el: boxSel(n, k) });
      }
      for (const box of fresh) ops.push({ op: "insert", html: box, into: slideSel(n) });
      return ops.length ? ops : { refused: `Slide ${n} has that layout already.` };
    }
    if (edit == "set_theme") {
      const t = THEMES[Object.hasOwn(THEMES, input.theme) ? input.theme : ""],
        had = /<style\b[^>]*\sid\s*=\s*(?:"theme"|'theme'|theme(?=[\s>]))[^>]*>[\s\S]*?<\/style\s*>/i.exec(html);
      if (!t) return { refused: `A deck's theme is one of ${Object.keys(THEMES).join(", ")}.` };
      if (!had)
        return {
          refused:
            "This deck's page has no <style id=\"theme\">: a theme is that style's six properties (--paper, --ink, --muted, --accent, --display, --text), which the deck's other styles use.",
        };
      if (had[0] == themeStyle(t)) return { refused: `The deck has the theme ${input.theme} already.` };
      return [{ op: "replace", el: "#theme", html: themeStyle(t) }];
    }
    if (edit == "add_box") {
      const n = input.slide,
        { role = "body", align = "left", text = "" } = input;
      if (noSlide(n)) return { refused: noSlide(n) };
      // A whole box, from its HTML: one element with class box.
      const given = input.html == null ? null : alone(input.html, (el) => hasClass(el, "box"));
      if (given === false || (given && ["text", "role", "align", "w"].some((key) => input[key] != null)))
        return {
          refused:
            'html is the whole box and nothing else, one element with class box and its place in its style (<div class="box body" style="left: 6%; top: 30%; width: 40%"><p>Words</p></div>): leave text, role, align and w out.',
        };
      if (!ROLES.includes(role)) return { refused: `A box's text style is one of ${ROLES.join(", ")}.` };
      if (!ALIGNS.includes(align)) return { refused: `A box's text lines up ${ALIGNS.join(", ")}.` };
      if (typeof text != "string") return { refused: "text is plain text." };
      const style = styleOf(given && attrOf(given.open, "style")),
        // (Its own place, where its style has one as a number.)
        was = (name) => (given && !Number.isNaN(Number.parseFloat(style.get(name))) ? Number.parseFloat(style.get(name)) : null);
      const w = place("w", 8, 100) ?? was("width") ?? 30;
      let x = place("x", 4 - w, 96) ?? was("left") ?? (100 - w) / 2,
        y = place("y", -50, 96) ?? was("top") ?? 44;
      if ([w, x, y].some(Number.isNaN)) return NO_PLACE;
      // With no place given: in the middle, and a little lower and to the right of a box that is there already.
      const at = slides[n - 1].boxes.map((b) => styleOf(attrOf(b.open, "style")));
      const taken = () =>
        at.some((st) => Math.abs(Number.parseFloat(st.get("left")) - x) < 1 && Math.abs(Number.parseFloat(st.get("top")) - y) < 1);
      if (input.x == null && input.y == null) while (taken() && y < 86) (x += 2.5), (y += 4.5);
      if (given) {
        style.set("left", pct(x));
        style.set("top", pct(y));
        if (was("width") == null) style.set("width", pct(w));
        const open = withAttr(withAttr(given.open, "style", styleText(style)), "id", ids("box"));
        return [{ op: "insert", html: open + input.html.slice(given.from + given.open.length, given.to), into: slideSel(n) }];
      }
      return [{ op: "insert", html: textBox({ id: ids("box"), role, x, y, w, align, text }), into: slideSel(n) }];
    }
    if (edit == "set_box") {
      const { slide: n, box: k, role, align, tone, fill } = input;
      if (noBox(n, k)) return { refused: noBox(n, k) };
      if (role != null && !ROLES.includes(role)) return { refused: `A box's text style is one of ${ROLES.join(", ")}.` };
      if (align != null && !ALIGNS.includes(align)) return { refused: `A box's text lines up ${ALIGNS.join(", ")}.` };
      if (tone != null && !Object.hasOwn(TONES, tone)) return { refused: `A box's tone is one of ${Object.keys(TONES).join(", ")}.` };
      if (fill != null && !Object.hasOwn(FILLS, fill)) return { refused: `A box's fill is one of ${Object.keys(FILLS).join(", ")}.` };
      const box = slides[n - 1].boxes[k - 1],
        open = box.open,
        ops = [];
      const size = input.size == null ? null : num(input.size);
      if (input.size != null && size == null) return { refused: "size is a number: hundredths of the slide's width." };
      if ((role || align || tone || size != null) && (PICTURE.has(box.tag) || /\sdata-erga-noedit\b/i.test(open)))
        return {
          refused: `Box ${k} of slide ${n} is a picture (<${box.tag}>): it has no text to style. set_box moves it (x, y), sets its width (w) and its fill.`,
        };
      const before = attrOf(open, "style") ?? "",
        style = styleOf(before);
      // (A strip of the box stays on the slide, as when a hand moves it.)
      const w = place("w", 2, 100),
        x = place("x", 4 - (w ?? (Number.parseFloat(style.get("width")) || 0)), 96),
        y = place("y", -50, 96);
      if ([w, x, y].some(Number.isNaN)) return NO_PLACE;
      if (x != null) style.set("left", pct(x));
      if (y != null) style.set("top", pct(y));
      if (w != null) style.set("width", pct(w));
      if (align) style.set("text-align", align);
      if (size != null) size > 0 ? style.set("font-size", `${Math.round(clamp(size, 1, 20) * 100) / 100}cqw`) : style.delete("font-size");
      const put = (name, value) => (value ? style.set(name, value) : style.delete(name));
      if (tone) put("color", TONES[tone]);
      if (fill) for (const [name, value] of [["background", FILLS[fill]], ...Object.entries(FILLED)]) put(name, FILLS[fill] && value);
      if (styleText(style) != styleText(styleOf(before)))
        ops.push({ op: "attr", el: boxSel(n, k), name: "style", value: styleText(style) });
      if (role) ops.push(...roleOps(n, k, box, role));
      return ops.length ? ops : { refused: `Box ${k} of slide ${n} is like that already.` };
    }
    if (edit == "duplicate_box") {
      const { slide: n, box: k, onto = n } = input;
      if (noBox(n, k) || noSlide(onto)) return { refused: noBox(n, k) || noSlide(onto) };
      const b = slides[n - 1].boxes[k - 1],
        style = styleOf(attrOf(b.open, "style"));
      const at = (name) => Number.parseFloat(style.get(name) ?? "0") || 0;
      // (On its own slide the copy would cover the box.)
      if (onto == n) {
        style.set("left", pct(Math.min(at("left") + 3, 96)));
        style.set("top", pct(Math.min(at("top") + 5, 92)));
      }
      const open = withAttr(withAttr(b.open, "style", styleText(style)), "id", ids("box"));
      return [{ op: "insert", html: open + html.slice(b.from + b.open.length, b.to), into: slideSel(onto) }];
    }
    if (edit == "set_notes") {
      const n = input.slide;
      if (noSlide(n)) return { refused: noSlide(n) };
      if (typeof input.text != "string") return { refused: "text is plain text." };
      const k = slides[n - 1].boxes.findIndex((b) => b.tag == "aside"),
        notes = `<aside class="notes">${input.text
          .split("\n")
          .map((l) => `<p>${esc(l)}</p>`)
          .join("")}</aside>`;
      return [k < 0 ? { op: "insert", html: notes, into: slideSel(n) } : { op: "replace", el: boxSel(n, k + 1), html: notes }];
    }
    if (edit == "order_box") {
      const { slide: n, box: k } = input;
      if (noBox(n, k)) return { refused: noBox(n, k) };
      const last = slides[n - 1].boxes.length,
        to = input.to == "front" ? last : input.to == "back" ? 1 : input.to;
      if (!Number.isInteger(to) || to < 1 || to > last)
        return { refused: `Slide ${n} has boxes 1 to ${last}: "to" is one of those numbers (1 is at the back), "front" or "back".` };
      if (to == k) return { refused: `Box ${k} of slide ${n} is there already.` };
      return [to > k ? { op: "move", el: boxSel(n, k), after: boxSel(n, to) } : { op: "move", el: boxSel(n, k), before: boxSel(n, to) }];
    }
    if (edit == "move_box") {
      const { slide: n, box: k, onto } = input;
      if (noBox(n, k) || noSlide(onto)) return { refused: noBox(n, k) || noSlide(onto) };
      if (onto == n) return { refused: `Box ${k} is on slide ${n} already: order_box changes its order there, set_box its place.` };
      return [{ op: "move", el: boxSel(n, k), into: slideSel(onto) }];
    }
    if (edit == "align_boxes") {
      const { slide, to } = input;
      if (!LINES.includes(to)) return { refused: `Boxes line up to one of ${LINES.join(", ")}.` };
      if (!Array.isArray(input.boxes) || input.boxes.length < 2)
        return { refused: "boxes is two or more boxes of one slide: their numbers there, or their ids." };
      if (slide == null && input.boxes.some((b) => typeof b != "string"))
        return { refused: "A box by its number needs slide: the slide's number or its id." };
      const at = [];
      for (const b of input.boxes) {
        const found = typeof b == "string" ? byId(b) : [slide, b];
        if (found.refused) return found;
        at.push(found);
      }
      const on = [...new Set([...(slide == null ? [] : [slide]), ...at.map(([n]) => n)])];
      if (on.length != 1) return { refused: `align_boxes lines up the boxes of one slide: these are on slides ${on.join(" and ")}.` };
      const [n] = on,
        ks = at.map(([, k]) => k),
        twice = ks.find((k, i) => ks.indexOf(k) != i);
      for (const k of ks) if (noBox(n, k)) return { refused: noBox(n, k) };
      if (twice) return { refused: `Box ${twice} of slide ${n} is named twice: each box one time.` };
      // Each box's place as written: percent of the slide (what these edits and a hand write).
      const across = to != "top" && to != "rows",
        boxes = ks.map((k) => {
          const style = styleOf(attrOf(slides[n - 1].boxes[k - 1].open, "style")),
            pc = (name) => (/^-?[\d.]+%$/.test(style.get(name) ?? "") ? Number.parseFloat(style.get(name)) : null);
          return { k, style, x: pc("left"), y: pc("top"), w: pc("width") };
        }),
        unplaced = boxes.find((b) => (across ? b.x == null || b.w == null : b.y == null));
      if (unplaced)
        return {
          refused: `Box ${unplaced.k} of slide ${n} has no ${across ? "left and width" : "top"} in percent in its style: set_box gives it a place (x, y, w).`,
        };
      const left = Math.min(...boxes.map((b) => b.x)),
        right = Math.max(...boxes.map((b) => b.x + b.w)),
        top = Math.min(...boxes.map((b) => b.y)),
        last = boxes.length - 1;
      if (to == "left") for (const b of boxes) b.x = left;
      if (to == "right") for (const b of boxes) b.x = right - b.w;
      if (to == "center") for (const b of boxes) b.x = (left + right - b.w) / 2;
      if (to == "top") for (const b of boxes) b.y = top;
      if (to == "columns") {
        const gap = (right - left - boxes.reduce((sum, b) => sum + b.w, 0)) / last;
        if (gap < 0)
          return {
            refused: `The boxes are wider together than the room they take on slide ${n}: set_box makes one narrower, or moves one out.`,
          };
        let x = left;
        for (const b of [...boxes].sort((a, b) => a.x - b.x)) (b.x = x), (x += b.w + gap);
      }
      if (to == "rows") {
        const step = (Math.max(...boxes.map((b) => b.y)) - top) / last;
        [...boxes].sort((a, b) => a.y - b.y).forEach((b, i) => (b.y = top + i * step));
      }
      const ops = boxes.flatMap((b) => {
        const before = styleText(b.style);
        b.style.set(across ? "left" : "top", pct(across ? b.x : b.y));
        return styleText(b.style) == before ? [] : [{ op: "attr", el: boxSel(n, b.k), name: "style", value: styleText(b.style) }];
      });
      return ops.length ? ops : { refused: `The boxes of slide ${n} are lined up like that already.` };
    }
    if (edit == "delete_box") {
      const { slide: n, box: k } = input;
      if (noBox(n, k)) return { refused: noBox(n, k) };
      return [{ op: "remove", el: boxSel(n, k) }];
    }
    if (edit == "split_box") {
      const { slide: n, box: k, keep } = input;
      if (noBox(n, k)) return { refused: noBox(n, k) };
      const s = slides[n - 1],
        b = s.boxes[k - 1],
        inner = b.from + b.open.length;
      // Its lines: its blocks, and each item of a list among them (a <style> or a <script> is no line).
      const lines = kids(html, inner, b.end)
        .filter((el) => !el.aside)
        .flatMap((el) =>
          el.tag == "ul" || el.tag == "ol"
            ? kids(html, el.from + el.open.length, el.end)
                .filter((li) => li.tag == "li")
                .map((li, i) => ({ el, li, i }))
            : [{ el }]
        );
      if (!Number.isInteger(keep) || keep < 1 || keep >= lines.length)
        return {
          refused:
            lines.length < 2
              ? `Box ${k} of slide ${n} has one line: there is nothing to split.`
              : `keep is how many of its ${lines.length} lines stay: 1 to ${lines.length - 1}.`,
        };
      const { el, li, i } = lines[keep];
      // In a list, the list ends before the item and begins again with it in the copy (a numbered one counts on).
      const [first, rest] =
        li && i
          ? [
              html.slice(inner, li.from).trimEnd() + html.slice(el.end, el.to),
              (el.tag == "ol" ? withAttr(el.open, "start", String((Number.parseInt(attrOf(el.open, "start"), 10) || 1) + i)) : el.open) +
                html.slice(li.from, b.end),
            ]
          : [html.slice(inner, el.from).trimEnd(), html.slice(el.from, b.end)];
      return [
        { op: "replace", el: boxSel(n, k), html: b.open + first + html.slice(b.end, b.to) },
        { op: "insert", html: copyOf(s, b, rest), after: slideSel(n) },
      ];
    }
    if (edit == "add_image") {
      const { slide: n, file, index = 0, box: k } = input;
      if (noSlide(n)) return { refused: noSlide(n) };
      if (!file || typeof file.src != "string" || !file.src) return { refused: "file.src is the image's address from the page." };
      const sized = file.width > 0 && file.height > 0,
        alt = String(file.name ?? "").replace(/\.[^.]+$/, "");
      // On a picture: in its place. (Of several at once, the first: the others are boxes of their own.)
      if (k != null && !index) {
        if (noBox(n, k)) return { refused: noBox(n, k) };
        if (slides[n - 1].boxes[k - 1].tag != "img") return { refused: `Box ${k} of slide ${n} is not a picture.` };
        const px = (v) => (sized ? String(Math.round(v)) : null);
        return Object.entries({ src: file.src, width: px(file.width), height: px(file.height), alt }).map(([name, value]) => ({
          op: "attr",
          el: boxSel(n, k),
          name,
          value,
        }));
      }
      const ratio = sized ? file.width / file.height : 1.5;
      // By default: a third of the slide wide, or as wide as leaves it 60% of the slide's height, in the middle.
      const w = place("w", 2, 100) ?? r1(Math.max(2, Math.min(34, (60 * ratio * 9) / 16))),
        x = place("x", 4 - w, 96) ?? (100 - w) / 2,
        y = place("y", -50, 96) ?? clamp(50 - ((w / ratio) * 16) / 9 / 2, 4, 80);
      if ([w, x, y].some(Number.isNaN)) return NO_PLACE;
      const size = sized ? ` width="${Math.round(file.width)}" height="${Math.round(file.height)}"` : "";
      // (One of several at once: each a little further down and right.)
      const step = Number.isInteger(index) && index > 0 ? index : 0;
      const img = `<img class="box" id="${ids("box")}" src="${escAttr(file.src)}"${size} alt="${escAttr(alt)}" style="left: ${pct(x + 2.5 * step)}; top: ${pct(y + 4.5 * step)}; width: ${pct(w)}">`;
      return [{ op: "insert", html: img, into: slideSel(n) }];
    }
    if (edit == "several") {
      const list = Array.isArray(input.edits) ? input.edits : [],
        all = [],
        seen = [];
      if (list.length < 2) return { refused: "several takes edits: two or more, each { edit, input }." };
      for (const e of list) {
        // (Each on the deck as it is, with ids that no other of them has made.)
        const ops = e?.edit == "several" ? { refused: "it takes the other edits, not itself." } : deck.apply(html, e?.edit, e?.input, ids);
        if (!Array.isArray(ops)) return { refused: `${e?.edit}: ${ops.refused}` };
        // (What another of them changes: the same box or slide, or a box of that slide.)
        const els = ops.flatMap((o) => (o.el ? [o.el] : []));
        if (els.some((a) => seen.some((b) => a == b || a.startsWith(b + " ") || b.startsWith(a + " "))))
          return { refused: "Two of these edits change the same box or slide: several takes one edit of each." };
        seen.push(...els);
        all.push(...ops);
      }
      return all;
    }
    return { refused: `The deck has no edit "${edit}".` };
  },
};
export default deck;
