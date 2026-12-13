// The board's own edits (<meta name="erga-api" content="api.js">): add, resize, move and delete a frame, and add and
// delete a row. The board's tools in the editor call them (/erga/board/board.js), and agents do (call_edit). The
// words in a mock are text, which people type and agents change with erga/text's edits, as in any page.
// The board is the element with class="board". A row is a <section class="row" id="r1"> in it, with its title in an
// h2; a frame is a <figure class="frame phone" id="f1"> in a row, with its name in a figcaption and the mock in a
// div.screen. Each is named by its id. A frame's size is its class (phone, tablet, laptop; with --h in its style if
// its height is its own), or none of them and --w and --h in its style. Nothing has a place to give: the page lays the rows and frames out (index.html), and makes
// room for a change. A section or a figure deeper in the page (in a mock) is neither a row nor a frame.
// An id is given one time: the board keeps the last number of each kind (data-last="f7 r2"), so that a link or a
// comment on a frame that is gone never names a new one.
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
 * The elements of some HTML, in order, each with its tag, its open tag and the element around it; and whether every
 * tag closes, in order. A tag that is only text is no element: one in an HTML comment, or in a style or a script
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
      const el = { tag, open: m[0], up: open.at(-1) ?? null };
      els.push(el);
      if (!VOID.test(tag) && !/\/\s*$/.test(m[3])) open.push(el);
      continue;
    }
    const at = open.findLastIndex((e) => e.tag == tag);
    if (at < 0 || at != open.length - 1) closed = false;
    if (at >= 0) open.length = at;
  }
  return { els, closed: closed && !open.length };
}
/**
 * The board: its rows, in order, each with its frames (their ids, classes and styles), every id of the page, and the
 * last number given to a frame and to a row (data-last, and the ids there are).
 */
function boardOf(html) {
  const { els } = scan(html),
    has = (el, tag, cls) => el.tag == tag && ` ${attr(el.open, "class")} `.includes(` ${cls} `),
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
      rows.at(-1).frames.push({ id, cls: attr(el.open, "class").trim(), style: attr(el.open, "style") });
  }
  const was = board ? attr(board.open, "data-last") : "";
  for (const m of was.matchAll(/\b([fr])(\d+)\b/g)) last[m[1]] = Math.max(last[m[1]], Number(m[2]));
  return { rows, ids, last, was };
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
function mock(size, label) {
  const status =
    size == "phone" || size == "tablet" ? `\n    <p class="status" data-erga-noedit><span>9:41</span><span>●●●</span></p>` : "";
  return `<div class="screen">${status}\n    <h1>${esc(label)}</h1>\n    <p class="muted">Type here.</p>\n    <p class="btn">Button</p>\n  </div>`;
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

export default {
  name: "board",
  description: "The board's rows and frames: add, resize, move, delete. The board lays them out itself.",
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
          html: { type: "string", description: "The mock: the HTML in its div.screen, in the page's mock kit (index.html)." },
        },
        required: ["row"],
      },
    },
    {
      name: "set_frame",
      description: "Resizes a frame: another size, a height of its own, or a free size. The frames after it make room.",
      input: {
        type: "object",
        properties: { frame: FRAME, size: SIZE, width: WIDTH, height: HEIGHT },
        required: ["frame"],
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
      name: "delete_row",
      description: "Deletes a row and its frames.",
      input: { type: "object", properties: { row: ROW }, required: ["row"] },
    },
  ],
  apply(html, edit, input) {
    const { rows, ids, last, was } = boardOf(html),
      i = input ?? {};
    const rowOf = (id) => rows.find((r) => r.id && r.id == id);
    const frameOf = (id) => rows.flatMap((r) => r.frames.map((f) => ({ ...f, row: r }))).find((f) => f.id && f.id == id);
    const noRow = (id) => `There's no row "${id}": the rows are ${rows.map((r) => r.id).join(", ") || "none"}.`;
    const noFrame = (id) =>
      `There's no frame "${id}": the frames are ${rows.flatMap((r) => r.frames.map((f) => f.id)).join(", ") || "none"}.`;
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
    if (edit == "add_frame") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      const after = i.after == null ? null : row.frames.find((f) => f.id == i.after);
      if (i.after != null && !after) return { refused: `Row ${row.id} has no frame "${i.after}".` };
      const near = after ?? row.frames.at(-1),
        own = near ? sizeIn(near.cls, near.style) : { size: "phone", ...FREE },
        s = sizeOf(i.size, i.width, i.height, own.size);
      if (s.refused) return s;
      const given = typeof i.html == "string" && i.html.trim() ? i.html.trim() : null,
        inner = given ? scan(given) : null;
      // (Erga refuses new HTML with a tag that is open at its end. A mock that closes the frame's own screen and opens
      // another, "</div><div>", is whole inside the frame, and Erga takes it.)
      if (inner && !inner.closed)
        return { refused: "The mock's HTML has a tag that does not close, or closes out of order: close each tag." };
      const mine = inner?.els.map((el) => attr(el.open, "id")).filter(Boolean) ?? [],
        taken = mine.find((id, n) => ids.has(id) || mine.indexOf(id) != n),
        kind = mine.find((id) => /^[fr]\d+$/.test(id));
      if (taken) return { refused: `The mock's id "${taken}" is another element's: an id is one element's.` };
      // (The new frame's own id would be one of them.)
      if (kind) return { refused: `The mock's id "${kind}" is of the kind that the board gives its frames and rows: name it otherwise.` };
      const id = `f${last.f + 1}`,
        label = (typeof i.label == "string" && i.label.trim()) || "New screen",
        w = i.width ?? (own.size == "free" ? own.w : FREE.w),
        h = i.height ?? (s.size != "free" ? DIMS[s.size].h : own.size == "free" ? own.h : FREE.h),
        look = sized("frame", "", s.size, w, h),
        body = given ? `<div class="screen">\n    ${given}\n  </div>` : mock(s.size, label);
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
      if (i.size == null && i.width == null && i.height == null) return { refused: "Give what changes: size, or width and height." };
      // (A width alone keeps the frame's height: a phone made 500 px wide stays 844 px high. A size named gives that
      // size's own height again.)
      const h = i.height ?? (i.size != null && s.size != "free" ? DIMS[s.size].h : own.h),
        look = sized(f.cls, f.style, s.size, i.width ?? own.w, h);
      return [
        { op: "attr", el: sel(f.id), name: "class", value: look.cls },
        { op: "attr", el: sel(f.id), name: "style", value: look.style || null },
      ];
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
      ];
    }
    if (edit == "delete_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      // (A row's last frame may go: the row stays, with its title, for the next frame.)
      return [{ op: "remove", el: sel(f.id) }, ...keep()];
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
    if (edit == "delete_row") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      if (rows.length == 1) return { refused: "A board keeps at least one row." };
      return [{ op: "remove", el: sel(row.id) }, ...keep()];
    }
    return { refused: `The board has no edit "${edit}".` };
  },
};
