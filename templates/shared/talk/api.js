// The talk's edits (/erga/talk/api.js, which a talk's own api.js imports): add, delete, place, split, copy, restyle and skip a
// stop, change the order of the stops, lay them in rows, and put an image on the canvas or in a stop, place it, shape
// it, show another file in it and take it out. The editor's controls on the page call them (talk.js), Erga
// calls add_image when a person drops an image on the canvas (talk.js says where: window.ergaDrop), and agents do
// (call_edit). A stop is a <section class="stop"> that is a child of the canvas, placed by the left, top and width of
// its style (px), and turned by its rotate. The talk's order is the page's order.
//
// A stop's name is its id (s1, s2, …): it stays the same when the order changes. An edit names a stop by its id, or
// by its number in the order, from 1 (a stop with no id yet, or with another stop's id: an edit that places it, or
// splits it, then gives it one).
// A stop that lies in a larger one, a zoom-in, says so: data-in="<the larger stop's id>". It goes with that stop when
// the stop is placed or deleted. An edit changes the stop it names and the stops in it: no other.
// A stop of class skip stays on the canvas, and the talk passes over it and over the zoom-ins in it.
//
// apply() is pure: it reads the page's HTML and answers operations on it. It imports no other file.

/** A stop's width when its style gives none (index.html's style), and a stop's shape. */
const WIDTH = 960,
  RATIO = 16 / 9;
/** A stop's least and most width, in px: the hands keep to them too (hands.js). */
export const LEAST = 40,
  MOST = 20000;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const num = (v) => typeof v == "number" && Number.isFinite(v);
const round = (v) => Math.round(v);
/** A file's size in whole px, where the page gave one. */
const sizeOf = (f) => (num(f.width) && num(f.height) && f.width > 0 && f.height > 0 ? [round(f.width), round(f.height)] : null);
/** A stop's layouts (a class each; "text" is none) and its paper's tones (data-tone; "paper" is none, "open" the class: no paper). */
const LAYOUTS = ["text", "title", "split", "stat", "quote", "blank"],
  TONES = ["paper", "soft", "accent", "ink", "open"];

/** A style's declarations, in order: [name, value]. A ";" in a string or in brackets (a data: address) ends nothing. */
function declarations(style) {
  const out = [];
  let depth = 0,
    quote = "",
    from = 0;
  const push = (to) => {
    const d = style.slice(from, to),
      i = d.indexOf(":");
    if (i > 0 && d.slice(i + 1).trim()) out.push([d.slice(0, i).trim(), d.slice(i + 1).trim()]);
    from = to + 1;
  };
  for (let i = 0; i < style.length; i++) {
    const c = style[i];
    if (quote) quote = c == quote ? "" : quote;
    else if (c == '"' || c == "'") quote = c;
    else if (c == "(") depth++;
    else if (c == ")") depth = Math.max(0, depth - 1);
    else if (c == ";" && !depth) push(i);
  }
  push(style.length);
  return out;
}
/** `style` with the declarations of `set` (a null takes one out); the others stay as they are, in their order. */
function restyle(style, set) {
  const all = declarations(style);
  for (const [name, value] of Object.entries(set)) {
    const at = all.findIndex((d) => d[0].toLowerCase() == name);
    if (value == null) {
      if (at >= 0) all.splice(at, 1);
    } else if (at >= 0) all[at][1] = value;
    else all.push([name, value]);
  }
  return all.map(([name, value]) => `${name}: ${value}`).join("; ");
}

