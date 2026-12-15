// The scene's own edits (<meta name="erga-api" content="api.js">): add objects, change one, copy one, delete some, add a model
// from a file of the document, and set the scene's light, ground and background. Agents call them (call_edit).
// The scene is the <ul class="scene">, and each object is one <li> in it, named by its id; the li's text is its name:
//   <li id="cube" class="box glossy" data-at="0 0 0" data-size="1 1 1" data-turn="0 45 0" style="--color: #e9572f">Cube</li>
// Its kind is its first class: a shape (box, ball, cylinder, cone, ring, pill, plane), model (data-src: a .glb of the
// document, data-clip: a clip of it that plays), light (with sun or lamp; data-power) or view (a saved camera: data-at
// its place, data-look the point it looks at). A shape's finish is its second class (matte, glossy, metal, glass,
// glow) and its colour is --color in its style.
// One rule for place and size, in metres, with y up: data-at is where the object's bottom centre rests, data-size is
// the box it fills (width, height, depth), data-turn turns it about its middle, in degrees. An object at y = 0 stands
// on the ground. data-move is a motion: spin, float, swing or pulse, with the seconds of one round ("spin 8s").
// An id is given one time: the scene keeps the last number it gave (data-last="o7").
//
// apply() is pure: it reads the page's HTML and answers operations on it. It imports no other file.

const SHAPES = ["box", "ball", "cylinder", "cone", "ring", "pill", "plane"],
  KINDS = [...SHAPES, "model", "sun", "lamp", "view"],
  FINISHES = ["matte", "glossy", "metal", "glass", "glow"],
  MOVES = ["spin", "float", "swing", "pulse"],
  LIGHTS = ["studio", "outdoor", "night"],
  GROUNDS = ["shadow", "grid", "none"],
  FAR = 1000;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const sel = (id) => `[id="${id}"]`;
const fmt = (v) => String(+v.toFixed(3));
const vec = (v) => v.map(fmt).join(" ");
const nums = (s) => (s.trim() ? s.trim().split(/\s+/).map(Number) : null);
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]+|(rgb|hsl)a?\([\d\s.,%/-]+\))$/i;

/** An attribute of an open tag, or "". */
function attr(open, name) {
  const a = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(open);
  return a ? unesc(a[1] ?? a[2]) : "";
}
/** An open tag with an attribute set, in its place (null or "": taken out); the others stay as they are. */
function withAttr(open, name, value) {
  const has = new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, "i"),
    made = value == null || value === "" ? "" : ` ${name}="${esc(value)}"`;
  return has.test(open) ? open.replace(has, () => made) : `${open.slice(0, -1)}${made}>`;
}
/** `style` with --color set (null: taken out); its other declarations stay. */
function withColor(style, color) {
  const rest = style
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d && !/^--color\s*:/i.test(d));
  return [...rest, ...(color ? [`--color: ${color}`] : [])].join("; ");
}

