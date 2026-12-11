// The board's own edits (<meta name="erga-api" content="api.js">): add, resize, move and delete a frame, and add and
// delete a row. The board's tools in the editor call them (/erga/board/board.js), and agents do (call_edit). The
// words in a mock are text, which people type and agents change with erga/text's edits, as in any page.
// A row is a <section class="row" id="r1"> of the board, with its title in an h2; a frame is a
// <figure class="frame phone" id="f1"> in a row, with its name in a figcaption and the mock in a div.screen. Each is
// named by its id. A frame's size is its class (phone, tablet, laptop), or none of them and --w and --h in its style.
// Nothing has a place to give: the page lays the rows and frames out (index.html), and makes room for a change.
//
// apply() is pure: it reads the page's HTML and answers operations on it. It imports no other file.

/** The sizes that have a class, and a frame's own size: the least, the most, and the one it has unless told. */
const SIZES = ["phone", "tablet", "laptop"],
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

/**
 * The board's rows, in order, each with its frames: their ids, classes and styles. A tag that is only text is
 * neither: one in an HTML comment, or in a style or a script (index.html's own style names the tags).
 */
function boardOf(html) {
  const page = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, (m) => " ".repeat(m.length));
  const rows = [];
  for (const m of page.matchAll(/<(section|figure)\b[^>]*>/gi)) {
    const cls = ` ${attr(m[0], "class")} `,
      id = attr(m[0], "id");
    if (m[1].toLowerCase() == "section" && cls.includes(" row ")) rows.push({ id, frames: [] });
    else if (m[1].toLowerCase() == "figure" && cls.includes(" frame ") && rows.length)
      rows.at(-1).frames.push({ id, cls: cls.trim(), style: attr(m[0], "style") });
  }
  return rows;
}
/** The next free id with this letter: f7 after f6. */
function nextId(rows, letter) {
  const ids = rows.flatMap((r) => [r.id, ...r.frames.map((f) => f.id)]);
  let n = 1;
  for (const id of ids) {
    const m = new RegExp(`^${letter}(\\d+)$`).exec(id);
    if (m) n = Math.max(n, Number(m[1]) + 1);
  }
  return `${letter}${n}`;
}
/** A frame's class and style for a size: a size's class, or --w and --h. */
function sized(cls, style, size, w, h) {
  const rest = cls.split(/\s+/).filter((c) => c && c != "frame" && !SIZES.includes(c));
  const free = size == "free";
  return {
    cls: ["frame", ...(free ? [] : [size]), ...rest].join(" "),
    style: restyle(style, { "--w": free ? `${Math.round(w)}px` : null, "--h": free ? `${Math.round(h)}px` : null }),
  };
}
/** A frame's own size, from its style: else the default. */
function ownSize(style) {
  const px = (name, d) => {
    const m = new RegExp(`${name}\\s*:\\s*(-?[\\d.]+)px`).exec(style);
    return m ? Number(m[1]) : d;
  };
  return { w: px("--w", FREE.w), h: px("--h", FREE.h) };
}
/** A new frame's mock: a title, a line and a button, which the person types over. */
function mock(size, label) {
  const status = size == "phone" || size == "tablet" ? `\n    <p class="status"><span>9:41</span><span>●●●</span></p>` : "";
  return `<div class="screen">${status}\n    <h1>${esc(label)}</h1>\n    <p class="muted">Type here.</p>\n    <p class="btn">Button</p>\n  </div>`;
}

