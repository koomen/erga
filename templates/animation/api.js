// The animation's own edits (<meta name="erga-api" content="api.js">): set the stage, add things, change them, write
// their keys, animate them, delete them. Agents call them (call_edit); the player (/erga/animation/player.js) only plays.
// A thing is a child of the element with the class "stage": a shape, a text or an image, named by its id. Its style
// is the thing at 0 s, and left and top place its centre. A key is a span with the class "key" in its thing: a time
// in seconds (data-t) and only what is different there (data-x, data-y, data-scale, data-rotate, data-opacity), with
// the ease of the move that arrives at it (data-ease). index.html says how each is written.
// apply is a pure function of the page's HTML: no DOM, no network, no imports. (So esc, unesc, attrAt and styled are
// copies of templates/canvas/api.js's: a page's edits run alone.)

const PROPS = ["x", "y", "scale", "rotate", "opacity"];
const EASES = ["linear", "in", "out", "in-out", "spring", "hold"];
const PREFIX = { rect: "r", ellipse: "e", text: "t", image: "i" };
const PRESETS = ["fade", "slide-up", "slide-down", "slide-left", "slide-right", "pop"].flatMap((p) => {
  const [name, way] = p.split("-");
  return ["in", "out"].map((io) => [name, io, way].filter(Boolean).join("-"));
});
// An animation's limits: an edit past one is refused, and nothing is dropped. (A page may be written past them: then
// the editor says so, templates/shared/animation/motion.js, with the same numbers.)
const MOST = { width: 1920, height: 1080, duration: 60, things: 200, keys: 2000 };
const SLIDE = { up: [0, 80], down: [0, -80], left: [80, 0], right: [-80, 0] };
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
const NAME = /^[A-Za-z][\w-]*$/;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const num = (n) => typeof n == "number" && Number.isFinite(n);
/** A number as the page writes it: two decimals at most. */
const fmt = (n) => String(Math.round(n * 100) / 100);

/** An attribute in an open tag: where it is written, and its value; null if the tag has none. */
function attrAt(open, name) {
  const re = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  re.lastIndex = /^<[a-zA-Z][\w:-]*/.exec(open)?.[0].length ?? 0;
  for (let m; (m = re.exec(open)); )
    if (m[1].toLowerCase() == name) return { from: m.index, to: re.lastIndex, value: unesc(m[2] ?? m[3] ?? m[4] ?? "") };
  return null;
}
const attrOf = (open, name) => attrAt(open, name)?.value ?? null;
const hasClass = (open, name) => ` ${attrOf(open, "class") ?? ""} `.includes(` ${name} `);
/** A style's properties, in order. (A ; in brackets or quotes is a part of a value: url("data:image/svg+xml;utf8,…").) */
function styleRows(style) {
  const parts = [];
  let depth = 0,
    quote = "",
    part = "";
  for (const ch of style ?? "") {
    if (quote) quote = ch == quote ? "" : quote;
    else if (ch == '"' || ch == "'") quote = ch;
    else if (ch == "(") depth++;
    else if (ch == ")") depth = Math.max(0, depth - 1);
    if (ch == ";" && !quote && !depth) parts.push(part), (part = "");
    else part += ch;
  }
  return [...parts, part]
    .map((d) => d.trim())
    .filter((d) => d.includes(":"))
    .map((d) => [d.slice(0, d.indexOf(":")).trim().toLowerCase(), d.slice(d.indexOf(":") + 1).trim()]);
}
/** A style with some of its properties set, or taken off (null). */
function styled(style, set) {
  const rows = styleRows(style);
  for (const [name, value] of Object.entries(set)) {
    const at = rows.findIndex((r) => r[0] == name);
    if (value == null) at >= 0 && rows.splice(at, 1);
    else if (at >= 0) rows[at][1] = value;
    else rows.push([name, value]);
  }
  return rows.map(([n, v]) => `${n}: ${v}`).join("; ");
}

