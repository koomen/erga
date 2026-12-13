// The deck's own edits (<meta name="erga-api" content="api.js">): slides (add, duplicate, delete, move) and the boxes
// on them (add, place, style, duplicate, delete, split in two slides, an image). The deck's editor calls them for every button and every
// drag (erga/deck/editor.js), Erga calls add_image when a person drops an image on a slide, and agents call them
// (call_edit). So what a person does by hand, an agent can do, and the reverse.
//
// A slide is a <section class="slide"> in <body>, numbered from 1. Each element directly in a slide is a box, numbered
// from 1 in the slide's order (the last one is on top). A slide and a box that these edits make have an id
// (slide-k3f9, box-0a2x), and every edit takes the id in place of the number: a number is another slide after a person
// moves one, and an id is not. A text box is
//   <div class="box body" id="box-0a2x" style="left: 6%; top: 30%; width: 88%"><p>Words</p></div>
// with its place in percent of the slide (left and width of its width, top of its height; its height fits its text),
// its text style as a class (title, heading or body; a title's first line is an h1, a heading's an h2), text-align in
// its style, and data-hint for the grey words an empty box shows in the editor. Pure, with no page: it reads the HTML as written and answers Erga's operations.

const ROLES = ["title", "heading", "body"];
const ALIGNS = ["left", "center", "right"];
/** The slide's margins, where a new box starts: percent of its width, and of its height. */
const MX = 6,
  MY = 10;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** Boxes with no text of their own: a text style says nothing about them. */