/** The scene of a page: its open tag, where its objects end, and each object with its fields as the file has them. */
function sceneOf(html) {
  const page = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, (m) => " ".repeat(m.length));
  const ul = /<ul\b[^>]*\bclass\s*=\s*"(?:[^"]*\s)?scene(?:\s[^"]*)?"[^>]*>/i.exec(page);
  if (!ul) return null;
  const end = page.indexOf("</ul>", ul.index);
  const objects = [];
  for (const m of page.slice(ul.index, end < 0 ? undefined : end).matchAll(/(<li\b[^>]*>)([^<]*)<\/li>/gi)) {
    const open = m[1],
      cls = attr(open, "class").split(/\s+/).filter(Boolean);
    const kind = cls[0] == "light" ? (cls.includes("lamp") ? "lamp" : "sun") : KINDS.includes(cls[0]) ? cls[0] : "box";
    objects.push({
      id: attr(open, "id"),
      open,
      kind,
      cls,
      name: unesc(m[2].trim()),
      at: nums(attr(open, "data-at")) ?? [0, 0, 0],
      // (A model with no data-size has the size the page fits it to, which the file does not say.)
      size: nums(attr(open, "data-size")) ?? (kind == "model" ? null : [1, 1, 1]),
    });
  }
  return { open: ul[0], last: Number(/\bo(\d+)\b/.exec(attr(ul[0], "data-last"))?.[1] ?? 0), objects };
}

const V3 = (what) => ({ type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: what });
const ID = { type: "string", description: "An object's id (cube), as its <li> has it." };
const FIELDS = {
  name: { type: "string", description: "Its name: the <li>'s text." },
  at: V3("Where its bottom centre rests: [x, y, z] in metres, y up. y = 0 stands on the ground. A view: the camera's place."),
  on: { ...ID, description: "In place of `at`: it stands on top of that object, at its centre." },
  beside: { ...ID, description: "In place of `at`: it stands beside that object (at +x), with a gap of 0.2 m, on the same level." },
  size: V3("The box it fills: [width, height, depth] in metres. A plane's height is 0. Not for a light or a view."),
  turn: V3("How it is turned about its middle: [x, y, z] in degrees. y is where it faces, about the upright line; x and z tilt it."),
  color: { type: "string", description: "A shape's colour, as CSS has it (#e9572f, teal). \"\": the page's own." },
  finish: { type: "string", enum: FINISHES, description: "A shape's finish." },
  move: { type: "string", description: 'A motion: spin, float, swing or pulse, with the seconds of one round ("spin 8s"). "": none.' },
  clip: { type: "string", description: 'A model\'s clip that plays, by its name in the file. "": none.' },
  power: { type: "number", description: "A light's power (0 to 20; a sun's default is 3)." },
  look: V3("A view: the point the camera looks at."),
};

// A model's file is one of the document's: its path as the browser reads it (%2e%2e is ".." there) has no step up,
// no leading / and no backslash.
const ownGlb = (src) => {
  try {
    const path = decodeURIComponent(src);
    return /^[\w./%()!~*'-]+\.glb$/i.test(src) && !/^\/|\\/.test(path) && !path.split("/").includes("..");
  } catch {
    return false;
  }
};

const OBJECT = {
  type: "object",
  properties: {
    id: { type: "string", description: "Its id: a letter, then letters, digits, - or _ (else the next free o1, o2, …)." },
    kind: { type: "string", enum: KINDS.filter((k) => k != "model"), description: "A shape, a light (sun, lamp) or a view (default box)." },
    ...FIELDS,
  },
};

export default {
  name: "scene",
  description:
    "The 3D scene's objects: add shapes, lights, views and models, change one, delete some, and set the light, ground and background.",
  edits: [
    {
      name: "add",
      description: "Adds objects (shapes, lights, views): a whole scene in one call. A later object may stand on or beside an earlier one.",
      input: { type: "object", properties: { objects: { type: "array", items: OBJECT, minItems: 1 } }, required: ["objects"] },
    },
    {
      name: "change",
      description: "Changes one object, or several in the same way: only the fields given.",
      input: {
        type: "object",
        properties: { id: ID, ids: { type: "array", items: ID, minItems: 1, description: "In place of id: several objects." }, ...FIELDS },
      },
    },
    {
      name: "delete",
      description: "Deletes objects.",
      input: { type: "object", properties: { ids: { type: "array", items: ID, minItems: 1 } }, required: ["ids"] },
    },
    {
      name: "duplicate",
      description: "Copies an object, with its look and motion: the copy stands beside it, and has an id of its own.",
      input: { type: "object", properties: { id: ID }, required: ["id"] },
    },
    {
      name: "add_model",
      description: "Adds a model from a .glb file of the document (write the file first), or puts it in an object's place.",
      input: {
        type: "object",
        properties: {
          src: {
            type: "string",
            description: "The file's path from the page (files/robot.glb): one .glb with all it needs, 8 MB at most.",
          },
          replace: {
            ...ID,
            description: "The object whose place it takes: it gets that object's id, name, place and size, but those given here.",
          },
          id: OBJECT.properties.id,
          ...FIELDS,
          size: V3("The box it fits in, with its proportions kept: [width, height, depth] in metres. Else 1 m at its longest side."),
        },
        required: ["src"],
      },
    },
    {
      name: "set_scene",
      description: "Sets the scene's light, ground and background: only the fields given.",
      input: {
        type: "object",
        properties: {
          light: { type: "string", enum: LIGHTS, description: "The light when the scene has no light of its own." },
          ground: { type: "string", enum: GROUNDS, description: "What the ground shows: the objects' shadow, a grid too, or nothing." },
          background: { type: "string", description: "The background's colour, as CSS has it. \"\": the page's own." },
        },
      },
    },
  ],
  apply(html, edit, input) {
    const scene = sceneOf(html),
      i = input ?? {};
    if (!scene) return { refused: 'The page has no scene: a <ul class="scene">.' };
    const all = [...scene.objects];
    const none = (id) => `There's no object "${id}": the objects are ${all.map((o) => o.id).join(", ") || "none"}.`;
    const stay = { op: "caret", stay: true };
    // (call_edit checks the input against each edit's schema first: the kinds, the lists, three numbers.)
    const v3 = (v, name, least, most) =>
      v.every((n) => n >= least && n <= most) ? null : `${name} is three numbers, each ${least} to ${most}.`;
    /** What is wrong with an object's fields, for its kind; or null. */
    const wrong = (f, kind, label) => {
      const shape = SHAPES.includes(kind),
        solid = shape || kind == "model";
      const not = (name, ok, what) => (f[name] != null && !ok ? `${name} is for ${what}: "${label}" is a ${kind}.` : null);
      return (
        not("size", solid, "a shape or a model") ??
        not("turn", solid, "a shape or a model") ??
        not("move", solid, "a shape or a model") ??
        not("color", shape, "a shape") ??
        not("finish", shape, "a shape") ??
        not("clip", kind == "model", "a model") ??
        not("power", kind == "sun" || kind == "lamp", "a light") ??
        not("look", kind == "view", "a view") ??
        (f.at != null ? v3(f.at, "at", -FAR, FAR) : null) ??
        (f.size != null ? v3(f.size, "size", 0, FAR) : null) ??
        (f.size != null && f.size.filter((n) => n == 0).length > (kind == "plane" ? 1 : 0)
          ? "size is over 0 (a plane's height may be 0)."
          : null) ??
        (f.turn != null ? v3(f.turn, "turn", -3600, 3600) : null) ??
        (f.look != null ? v3(f.look, "look", -FAR, FAR) : null) ??
        (f.color && !COLOR.test(f.color) ? "color is a CSS colour: #e9572f, teal, rgb(…)." : null) ??
        (f.move && !new RegExp(`^(${MOVES.join("|")})( \\d+(\\.\\d+)?s)?$`).test(f.move)
          ? `move is one of ${MOVES.join(", ")}, with the seconds of one round ("spin 8s").`
          : null) ??
        (f.power != null && !(typeof f.power == "number" && f.power >= 0 && f.power <= 20) ? "power is 0 to 20." : null) ??
        (f.on != null && f.beside != null ? "Give on or beside, not both." : null) ??
        ((f.on ?? f.beside) != null && f.at != null ? "Give at, or on or beside, not both." : null)
      );
    };
    /** Where an object stands that is on or beside another: [x, y, z], or what is wrong. */
    const placed = (f, size) => {
      const base = all.find((o) => o.id && o.id == (f.on ?? f.beside));
      if (!base) return { refused: none(f.on ?? f.beside) };
      if (!base.size)
        return {
          refused: `"${base.id}" is a model with no size of its own: give it a size first (ergaScene.info() has the size it shows at).`,
        };
      if (["sun", "lamp", "view"].includes(base.kind))
        return { refused: `"${base.id}" is a ${base.kind}: nothing stands on or beside it.` };
      const [x, y, z] = base.at;
      return f.on != null ? [x, y + base.size[1], z] : [x + base.size[0] / 2 + 0.2 + size[0] / 2, y, z];
    };
    /** An object's <li> with the fields of `f` set. */
    const li = (open, f, kind, name) => {
      let o = open;
      const set = (n, v) => {
        o = withAttr(o, n, v);
      };
      if (f.at) set("data-at", vec(f.at));
      if (f.look) set("data-look", vec(f.look));
      if (f.size) set("data-size", vec(f.size));
      if (f.turn) set("data-turn", f.turn.some((n) => n) ? vec(f.turn) : null);
      if (f.move != null) set("data-move", f.move);
      if (f.clip != null) set("data-clip", f.clip);
      if (f.power != null) set("data-power", fmt(f.power));
      if (f.src != null) set("data-src", f.src);
      // (A finish takes the place of the one it has; a class of the page's own, a look, stays.)
      if (f.finish) {
        const [first, ...rest] = attr(o, "class").split(/\s+/).filter(Boolean);
        set("class", [first, f.finish, ...rest.filter((c) => !FINISHES.includes(c))].join(" "));
      }
      if (f.color != null) set("style", withColor(attr(o, "style"), f.color));
      return `${o}${esc(name)}</li>`;
    };

    /** Whether an element of the page has the id already (an object, or anything a person wrote). */
    const taken = (id) => new RegExp(`\\sid\\s*=\\s*["']${id}["']`).test(html);

    if (edit == "add" || edit == "add_model") {
      // A model that takes an object's place has that object's id, name, place and size, but those given.
      const old = edit == "add_model" && i.replace != null ? all.find((o) => o.id && o.id == i.replace) : null;
      if (edit == "add_model" && i.replace != null) {
        if (!old) return { refused: none(i.replace) };
        if (["sun", "lamp", "view"].includes(old.kind))
          return { refused: `"${old.id}" is a ${old.kind}: a model takes the place of a shape or a model.` };
        if (i.id != null) return { refused: "A model that takes an object's place takes its id: give replace or id, not both." };
      }
      const model = { ...i, kind: "model", replace: undefined };
      if (old)
        Object.assign(model, {
          name: i.name ?? old.name,
          size: i.size ?? old.size ?? undefined,
          at: (i.on ?? i.beside) != null ? undefined : (i.at ?? old.at),
        });
      const list = edit == "add" ? i.objects : [model];
      let last = scene.last;
      const made = [];
      for (const f of list) {
        const kind = f.kind ?? "box";
        if (edit == "add_model" && !ownGlb(f.src ?? ""))
          return { refused: "src is the path of a .glb file of the document, from the page: files/robot.glb." };
        const bad = wrong(f, kind, f.id ?? old?.id ?? f.name ?? kind);
        if (bad) return { refused: bad };
        if (f.id != null && !/^[a-z][\w-]*$/i.test(f.id)) return { refused: "id is a letter, then letters, digits, - or _." };
        if (f.id != null && (all.some((o) => o.id == f.id) || taken(f.id)))
          return { refused: `The page has an element "${f.id}" already.` };
        // (The next number that no element of the page has: a person may have named one "o3".)
        let id = old?.id ?? f.id;
        while (!id || (id != old?.id && id != f.id && (all.some((o) => o.id == id) || taken(id)))) id = `o${++last}`;
        const light = kind == "sun" || kind == "lamp";
        const size = f.size ?? (kind == "plane" ? [4, 0, 4] : [1, 1, 1]);
        const at = (f.on ?? f.beside) != null ? placed(f, size) : (f.at ?? (kind == "view" ? [4, 3, 6] : light ? [4, 6, 3] : [0, 0, 0]));
        if (at.refused) return at;
        const cls = light ? `light ${kind}` : kind == "view" || kind == "model" ? kind : `${kind} ${f.finish ?? "matte"}`;
        // (A model with no size given keeps its own shape: the page fits it to 1 m at its longest side.)
        const fields = {
          ...f,
          at,
          finish: null,
          ...(kind == "view" ? { look: f.look ?? [0, 0.5, 0] } : light || (kind == "model" && !f.size) ? {} : { size }),
        };
        const name =
          f.name ??
          (kind == "model"
            ? f.src
                .split("/")
                .pop()
                .replace(/\.\w+$/, "")
            : kind[0].toUpperCase() + kind.slice(1));
        made.push(li(`<li id="${id}" class="${cls}">`, fields, kind, name));
        all.push({ id, kind, at, size: kind == "model" && !f.size ? null : size });
      }
      if (old) return [{ op: "replace", el: sel(old.id), html: made[0] }, stay];
      return [
        { op: "insert", html: made.join("\n"), into: ".scene" },
        ...(last != scene.last ? [{ op: "attr", el: ".scene", name: "data-last", value: `o${last}` }] : []),
        stay,
      ];
    }
    if (edit == "change") {
      const ids = [...new Set(i.ids ?? (i.id != null ? [i.id] : []))];
      if (!ids.length || (i.id != null && i.ids != null)) return { refused: "Give id, or ids." };
      const ops = [];
      for (const id of ids) {
        const o = all.find((x) => x.id && x.id == id);
        if (!o) return { refused: none(id) };
        const bad = wrong(i, o.kind, o.id);
        if (bad) return { refused: bad };
        if ((i.on ?? i.beside) == o.id) return { refused: `"${o.id}" can't stand on or beside itself.` };
        const at = (i.on ?? i.beside) != null ? placed(i, i.size ?? o.size ?? [1, 1, 1]) : i.at;
        if (at?.refused) return at;
        ops.push({ op: "replace", el: sel(o.id), html: li(o.open, { ...i, at }, o.kind, i.name ?? o.name) });
      }
      return [...ops, stay];
    }
    if (edit == "duplicate") {
      const o = all.find((x) => x.id && x.id == i.id);
      if (!o) return { refused: none(i.id) };
      let last = scene.last,
        id;
      do id = `o${++last}`;
      while (taken(id));
      // Beside it, as `beside` places one (at +x, a gap of 0.2 m); a light, a view or a model of unknown size: 1 m away.
      const at = [o.at[0] + (o.size?.[0] ?? 0.8) + 0.2, o.at[1], o.at[2]];
      const copy = li(withAttr(o.open, "id", id), { at }, o.kind, o.name);
      return [{ op: "insert", html: copy, after: sel(o.id) }, { op: "attr", el: ".scene", name: "data-last", value: `o${last}` }, stay];
    }
    if (edit == "delete") {
      const ids = [...new Set(i.ids)];
      const gone = ids.find((id) => !all.some((o) => o.id && o.id == id));
      if (gone != null) return { refused: none(gone) };
      return [...ids.map((id) => ({ op: "remove", el: sel(id) })), stay];
    }
    if (edit == "set_scene") {
      if (i.background && !COLOR.test(i.background)) return { refused: "background is a CSS colour: #f4f1ec, black, rgb(…)." };
      const ops = [
        ...(i.light != null ? [{ op: "attr", el: ".scene", name: "data-light", value: i.light }] : []),
        ...(i.ground != null ? [{ op: "attr", el: ".scene", name: "data-ground", value: i.ground }] : []),
        ...(i.background != null ? [{ op: "attr", el: ".scene", name: "data-background", value: i.background || null }] : []),
      ];
      return ops.length ? [...ops, stay] : { refused: "Give light, ground or background." };
    }
    return { refused: `The scene has no edit "${edit}".` };
  },
};