/** The stage and its things as the HTML has them, each thing with its keys in the file's order; null with no stage. */
function read(html) {
  const src = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>/gi, (m) => " ".repeat(m.length));
  const tag = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const things = [];
  let stage = null,
    depth = -1,
    m;
  while ((m = tag.exec(src))) {
    const open = html.slice(m.index, tag.lastIndex);
    if (depth < 0) {
      if (!m[1] && hasClass(open, "stage")) (stage = open), (depth = 0);
      continue;
    }
    if (m[1]) {
      if (--depth < 0) break;
      continue;
    }
    const thing = things[things.length - 1];
    if (depth == 0) {
      const style = Object.fromEntries(styleRows(attrOf(open, "style")));
      things.push({ id: attrOf(open, "id"), open, style, keys: [], text: hasClass(open, "text"), image: hasClass(open, "image") });
    } else if (depth == 1 && hasClass(open, "key")) {
      const key = { raw: attrOf(open, "data-t"), t: Number(attrOf(open, "data-t")), ease: attrOf(open, "data-ease") };
      for (const p of PROPS) if (attrAt(open, `data-${p}`)) key[p] = Number(attrOf(open, `data-${p}`));
      if (Number.isFinite(key.t)) thing.keys.push(key);
    }
    if (!VOID.test(m[2]) && !/\/\s*$/.test(m[3])) depth++;
  }
  return stage == null ? null : { stage, things };
}
const sel = (id) => `.stage > [id="${id}"]`;
const keySel = (id, key) => `${sel(id)} > [data-t="${key.raw}"]`;
const same = (a, b) => Math.abs(a - b) < 0.005;
/** A thing's value at 0 s, from its style. */
function base(thing, p) {
  const s = thing.style;
  if (p == "x") return Number.parseFloat(s.left) || 0;
  if (p == "y") return Number.parseFloat(s.top) || 0;
  if (p == "rotate") return Number.parseFloat(s.rotate) || 0;
  const v = Number.parseFloat(s[p]);
  return Number.isFinite(v) ? v : 1;
}
/**
 * What a property holds at a time where it rests: its last key at or before it, or the thing at 0 s. A time before a
 * later key of it is refused: the thing is on its way there, and a pin would change that move.
 */
function valueAt(thing, p, t, no, more = []) {
  const keys = [...thing.keys, ...more];
  const later = keys.filter((k) => p in k && k.t > t + 0.005).sort((a, b) => a.t - b.t)[0];
  if (later) no(`${thing.id}'s ${p} is on its way to its key at ${fmt(later.t)} s: start at or after it, or remove that key first.`);
  const before = keys.filter((k) => p in k).sort((a, b) => a.t - b.t);
  return before.length ? before[before.length - 1][p] : base(thing, p);
}
const STYLE_OF = {
  x: (v) => ["left", `${fmt(v)}px`],
  y: (v) => ["top", `${fmt(v)}px`],
  scale: (v) => ["scale", v == 1 ? null : fmt(v)],
  rotate: (v) => ["rotate", v == 0 ? null : `${fmt(v)}deg`],
  opacity: (v) => ["opacity", v == 1 ? null : fmt(v)],
};
const keyHtml = (k) =>
  `<span class="key" data-t="${fmt(k.t)}"${PROPS.filter((p) => k[p] != null)
    .map((p) => ` data-${p}="${fmt(k[p])}"`)
    .join("")}${k.ease ? ` data-ease="${esc(k.ease)}"` : ""}></span>`;

const KEY = {
  t: { type: "number", description: "Its time in seconds, after 0." },
  x: { type: "number", description: "The centre's x on the stage there, in px." },
  y: { type: "number", description: "The centre's y there, in px." },
  scale: { type: "number", description: "Its size there: 1 is its own size." },
  rotate: { type: "number", description: "Its turn there, in degrees." },
  opacity: { type: "number", description: "From 0 (not seen) to 1." },
  ease: {
    type: "string",
    description: `How the move that arrives here feels: ${EASES.join(", ")} (default out), or a CSS easing as written.`,
  },
};
const THING = {
  kind: { type: "string", enum: Object.keys(PREFIX), description: "What it is." },
  id: {
    type: "string",
    description: "Its id, a word (sun, title): the timeline shows it. Leave it out: the next free one (r1, e1, t1, i1).",
  },
  x: { type: "number", description: "Its centre's x on the stage at 0 s, in px." },
  y: { type: "number", description: "Its centre's y at 0 s, in px." },
  width: { type: "number", description: "Its width in px: a shape (default 120), an image (default 320)." },
  height: { type: "number", description: "A shape's height in px (default 120)." },
  fill: { type: "string", description: "A CSS colour: a shape's ground, a text's ink." },
  text: { type: "string", description: "A text's words. Plain text." },
  size: { type: "number", description: "A text's size in px." },
  src: { type: "string", description: "An image's address from the page (images/…)." },
  alt: { type: "string", description: "An image's description." },
  scale: KEY.scale,
  rotate: KEY.rotate,
  opacity: KEY.opacity,
};
const list = (description, properties, required) => ({ type: "array", description, items: { type: "object", properties, required } });