const ROW = { type: "string", description: "A row's id (r1), as its <section> has it." };
const FRAME = { type: "string", description: "A frame's id (f1), as its <figure> has it." };
const SIZE = {
  type: "string",
  enum: ["phone", "tablet", "laptop", "free"],
  description: "phone 390 x 844, tablet 820 x 1180, laptop 1440 x 900; free: width and height.",
};
const PX = (what) => ({ type: "number", description: `${what} in px, for a free frame (${LEAST} to ${MOST}).` });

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
          width: PX("Its width"),
          height: PX("Its height"),
          label: { type: "string", description: "Its name, over it (else: New screen)." },
          html: { type: "string", description: "The mock: the HTML in its div.screen, in the page's mock kit (index.html)." },
        },
        required: ["row"],
      },
    },
    {
      name: "set_frame",
      description: "Resizes a frame: another size, or a free size. The frames after it make room.",
      input: {
        type: "object",
        properties: { frame: FRAME, size: SIZE, width: PX("Its width"), height: PX("Its height") },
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
    { name: "delete_frame", description: "Deletes a frame.", input: { type: "object", properties: { frame: FRAME }, required: ["frame"] } },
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
    const rows = boardOf(html),
      i = input ?? {};
    const rowOf = (id) => rows.find((r) => r.id && r.id == id);
    const frameOf = (id) => rows.flatMap((r) => r.frames.map((f) => ({ ...f, row: r }))).find((f) => f.id && f.id == id);
    const noRow = (id) => `There's no row "${id}": the rows are ${rows.map((r) => r.id).join(", ") || "none"}.`;
    const noFrame = (id) =>
      `There's no frame "${id}": the frames are ${rows.flatMap((r) => r.frames.map((f) => f.id)).join(", ") || "none"}.`;
    /** A size and its width and height, checked; or what is wrong. */
    const sizeOf = (size, width, height, was) => {
      if (size != null && !SIZE.enum.includes(size)) return { refused: `size is one of ${SIZE.enum.join(", ")}.` };
      if ([width, height].some((v) => v != null && !(num(v) && v >= LEAST && v <= MOST)))
        return { refused: `width and height are ${LEAST} to ${MOST} px.` };
      const s = size ?? (width != null || height != null ? "free" : was);
      if (s != "free" && (width != null || height != null)) return { refused: "width and height are for a free frame (size free)." };
      return { size: s };
    };
    if (edit == "add_frame") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      const after = i.after == null ? null : row.frames.find((f) => f.id == i.after);
      if (i.after != null && !after) return { refused: `Row ${row.id} has no frame "${i.after}".` };
      const near = after ?? row.frames.at(-1),
        nearSize = near ? (SIZES.find((c) => near.cls.split(/\s+/).includes(c)) ?? "free") : "phone",
        s = sizeOf(i.size, i.width, i.height, nearSize);
      if (s.refused) return s;
      const own = near && nearSize == "free" ? ownSize(near.style) : FREE,
        id = nextId(rows, "f"),
        label = (typeof i.label == "string" && i.label.trim()) || "New screen",
        look = sized("frame", "", s.size, i.width ?? own.w, i.height ?? own.h),
        body = typeof i.html == "string" && i.html.trim() ? `<div class="screen">\n    ${i.html.trim()}\n  </div>` : mock(s.size, label);
      const frame = `<figure class="${look.cls}" id="${id}"${look.style ? ` style="${esc(look.style)}"` : ""}>\n  <figcaption>${esc(label)}</figcaption>\n  ${body}\n</figure>`;
      // (Erga puts the caret in the new frame's first text, its name, and selects it to type over.)
      return [after ? { op: "insert", html: frame, after: sel(after.id) } : { op: "insert", html: frame, into: sel(row.id) }];
    }
    if (edit == "set_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      const was = SIZES.find((c) => f.cls.split(/\s+/).includes(c)) ?? "free",
        s = sizeOf(i.size, i.width, i.height, was);
      if (s.refused) return s;
      if (i.size == null && i.width == null && i.height == null) return { refused: "Give what changes: size, or width and height." };
      const own = ownSize(f.style),
        look = sized(f.cls, f.style, s.size, i.width ?? own.w, i.height ?? own.h);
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
      // (A row's first frame comes after its title.)
      return [after ? { op: "move", el: sel(f.id), after: sel(after.id) } : { op: "move", el: sel(f.id), after: `${sel(row.id)} > h2` }];
    }
    if (edit == "delete_frame") {
      const f = frameOf(i.frame);
      if (!f) return { refused: noFrame(i.frame) };
      if (f.row.frames.length == 1)
        return { refused: `${f.id} is its row's only frame: delete the row (delete_row), or add a frame first.` };
      return [{ op: "remove", el: sel(f.id) }];
    }
    if (edit == "add_row") {
      const after = i.after == null ? rows.at(-1) : rowOf(i.after);
      if (i.after != null && !after) return { refused: noRow(i.after) };
      const s = sizeOf(i.size ?? "phone", null, null, "phone");
      if (s.refused) return s;
      const id = nextId(rows, "r"),
        fid = nextId(rows, "f"),
        title = (typeof i.title == "string" && i.title.trim()) || "New row",
        look = sized("frame", "", s.size, FREE.w, FREE.h);
      const row = `<section class="row" id="${id}">\n  <h2>${esc(title)}</h2>\n  <figure class="${look.cls}" id="${fid}"${look.style ? ` style="${esc(look.style)}"` : ""}>\n    <figcaption>New screen</figcaption>\n    ${mock(s.size, "New screen")}\n  </figure>\n</section>`;
      return [after ? { op: "insert", html: row, after: sel(after.id) } : { op: "insert", html: row, into: ".board" }];
    }
    if (edit == "delete_row") {
      const row = rowOf(i.row);
      if (!row) return { refused: noRow(i.row) };
      if (rows.length == 1) return { refused: "A board keeps at least one row." };
      return [{ op: "remove", el: sel(row.id) }];
    }
    return { refused: `The board has no edit "${edit}".` };
  },
};