const PICTURE = new Set([...VOID, "svg", "video", "audio", "canvas", "iframe", "object", "picture"]);
/** What ends an open paragraph, as a browser reads it. */
const BLOCK = /^(address|article|aside|blockquote|div|dl|fieldset|figure|footer|form|h[1-6]|header|hr|main|nav|ol|p|pre|section|table|ul)$/;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s) => esc(s).replace(/"/g, "&quot;");
const r1 = (v) => Math.round(v * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const slideSel = (n) => `body > section:nth-of-type(${n})`;
const boxSel = (n, k) => `${slideSel(n)} > *:nth-child(${k})`;

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

/**
 * The elements directly in a piece of the HTML (from, to): each one's tag, open tag, id and place (from; `end`, where
 * its content ends; to). A <style> or a <script> is in the list too (`aside`); comments are not. A tag left open is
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
      out.push((el = { tag, open: m[0], id: attrOf(m[0], "id"), from: m.index, end: re.lastIndex, to: re.lastIndex }));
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
/** A new slide's HTML: a title slide (a title and a line, in the middle), a slide with a heading and text, or an empty one. */
function slideHtml(ids, layout, title, text) {
  const wide = 100 - 2 * MX;
  const boxes =
    layout == "title"
      ? [
          textBox({ id: ids("box"), role: "title", x: MX, y: 32, w: wide, align: "center", hint: "Title", text: title }),
          textBox({ id: ids("box"), role: "body", x: MX, y: 52, w: wide, align: "center", hint: "Subtitle", text }),
        ]
      : layout == "blank"
        ? []
        : [
            textBox({ id: ids("box"), role: "heading", x: MX, y: MY, w: wide, hint: "Title", text: title }),
            textBox({ id: ids("box"), role: "body", x: MX, y: 30, w: wide, hint: "Text", text }),
          ];
  return `<section class="slide" id="${ids("slide")}">\n${boxes.map((b) => `  ${b}\n`).join("")}</section>`;
}

const SLIDE = {
  anyOf: [{ type: "integer", minimum: 1 }, { type: "string" }],
  description: "The slide: its number, from 1, in the deck's order, or its id (the same after slides move).",
};
const BOX = {
  anyOf: [{ type: "integer", minimum: 1 }, { type: "string" }],
  description: "The box: its number on its slide, from 1, in the slide's order (the last is on top), or its id (then slide is not needed).",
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

const EDITS = [
  {
    name: "add_slide",
    description: "Adds a slide after another: a heading and text, a title slide, or a blank one.",
    input: {
      type: "object",
      properties: {
        after: {
          anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }],
          description: "The slide it comes after, by number or id; 0 for the start.",
        },
        layout: {
          type: "string",
          enum: ["content", "title", "blank"],
          description: "content (default): a heading and text. title: a title and a line, in the middle. blank: no boxes.",
        },
        title: { type: "string", description: "Its heading, plain text (else an empty box with a hint)." },
        text: { type: "string", description: "Its text, plain; each line is a paragraph." },
      },
      required: ["after"],
    },
  },
  {
    name: "duplicate_slide",
    description: "Puts a copy of a slide after it.",
    input: { type: "object", properties: { slide: SLIDE }, required: ["slide"] },
  },
  { name: "delete_slide", description: "Deletes a slide.", input: { type: "object", properties: { slide: SLIDE }, required: ["slide"] } },
  {
    name: "move_slide",
    description: "Moves a slide to another place in the deck.",
    input: {
      type: "object",
      properties: { slide: SLIDE, to: { type: "integer", minimum: 1, description: "Its number after the move." } },
      required: ["slide", "to"],
    },
  },
  {
    name: "add_box",
    description: "Adds a text box to a slide. It becomes the slide's last box.",
    input: {
      type: "object",
      properties: {
        slide: SLIDE,
        text: { type: "string", description: "Its text, plain; each line is a paragraph." },
        role: ROLE,
        align: ALIGN,
        x: X,
        y: Y,
        w: W,
      },
      required: ["slide"],
    },
  },
  {
    name: "set_box",
    description: "Moves a box, sets its width, its text style, its text's size or how its text lines up. Give only what changes.",
    input: {
      type: "object",
      properties: { slide: SLIDE, box: BOX, x: X, y: Y, w: W, role: ROLE, align: ALIGN, size: SIZE },
      required: ["box"],
    },
  },
  {
    name: "duplicate_box",
    description: "Puts a copy of a box on its slide, a little lower and to the right. It becomes the slide's last box.",
    input: { type: "object", properties: { slide: SLIDE, box: BOX }, required: ["box"] },
  },
  {
    name: "delete_box",
    description: "Deletes a box.",
    input: { type: "object", properties: { slide: SLIDE, box: BOX }, required: ["box"] },
  },
  {
    name: "split_box",
    description: "Moves the end of a box's text to a copy of its slide, put after it: for text that runs off the slide.",
    input: {
      type: "object",
      properties: {
        slide: SLIDE,
        box: BOX,
        keep: {
          type: "integer",
          minimum: 1,
          description: "How many of its lines stay: its paragraphs and headings, and each item of a list among them.",
        },
      },
      required: ["box", "keep"],
    },
  },
  {
    name: "add_image",
    description: "Puts an image on a slide, as a box that a person can move and size.",
    input: {
      type: "object",
      properties: {
        slide: SLIDE,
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
      required: ["slide", "file"],
    },
  },
];

export default {
  name: "slides",
  description: "The deck: its slides (add, duplicate, delete, move) and the boxes on them (add, place, style, duplicate, delete, split).",
  edits: EDITS,
  apply(html, edit, input) {
    const slides = read(html),
      count = slides.length,
      ids = newIds(html);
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
    for (const key of ["slide", "after"]) {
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
    if (typeof input.box == "string") {
      const found = slides.flatMap((s, i) => s.boxes.flatMap((b, k) => (b.id == input.box ? [[i + 1, k + 1]] : [])));
      if (found.length != 1)
        return {
          refused: found.length
            ? `${found.length} boxes have the id "${input.box}": give the slide's and the box's numbers.`
            : `No box has the id "${input.box}": the page's HTML has each box's id, or give the slide's and the box's numbers.`,
        };
      [input.slide, input.box] = found[0];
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
    const copyOf = (s, swap, inner) => {
      let out = "",
        at = s.from + s.open.length;
      for (const b of s.boxes) {
        out += html.slice(at, b.from);
        if (b.aside) out += html.slice(b.from, b.to);
        else
          out +=
            withAttr(b.open, "id", ids("box")) + (b == swap ? inner + html.slice(b.end, b.to) : html.slice(b.from + b.open.length, b.to));
        at = b.to;
      }
      return withAttr(s.open, "id", ids("slide")) + out + html.slice(at, s.to);
    };
    const place = (name, lo, hi) => (input[name] == null ? null : num(input[name]) == null ? NaN : clamp(input[name], lo, hi));

    if (edit == "add_slide") {
      const { after, layout = "content", title = "", text = "" } = input;
      if (!["content", "title", "blank"].includes(layout)) return { refused: "A slide's layout is content, title or blank." };
      if (typeof title != "string" || typeof text != "string") return { refused: "title and text are plain text." };
      if (!count) return { refused: 'The page has no slides to put one beside: add a <section class="slide"> to its <body> with edit.' };
      if (!Number.isInteger(after) || after < 0 || after > count)
        return { refused: `after is a slide's number, 1 to ${count}, or 0 for the start.` };
      const slide = slideHtml(ids, layout, title.replace(/\n/g, " "), text);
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
    if (edit == "add_box") {
      const n = input.slide,
        { role = "body", align = "left", text = "" } = input;
      if (noSlide(n)) return { refused: noSlide(n) };
      if (!ROLES.includes(role)) return { refused: `A box's text style is one of ${ROLES.join(", ")}.` };
      if (!ALIGNS.includes(align)) return { refused: `A box's text lines up ${ALIGNS.join(", ")}.` };
      if (typeof text != "string") return { refused: "text is plain text." };
      const w = place("w", 8, 100) ?? 30;
      let x = place("x", 4 - w, 96) ?? (100 - w) / 2,
        y = place("y", -50, 96) ?? 44;
      if ([w, x, y].some(Number.isNaN)) return { refused: "x, y and w are numbers: percent of the slide." };
      // With no place given: in the middle, and a little lower and to the right of a box that is there already.
      const at = slides[n - 1].boxes.map((b) => styleOf(attrOf(b.open, "style")));
      const taken = () =>
        at.some((st) => Math.abs(Number.parseFloat(st.get("left")) - x) < 1 && Math.abs(Number.parseFloat(st.get("top")) - y) < 1);
      if (input.x == null && input.y == null) while (taken() && y < 86) (x += 2.5), (y += 4.5);
      return [{ op: "insert", html: textBox({ id: ids("box"), role, x, y, w, align, text }), into: slideSel(n) }];
    }
    if (edit == "set_box") {
      const { slide: n, box: k, role, align } = input;
      if (noBox(n, k)) return { refused: noBox(n, k) };
      if (role != null && !ROLES.includes(role)) return { refused: `A box's text style is one of ${ROLES.join(", ")}.` };
      if (align != null && !ALIGNS.includes(align)) return { refused: `A box's text lines up ${ALIGNS.join(", ")}.` };
      const box = slides[n - 1].boxes[k - 1],
        open = box.open,
        ops = [];
      const size = input.size == null ? null : num(input.size);
      if (input.size != null && size == null) return { refused: "size is a number: hundredths of the slide's width." };
      if ((role || align || size != null) && (PICTURE.has(box.tag) || /\sdata-erga-noedit\b/i.test(open)))
        return {
          refused: `Box ${k} of slide ${n} is a picture (<${box.tag}>): it has no text to style. set_box moves it (x, y) and sets its width (w).`,
        };
      const before = attrOf(open, "style") ?? "",
        style = styleOf(before);
      // (A strip of the box stays on the slide, as when a hand moves it.)
      const w = place("w", 2, 100),
        x = place("x", 4 - (w ?? (Number.parseFloat(style.get("width")) || 0)), 96),
        y = place("y", -50, 96);
      if ([w, x, y].some(Number.isNaN)) return { refused: "x, y and w are numbers: percent of the slide." };
      if (x != null) style.set("left", pct(x));
      if (y != null) style.set("top", pct(y));
      if (w != null) style.set("width", pct(w));
      if (align) style.set("text-align", align);
      if (size != null) size > 0 ? style.set("font-size", `${Math.round(clamp(size, 1, 20) * 100) / 100}cqw`) : style.delete("font-size");
      if (styleText(style) != styleText(styleOf(before)))
        ops.push({ op: "attr", el: boxSel(n, k), name: "style", value: styleText(style) });
      if (role) {
        const was = (attrOf(open, "class") ?? "").split(/\s+/).filter(Boolean),
          now = [...was.filter((c) => !ROLES.includes(c) && c != "box")];
        now.unshift("box", role);
        if (now.join(" ") != was.join(" ")) ops.push({ op: "attr", el: boxSel(n, k), name: "class", value: now.join(" ") });
        // Its first line follows the style: a title's is an h1, a heading's an h2, a body's a p.
        const inner = html.slice(box.from + open.length, box.to),
          first = /^\s*<(h1|h2|p)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i.exec(inner),
          tag = role == "title" ? "h1" : role == "heading" ? "h2" : "p",
          end = first ? inner.toLowerCase().indexOf(`</${first[1].toLowerCase()}`, first[0].length) : -1;
        if (end >= 0 && first[1].toLowerCase() != tag)
          ops.push({
            op: "replace",
            el: `${boxSel(n, k)} > *:nth-child(1)`,
            html: `<${tag}${first[2]}>${inner.slice(first[0].length, end)}</${tag}>`,
          });
      }
      return ops.length ? ops : { refused: `Box ${k} of slide ${n} is like that already.` };
    }
    if (edit == "duplicate_box") {
      const { slide: n, box: k } = input;
      if (noBox(n, k)) return { refused: noBox(n, k) };
      const b = slides[n - 1].boxes[k - 1],
        style = styleOf(attrOf(b.open, "style"));
      const at = (name) => Number.parseFloat(style.get(name) ?? "0") || 0;
      style.set("left", pct(Math.min(at("left") + 3, 96)));
      style.set("top", pct(Math.min(at("top") + 5, 92)));
      const open = withAttr(withAttr(b.open, "style", styleText(style)), "id", ids("box"));
      return [{ op: "insert", html: open + html.slice(b.from + b.open.length, b.to), into: slideSel(n) }];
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
      const { slide: n, file, index = 0 } = input;
      if (noSlide(n)) return { refused: noSlide(n) };
      if (!file || typeof file.src != "string" || !file.src) return { refused: "file.src is the image's address from the page." };
      const ratio = file.width > 0 && file.height > 0 ? file.width / file.height : 1.5;
      // By default: a third of the slide wide, or as wide as leaves it 60% of the slide's height, in the middle.
      const w = place("w", 2, 100) ?? r1(Math.max(2, Math.min(34, (60 * ratio * 9) / 16))),
        x = place("x", 4 - w, 96) ?? (100 - w) / 2,
        y = place("y", -50, 96) ?? clamp(50 - ((w / ratio) * 16) / 9 / 2, 4, 80);
      if ([w, x, y].some(Number.isNaN)) return { refused: "x, y and w are numbers: percent of the slide." };
      const size = file.width > 0 && file.height > 0 ? ` width="${Math.round(file.width)}" height="${Math.round(file.height)}"` : "";
      // (One of several at once: each a little further down and right.)
      const step = Number.isInteger(index) && index > 0 ? index : 0;
      const img = `<img class="box" id="${ids("box")}" src="${escAttr(file.src)}"${size} alt="${escAttr(String(file.name ?? "").replace(/\.[^.]+$/, ""))}" style="left: ${pct(x + 2.5 * step)}; top: ${pct(y + 4.5 * step)}; width: ${pct(w)}">`;
      return [{ op: "insert", html: img, into: slideSel(n) }];
    }
    return { refused: `The deck has no edit "${edit}".` };
  },
};