export default {
  name: "animation",
  description: "A stage of shapes, texts and images that move between keys on a timeline.",
  edits: [
    {
      name: "set_stage",
      description: "Sets the stage's size, length, loop or ground.",
      input: {
        type: "object",
        properties: {
          width: { type: "number", description: "In px." },
          height: { type: "number", description: "In px." },
          duration: { type: "number", description: "The animation's length in seconds." },
          loop: { type: "boolean", description: "Whether it starts again at its end." },
          background: { type: "string", description: "A CSS colour or gradient." },
        },
      },
    },
    {
      name: "add",
      description: "Adds things to the stage, each with its keys: shapes, texts, images.",
      input: {
        type: "object",
        properties: {
          things: list(
            "The new things. Later is in front.",
            { ...THING, keys: list("Its keys: each a time, and only what is different there.", KEY, ["t"]) },
            ["kind", "x", "y"]
          ),
          file: {
            type: "object",
            description:
              "In place of things, an image that a person dropped or pasted: its address from the page (images/…), and its size in px if known.",
            properties: { src: { type: "string" }, name: { type: "string" }, width: { type: "number" }, height: { type: "number" } },
            required: ["src"],
          },
          x: { type: "number", description: "The image's centre on the stage, in px (default: the middle)." },
          y: { type: "number", description: "The same, down." },
          index: {
            type: "number",
            description: "One of several images at once: which (from 0). Each sits a little further down and right.",
          },
        },
      },
    },
    {
      name: "change",
      description: "Changes things as they are at 0 s and at every time: place, size, look, words.",
      input: {
        type: "object",
        properties: { things: list("Each names a thing by its id, and holds only what changes.", { ...THING, kind: undefined }, ["id"]) },
        required: ["things"],
      },
    },
    {
      name: "keys",
      description: "Sets, retimes or removes keys of things.",
      input: {
        type: "object",
        properties: {
          set: list(
            "Keys to write: a new one, or more on the key at that time. A value of null takes it off the key.",
            { id: THING.id, ...KEY },
            ["id", "t"]
          ),
          move: list(
            "Keys to retime. (A key stays at its place in the file: the player goes by the times.)",
            { id: THING.id, from: KEY.t, to: KEY.t },
            ["id", "from", "to"]
          ),
          remove: list("Keys to take away.", { id: THING.id, t: KEY.t }, ["id", "t"]),
        },
      },
    },
    {
      name: "animate",
      description: "Writes the keys of moves, or of a ready-made motion on several things.",
      input: {
        type: "object",
        properties: {
          moves: list(
            "Each is one move: the thing waits as it is until at, then goes to its new values.",
            {
              id: THING.id,
              at: { type: "number", description: "When the move starts, in seconds." },
              duration: { type: "number", description: "How long it takes (default 0.5)." },
              to: {
                type: "object",
                description: "Where it arrives: x, y, scale, rotate, opacity.",
                properties: { ...KEY, t: undefined, ease: undefined },
              },
              ease: KEY.ease,
            },
            ["id", "at", "to"]
          ),
          ids: { type: "array", items: { type: "string" }, description: "The things of a ready-made motion, in their order." },
          preset: {
            type: "string",
            enum: PRESETS,
            description: "The ready-made motion: an entrance (in) ends as the thing is; an exit (out) starts so.",
          },
          at: { type: "number", description: "When the first thing's motion starts (default 0)." },
          duration: { type: "number", description: "How long each takes (default 0.5)." },
          stagger: { type: "number", description: "Each thing starts this many seconds after the one before (default 0)." },
        },
      },
    },
    {
      name: "delete",
      description: "Deletes things, with their keys.",
      input: {
        type: "object",
        properties: { ids: { type: "array", items: { type: "string" }, description: "Their ids." } },
        required: ["ids"],
      },
    },
  ],

  apply(html, edit, input = {}) {
    const page = read(String(html));
    if (!page) return { refused: 'The page has no stage: an element with the class "stage".' };
    const no = (why) => {
      throw new Error(why);
    };
    const thing = (id) =>
      page.things.find((t) => t.id == id) ??
      no(`The stage has no thing "${id}": it has ${page.things.map((t) => t.id).join(", ") || "none"}.`);
    const made = () => {
      if (edit == "set_stage") return setStage(page, input, no);
      if (edit == "add") return add(page, input.file ? { things: [dropped(page, input)] } : input, no);
      if (edit == "change") return (input.things ?? []).flatMap((c) => change(thing(c.id), c, no));
      if (edit == "keys") return keys(input, thing, no);
      if (edit == "animate") return animate(input, thing, no);
      if (edit == "delete") return (input.ids ?? []).map((id) => ({ op: "remove", el: sel(thing(id).id) }));
      return no(`The animation has no edit "${edit}": it has ${this.edits.map((e) => e.name).join(", ")}.`);
    };
    try {
      const ops = made();
      // (What the edit would add, by the class of each new element; less the keys that it takes away.)
      const more = (cls) => ops.reduce((n, o) => n + (o.op == "insert" ? o.html.split(`class="${cls}`).length - 1 : 0), 0);
      const gone = ops.filter((o) => o.op == "remove" && o.el.includes("[data-t=")).length;
      const things = page.things.length + more("thing"),
        all = page.things.reduce((n, t) => n + t.keys.length, 0) + more("key") - gone;
      if (more("thing") && things > MOST.things) no(`A stage holds ${MOST.things} things at most: this would make ${things}.`);
      if (more("key") && all > MOST.keys) no(`An animation holds ${MOST.keys} keys at most: this would make ${all}.`);
      return ops;
    } catch (e) {
      return { refused: e.message };
    }
  },
};

