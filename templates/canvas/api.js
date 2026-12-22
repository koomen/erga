// The canvas's own edits (<meta name="erga-api" content="api.js">): add things, change them, delete them, and put a
// dropped image on the canvas. The canvas's editor (/erga/canvas/editor.js) makes each of a person's changes with one
// of them, agents call them (call_edit), and on a plain server the canvas runs them itself (/erga/canvas/local.js).
// A thing is a child of the element with the class "canvas": a box, a text, an image or an arrow (index.html says
// how each is written). A thing is named by its id; one without an id by its place, "@3" for the third child.
// apply is a pure function of the page's HTML: no DOM, no network.

import { attrOf, elementsOnly, esc, hasClass, num, styled, VOID, withAttr } from "/erga/html.js";

const PREFIX = { box: "b", text: "t", image: "i", arrow: "a" };
const POINT = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const NAME = /^[A-Za-z][\w-]*$/;
/** A thing's text as HTML: a line break is a <br>. */
const textHtml = (s) => esc(String(s).replace(/\r/g, "").trim()).replace(/\n/g, "<br>");
const px = (n) => `${Math.round(n)}px`;
/** The canvas's children as the HTML has them, in order; null if the page has no canvas. */
function childrenOf(html) {
  const src = elementsOnly(html);
  const tag = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const kids = [];
  let depth = -1,
    kid = null,
    m;
  while ((m = tag.exec(src))) {
    const [all, close, name, rest] = m;
    if (depth < 0) {
      if (!close && hasClass(all, "canvas")) depth = 0;
      continue;
    }
    if (close) {
      depth--;
      if (depth < 0) return kids;
      if (depth == 0 && kid) {
        kids.push({ ...kid, inner: html.slice(kid.openTo, m.index) });
        kid = null;
      }
      continue;
    }
    const leaf = VOID.test(name) || /\/\s*$/.test(rest);
    if (depth == 0) {
      const open = html.slice(m.index, tag.lastIndex),
        cls = ` ${attrOf(open, "class") ?? ""} `;
      kid = {
        n: kids.length + 1,
        tag: name.toLowerCase(),
        open,
        openTo: tag.lastIndex,
        id: attrOf(open, "id"),
        kind: cls.includes(" arrow ")
          ? "arrow"
          : cls.includes(" box ")
            ? "box"
            : cls.includes(" text ")
              ? "text"
              : name.toLowerCase() == "img"
                ? "image"
                : "other",
      };
      if (leaf) {
        kids.push({ ...kid, inner: "" });
        kid = null;
      }
    }
    if (!leaf) depth++;
  }
  return depth < 0 ? null : kids;
}
/** The selector that names a child in the source. */
const sel = (k) => (k.id && NAME.test(k.id) ? `.canvas > [id="${k.id}"]` : `.canvas > :nth-child(${k.n})`);
const find = (kids, ref) =>
  typeof ref != "string" ? undefined : /^@\d+$/.test(ref) ? kids[ref.slice(1) - 1] : kids.find((k) => k.id == ref);

const THING = {
  kind: { type: "string", enum: ["box", "text", "image", "arrow"], description: "What it is (not with html)." },
  id: { type: "string", description: "Its id. Leave it out: the next free one (b1, t1, i1, a1)." },
  x: { type: "number", description: "Its left edge on the canvas, in px." },
  y: { type: "number", description: "Its top edge on the canvas, in px." },
  width: { type: "number", description: "Its width in px: a box (default 150), an image (default 320)." },
  height: { type: "number", description: "A box's height in px (default 64)." },
  text: { type: "string", description: "A box's name, a text's words, an arrow's label. Plain text." },
  class: { type: "string", description: "Classes for its look, which the page's styles define." },
  src: { type: "string", description: "An image's address from the page (images/…)." },
  alt: { type: "string", description: "An image's description." },
  from: { type: "string", description: "An arrow's start: a thing's id, or a point of the canvas (\"420,180\")." },
  to: { type: "string", description: "An arrow's end: as from." },
  html: { type: "string", description: "The whole thing as written, in place of all the others: a copy of one, a thing to bring back." },
  before: { type: "string", description: "The id of the thing it comes before in the page (it shows under it). Default: last, on top." },
};
const pick = (...names) => Object.fromEntries(names.map((n) => [n, THING[n]]));