const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
/** A comment, a script or a style (whose text is no tag), or a tag: its "/", its name, its attributes, its own "/". */
const TAG = /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)|<(\/?)([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
/**
 * The canvas, as the page's HTML has it: its child elements in order, each with its place among them (k, from 1: the
 * operations name it by that), and its stops, each with its id, its classes and tone, the stop it is in, its box in px
 * and degrees, and its own child elements (each with its style). Every id of the page, too, and those that no stop holds. Null where the HTML has no canvas, or one with a tag left open.
 */
function read(html) {
  const kids = [],
    ids = new Set(),
    outside = new Set(),
    open = [];
  let found = false,
    closed = false;
  for (const m of html.matchAll(TAG)) {
    // (A script or a style in the canvas is a child like any other; a comment is none.)
    if (!m[3] && !(m[1] && found && !closed)) continue;
    const tag = (m[3] ?? m[1]).toLowerCase(),
      // (Attribute by attribute: a name in another one's value is no attribute.)
      attr = (name) => {
        for (const a of (m[4] ?? "").matchAll(/([^\s=>/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g))
          if (a[1].toLowerCase() == name) return (a[2] ?? a[3] ?? a[4] ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
        return "";
      };
    if (m[2]) {
      const at = open.lastIndexOf(tag);
      if (closed || at < 0) continue;
      // (An element of the canvas that another's end tag closes has none of its own: the operations could not name it.)
      if (at != open.length - 1) return null;
      open.length = at;
      if (at == 2) kids.at(-1).kids.at(-1).to = m.index + m[0].length;
      if (at == 1) kids.at(-1).to = m.index + m[0].length;
      closed = !at;
      continue;
    }
    const id = attr("id"),
      stop = tag == "section" && /(?:^|\s)stop(?:\s|$)/.test(attr("class"));
    if (id) ids.add(id);
    if (id && !(found && !closed && (open.length > 1 ? kids.at(-1).stop : stop))) outside.add(id);
    if (closed) continue;
    const el = { tag, k: 0, from: m.index, inner: m.index + m[0].length, to: 0 };
    if (!found) {
      if (!/(?:^|\s)canvas(?:\s|$)/.test(attr("class"))) continue;
      found = true;
    } else if (open.length == 1) {
      const style = attr("style"),
        of = Object.fromEntries(declarations(style).map(([k, v]) => [k.toLowerCase(), v])),
        px = (v, d) => (Number.isFinite(Number.parseFloat(v)) ? Number.parseFloat(v) : d),
        w = px(of.width, WIDTH);
      kids.push({
        ...el,
        k: kids.length + 1,
        stop,
        id,
        cls: attr("class"),
        tone: attr("data-tone"),
        in: attr("data-in"),
        style,
        kids: [],
        x: px(of.left, 0),
        y: px(of.top, 0),
        w,
        h: w / RATIO,
        r: px(of.rotate, 0),
      });
    } else if (open.length == 2) {
      const all = kids.at(-1).kids;
      all.push({ ...el, k: all.length + 1, style: attr("style"), src: attr("src") });
    }
    if (m[1] || VOID.test(tag) || /\/\s*$/.test(m[4])) {
      if (found && open.length == 2) kids.at(-1).kids.at(-1).to = el.inner;
      else if (found && open.length == 1) kids.at(-1).to = el.inner;
    } else open.push(tag);
  }
  return closed ? { ids, outside, kids, stops: kids.filter((k) => k.stop) } : null;
}

/** (x, y) turned by `deg`, as CSS rotate() turns it. */
function turn(x, y, deg) {
  const a = (deg * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a);
  return { x: x * c - y * s, y: x * s + y * c };
}
const middle = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
/** Whether box b lies in box a: b is smaller, and its middle is in a (in a's own axes). */
function inside(a, b) {
  const d = turn(middle(b).x - middle(a).x, middle(b).y - middle(a).y, -a.r);
  return b.w < a.w && Math.abs(d.x) < a.w / 2 && Math.abs(d.y) < a.h / 2;
}

/**
 * A free place for a new stop `w` wide after stop `a`: beside it, on no other stop, and of the free places at that
 * distance the nearest to `next`, the stop that comes after it (so the path does not turn back).
 */
function freeSpot(stops, a, next, w) {
  const h = w / RATIO,
    c = middle(a),
    reach = Math.max(a.w, w);
  const hits = (p) =>
    stops.some((s) => {
      // (A turned stop takes a little more room.)
      const pad = 90 + (s.r ? s.w * 0.08 : 0);
      return p.x < s.x + s.w + pad && p.x + w > s.x - pad && p.y < s.y + s.h + pad && p.y + h > s.y - pad;
    });
  const ways = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];
  const far = (p) => (next ? Math.hypot(p.x + w / 2 - middle(next).x, p.y + h / 2 - middle(next).y) : 0);
  for (let k = 1; k < 8; k++) {
    const free = ways
      .map(([dx, dy]) => ({
        x: c.x + dx * k * (reach / 2 + w / 2 + 300) - w / 2,
        y: c.y + dy * k * (reach / RATIO / 2 + h / 2 + 240) - h / 2,
      }))
      .filter((p) => !hits(p));
    if (free.length) return free.reduce((best, p) => (far(p) < far(best) ? p : best));
  }
  return { x: a.x + reach + 300, y: a.y };
}

/** A start tag with the attributes of `set` (a null takes one out); the others stay as they are. */
function retag(tag, set) {
  for (const [name, value] of Object.entries(set)) {
    const to = value == null ? "" : ` ${name}="${esc(value)}"`;
    let had = false;
    // (Attribute by attribute: a name in another one's value is no attribute.)
    tag = tag.replace(/\s+([^\s=>/]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g, (all, n) =>
      n.toLowerCase() != name ? all : had ? "" : ((had = true), to)
    );
    if (!had) tag = tag.replace(/\s*\/?>$/, (end) => to + end.trim());
  }
  return tag;
}

const STOP = { type: ["string", "integer"], description: "The stop: its id (s3), or its number in the talk's order, from 1." };
const PX = (what) => ({ type: "number", description: what });
const ITEM = { type: "integer", minimum: 1, description: "The image: its number among the images of the stop (or of the canvas), from 1." };
/** An image's least and most width: in a stop in % of the stop's width, on the canvas in px. The hands keep to them too (edit.js). */
export const ITEM_WIDTH = { "%": [1, 400], px: [8, MOST] };
/** An image's shapes: its own, or one that its middle fills (the style's aspect-ratio; round is a square with round corners). */
const SHAPES = { whole: null, square: "1", wide: "16 / 9", tall: "3 / 4", round: "1" };

export default {
  name: "talk",
  description:
    "The talk's stops: add, copy, delete, order, place, tidy, restyle, skip, split, start blank; an image on the canvas or in a stop: add, place, shape, replace, delete. Text with no room in its stop gets smaller type, then runs off the stop: eval_in_page with `return await talkOverflow()` lists each such stop, with `from` for split_stop. A block in a stop that says data-build comes at a step of its own (3.2).",
  edits: [
    {
      name: "add_stop",
      description: "Adds a stop after another, in a free place near it. Its id is the next free one (s5).",
      input: {
        type: "object",
        properties: {
          after: { ...STOP, description: "The stop it comes after in the talk's order (its id, or its number); 0 for the start." },
          title: { type: "string", description: "Its heading (else empty: the editor shows a prompt there)." },
          text: { type: "string", description: "Its line of text, plain (else empty)." },
          x: PX("Its left edge on the canvas in px (else: a free place near the stop before it)."),
          y: PX("Its top edge on the canvas in px."),
          width: PX("Its width in px (default 960). Its height is 9/16 of it. A small stop placed in another is a zoom-in of it."),
        },
        required: ["after"],
      },
    },
    {
      name: "delete_stop",
      description: "Deletes a stop, and the zoom-ins in it.",
      input: { type: "object", properties: { stop: STOP }, required: ["stop"] },
    },
    {
      name: "move_stop",
      description: "Moves a stop to another place in the talk's order. The path on the canvas follows.",
      input: {
        type: "object",
        properties: { stop: STOP, to: { type: "integer", minimum: 1, description: "Its number in the order after the move, from 1." } },
        required: ["stop", "to"],
      },
    },
    {
      name: "place_stop",
      description:
        "Places a stop on the canvas: its left, top, width and turn. Its zoom-ins keep their place in it. Give only what changes.",
      input: {
        type: "object",
        properties: {
          stop: STOP,
          x: PX("Its left edge on the canvas in px."),
          y: PX("Its top edge on the canvas in px."),
          width: PX(
            "Its width in px: how far the camera zooms. Its text scales with it. Placed in a larger stop, it is a zoom-in of that stop."
          ),
          rotate: PX("Its turn in degrees (0: none). The camera turns to meet it."),
        },
        required: ["stop"],
      },
    },
    {
      name: "split_stop",
      description: "Moves a stop's last blocks to a new stop after it, under a copy of its heading: for a stop with too much text.",
      input: {
        type: "object",
        properties: {
          stop: STOP,
          from: {
            type: "integer",
            minimum: 2,
            description: "The first block that goes to the new stop: its number among the stop's child elements, from 1.",
          },
        },
        required: ["stop", "from"],
      },
    },
    {
      name: "duplicate_stop",
      description:
        "Makes a copy of a stop, and of the zoom-ins in it, after it: in a free place near it. Each copy has a new id, and what is in it has none.",
      input: { type: "object", properties: { stop: STOP }, required: ["stop"] },
    },
    {
      name: "style_stop",
      description:
        "Changes a stop's look: its layout, the tone of its paper, whether the talk skips it. Its words stay. Give only what changes.",
      input: {
        type: "object",
        properties: {
          stop: STOP,
          layout: {
            enum: LAYOUTS,
            description:
              "text: a heading and lines, from the left. title: centred. split: text left, its picture right. stat: the heading is a large number. quote: the heading is a quote. blank: from the top, no prompts.",
          },
          tone: { enum: TONES, description: "paper: the palette's paper. soft, accent, ink: a coloured paper. open: no paper." },
          skip: {
            type: "boolean",
            description:
              "true: the talk passes over the stop and the zoom-ins in it (they stay on the canvas, pale in the editor, out of the PDF). false: it is in the talk again.",
          },
        },
        required: ["stop"],
      },
    },
    {
      name: "tidy_stops",
      description: "Lays the stops out in rows, in the talk's order, where the talk is now. A stop's zoom-ins move with it.",
      input: { type: "object", properties: {} },
    },
    {
      name: "start_blank",
      description: "Takes all the stops away and leaves one empty stop: a talk from nothing, in place of the example.",
      input: { type: "object", properties: {} },
    },
    {
      name: "add_image",
      description: "Puts an image on the canvas, or in a stop, which it then moves and scales with.",
      input: {
        type: "object",
        properties: {
          stop: { ...STOP, description: "The stop it belongs to (its id, or its number); 0: the canvas itself." },
          x: PX("Its left edge: on the canvas in px; in a stop, in % of the stop's width."),
          y: PX("Its top edge: on the canvas in px; in a stop, in % of the stop's height."),
          width: PX("Its width: on the canvas in px (default 480); in a stop, in % of the stop's width (default 25)."),
          file: {
            type: "object",
            description: "The image: its address from the page (images/…), its name, and its size in px if known.",
            properties: { src: { type: "string" }, name: { type: "string" }, width: { type: "number" }, height: { type: "number" } },
            required: ["src"],
          },
          index: {
            type: "integer",
            minimum: 0,
            description: "One of several images at once: which (from 0). Each sits a little further down and right.",
          },
        },
        required: ["stop", "x", "y", "file"],
      },
    },
    {
      name: "place_item",
      description: "Places an image of a stop, or of the canvas (its left, top and width), and gives it a shape. Give only what changes.",
      input: {
        type: "object",
        properties: {
          stop: { ...STOP, description: "The stop that the image is in (its id, or its number); 0: the canvas itself." },
          item: ITEM,
          x: PX("Its left edge: on the canvas in px; in a stop, in % of the stop's width."),
          y: PX("Its top edge: on the canvas in px; in a stop, in % of the stop's height."),
          width: PX(
            "Its width: on the canvas in px (8 to 20000); in a stop, in % of the stop's width (1 to 400). An image in the stop's flow (a layout's, with no place of its own) takes x, y and width together."
          ),
          shape: {
            enum: Object.keys(SHAPES),
            description:
              "whole: the image's own shape. square, wide (16:9), tall (3:4), round: the middle of the image fills that shape. For another part of it, write object-position (20% 80%: near its left, low) in the image's style: the edits keep it.",
          },
        },
        required: ["stop", "item"],
      },
    },
    {
      name: "replace_item",
      description: "Shows another file in an image's place: its place, width and shape stay.",
      input: {
        type: "object",
        properties: {
          stop: { ...STOP, description: "The stop that the image is in (its id, or its number); 0: the canvas itself." },
          item: ITEM,
          file: {
            type: "object",
            description: "The new image, written to the document first: its address from the page (src), its name, and its size in px.",
            properties: { src: { type: "string" }, name: { type: "string" }, width: { type: "number" }, height: { type: "number" } },
            required: ["src"],
          },
        },
        required: ["stop", "item", "file"],
      },
    },
    {
      name: "delete_item",
      description: "Takes an image out of a stop, or off the canvas.",
      input: {
        type: "object",
        properties: {
          stop: { ...STOP, description: "The stop that the image is in (its id, or its number); 0: the canvas itself." },
          item: ITEM,
        },
        required: ["stop", "item"],
      },
    },
  ],
  apply(html, edit, input) {
    const page = read(html);
    if (!page)
      return { refused: 'The page has no canvas that this can read: one <div class="canvas"> with the stops in it, each tag closed.' };
    const { stops, ids, outside, kids } = page,
      count = stops.length,
      i = input ?? {};
    /** An element of the canvas, for an operation: by its place among the canvas's children, as the source has them. */
    const sel = (el) => `.canvas > :nth-child(${el.k})`;
    /** The stop that `name` names (an id, or a number in the order); or { refused }. */
    const find = (name) => {
      if (typeof name == "string" && name) {
        const all = stops.filter((s) => s.id == name);
        if (all.length == 1) return all[0];
        return {
          refused: all.length
            ? `Two stops have the id "${name}". Name the stop by its number, 1 to ${count}.`
            : `There's no stop "${name}": the talk's stops are ${stops.map((s, k) => s.id || k + 1).join(", ") || "none"}.`,
        };
      }
      if (Number.isInteger(name) && name >= 1 && name <= count) return stops[name - 1];
      return { refused: count ? `There's no stop ${JSON.stringify(name)}: the talk has stops 1 to ${count}.` : "The talk has no stops." };
    };
    /** A stop's id; one with none, or with an earlier stop's, gets the next free one (the operation that writes it goes to `ops`). */
    let last = Math.max(0, ...[...ids].map((id) => (/^s(\d+)$/.exec(id) ? Number(id.slice(1)) : 0)));
    const fresh = () => `s${++last}`;
    const named = new Map();
    const idOf = (s, ops) => {
      if (named.has(s)) return named.get(s);
      const own = s.id && stops.find((o) => o.id == s.id) == s ? s.id : fresh();
      named.set(s, own);
      if (own != s.id) ops.push({ op: "attr", el: sel(s), name: "id", value: own });
      return own;
    };
    /** The stops in a stop: its zoom-ins, and theirs. (An id that two stops have is the first one's.) */
    const within = (s) => {
      const out = [s];
      for (let n = 0; n < out.length; n++)
        if (out[n].id && stops.find((o) => o.id == out[n].id) == out[n])
          for (const o of stops) if (o.in == out[n].id && !out.includes(o)) out.push(o);
      return out.slice(1);
    };
    /** Whether the talk passes over a stop: it has the class skip (`cls`: each stop's classes), or a stop that it is in has. */
    const skips = (s, cls = (o) => o.cls) => {
      for (let o = s, n = 0; o && n < 50; n++) {
        if (/(?:^|\s)skip(?:\s|$)/.test(cls(o))) return true;
        o = o.in ? stops.find((p) => p.id == o.in) : null;
      }
      return false;
    };
    const NONE_LEFT = "A talk keeps at least one stop that it does not skip.";
    /** An image's `stop` that names the canvas itself. */
    const onCanvas = (stop) => stop === 0 || stop === "" || stop == null;
    /** The stop that a box lies in: the smallest one, of those in `among`. */
    const around = (b, among) => among.filter((o) => inside(o, b)).sort((a, c) => a.w - c.w)[0] ?? null;

    if (edit == "add_stop") {
      const { after, title, text, x, y, width } = i;
      const start = after === 0 || after === "",
        near = start ? null : find(after);
      if (near?.refused) return { refused: `after is a stop (its id, or its number), or 0 for the start. ${near.refused}` };
      if ([x, y, width].some((v) => v != null && !num(v))) return { refused: "x, y and width are numbers of px." };
      if ((x == null) != (y == null)) return { refused: "Give x and y together, or neither: then the stop takes a free place." };
      if (width != null && !(width >= LEAST && width <= MOST)) return { refused: `width is ${LEAST} to ${MOST} px.` };
      const w = width ?? WIDTH,
        from = near ?? stops[0],
        next = stops[near ? stops.indexOf(near) + 1 : 0],
        at = num(x) && num(y) ? { x, y } : from ? freeSpot(stops, from, next, w) : { x: 0, y: 0 };
      const ops = [],
        home = num(x) ? around({ x: at.x, y: at.y, w, h: w / RATIO, r: 0 }, stops) : null,
        id = fresh(),
        says = (s) => (typeof s == "string" ? esc(s.trim()) : "");
      const html = `<section class="stop" id="${id}"${home ? ` data-in="${esc(idOf(home, ops))}"` : ""} style="left: ${round(at.x)}px; top: ${round(at.y)}px; width: ${round(w)}px">\n  <h2>${says(title)}</h2>\n  <p>${says(text)}</p>\n</section>`;
      if (!count) return [{ op: "insert", html, into: ".canvas" }];
      return [...ops, near ? { op: "insert", html, after: sel(near) } : { op: "insert", html, before: sel(stops[0]) }];
    }
    if (edit == "delete_stop") {
      const s = find(i.stop);
      if (s.refused) return s;
      const gone = [s, ...within(s)],
        stay = stops.filter((o) => !gone.includes(o));
      if (!stay.length) return { refused: "A talk keeps at least one stop." };
      if (stay.every((o) => skips(o))) return { refused: NONE_LEFT };
      // The caret goes to the stop before (the first: the one after).
      const to = stops.slice(0, stops.indexOf(s)).findLast((o) => stay.includes(o)) ?? stay[0];
      return [...gone.map((o) => ({ op: "remove", el: sel(o) })), { op: "caret", el: sel(to) }];
    }
    if (edit == "start_blank") {
      const html = `<section class="stop title" id="${outside.has("s1") ? fresh() : "s1"}" style="left: 0px; top: 0px; width: ${WIDTH}px">\n  <h1></h1>\n  <p></p>\n</section>`;
      return [...stops.map((o) => ({ op: "remove", el: sel(o) })), { op: "insert", html, into: ".canvas" }];
    }
    if (edit == "duplicate_stop") {
      const s = find(i.stop);
      if (s.refused) return s;
      // The stop and the stops in it, in the talk's order: their copies come after the last of them.
      const inIt = within(s),
        group = stops.filter((o) => o == s || inIt.includes(o)),
        others = stops.filter((o) => !group.includes(o)),
        host = s.in ? stops.find((o) => o.id == s.in) : null;
      // A zoom-in's copy is a zoom-in of the same stop, where that stop has room beside it; else it is a stop of its own.
      const gap = s.w / 4,
        mine = host ? [host, ...stops.filter((o) => within(o).includes(host))] : [],
        fits = (p) =>
          [0, s.w].every((dx) =>
            [0, s.h].every((dy) => {
              const d = turn(p.x + dx - middle(host).x, p.y + dy - middle(host).y, -host.r);
              return Math.abs(d.x) <= host.w / 2 && Math.abs(d.y) <= host.h / 2;
            })
          ) && !others.some((o) => !mine.includes(o) && p.x < o.x + o.w && p.x + s.w > o.x && p.y < o.y + o.h && p.y + s.h > o.y),
        beside = host
          ? [
              [1, 0],
              [0, 1],
              [-1, 0],
              [0, -1],
            ]
              .map(([dx, dy]) => ({ x: s.x + dx * (s.w + gap), y: s.y + dy * (s.h + gap) }))
              .find(fits)
          : null,
        at = beside ?? freeSpot(stops, s, stops[stops.indexOf(group.at(-1)) + 1], s.w),
        home = beside ? host.id : "",
        names = new Map(group.map((o) => [o, fresh()]));
      const copy = (o) => {
        const indent = /(?:^|\n)([ \t]*)$/.exec(html.slice(0, o.from))?.[1] ?? "",
          into = o == s ? home : (names.get(group.find((g) => g != o && g.id == o.in && stops.find((q) => q.id == g.id) == g)) ?? ""),
          style = restyle(o.style, { left: `${round(o.x + at.x - s.x)}px`, top: `${round(o.y + at.y - s.y)}px` }),
          tag = retag(html.slice(o.from, o.inner), { id: names.get(o), "data-in": into || null, style });
        // (An id names one element: what is in the copy has none.)
        const rest = html.slice(o.inner, o.to).replace(TAG, (all, _raw, close, el) => (el && !close ? retag(all, { id: null }) : all));
        return (tag + rest).replaceAll(`\n${indent}`, "\n");
      };
      return [{ op: "insert", html: group.map(copy).join("\n"), after: sel(group.at(-1)) }];
    }
    if (edit == "style_stop") {
      const s = find(i.stop),
        { layout, tone, skip } = i;
      if (s.refused) return s;
      if (layout == null && tone == null && skip == null) return { refused: "Give what changes: layout, tone or skip." };
      if (skip != null && typeof skip != "boolean") return { refused: "skip is true or false." };
      if (layout != null && !LAYOUTS.includes(layout)) return { refused: `layout is one of: ${LAYOUTS.join(", ")}.` };
      if (tone != null && !TONES.includes(tone)) return { refused: `tone is one of: ${TONES.join(", ")}.` };
      const was = s.cls.split(/\s+/).filter((c) => c && c != "stop"),
        open = tone == null ? was.includes("open") : tone == "open",
        to = layout ?? was.find((c) => LAYOUTS.includes(c)) ?? "text",
        out = skip ?? was.includes("skip"),
        now = [
          "stop",
          ...(to == "text" ? [] : [to]),
          ...was.filter((c) => !LAYOUTS.includes(c) && c != "open" && c != "skip"),
          ...(open ? ["open"] : []),
          ...(out ? ["skip"] : []),
        ],
        paper = tone == null ? s.tone : tone == "paper" || tone == "open" ? "" : tone,
        ops = [];
      // (The same classes in another order are no change.)
      if ([...now].sort().join(" ") != ["stop", ...was].sort().join(" "))
        ops.push({ op: "attr", el: sel(s), name: "class", value: now.join(" ") });
      if (paper != s.tone) ops.push({ op: "attr", el: sel(s), name: "data-tone", value: paper || null });
      if (!ops.length) return { refused: "The stop has that look already." };
      if (skip && stops.every((o) => skips(o, (p) => (p == s ? "skip" : p.cls)))) return { refused: NONE_LEFT };
      return [...ops, { op: "caret", el: sel(s) }];
    }
    if (edit == "tidy_stops") {
      // The stops that are in no other stop, in rows: as many across as down, each in the middle of a place as wide as
      // the widest, from the upper left corner of where they are now.
      const inOne = new Set(stops.flatMap(within)),
        tops = stops.filter((s) => !inOne.has(s)),
        across = Math.ceil(Math.sqrt(tops.length)),
        w = Math.max(...tops.map((s) => s.w)),
        h = round(w / RATIO),
        gap = round(w / 4),
        x0 = Math.min(...tops.map((s) => s.x)),
        y0 = Math.min(...tops.map((s) => s.y)),
        ops = [];
      tops.forEach((s, n) => {
        const x = round(x0 + (n % across) * (w + gap) + (w - s.w) / 2),
          y = round(y0 + Math.floor(n / across) * (h + gap) + (h - s.h) / 2);
        if (x == s.x && y == s.y) return;
        for (const o of [s, ...within(s)])
          ops.push({
            op: "attr",
            el: sel(o),
            name: "style",
            value: restyle(o.style, { left: `${round(o.x + x - s.x)}px`, top: `${round(o.y + y - s.y)}px` }),
          });
      });
      return ops.length ? ops : { refused: "The stops are in rows already." };
    }
    if (edit == "place_item" || edit == "delete_item" || edit == "replace_item") {
      const s = onCanvas(i.stop) ? null : find(i.stop);
      if (s?.refused) return { refused: `stop is a stop (its id, or its number), or 0 for the canvas. ${s.refused}` };
      const images = (s ? s.kids : kids).filter((b) => b.tag == "img"),
        it = Number.isInteger(i.item) ? images[i.item - 1] : null,
        where = s ? "stop" : "canvas";
      if (!it)
        return {
          refused: images.length
            ? `item is an image's number among the ${where}'s images: 1 to ${images.length}.`
            : `The ${where} has no image.`,
        };
      const el = `${s ? sel(s) : ".canvas"} > :nth-child(${it.k})`,
        // (The caret stays in the stop.)
        caret = s ? [{ op: "caret", el: sel(s) }] : [];
      if (edit == "delete_item") return [{ op: "remove", el }, ...caret];
      if (edit == "replace_item") {
        const f = i.file;
        if (!f || typeof f.src != "string" || !f.src) return { refused: "file.src is the image's address from the page." };
        if (f.src == it.src) return { refused: "The image shows that file already." };
        const size = sizeOf(f),
          attr = (name, value) => ({ op: "attr", el, name, value });
        return [
          attr("src", f.src),
          attr("alt", typeof f.name == "string" ? f.name : ""),
          attr("width", size ? String(size[0]) : null),
          attr("height", size ? String(size[1]) : null),
          ...caret,
        ];
      }
      const { x, y, width, shape } = i,
        unit = s ? "%" : "px",
        [least, most] = ITEM_WIDTH[unit];
      if ([x, y, width].some((v) => v != null && !num(v)))
        return {
          refused: s ? "x, y and width are numbers: % of the stop's width (y: of its height)." : "x, y and width are numbers of px.",
        };
      if (width != null && !(width >= least && width <= most)) return { refused: `width is ${least} to ${most} ${unit}.` };
      if (shape != null && !Object.hasOwn(SHAPES, shape)) return { refused: `shape is one of: ${Object.keys(SHAPES).join(", ")}.` };
      if ([x, y, width, shape].every((v) => v == null)) return { refused: "Give what changes: x, y, width or shape." };
      const of = Object.fromEntries(declarations(it.style).map(([k, v]) => [k.toLowerCase(), v])),
        placing = [x, y, width].some((v) => v != null);
      // (An image with no place of its own is in the stop's flow, where a layout puts it: its place is all three. A
      // shape alone leaves it there.)
      if (placing && !(of.position == "absolute" && of.left && of.top && of.width) && [x, y, width].some((v) => v == null))
        return { refused: "The image has no place of its own yet: give x, y and width." };
      const at = (v) => `${Math.round(v * 10) / 10}${unit}`,
        to = restyle(it.style, {
          ...(placing ? { position: "absolute" } : {}),
          ...(x == null ? {} : { left: at(x) }),
          ...(y == null ? {} : { top: at(y) }),
          ...(width == null ? {} : { width: at(width), height: "auto" }),
          // (A shape cuts the image to its middle. Round corners are the round shape's alone: another shape has the
          // template's, and an image where its layout puts it, the layout's.)
          ...(shape == null
            ? {}
            : {
                "aspect-ratio": SHAPES[shape],
                "object-fit": SHAPES[shape] && "cover",
                "border-radius":
                  shape == "round"
                    ? "50%"
                    : of["border-radius"] == "50%"
                      ? placing || of.position
                        ? "6px"
                        : null
                      : (of["border-radius"] ?? null),
              }),
        });
      if (to == it.style) return { refused: "The image is there, in that shape, already." };
      return [{ op: "attr", el, name: "style", value: to }, ...caret];
    }
    if (edit == "move_stop") {
      const s = find(i.stop),
        to = i.to;
      if (s.refused) return s;
      if (!Number.isInteger(to) || to < 1 || to > count) return { refused: `to is the stop's number after the move, 1 to ${count}.` };
      const n = stops.indexOf(s) + 1;
      if (n == to) return { refused: `Stop ${n} is at place ${to} already.` };
      // (The caret goes to the end of the stop's first text: with no word on it, Erga selects that text.)
      return [
        to > n ? { op: "move", el: sel(s), after: sel(stops[to - 1]) } : { op: "move", el: sel(s), before: sel(stops[to - 1]) },
        { op: "caret", el: sel(s) },
      ];
    }
    if (edit == "place_stop") {
      const { x, y, width, rotate } = i,
        was = find(i.stop);
      if (was.refused) return was;
      if ([x, y, width, rotate].some((v) => v != null && !num(v)))
        return { refused: "x, y and width are numbers of px; rotate is a number of degrees." };
      if (width != null && !(width >= LEAST && width <= MOST)) return { refused: `width is ${LEAST} to ${MOST} px.` };
      if ([x, y, width, rotate].every((v) => v == null)) return { refused: "Give what changes: x, y, width or rotate." };
      const w = width ?? was.w,
        now = { x: x ?? was.x, y: y ?? was.y, w, h: w / RATIO, r: rotate ?? was.r };
      const style = (s, b) =>
        restyle(s.style, {
          left: `${round(b.x)}px`,
          top: `${round(b.y)}px`,
          width: `${round(b.w)}px`,
          rotate: Math.round(b.r * 10) ? `${Math.round(b.r * 10) / 10}deg` : null,
        });
      const ops = [],
        inIt = within(was),
        // The stop it lies in now, of those that are not in it: it is that stop's zoom-in.
        home = around(
          now,
          stops.filter((o) => o != was && !inIt.includes(o))
        ),
        homeId = home ? idOf(home, ops) : "";
      idOf(was, ops);
      ops.push({ op: "attr", el: sel(was), name: "style", value: style(was, now) });
      if (homeId != was.in) ops.push({ op: "attr", el: sel(was), name: "data-in", value: homeId || null });
      // What was at a point of the stop stays at that point of it: each stop in it moves, scales and turns with it.
      const k = now.w / was.w,
        dr = now.r - was.r,
        m0 = middle(was),
        m1 = middle(now);
      for (const s of inIt) {
        const d = turn(k * (middle(s).x - m0.x), k * (middle(s).y - m0.y), dr),
          // (A stop in it stays a stop: no smaller than the smallest, however small the stop it is in.)
          sw = Math.min(MOST, Math.max(LEAST, s.w * k)),
          to = style(s, { x: m1.x + d.x - sw / 2, y: m1.y + d.y - sw / RATIO / 2, w: sw, r: s.r + dr });
        if (to != s.style) ops.push({ op: "attr", el: sel(s), name: "style", value: to });
      }
      return [...ops, { op: "caret", el: sel(was) }];
    }
    if (edit == "split_stop") {
      const s = find(i.stop),
        from = i.from;
      if (s.refused) return s;
      const blocks = s.kids.filter((b) => b.tag != "img");
      if (!Number.isInteger(from) || from < 2 || !blocks.some((b) => b.k >= from) || !blocks.some((b) => b.k < from))
        return { refused: `from is the first block that goes to the new stop, 2 to ${s.kids.length}: a block stays, and a block goes.` };
      const go = blocks.filter((b) => b.k >= from),
        head = blocks.find((b) => b.k < from && /^h[1-6]$/.test(b.tag)),
        // (The talk has one h1, its title: the copy is a heading of a stop.)
        copy = head ? `\n  <h2>${html.slice(head.inner, head.to).replace(/<\/h[1-6]\s*>$/i, "")}</h2>` : "",
        at = freeSpot(stops, s, stops[stops.indexOf(s) + 1], s.w),
        ops = [],
        section = `<section class="stop" id="${fresh()}" style="${esc(restyle(s.style, { left: `${round(at.x)}px`, top: `${round(at.y)}px` }))}">${copy}${go.map((b) => `\n  ${html.slice(b.from, b.to)}`).join("")}\n</section>`;
      idOf(s, ops);
      return [
        ...ops,
        ...go.map((b) => ({ op: "remove", el: `${sel(s)} > :nth-child(${b.k})` })),
        { op: "insert", html: section, after: sel(s) },
      ];
    }
    if (edit == "add_image") {
      const { x, y, file, index = 0 } = i,
        s = onCanvas(i.stop) ? null : find(i.stop);
      if (s?.refused) return { refused: `stop is a stop (its id, or its number), or 0 for the canvas. ${s.refused}` };
      if (!num(x) || !num(y))
        return { refused: s ? "x and y are numbers: % of the stop's width and height." : "x and y are numbers of px." };
      if (!file || typeof file.src != "string" || !file.src) return { refused: "file.src is the image's address from the page." };
      const width = num(i.width) && i.width > 0 ? i.width : s ? 25 : 480,
        unit = s ? "%" : "px",
        step = (s ? 2.5 : 24) * (Number.isInteger(index) && index > 0 ? index : 0),
        at = (v) => `${Math.round((v + step) * 10) / 10}${unit}`;
      const px = sizeOf(file),
        size = px ? ` width="${px[0]}" height="${px[1]}"` : "";
      const img = `<img src="${esc(file.src)}"${size} alt="${esc(file.name ?? "")}" style="position: absolute; left: ${at(x)}; top: ${at(y)}; width: ${Math.round(width * 10) / 10}${unit}; height: auto; border-radius: 6px">`;
      return [{ op: "insert", html: img, into: s ? sel(s) : ".canvas" }];
    }
    return { refused: `The talk has no edit "${edit}".` };
  },
};