function setStage(page, input, no) {
  const ops = [],
    set = {};
  for (const [name, prop] of [
    ["width", "--w"],
    ["height", "--h"],
  ])
    if (name in input) set[prop] = input[name] > 0 ? `${fmt(input[name])}px` : no(`${name} is a number of px over 0.`);
  if ("background" in input) set.background = input.background || null;
  if (input.width > MOST.width || input.height > MOST.height) no(`A stage is ${MOST.width} by ${MOST.height} px at most.`);
  if (input.duration > MOST.duration) no(`An animation is ${MOST.duration} s long at most.`);
  if (Object.keys(set).length) ops.push({ op: "attr", el: ".stage", name: "style", value: styled(attrOf(page.stage, "style"), set) });
  if ("duration" in input)
    ops.push({
      op: "attr",
      el: ".stage",
      name: "data-duration",
      value: input.duration > 0 ? fmt(input.duration) : no("duration is a number of seconds over 0."),
    });
  if ("loop" in input) ops.push({ op: "attr", el: ".stage", name: "data-loop", value: input.loop ? "" : null });
  return ops;
}

/** A thing's look as style properties, from an add's or a change's input. */
function look(t, isText) {
  const set = {};
  for (const p of PROPS)
    if (num(t[p])) {
      const [name, value] = STYLE_OF[p](t[p]);
      set[name] = value;
    }
  if (num(t.width)) set.width = `${fmt(t.width)}px`;
  if (num(t.height)) set.height = `${fmt(t.height)}px`;
  if (num(t.size)) set["font-size"] = `${fmt(t.size)}px`;
  if (typeof t.fill == "string") set[isText ? "color" : "background"] = t.fill || null;
  return set;
}
const checkKey = (k, no) => {
  if (!num(k.t) || k.t <= 0) no("A key's t is a number of seconds after 0: the thing's own style is the thing at 0 s.");
  for (const p of PROPS) if (p in k && k[p] != null && !num(k[p])) no(`A key's ${p} is a number.`);
  return k;
};

/** A dropped or pasted image as a thing: its own size, half the stage wide at most, around the point. */
function dropped(page, { file, x, y, index = 0 }) {
  const size = Object.fromEntries(styleRows(attrOf(page.stage, "style")));
  const w = Number.parseFloat(size["--w"]) || 1280,
    h = Number.parseFloat(size["--h"]) || 720;
  const width = Math.round(Math.min(file.width > 0 ? file.width : 320, w / 2));
  return { kind: "image", src: file.src, x: (num(x) ? x : w / 2) + 24 * index, y: (num(y) ? y : h / 2) + 24 * index, width };
}