export default {
  name: "canvas",
  description: "The canvas's things: boxes, texts, images, and the arrows that join them.",
  edits: [
    {
      name: "add",
      description: "Adds things to the canvas: boxes, texts, images, arrows.",
      input: {
        type: "object",
        properties: {
          things: {
            type: "array",
            description: "The new things, in the page's order. An arrow may name a thing of the same call by its id.",
            items: { type: "object", properties: THING },
          },
          name: { type: "object", description: 'Ids for things that have none, each by its place: { "@3": "b9" }.' },
        },
        required: ["things"],
      },
    },
    {
      name: "change",
      description: "Moves, resizes, renames or rejoins things.",
      input: {
        type: "object",
        properties: {
          things: {
            type: "array",
            description: "Each thing by its id, with only what changes.",
            items: {
              type: "object",
              properties: {
                ...pick("x", "y", "width", "height", "text", "from", "to"),
                class: {
                  type: "string",
                  description: 'Its classes for its look, in place of the ones it has ("" for none). Its kind\'s own class stays.',
                },
                id: { type: "string", description: 'The thing\'s id ("@3": the third thing, if it has none).' },
                name: { type: "string", description: "An id for a thing that has none." },
                html: { type: "string", description: "The whole thing as written, in place of what it is." },
              },
              required: ["id"],
            },
          },
        },
        required: ["things"],
      },
    },
    {
      name: "delete",
      description: "Deletes things, and the arrows joined to them.",
      input: {
        type: "object",
        properties: { ids: { type: "array", items: { type: "string" }, description: "The things' ids." } },
        required: ["ids"],
      },
    },
    {
      name: "add_image",
      description: "Puts an image file of the document on the canvas.",
      input: {
        type: "object",
        properties: {
          x: THING.x,
          y: THING.y,
          width: THING.width,
          cx: { type: "number", description: "In place of x: where its middle goes, in px." },
          cy: { type: "number", description: "In place of y: where its middle goes, in px." },
          max: { type: "number", description: "With cx and cy: its greatest width, in px (default 320). A smaller image keeps its size." },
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
        required: ["file"],
      },
    },
  ],

  apply(html, edit, input) {
    const kids = childrenOf(String(html));
    if (!kids) return { refused: 'The page has no canvas: an element with the class "canvas".' };
    const no = (why) => {
      throw new Error(why);
    };
    try {
      if (edit == "add") return add(html, kids, input ?? {}, no);
      if (edit == "change") return change(kids, input ?? {}, no);
      if (edit == "delete") return remove(kids, input ?? {}, no);
      if (edit == "add_image") {
        const { x, y, cx, cy, file, index = 0 } = input ?? {};
        if (!file || typeof file.src != "string" || !file.src) no("file.src is the image's address from the page.");
        const sized = file.width > 0 && file.height > 0,
          around = num(cx) && num(cy);
        if (!around && (!num(x) || !num(y))) no("x and y (or cx and cy) are numbers of px.");
        // Around a point: at its own size, up to max. (An image whose size is not known: 3 to 2.)
        const most = input.max > 0 ? input.max : 320,
          width = input.width > 0 ? input.width : around ? Math.max(1, Math.min(sized ? file.width : most, most)) : undefined,
          height = sized ? (width * file.height) / file.width : (width * 2) / 3;
        const image = {
          kind: "image",
          x: (around ? cx - width / 2 : x) + 24 * index,
          y: (around ? cy - height / 2 : y) + 24 * index,
          width,
          src: file.src,
          alt: String(file.name ?? "").replace(/\.\w+$/, ""),
          natural: sized ? [file.width, file.height] : null,
        };
        return add(html, kids, { things: [image] }, no);
      }
      return { refused: `The canvas has no edit "${edit}": it has add, change, delete and add_image.` };
    } catch (e) {
      return { refused: e.message };
    }
  },
};

/** An arrow's end as written: a thing's id, or a point. `known`: the ids it may name. */
function endOf(v, known, no) {
  if (v && typeof v == "object" && num(v.x) && num(v.y)) return `${Math.round(v.x)},${Math.round(v.y)}`;
  const m = typeof v == "string" && POINT.exec(v);
  if (m) return `${Math.round(m[1])},${Math.round(m[2])}`;
  if (typeof v != "string" || !known.has(v)) no(`An arrow's end is a thing's id or a point ("420,180"): the canvas has no thing "${v}".`);
  return v;
}

function add(html, kids, input, no) {
  const things = input.things;
  if (!Array.isArray(things) || !things.length) no("things is a list of the new things.");
  if (things.length > 500) no("At most 500 things in one call.");
  // Every id of the page, so a new one is free.
  const taken = new Set();
  for (const m of elementsOnly(String(html)).matchAll(/<[a-zA-Z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/g)) {
    const id = attrOf(m[0], "id");
    if (id) taken.add(id);
  }
  const fresh = (kind) => {
    for (let n = 1; ; n++) if (!taken.has(PREFIX[kind] + n)) return PREFIX[kind] + n;
  };
  const ops = [];
  // An end without an id ("@3") gets the id the call names for it (name: { "@3": "b9" }).
  const names = { ...(input.name && typeof input.name == "object" ? input.name : {}) };
  /** The ids that the call gives to things that had none: an arrow may join those. */
  const named = Object.values(names);
  for (const [ref, id] of Object.entries(names)) {
    const k = find(kids, ref);
    if (!k || k.id || typeof id != "string" || !NAME.test(id) || taken.has(id))
      no(`name gives a free id to a thing that has none: not "${ref}".`);
    taken.add(id);
    ops.push({ op: "attr", el: sel(k), name: "id", value: id });
  }
  const made = things.map((t) => {
    if (!t || typeof t != "object") no("Each thing is an object.");
    if (t.html != null) {
      const open = /^\s*<[a-zA-Z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(String(t.html))?.[0] ?? "",
        id = attrOf(open, "id");
      if (id && taken.has(id)) no(`The page has a thing with the id "${id}" already.`);
      if (id) taken.add(id);
      return { ...t, id, kind: hasClass(open, "arrow") ? "arrow" : "thing" };
    }
    if (!PREFIX[t.kind]) no(`A thing's kind is box, text, image or arrow: not "${t.kind}".`);
    if (t.class != null && !/^[\w\- ]*$/.test(t.class)) no("class is a list of class names.");
    const id = typeof t.id == "string" && NAME.test(t.id) && !taken.has(t.id) ? t.id : fresh(t.kind);
    taken.add(id);
    // (An id that was taken: the arrows of this call that name it get the new one.)
    if (typeof t.id == "string" && t.id != id) names[t.id] ??= id;
    return { ...t, id };
  });
  /** What an arrow may join: the things that are not arrows, with the new ones. */
  const known = new Set(
    [...kids.filter((k) => k.kind != "arrow").map((k) => k.id), ...named, ...made.filter((t) => t.kind != "arrow").map((t) => t.id)].filter(
      Boolean
    )
  );
  /** The new things by the place they go to: one insert for each place, so they keep their order. */
  const places = new Map();
  for (const t of made) {
    const cls = (base) => (t.class?.trim() ? `${base} ${t.class.trim()}`.trim() : base);
    let h;
    if (t.html != null) h = String(t.html);
    else if (t.kind == "arrow") {
      const from = endOf(names[t.from] ?? t.from, known, no),
        to = endOf(names[t.to] ?? t.to, known, no);
      if (from == to) no("An arrow joins two different things.");
      h = `<p class="${cls("arrow")}" id="${t.id}" data-from="${esc(from)}" data-to="${esc(to)}">${textHtml(t.text ?? "")}</p>`;
    } else {
      if (!num(t.x) || !num(t.y)) no(`A ${t.kind} needs x and y, in px.`);
      const at = `left: ${px(t.x)}; top: ${px(t.y)}`;
      if (t.kind == "box") {
        const w = t.width > 0 ? t.width : 150,
          hgt = t.height > 0 ? t.height : 64;
        h = `<div class="${cls("box")}" id="${t.id}" style="${at}; width: ${px(w)}; height: ${px(hgt)}"><p>${textHtml(t.text ?? "")}</p></div>`;
      } else if (t.kind == "text") h = `<p class="${cls("text")}" id="${t.id}" style="${at}">${textHtml(t.text ?? "")}</p>`;
      else {
        if (typeof t.src != "string" || !t.src) no("An image needs src: its address from the page.");
        const size = t.natural ? ` width="${Math.round(t.natural[0])}" height="${Math.round(t.natural[1])}"` : "";
        const look = cls("") ? ` class="${cls("")}"` : "";
        h = `<img${look} id="${t.id}" src="${esc(t.src)}" alt="${esc(t.alt ?? "")}"${size} style="${at}; width: ${px(t.width > 0 ? t.width : 320)}">`;
      }
    }
    const next = t.before != null ? find(kids, t.before) : null;
    const key = next ? sel(next) : "";
    places.set(key, [...(places.get(key) ?? []), h]);
  }
  for (const [key, list] of places) ops.push({ op: "insert", html: list.join("\n"), ...(key ? { before: key } : { into: ".canvas" }) });
  return ops;
}

function change(kids, input, no) {
  const things = input.things;
  if (!Array.isArray(things) || !things.length) no("things is a list of things to change, each with its id.");
  const ids = new Set(kids.map((k) => k.id).filter(Boolean)),
    known = new Set(
      kids
        .filter((k) => k.kind != "arrow")
        .map((k) => k.id)
        .filter(Boolean)
    );
  const ops = [],
    seen = new Set();
  for (const t of things) {
    const k = t && find(kids, t.id);
    if (!k) no(`The canvas has no thing "${t?.id}".`);
    if (seen.has(k)) no(`"${t.id}" is in the list two times.`);
    seen.add(k);
    if (t.html != null) {
      ops.push({ op: "replace", el: sel(k), html: String(t.html) });
      continue;
    }
    /** The attributes that change. */
    const set = {};
    if (t.name != null) {
      if (k.id || !NAME.test(t.name) || ids.has(t.name)) no(`name gives a free id to a thing that has none: not "${t.name}" to "${t.id}".`);
      ids.add(t.name);
      if (k.kind != "arrow") known.add(t.name);
      set.id = t.name;
    }
    if (t.class != null) {
      if (typeof t.class != "string" || !/^[\w\- ]*$/.test(t.class)) no("class is a list of class names.");
      // (The class that says what the thing is stays first.)
      const own = ["box", "text", "arrow"].includes(k.kind) ? [k.kind] : [];
      const all = [...new Set([...own, ...t.class.split(/\s+/).filter(Boolean)])];
      set.class = all.length ? all.join(" ") : null;
    }
    const geo = {};
    for (const [key, name] of [
      ["x", "left"],
      ["y", "top"],
      ["width", "width"],
      ["height", "height"],
    ]) {
      if (t[key] == null) continue;
      if (!num(t[key]) || (name.length > 4 && t[key] <= 0)) no(`${key} is a number of px.`);
      if (k.kind == "arrow") no("An arrow has no place of its own: it goes from one end to the other.");
      geo[name] = px(t[key]);
    }
    if (Object.keys(geo).length) set.style = styled(attrOf(k.open, "style"), geo);
    for (const end of ["from", "to"]) {
      if (t[end] == null) continue;
      if (k.kind != "arrow") no(`Only an arrow has ${end}.`);
      set[`data-${end}`] = endOf(t[end], known, no);
    }
    if (
      (set["data-from"] ?? set["data-to"]) != null &&
      (set["data-from"] ?? attrOf(k.open, "data-from")) == (set["data-to"] ?? attrOf(k.open, "data-to"))
    )
      no("An arrow joins two different things.");
    if (t.text != null) {
      if (!["box", "text", "arrow"].includes(k.kind) || VOID.test(k.tag)) no("Only a box, a text or an arrow has text to set.");
      let open = k.open;
      for (const [name, value] of Object.entries(set)) open = withAttr(open, name, value);
      const inner = k.kind == "box" ? `<p>${textHtml(t.text)}</p>` : textHtml(t.text);
      ops.push({ op: "replace", el: sel(k), html: `${open}${inner}</${k.tag}>` });
    } else for (const [name, value] of Object.entries(set)) ops.push({ op: "attr", el: sel(k), name, value });
  }
  if (!ops.length) no("Nothing changes: give x, y, width, height, text, class, from or to.");
  return ops;
}

function remove(kids, input, no) {
  const ids = input.ids;
  if (!Array.isArray(ids) || !ids.length) no("ids is a list of the things' ids.");
  const gone = new Set();
  for (const id of ids) gone.add(find(kids, id) ?? no(`The canvas has no thing "${id}".`));
  // An arrow goes with either of its ends.
  const names = new Set([...gone].map((k) => k.id).filter(Boolean));
  for (const k of kids)
    if (k.kind == "arrow" && (names.has(attrOf(k.open, "data-from")) || names.has(attrOf(k.open, "data-to")))) gone.add(k);
  return [...gone].map((k) => ({ op: "remove", el: sel(k) }));
}
