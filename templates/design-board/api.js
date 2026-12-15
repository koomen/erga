// The board's own edits (<meta name="erga-api" content="api.js">): add, resize, move, duplicate and delete a frame or
// a row, replace a frame's mock whole, and give a frame a note. The board's tools in the editor call them (/erga/board/board.js), and agents do (call_edit). The
// words in a mock are text, which people type and agents change with erga/text's edits, as in any page.
// The board is the element with class="board". A row is a <section class="row" id="r1"> in it, with its title in an
// h2; a frame is a <figure class="frame phone" id="f1"> in a row, with its name in a figcaption and the mock in a
// div.screen (class="screen dark": a dark mock). Each is named by its id. A frame's size is its class (phone, tablet, laptop; with --h in its style if
// its height is its own), or none of them and --w and --h in its style. Nothing has a place to give: the page lays the rows and frames out (index.html), and makes
// room for a change. A section or a figure deeper in the page (in a mock) is neither a row nor a frame.
// A frame's note is an <aside class="note" data-erga-apart> at its end, with its words in paragraphs: a remark for the
// people who review the board, which goes where its frame goes. An arrow is an attribute: data-to="f3" on an element of
// a mock (a button) names the frame that it leads to, and the page draws the arrow (board.js).
// An id is given one time: the board keeps the last number of each kind (data-last="f7 r2"), so that a link or a
// comment on a frame that is gone never names a new one. A copy has ids of its own: its frames the next numbers, and
// each other element with an id that id and "-2" (or the next number that is free). An arrow in a copy that led to a
// frame copied with it leads to that frame's copy.
//
// apply() is pure: it reads the page's HTML and answers operations on it. It imports no other file.

/** The sizes that have a class, and a frame's own size: the least, the most, and the one it has unless told. */
const DIMS = { phone: { w: 390, h: 844 }, tablet: { w: 820, h: 1180 }, laptop: { w: 1440, h: 900 } },
  SIZES = Object.keys(DIMS),
  LEAST = 80,
  MOST = 4000,
  FREE = { w: 800, h: 600 };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const sel = (id) => `[id="${id}"]`;
const num = (v) => typeof v == "number" && Number.isFinite(v);

/** An attribute of an open tag, or "". */
function attr(open, name) {
  const a = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(open);
  return a ? unesc(a[1] ?? a[2]) : "";
}
/** `style` with the declarations of `set` (a null takes one out); the others stay as they are, in their order. */
function restyle(style, set) {
  const all = style
    .split(";")
    .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()])
    .filter(([k, v]) => k && v);
  for (const [name, value] of Object.entries(set)) {
    const at = all.findIndex((d) => d[0].toLowerCase() == name);
    if (value == null) at >= 0 && all.splice(at, 1);
    else if (at >= 0) all[at][1] = value;
    else all.push([name, value]);
  }
  return all.map(([k, v]) => `${k}: ${v}`).join("; ");
}

const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
/**
 * The elements of some HTML, in order, each with its tag, its open tag, the element around it and its place (from, the
 * end of its open tag, the start of its end tag, to); and whether every tag closes, in order. A tag that is only text is no element: one in an HTML comment, or in a style or a script
 * (index.html's own style names the tags).
 */
function scan(html) {
  const page = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, (m) => " ".repeat(m.length));
  const els = [],
    open = [];
  let closed = true;
  for (const m of page.matchAll(/<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)) {
    const tag = m[2].toLowerCase();
    if (!m[1]) {
      const to = m.index + m[0].length,
        el = { tag, open: m[0], up: open.at(-1) ?? null, from: m.index, openTo: to, closeFrom: to, to };
      els.push(el);
      if (!VOID.test(tag) && !/\/\s*$/.test(m[3])) open.push(el);
      continue;
    }
    const at = open.findLastIndex((e) => e.tag == tag);
    if (at < 0 || at != open.length - 1) closed = false;
    if (at < 0) continue;
    // (An element that is open still inside the one that closes ends where that one's end tag starts.)
    const [el, ...inner] = open.splice(at);
    for (const e of inner) e.closeFrom = e.to = m.index;
    (el.closeFrom = m.index), (el.to = m.index + m[0].length);
  }
  return { els, closed: closed && !open.length };
}
const has = (el, tag, cls) => el.tag == tag && ` ${attr(el.open, "class")} `.includes(` ${cls} `);
/**
 * The board: its elements, its rows, in order, each with its frames (their ids, classes and styles), every id of the
 * page, and the last number given to a frame and to a row (data-last, and the ids there are).
 */