function add(page, input, no) {
  const used = new Set(page.things.map((t) => t.id));
  const out = [];
  if (!input.things?.length) no("add takes things, or a file.");
  for (const t of input.things) {
    if (!(t.kind in PREFIX)) no(`A thing's kind is one of ${Object.keys(PREFIX).join(", ")}.`);
    if (!num(t.x) || !num(t.y)) no("x and y are numbers of px: the thing's centre at 0 s.");
    let id = t.id;
    if (id != null && !NAME.test(id)) no(`"${id}" is no id: an id is a word of letters, digits, - and _.`);
    if (used.has(id)) no(`The stage has a thing "${id}" already.`);
    for (let n = 1; id == null || used.has(id); n++) id = PREFIX[t.kind] + n;
    used.add(id);
    const isText = t.kind == "text",
      shape = t.kind == "rect" || t.kind == "ellipse";
    const style = styled(
      "",
      look({ ...(shape && { width: 120, height: 120, fill: "#3b7cf0" }), ...(t.kind == "image" && { width: 320 }), ...t }, isText)
    );
    const cls = { rect: "thing", ellipse: "thing round", text: "thing text", image: "thing image" }[t.kind];
    if (t.kind == "image" && !t.src) no("An image has a src: its address from the page (images/…).");
    const inner = isText
      ? [`<p>${esc(t.text ?? "Text")}</p>`]
      : t.kind == "image"
        ? [`<img src="${esc(t.src)}" alt="${esc(t.alt ?? "")}">`]
        : [];
    const ks = [...(t.keys ?? [])].sort((a, b) => a.t - b.t).map((k) => keyHtml(checkKey(k, no)));
    const lines = [...inner, ...ks];
    out.push(
      `<div class="${cls}" id="${id}" style="${style}">${lines.length ? `\n${lines.map((l) => `    ${l}`).join("\n")}\n  ` : ""}</div>`
    );
  }
  return out.length ? [{ op: "insert", html: out.join("\n"), into: ".stage" }] : [];
}

function change(thing, c, no) {
  const ops = [],
    set = look(c, thing.text);
  if (Object.keys(set).length) ops.push({ op: "attr", el: sel(thing.id), name: "style", value: styled(attrOf(thing.open, "style"), set) });
  if ("text" in c) ops.push({ op: "replace", el: `${sel(thing.id)} > p`, html: `<p>${esc(c.text)}</p>` });
  if (!thing.text && "text" in c) no(`${thing.id} is no text: only a text has words.`);
  for (const name of ["src", "alt"]) if (name in c) ops.push({ op: "attr", el: `${sel(thing.id)} > img`, name, value: String(c[name]) });
  if (!thing.image && ("src" in c || "alt" in c)) no(`${thing.id} is no image.`);
  return ops;
}

/** The ops that write keys on one thing: on the key at that time, or as a new key before the first later one. */
function writeKeys(thing, wanted) {
  const ops = [];
  const now = thing.keys.map((k) => ({ ...k }));
  for (const w of wanted) {
    const at = now.find((k) => same(k.t, w.t));
    if (at?.raw != null) {
      for (const p of PROPS)
        if (p in w) ops.push({ op: "attr", el: keySel(thing.id, at), name: `data-${p}`, value: w[p] == null ? null : fmt(w[p]) });
      if ("ease" in w) ops.push({ op: "attr", el: keySel(thing.id, at), name: "data-ease", value: w.ease || null });
    } else if (at) Object.assign(at, w);
    else now.push({ ...w, fresh: true });
  }
  // (New keys that go to one place are one insert: each on a line of its own.)
  const places = new Map();
  for (const k of now.filter((k) => k.fresh).sort((a, b) => a.t - b.t)) {
    const next = thing.keys.filter((o) => o.t > k.t).sort((a, b) => a.t - b.t)[0];
    const place = next ? keySel(thing.id, next) : "";
    places.set(place, [...(places.get(place) ?? []), keyHtml(k)]);
  }
  for (const [place, list] of places)
    ops.push({ op: "insert", html: list.join("\n"), ...(place ? { before: place } : { into: sel(thing.id) }) });
  return ops;
}
const keyAt = (thing, t, no) =>
  thing.keys.find((k) => same(k.t, t)) ??
  no(`${thing.id} has no key at ${fmt(t)} s: its keys are at ${thing.keys.map((k) => fmt(k.t)).join(", ") || "no time"}.`);

function keys(input, thing, no) {
  const ops = [];
  // Retimed keys first: a key that moves has left its time for the others of this call.
  const moves = (input.move ?? []).map((m) => {
    if (!num(m.to) || m.to <= 0) no("A key's time is a number of seconds after 0.");
    return { t: thing(m.id), k: keyAt(thing(m.id), m.from, no), to: m.to };
  });
  for (const m of moves) {
    if (
      m.t.keys.some((o) => same(o.t, m.to) && !moves.some((x) => x.k == o)) ||
      moves.some((x) => x != m && x.t == m.t && same(x.to, m.to))
    )
      no(`${m.t.id} has a key at ${fmt(m.to)} s already.`);
    ops.push({ op: "attr", el: keySel(m.t.id, m.k), name: "data-t", value: fmt(m.to) });
  }
  // (An edit finds a key by its time as the page has it now: only the model's times change.)
  for (const m of moves) m.k.t = m.to;
  const byThing = new Map();
  for (const k of input.set ?? []) {
    const { id, ...key } = k;
    byThing.set(id, [...(byThing.get(id) ?? []), checkKey(key, no)]);
  }
  for (const [id, wanted] of byThing) ops.push(...writeKeys(thing(id), wanted));
  for (const r of input.remove ?? []) {
    const t = thing(r.id);
    ops.push({ op: "remove", el: keySel(t.id, keyAt(t, r.t, no)) });
  }
  return ops;
}

/** One move's keys: a pin of what the thing holds at its start (after 0 s), and where it arrives. `more`: this call's keys before it. */
function moveKeys(thing, { at = 0, duration = 0.5, to, ease }, no, more) {
  if (!num(at) || at < 0 || !(duration > 0)) no("A move's at is a time from 0, and its duration is over 0.");
  const props = PROPS.filter((p) => num(to?.[p]));
  if (!props.length) no(`A move's to holds ${PROPS.join(", ")}: one at least.`);
  const pin = Object.fromEntries(props.map((p) => [p, valueAt(thing, p, at, no, more)]));
  const end = { t: at + duration, ...Object.fromEntries(props.map((p) => [p, to[p]])), ...(ease && ease != "out" && { ease }) };
  return [...(at > 0 ? [{ t: at, ...pin }] : []), end];
}

function animate(input, thing, no) {
  const ops = [];
  const wanted = new Map();
  const want = (t, ks) => wanted.set(t, [...(wanted.get(t) ?? []), ...ks]);
  // (In time's order: a thing's second move starts from where its first one arrives.)
  for (const m of [...(input.moves ?? [])].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)))
    want(thing(m.id), moveKeys(thing(m.id), m, no, wanted.get(thing(m.id)) ?? []));
  if (input.preset != null) {
    if (!PRESETS.includes(input.preset)) no(`The ready-made motions are ${PRESETS.join(", ")}.`);
    const [name, io, way] = input.preset.split("-");
    const { at = 0, duration = 0.5, stagger = 0 } = input;
    (input.ids ?? []).forEach((id, i) => {
      const t = thing(id),
        start = at + i * stagger;
      const moved = ["opacity", ...(name == "slide" ? ["x", "y"] : name == "pop" ? ["scale"] : [])];
      const rest = Object.fromEntries(moved.map((p) => [p, valueAt(t, p, start, no)]));
      // (Away from its place: unseen, and for a slide 80 px off, for a pop smaller.)
      const away = { opacity: 0 };
      if (name == "slide") Object.assign(away, { x: rest.x + SLIDE[way][0], y: rest.y + SLIDE[way][1] });
      if (name == "pop") away.scale = rest.scale * 0.6;
      const props = Object.keys(away).filter((p) => away[p] != rest[p]);
      if (!props.length) return; // (A thing that is away already has nowhere to go.)
      const pick = (o) => Object.fromEntries(props.map((p) => [p, o[p]]));
      const ease = name == "pop" && io == "in" ? { ease: "spring" } : {};
      if (io == "out") return want(t, [...(start > 0 ? [{ t: start, ...pick(rest) }] : []), { t: start + duration, ...pick(away) }]);
      // An entrance: a thing with no key of these before the start is away from 0 s, in its own style. One that
      // has moved before stays as it is until the start, and is away from then (a key that holds).
      const fresh = !props.some((p) => t.keys.some((k) => p in k && k.t <= start + 0.005));
      const style = Object.fromEntries(props.map((p) => STYLE_OF[p](away[p])));
      if (fresh) ops.push({ op: "attr", el: sel(t.id), name: "style", value: styled(attrOf(t.open, "style"), style) });
      want(t, [
        ...(start > 0 ? [{ t: start, ...pick(away), ...(!fresh && { ease: "hold" }) }] : []),
        { t: start + duration, ...pick(rest), ...ease },
      ]);
    });
  }
  for (const [t, ks] of wanted) ops.push(...writeKeys(t, ks));
  return ops;
}