function boardOf(html) {
  const { els } = scan(html),
    board = els.find((el) => ` ${attr(el.open, "class")} `.includes(" board ")),
    rows = [],
    ids = new Set(),
    last = { f: 0, r: 0 };
  for (const el of els) {
    const id = attr(el.open, "id"),
      n = /^([fr])(\d+)$/.exec(id);
    if (id) ids.add(id);
    if (n) last[n[1]] = Math.max(last[n[1]], Number(n[2]));
    if (has(el, "section", "row") && el.up == board) rows.push({ id, el, frames: [] });
    else if (has(el, "figure", "frame") && el.up == rows.at(-1)?.el)
      rows.at(-1).frames.push({ id, el, cls: attr(el.open, "class").trim(), style: attr(el.open, "style") });
  }
  const was = board ? attr(board.open, "data-last") : "";
  for (const m of was.matchAll(/\b([fr])(\d+)\b/g)) last[m[1]] = Math.max(last[m[1]], Number(m[2]));
  return { els, rows, ids, last, was };
}
/**
 * A copy of a row or a frame, as HTML. `given` has the new id of the row and of each frame; every other id in the copy
 * is new too (its own, and "-2" or the next number that is free), in the attributes that name one (href="#…", for,
 * data-to, aria-labelledby, …). Its name, in its figcaption or its h2, says that it is a copy.
 */
function copyOf(html, el, els, given, ids) {
  const to = new Map(given),
    inside = els.filter((e) => e.from >= el.from && e.to <= el.to);
  for (const e of inside) {
    const id = attr(e.open, "id");
    if (!id || to.has(id)) continue;
    const base = id.replace(/-\d+$/, "");
    let n = 2;
    while (ids.has(`${base}-${n}`)) n++;
    ids.add(`${base}-${n}`);
    to.set(id, `${base}-${n}`);
  }
  const each = (v) =>
    v
      .split(/(\s+)/)
      .map((id) => to.get(id) ?? id)
      .join("");
  const name = inside.find((e) => e.up == el && e.tag == (el.tag == "figure" ? "figcaption" : "h2")),
    named =
      name &&
      html
        .slice(name.openTo, name.closeFrom)
        .replace(/<[^>]*>/g, "")
        .trim(),
    cut = named ? name.closeFrom : el.to,
    indent = /[ \t]*$/.exec(html.slice(0, el.from))[0];
  return (html.slice(el.from, cut) + (named ? " copy" : "") + html.slice(cut, el.to))
    .replaceAll(`\n${indent}`, "\n")
    .replace(/<[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) =>
      tag
        .replace(
          /(\s(?:id|for|list|headers|data-to|aria-(?:labelledby|describedby|controls|owns|details|activedescendant))\s*=\s*["'])([^"']*)/gi,
          (_, a, v) => a + esc(each(unesc(v)))
        )
        .replace(/(\shref\s*=\s*["']#)([^"']*)/gi, (_, a, v) => a + esc(each(unesc(v))))
    );
}
/** A frame's class and style for a size: a size's class, with --h if its height is its own; or --w and --h. */
function sized(cls, style, size, w, h) {
  const rest = cls.split(/\s+/).filter((c) => c && c != "frame" && !SIZES.includes(c));
  const free = size == "free",
    px = (v) => `${Math.round(v)}px`;
  return {
    cls: ["frame", ...(free ? [] : [size]), ...rest].join(" "),
    style: restyle(style, { "--w": free ? px(w) : null, "--h": free || Math.round(h) != DIMS[size].h ? px(h) : null }),
  };
}
/** A frame's size in px: its class's (with its own height, if its style has one), or its own from its style. */
function sizeIn(cls, style) {
  const size = SIZES.find((c) => cls.split(/\s+/).includes(c));
  const px = (name, d) => {
    const m = new RegExp(`${name}\\s*:\\s*(-?[\\d.]+)px`).exec(style);
    return m ? Number(m[1]) : d;
  };
  return size ? { size, w: DIMS[size].w, h: px("--h", DIMS[size].h) } : { size: "free", w: px("--w", FREE.w), h: px("--h", FREE.h) };
}
/** A new frame's mock: a title, a line and a button, which the person types over. */
function mock(size, label, dark) {
  const status =
    size == "phone" || size == "tablet" ? `\n    <p class="status" data-erga-noedit><span>9:41</span><span>●●●</span></p>` : "";
  return `<div class="screen${dark ? " dark" : ""}">${status}\n    <h1>${esc(label)}</h1>\n    <p class="muted">Type here.</p>\n    <p class="btn">Button</p>\n  </div>`;
}

const ROW = { type: "string", description: "A row's id (r1), as its <section> has it." };
const FRAME = { type: "string", description: "A frame's id (f1), as its <figure> has it." };
const SIZE = {
  type: "string",
  enum: ["phone", "tablet", "laptop", "free"],
  description: "phone 390 x 844, tablet 820 x 1180, laptop 1440 x 900; free: width and height.",
};
const PX = (what, whose) => ({ type: "number", description: `${what} in px, ${whose} (${LEAST} to ${MOST}).` });
const WIDTH = PX("Its width", "for a free frame"),
  HEIGHT = PX("Its height", "for a free frame, or a long or short phone, tablet or laptop");
const DARK = { type: "boolean", description: 'A dark mock (class="screen dark"), or a light one.' };

export default {
  name: "board",
  description: "The board's rows and frames: add, resize, move, duplicate, delete, and a frame's note. The board lays them out itself.",
  edits: [
    {
      name: "add_frame",
      description: "Adds a frame to a row, with a mock to type over, or the mock given.",
      input: {
        type: "object",
        properties: {
          row: ROW,
          after: { ...FRAME, description: "The frame of that row it comes after (else: at the row's end)." },
          size: { ...SIZE, description: `${SIZE.description} Else the size of the frame before it.` },
          width: WIDTH,
          height: HEIGHT,
          label: { type: "string", description: "Its name, over it (else: New screen)." },
          dark: DARK,
          html: { type: "string", description: "The mock: the HTML in its div.screen, in the page's mock kit (index.html)." },
        },
        required: ["row"],
      },
    },
    {
      name: "set_frame",
      description: "Resizes a frame (another size, a height of its own, a free size), makes its mock dark or light, or replaces its mock.",
      input: {
        type: "object",
        properties: {
          frame: FRAME,
          size: SIZE,
          width: WIDTH,
          height: HEIGHT,
          dark: DARK,
          html: {
            type: "string",
            description: "The mock, in place of the one it has: the HTML in its div.screen, in the page's mock kit (index.html).",
          },
          file: {
            type: "object",
            description: "An image of the document's as the whole mock (a dropped screenshot): { src, name, width, height }.",
          },
        },
        required: ["frame"],
      },
    },
    {
      name: "set_note",
      description: "Gives a frame a note under its mock (a remark for the people who review the board), changes it, or takes it away.",
      input: {
        type: "object",
        properties: {
          frame: FRAME,
          text: { type: "string", description: 'The note\'s words; each line is a paragraph. "": the frame has no note.' },
        },
        required: ["frame", "text"],
      },
    },
    {
      name: "move_frame",
      description: "Moves a frame: to another place in its row, or to another row.",
      input: {
        type: "object",
        properties: {
          frame: FRAME,
          row: { ...ROW, description: "The row it goes to (else: its own)." },
          after: { ...FRAME, description: "The frame it comes after; leave it out for the row's start." },
        },
        required: ["frame"],
      },
    },
    {
      name: "duplicate_frame",
      description: "Copies a frame, with its mock: the copy has ids of its own, and comes after the frame.",
      input: {
        type: "object",
        properties: {
          frame: FRAME,
          after: { ...FRAME, description: "The frame the copy comes after, in any row (else: the frame itself)." },
        },
        required: ["frame"],
      },
    },
    {
      name: "delete_frame",
      description: "Deletes a frame. Its row stays, also with no frame.",
      input: { type: "object", properties: { frame: FRAME }, required: ["frame"] },
    },
    {
      name: "add_row",
      description: "Adds a row with a title and one frame.",
      input: {
        type: "object",
        properties: {
          after: { ...ROW, description: "The row it comes after (else: last)." },
          title: { type: "string", description: "Its title (else: New row)." },
          size: { ...SIZE, description: "Its first frame's size (default phone)." },
        },
      },
    },
    {
      name: "move_row",
      description: "Moves a row, with its frames, up or down the board.",
      input: {
        type: "object",
        properties: { row: ROW, after: { ...ROW, description: "The row it comes after; leave it out for the board's start." } },
        required: ["row"],
      },
    },
    {
      name: "duplicate_row",
      description: "Copies a row, with its frames: the copy has ids of its own, and comes after the row.",
      input: { type: "object", properties: { row: ROW }, required: ["row"] },
    },
    {
      name: "delete_row",
      description: "Deletes a row and its frames.",
      input: { type: "object", properties: { row: ROW }, required: ["row"] },
    },
  ],
  apply(html, edit, input) {
    const { els, rows, ids, last, was } = boardOf(html),
      i = input ?? {};
    const rowOf = (id) => rows.find((r) => r.id && r.id == id);
    const frameOf = (id) => rows.flatMap((r) => r.frames.map((f) => ({ ...f, row: r }))).find((f) => f.id && f.id == id);
    const noRow = (id) => `There's no row "${id}": the rows are ${rows.map((r) => r.id).join(", ") || "none"}.`;
    const noFrame = (id) =>
      `There's no frame "${id}": the frames are ${rows.flatMap((r) => r.frames.map((f) => f.id)).join(", ") || "none"}.`;
    /** The caret, and the focus, stay where they are: a copy, a move or a Delete gives nothing new to type over. */
    const stay = { op: "caret", stay: true };
    /** The board keeps the last numbers given (data-last), with those of `made`, the ids this edit gives. */
    const keep = (...made) => {
      for (const id of made) last[id[0]] = Math.max(last[id[0]], Number(id.slice(1)));
      const now = `f${last.f} r${last.r}`;
      return now == was ? [] : [{ op: "attr", el: ".board", name: "data-last", value: now }];
    };
    /** A size and its width and height, checked; or what is wrong. */
    const sizeOf = (size, width, height, was) => {
      if (size != null && !SIZE.enum.includes(size)) return { refused: `size is one of ${SIZE.enum.join(", ")}.` };
      if ([width, height].some((v) => v != null && !(num(v) && v >= LEAST && v <= MOST)))
        return { refused: `width and height are ${LEAST} to ${MOST} px.` };
      // (A height alone keeps the size: a long phone screen is a phone still.)
      const s = size ?? (width != null ? "free" : was);
      if (s != "free" && width != null) return { refused: `A width is for a free frame (size free): a ${s} takes a height alone.` };
      return { size: s };
    };
    /**
     * A mock's HTML as it is given, checked: every tag closes, and an id in it is no other element's and not of the
     * kind that the board gives; or what is wrong. `gone`: the ids of the mock that it replaces.
     */
    const mockIn = (given, gone = []) => {
      const inner = scan(given);
      // (Erga refuses new HTML with a tag that is open at its end. A mock that closes the frame's own screen and opens
      // another, "</div><div>", is whole inside the frame, and Erga takes it.)
      if (!inner.closed) return { refused: "The mock's HTML has a tag that does not close, or closes out of order: close each tag." };
      const mine = inner.els.map((el) => attr(el.open, "id")).filter(Boolean),
        taken = mine.find((id, n) => (ids.has(id) && !gone.includes(id)) || mine.indexOf(id) != n),
        kind = mine.find((id) => /^[fr]\d+$/.test(id));
      if (taken) return { refused: `The mock's id "${taken}" is another element's: an id is one element's.` };
      // (A new frame's own id would be one of them.)
      if (kind) return { refused: `The mock's id "${kind}" is of the kind that the board gives its frames and rows: name it otherwise.` };
      return { html: given };
    };
    /**
     * A frame's mock (its div.screen) made dark or light, and with `given` its HTML replaced whole (the div keeps its
     * other classes and attributes): the change; or what is wrong.
     */
    const remock = (f, dark, given) => {
      if (dark != null && typeof dark != "boolean") return { refused: "dark is true or false." };
      if (given != null && !(typeof given == "string" && given.trim())) return { refused: "html is the mock's HTML: it can't be empty." };
      const screen = els.find((e) => e.up == f.el && has(e, "div", "screen"));
      if (!screen) return { refused: `Frame ${f.id} has no mock (a div.screen) to change.` };
      const was = attr(screen.open, "class").split(/\s+/).filter(Boolean),
        cls = dark == null ? was : [...was.filter((c) => c != "dark"), ...(dark ? ["dark"] : [])],
        el = `${sel(f.id)} > .screen`;
      if (given == null) return [{ op: "attr", el, name: "class", value: cls.join(" ") }];
      const inside = els.filter((e) => e.from > screen.from && e.to <= screen.closeFrom),
        m = mockIn(
          given.trim(),
          inside.map((e) => attr(e.open, "id"))
        );
      if (m.refused) return m;
      const open = screen.open.replace(/(\sclass\s*=\s*)(?:"[^"]*"|'[^']*')/i, (_, a) => `${a}"${esc(cls.join(" "))}"`);
      return [{ op: "replace", el, html: `${open}\n  ${m.html}\n</div>` }];
    };
    if (edit == "add_frame") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      const after = i.after == null ? null : row.frames.find((f) => f.id == i.after);
      if (i.after != null && !after) return { refused: `Row ${row.id} has no frame "${i.after}".` };
      const near = after ?? row.frames.at(-1),
        own = near ? sizeIn(near.cls, near.style) : { size: "phone", ...FREE },
        s = sizeOf(i.size, i.width, i.height, own.size);
      if (s.refused) return s;
      if (i.dark != null && typeof i.dark != "boolean") return { refused: "dark is true or false." };
      const given = typeof i.html == "string" && i.html.trim() ? i.html.trim() : null,
        m = given && mockIn(given);
      if (m?.refused) return m;
      const id = `f${last.f + 1}`,
        label = (typeof i.label == "string" && i.label.trim()) || "New screen",
        w = i.width ?? (own.size == "free" ? own.w : FREE.w),
        h = i.height ?? (s.size != "free" ? DIMS[s.size].h : own.size == "free" ? own.h : FREE.h),
        look = sized("frame", "", s.size, w, h),
        body = m ? `<div class="screen${i.dark ? " dark" : ""}">\n    ${m.html}\n  </div>` : mock(s.size, label, i.dark);
      const frame = `<figure class="${look.cls}" id="${id}"${look.style ? ` style="${esc(look.style)}"` : ""}>\n  <figcaption>${esc(label)}</figcaption>\n  ${body}\n</figure>`;
      // (Erga puts the caret in the new frame's first text, its name, and selects it to type over.)
      return [after ? { op: "insert", html: frame, after: sel(after.id) } : { op: "insert", html: frame, into: sel(row.id) }, ...keep(id)];
    }
    if (edit == "set_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      const own = sizeIn(f.cls, f.style),
        s = sizeOf(i.size, i.width, i.height, own.size);
      if (s.refused) return s;
      const resized = i.size != null || i.width != null || i.height != null;
      if (i.file != null && (typeof i.file?.src != "string" || !i.file.src))
        return { refused: "file.src is the image's address from the page." };
      if (i.file != null && i.html != null) return { refused: "Give file or html, not both: each is the whole mock." };
      // (A dropped screenshot: the mock is that image alone, as wide as its frame.)
      const { src, name = "", width, height } = i.file ?? {},
        box = width > 0 && height > 0 ? ` width="${Math.round(width)}" height="${Math.round(height)}"` : "",
        html = i.file ? `<img class="shot" src="${esc(src)}" alt="${esc(String(name).replace(/\.\w+$/, ""))}"${box}>` : i.html;
      if (!resized && i.dark == null && html == null) return { refused: "Give what changes: size, width and height, dark, or html." };
      const shaded = i.dark == null && html == null ? [] : remock(f, i.dark, html);
      if (shaded.refused) return shaded;
      if (!resized) return shaded;
      // (A width alone keeps the frame's height: a phone made 500 px wide stays 844 px high. A size named gives that
      // size's own height again.)
      const h = i.height ?? (i.size != null && s.size != "free" ? DIMS[s.size].h : own.h),
        look = sized(f.cls, f.style, s.size, i.width ?? own.w, h);
      return [
        { op: "attr", el: sel(f.id), name: "class", value: look.cls },
        { op: "attr", el: sel(f.id), name: "style", value: look.style || null },
        ...shaded,
      ];
    }
    if (edit == "set_note") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      if (typeof i.text != "string") return { refused: 'text is the note\'s words; "" takes the note away.' };
      const note = els.find((e) => e.up == f.el && has(e, "aside", "note")),
        lines = i.text
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
        el = `${sel(f.id)} > aside.note`;
      if (!lines.length) return note ? [{ op: "remove", el }, stay] : { refused: `Frame ${f.id} has no note to take away.` };
      // (Its words are a part of their own, data-erga-apart: no key joins them with the mock's.)
      const made = `<aside class="note" data-erga-apart>\n  ${lines.map((l) => `<p>${esc(l)}</p>`).join("\n  ")}\n</aside>`;
      return [note ? { op: "replace", el, html: made } : { op: "insert", html: made, into: sel(f.id) }, stay];
    }
    if (edit == "move_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      const row = i.row == null ? f.row : rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      if (i.after == f.id) return { refused: "A frame can't come after itself." };
      const after = i.after == null ? null : row.frames.find((x) => x.id == i.after);
      if (i.after != null && !after) return { refused: `Row ${row.id} has no frame "${i.after}".` };
      // (A row's start is before its first frame, wherever its title is; the row it leaves stays, also with no frame.)
      const first = row.frames.find((x) => x.id != f.id);
      return [
        { op: "move", el: sel(f.id), ...(after ? { after: sel(after.id) } : first ? { before: sel(first.id) } : { into: sel(row.id) }) },
        stay,
      ];
    }
    if (edit == "duplicate_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      const after = i.after == null ? f : frameOf(i.after);
      if (!after) return { refused: noFrame(i.after) };
      const id = `f${last.f + 1}`;
      return [{ op: "insert", html: copyOf(html, f.el, els, [[f.id, id]], ids), after: sel(after.id) }, ...keep(id), stay];
    }
    if (edit == "delete_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      // (A row's last frame may go: the row stays, with its title, for the next frame.)
      return [{ op: "remove", el: sel(f.id) }, ...keep(), stay];
    }
    if (edit == "add_row") {
      const after = i.after == null ? rows.at(-1) : rowOf(i.after);
      if (i.after != null && !after) return { refused: noRow(i.after) };
      const s = sizeOf(i.size ?? "phone", null, null, "phone");
      if (s.refused) return s;
      const id = `r${last.r + 1}`,
        fid = `f${last.f + 1}`,
        title = (typeof i.title == "string" && i.title.trim()) || "New row",
        look = sized("frame", "", s.size, FREE.w, s.size == "free" ? FREE.h : DIMS[s.size].h);
      const row = `<section class="row" id="${id}">\n  <h2 data-erga-apart>${esc(title)}</h2>\n  <figure class="${look.cls}" id="${fid}"${look.style ? ` style="${esc(look.style)}"` : ""}>\n    <figcaption>New screen</figcaption>\n    ${mock(s.size, "New screen")}\n  </figure>\n</section>`;
      return [after ? { op: "insert", html: row, after: sel(after.id) } : { op: "insert", html: row, into: ".board" }, ...keep(id, fid)];
    }
    if (edit == "move_row") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      if (i.after == row.id) return { refused: "A row can't come after itself." };
      const after = i.after == null ? null : rowOf(i.after);
      if (i.after != null && !after) return { refused: noRow(i.after) };
      const first = rows.find((r) => r != row);
      if (!after && !first) return { refused: "The board has one row: there is no place to move it to." };
      return [{ op: "move", el: sel(row.id), ...(after ? { after: sel(after.id) } : { before: sel(first.id) }) }, stay];
    }
    if (edit == "duplicate_row") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      const id = `r${last.r + 1}`,
        made = row.frames.filter((f) => f.id).map((f, n) => [f.id, `f${last.f + 1 + n}`]);
      return [
        { op: "insert", html: copyOf(html, row.el, els, [[row.id, id], ...made], ids), after: sel(row.id) },
        ...keep(id, ...made.map((m) => m[1])),
        stay,
      ];
    }
    if (edit == "delete_row") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      if (rows.length == 1) return { refused: "A board keeps at least one row." };
      return [{ op: "remove", el: sel(row.id) }, ...keep(), stay];
    }
    return { refused: `The board has no edit "${edit}".` };
  },
};
