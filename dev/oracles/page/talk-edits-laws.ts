// The Canvas Slides talk's own edits (templates/canvas-slides/api.js): add, delete, move, place, split, copy,
// restyle and skip a stop, the stops in rows, an image (add, place, delete), and a start from one empty stop. An oracle, because a fault here loses a person's work: a delete that takes
// another stop, a split that drops a line, an edit that names one stop and changes another. The model is the talk as
// a list of stops (id, the stop it is in, its box, its blocks); each edit of a random history runs on the real page
// (the edit's answer, made one change by contracts/page/ops.ts) and on the model, from the same page.
//
// Survivors: none known.
import { Arbitrary, Schema } from "effect";
import { applyChanges, planPageOps } from "../../../contracts/page/ops.ts";
import { defineOracle, type Observation, pass, type Verdict, violation } from "../index.ts";

type Api = { apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/canvas-slides/api.js" as string)).default;

const EDITS = [
  "add_stop",
  "delete_stop",
  "move_stop",
  "place_stop",
  "split_stop",
  "duplicate_stop",
  "style_stop",
  "tidy_stops",
  "start_blank",
  "add_image",
  "place_item",
  "replace_item",
  "delete_item",
] as const;
const LAYOUTS = ["text", "title", "split", "stat", "quote", "blank"],
  TONES = ["paper", "soft", "accent", "ink", "open"];
const PAGES = ["ids", "bare", "foreign", "twins", "pics", "open", "none"] as const;
const TITLES = { "": "<h2></h2>", 'A <b> & "you"': "<h2>A &lt;b&gt; &amp; &quot;you&quot;</h2>" } as const;
const stepSchema = Schema.Struct({
  edit: Schema.Literals(EDITS),
  stop: Schema.Literals([0, 1, 2, 3, 4, 5, 6, 9, "s1", "s2", "s3", "s4", "s5", "s6", "s7", "nope"]),
  to: Schema.Literals([0, 1, 2, 3, 4, 5, 6, 7]),
  x: Schema.NullOr(Schema.Literals([-1200, 40, 1600, 2050, 2110, 5000])),
  y: Schema.NullOr(Schema.Literals([-900, 20, 30, 70, 1000])),
  width: Schema.NullOr(Schema.Literals([20, 60, 230, 960, 1500, 30000])),
  rotate: Schema.NullOr(Schema.Literals([0, 10, -7.5])),
  title: Schema.Literals(["", 'A <b> & "you"']),
  layout: Schema.NullOr(Schema.Literals(["text", "title", "stat", "quote", "nope"])),
  tone: Schema.NullOr(Schema.Literals(["paper", "soft", "ink", "open", "nope"])),
  item: Schema.Literals([0, 1, 2, 3]),
  skip: Schema.NullOr(Schema.Boolean),
  shape: Schema.NullOr(Schema.Literals(["whole", "square", "wide", "tall", "round", "nope"])),
});
const historySchema = Schema.Struct({
  page: Schema.Literals(PAGES),
  steps: Schema.Array(stepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type Step = typeof stepSchema.Type;
type History = typeof historySchema.Type;

// ---------------------------------------------------------------- the pages

/** Five stops: 3 is a zoom-in of 2, and 4 of 3. Each has a heading, two lines and a list, of words that no other has. */
const SEEDS = [
  { id: "s1", in: "", x: 0, y: 0, w: 960 },
  { id: "s2", in: "", x: 1500, y: -260, w: 960 },
  { id: "s3", in: "s2", x: 2000, y: 0, w: 300 },
  { id: "s4", in: "s3", x: 2100, y: 60, w: 80 },
  { id: "s5", in: "", x: 900, y: 900, w: 960 },
];
/**
 * "bare": no stop has an id. "foreign": the canvas has a path with stop 1's id, a comment and a section that is no
 * stop (its id counts for a new one), stop 1 has a section in it (with ids of its own), and stop 5 has a layout, a class of its own and a tone. "twins": stop 5 has stop 2's id. "open": a line
 * of stop 1 has no end tag. "pics": the canvas has an image, and stop 1 two: one in its flow, one with a place.
 * "none": no canvas.
 */
function pageOf(kind: History["page"]): string {
  const f = kind == "foreign";
  const stop = (s: (typeof SEEDS)[number], n: number) => {
    const id = kind == "bare" ? "" : kind == "twins" && n == 5 ? "s2" : s.id,
      home = kind == "bare" ? "" : s.in,
      blocks = [`<h2>T${n}</h2>`, kind == "open" && n == 1 ? `<p>W${n}a` : `<p>W${n}a</p>`, `<p>W${n}b</p>`, `<ul><li>W${n}c</li></ul>`];
    if (kind == "pics" && n == 1)
      blocks.push(
        `<img src="flow.png" alt="">`,
        `<img src="a.png" width="640" height="480" alt="" style="position: absolute; left: 10%; top: 20%; width: 25%; height: auto; border-radius: 6px">`
      );
    if (f && n == 1) blocks.push(`<section class="stop" id="n1"><p title="x id=y" id='n2'>W1n</p></section>`);
    return `    <section class="stop${f && n == 5 ? " mine stat" : ""}"${id ? ` id="${id}"` : ""}${f && n == 5 ? ' data-tone="soft"' : ""}${home ? ` data-in="${home}"` : ""} style="left: ${s.x}px; top: ${s.y}px; width: ${s.w}px">\n${blocks.map((b) => `      ${b}\n`).join("")}    </section>\n`;
  };
  const stops = SEEDS.map((s, i) => stop(s, i + 1) + (f && i == 0 ? `    <section class="note" id="s9"><p>N1</p></section>\n` : "")).join(
    ""
  );
  return `<!doctype html>\n<html><head><meta name="erga-api" content="api.js"><style>.stop { position: absolute }</style></head>\n<body>\n<div class="stage">\n  <div class="${kind == "none" ? "board" : "canvas"}">\n${kind == "pics" ? `    <img src="c.png" alt="" style="position: absolute; left: 100px; top: 50px; width: 480px; height: auto">\n` : ""}${f ? `    <svg class="path" id="s1"></svg>\n    <!-- <section class="stop"> is no stop here -->\n` : ""}${stops}  </div>\n</div>\n</body></html>\n`;
}

// ---------------------------------------------------------------- what a page shows of its talk

type Box = { x: number; y: number; w: number; r: number };
type Seen = Box & { id: string; in: string; cls: string; tone: string; blocks: string[]; outer: string };
/**
 * `canvas`: the images in no stop. An image is "IMG", its address, its left, top and width, its shape (the style's
 * aspect-ratio, object-fit and border-radius), its alt, its size in px and the style's position ("-": none).
 */
type Talk = { stops: Seen[]; rest: string; canvas: string[]; otherIds: string[] };
const pic = (tag: string) => {
  const of = (name: string) => (new RegExp(`(?:"|; )${name}: ([^;"]*)`).exec(tag)?.[1] ?? "-").replace(/ /g, ""),
    attr = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] || "-";
  return `IMG ${attr("src").replace(/&amp;/g, "&")} ${of("left")} ${of("top")} ${of("width")} ${of("aspect-ratio")} ${of("object-fit")} ${of("border-radius")} ${attr("alt")} ${attr("width")}x${attr("height")} ${of("position")}`;
};
/** The page's stops, read with no code of the edits': the sections of class stop that are children of the canvas. */
function see(html: string): Talk {
  const stops: Seen[] = [],
    cuts: [number, number][] = [],
    from = html.indexOf('<div class="canvas">');
  let depth = 0,
    start = -1;
  const re = /<!--[\s\S]*?-->|<(\/?)(div|section)\b([^>]*)>/g;
  re.lastIndex = Math.max(0, from);
  for (let m = re.exec(html); from >= 0 && m; m = re.exec(html)) {
    if (!m[2]) continue;
    if (!m[1]) {
      if (depth == 1 && m[2] == "section" && /\sclass="stop(?: [^"]*)?"/.test(m[3]!)) start = m.index;
      depth++;
      continue;
    }
    depth--;
    if (depth == 1 && start >= 0) {
      const outer = html.slice(start, m.index + m[0].length),
        open = /^<section([^>]*)>/.exec(outer)![1]!,
        attr = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(open)?.[1] ?? "",
        px = (name: string, d: number) => Number(new RegExp(`(?:^|; )${name}: (-?[\\d.]+)`).exec(attr("style"))?.[1] ?? d),
        inner = outer.slice(open.length + 10, -"</section>".length);
      stops.push({
        id: attr("id"),
        in: attr("data-in"),
        cls: attr("class"),
        tone: attr("data-tone"),
        x: px("left", 0),
        y: px("top", 0),
        w: px("width", 960),
        r: px("rotate", 0),
        blocks: (inner.match(/<(h[1-6]|p|ul|section)\b[^>]*>[\s\S]*?<\/\1>|<img\b[^>]*>/g) ?? []).map((b) =>
          b.startsWith("<img") ? pic(b) : b.replace(/\s+/g, " ")
        ),
        outer,
      });
      cuts.push([start, m.index + m[0].length]);
      start = -1;
    }
    if (!depth) break;
  }
  const rest = cuts.reduceRight((s, [a, b]) => s.slice(0, a) + s.slice(b), html);
  return {
    stops,
    rest: rest.replace(/<img\b[^>]*>/g, "").replace(/\s+/g, " "),
    canvas: (rest.match(/<img\b[^>]*>/g) ?? []).map(pic),
    otherIds: [...rest.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]!),
  };
}

// ---------------------------------------------------------------- the model

const RATIO = 16 / 9;
const mid = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.w / RATIO / 2 });
const turn = (x: number, y: number, deg: number) => {
  const a = (deg * Math.PI) / 180;
  return { x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) };
};
/** A stop lies in a larger one when its middle is in that one (in that one's own axes). */
function holds(a: Box, b: Box): boolean {
  const d = turn(mid(b).x - mid(a).x, mid(b).y - mid(a).y, -a.r);
  return b.w < a.w && Math.abs(d.x) < a.w / 2 && Math.abs(d.y) < a.w / RATIO / 2;
}
/**
 * A stop the model expects: `same`, the stop of the page before that it is, byte for byte; `free`, a place on no other
 * stop. A copy of a zoom-in is free too: in the stop that its source is in (`host`), or on no stop. A copy of a stop
 * in the copied stop is `beside` that copy (`back` places before it in the order) as its source is beside the source.
 */
type Want = Box & {
  id: string;
  in: string;
  cls: string;
  tone: string;
  blocks: string[];
  same: Seen | null;
  free: boolean;
  host?: Want;
  beside?: { back: number; dx: number; dy: number };
};
/** replace_item's file, from the step's `to`: its address (one is no address, one an image of the "pics" page), with a name and a size or with none. */
const fileOf = (s: Step) => ({
  src: ["n&w.png", "a.png", "", "pic.png"][s.to % 4]!,
  ...(s.to < 4 ? { name: "new", width: 300.4, height: 200 } : {}),
});
const input = (s: Step) => {
  const some = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
  if (s.edit == "add_stop") return some({ after: s.stop, title: s.title || null, x: s.x, y: s.y, width: s.width });
  if (s.edit == "delete_stop") return { stop: s.stop };
  if (s.edit == "move_stop") return { stop: s.stop, to: s.to };
  if (s.edit == "place_stop") return some({ stop: s.stop, x: s.x, y: s.y, width: s.width, rotate: s.rotate });
  if (s.edit == "split_stop") return { stop: s.stop, from: s.to };
  if (s.edit == "duplicate_stop") return { stop: s.stop };
  if (s.edit == "style_stop") return some({ stop: s.stop, layout: s.layout, tone: s.tone, skip: s.skip });
  if (s.edit == "start_blank" || s.edit == "tidy_stops") return {};
  if (s.edit == "place_item") return some({ stop: s.stop, item: s.item, x: s.x, y: s.y, width: s.width, shape: s.shape });
  if (s.edit == "replace_item") return { stop: s.stop, item: s.item, file: fileOf(s) };
  if (s.edit == "delete_item") return { stop: s.stop, item: s.item };
  return { stop: s.stop, x: s.x ?? 10, y: s.y ?? 20, file: { src: "pic.png" } };
};
const RATIOS = { whole: "-", square: "1", wide: "16/9", tall: "3/4", round: "1" };
/**
 * An image after an edit of it ("": it goes); null where the edit is refused. place_item: what is given changes (a
 * place to one decimal, in % in a stop and in px on the canvas), and an image with no place takes all three, or a
 * shape alone, which leaves it where its layout puts it; a shape is its ratio, which the image covers, and round
 * corners are the round shape's alone (after them an image with a place has 6px, and one with none its layout's).
 * Refused: nothing given, a width out of range, a shape that is none, no change. replace_item: the file's address,
 * name and size; refused with no address, or with the image's own (an address with & in it too).
 */
function itemAfter(image: string, s: Step, unit: "%" | "px"): string | null {
  if (s.edit == "delete_item") return "";
  const [, src, x, y, w, ratio, fit, radius, alt, size, pos] = image.split(" ") as [string, ...string[]] & { length: 11 };
  if (s.edit == "replace_item") {
    const f = fileOf(s);
    return !f.src || f.src == src
      ? null
      : `IMG ${f.src} ${x} ${y} ${w} ${ratio} ${fit} ${radius} ${f.name ?? "-"} ${f.name ? "300x200" : "-x-"} ${pos}`;
  }
  const given = [s.x, s.y, s.width],
    was = [x, y, w],
    [least, most] = unit == "%" ? [1, 400] : [8, 20000];
  if (s.shape == "nope" || (s.shape == null && given.every((v) => v == null))) return null;
  if (s.width != null && (s.width < least || s.width > most)) return null;
  if (given.some((v) => v != null) && was.includes("-") && given.includes(null)) return null;
  const place = given.map((v, k) => (v == null ? was[k] : `${Math.round(v * 10) / 10}${unit}`)).join(" "),
    shape =
      s.shape == null
        ? `${ratio} ${fit} ${radius}`
        : `${RATIOS[s.shape]} ${s.shape == "whole" ? "-" : "cover"} ${s.shape == "round" ? "50%" : radius == "50%" ? (pos != "-" || given.some((v) => v != null) ? "6px" : "-") : radius}`,
    now = `IMG ${src} ${place} ${shape} ${alt} ${size} ${given.some((v) => v != null) ? "absolute" : pos}`;
  return now == image ? null : now;
}
/** The canvas's images after an edit that is not refused. */
function canvasAfter(talk: Talk, s: Step): string[] {
  const all = [...talk.canvas];
  if (s.stop !== 0) return all;
  if (s.edit == "add_image") all.push(`IMG pic.png ${s.x ?? 10}px ${s.y ?? 20}px 480px - - 6px - -x- absolute`);
  if (s.edit == "place_item" || s.edit == "replace_item" || s.edit == "delete_item") {
    const now = itemAfter(all[s.item - 1]!, s, "px")!;
    all.splice(s.item - 1, 1, ...(now ? [now] : []));
  }
  return all;
}
/** The talk after an edit; null where the edit is refused. */
function expect(talk: Talk, s: Step): Want[] | null {
  const all: Want[] = talk.stops.map((o) => ({ ...o, blocks: [...o.blocks], same: o, free: false }));
  // (An id that two stops have is the first one's.)
  const owns = new Set(all.filter((o) => o.id && all.find((p) => p.id == o.id) == o));
  const find = (name: string | number) =>
    typeof name == "string"
      ? all.filter((o) => o.id == name).length == 1
        ? all.find((o) => o.id == name)!
        : null
      : name >= 1 && name <= all.length
        ? all[name - 1]!
        : null;
  let last = Math.max(0, ...[...talk.otherIds, ...all.map((o) => o.id)].map((id) => (/^s\d+$/.test(id) ? Number(id.slice(1)) : 0)));
  const fresh = () => `s${++last}`;
  /** A stop's id: one with none of its own gets the next free one. */
  const name = (o: Want) => {
    if (!owns.has(o)) {
      o.id = fresh();
      o.same = null;
      owns.add(o);
    }
    return o.id;
  };
  const before = new Map(all.map((o) => [o, o.id]));
  /** The stops in a stop: its zoom-ins, and theirs. */
  const within = (o: Want) => {
    const out = [o];
    for (const p of out) if (owns.has(p)) for (const q of all) if (q.in == before.get(p) && !out.includes(q)) out.push(q);
    return out.slice(1);
  };
  /** The talk passes over a stop of class skip, and over the stops in one. */
  const passed = (p: Want) => [p, ...all.filter((q) => within(q).includes(p))].some((q) => q.cls.split(" ").includes("skip"));
  const width = (w: number | null) => w == null || (w >= 40 && w <= 20000);
  const smallest = (b: Box, among: Want[]) => among.filter((o) => holds(o, b)).sort((a, c) => a.w - c.w)[0];

  if (s.edit == "add_stop") {
    const near = s.stop === 0 ? null : find(s.stop);
    if ((s.stop !== 0 && !near) || (s.x == null) != (s.y == null) || !width(s.width)) return null;
    const w = s.width ?? 960,
      id = fresh(),
      home = s.x != null && s.y != null ? smallest({ x: s.x, y: s.y, w, r: 0 }, all) : undefined;
    const made: Want = {
      id,
      in: home ? name(home) : "",
      x: s.x ?? 0,
      y: s.y ?? 0,
      w,
      r: 0,
      cls: "stop",
      tone: "",
      blocks: [TITLES[s.title], "<p></p>"],
      same: null,
      free: s.x == null,
    };
    all.splice(near ? all.indexOf(near) + 1 : 0, 0, made);
    return all;
  }
  if (s.edit == "add_image") {
    const o = s.stop === 0 ? null : find(s.stop);
    if (s.stop !== 0 && !o) return null;
    if (o) {
      o.blocks.push(`IMG pic.png ${s.x ?? 10}% ${s.y ?? 20}% 25% - - 6px - -x- absolute`);
      o.same = null;
    }
    return all;
  }
  // place_item, replace_item, delete_item: the image of that number among its stop's (or the canvas's) images, and no other.
  if (s.edit == "place_item" || s.edit == "replace_item" || s.edit == "delete_item") {
    const o = s.stop === 0 ? null : find(s.stop);
    if (s.stop !== 0 && !o) return null;
    const list = o ? o.blocks : talk.canvas,
      at = list.flatMap((b, k) => (b.startsWith("IMG") ? [k] : []))[s.item - 1];
    if (at == null) return null;
    const now = itemAfter(list[at]!, s, o ? "%" : "px");
    if (now == null) return null;
    if (o) {
      o.blocks.splice(at, 1, ...(now ? [now] : []));
      o.same = null;
    }
    return all;
  }
  // start_blank: every stop goes, and one empty stop is the talk. Its id is s1, if nothing else on the page has that.
  if (s.edit == "start_blank")
    return [
      {
        id: talk.otherIds.includes("s1") ? fresh() : "s1",
        in: "",
        x: 0,
        y: 0,
        w: 960,
        r: 0,
        cls: "stop title",
        tone: "",
        blocks: ["<h1></h1>", "<p></p>"],
        same: null,
        free: false,
      },
    ];
  // tidy_stops: the stops in no other stop stand in rows, as many across as down, in the talk's order: each in the
  // middle of a place as wide as the widest, a quarter of that apart, from the upper left of where they stood. The
  // stops in one go with it.
  if (s.edit == "tidy_stops") {
    const tops = all.filter((p) => !all.some((q) => within(q).includes(p))),
      across = Math.ceil(Math.sqrt(tops.length)),
      wide = Math.max(...tops.map((p) => p.w)),
      // (In whole px: the places, and each stop in its place.)
      [high, gap] = [Math.round(wide / RATIO), Math.round(wide / 4)],
      [x0, y0] = [Math.min(...tops.map((p) => p.x)), Math.min(...tops.map((p) => p.y))];
    let moved = false;
    tops.forEach((p, n) => {
      const by = {
        x: Math.round(x0 + (n % across) * (wide + gap) + (wide - p.w) / 2) - p.x,
        y: Math.round(y0 + Math.floor(n / across) * (high + gap) + (high - p.w / RATIO) / 2) - p.y,
      };
      if (!by.x && !by.y) return;
      moved = true;
      for (const q of [p, ...within(p)]) Object.assign(q, { x: q.x + by.x, y: q.y + by.y, same: null });
    });
    return moved ? all : null;
  }
  const o = find(s.stop);
  if (!o) return null;
  if (s.edit == "delete_stop") {
    const gone = [o, ...within(o)],
      stay = all.filter((p) => !gone.includes(p));
    // (A talk keeps a stop, and one that it does not pass over.)
    return stay.some((p) => !passed(p)) ? stay : null;
  }
  if (s.edit == "move_stop") {
    if (s.to < 1 || s.to > all.length || all.indexOf(o) + 1 == s.to) return null;
    all.splice(all.indexOf(o), 1);
    all.splice(s.to - 1, 0, o);
    return all;
  }
  if (s.edit == "place_stop") {
    if (!width(s.width) || [s.x, s.y, s.width, s.rotate].every((v) => v == null)) return null;
    const inIt = within(o),
      was = { ...o },
      now = { x: s.x ?? o.x, y: s.y ?? o.y, w: s.width ?? o.w, r: s.rotate ?? o.r },
      home = smallest(
        now,
        all.filter((p) => p != o && !inIt.includes(p))
      ),
      homeId = home ? name(home) : "";
    name(o);
    Object.assign(o, now, { in: homeId, same: null });
    // What was at a point of the stop stays at that point of it.
    const k = now.w / was.w,
      dr = now.r - was.r;
    for (const z of inIt) {
      const d = turn(k * (mid(z).x - mid(was).x), k * (mid(z).y - mid(was).y), dr),
        w = Math.min(20000, Math.max(40, z.w * k));
      Object.assign(z, { x: mid(now).x + d.x - w / 2, y: mid(now).y + d.y - w / RATIO / 2, w, r: z.r + dr, same: null });
    }
    return all;
  }
  // duplicate_stop: a copy of the stop and of the stops in it, each with a new id, after the last of them.
  if (s.edit == "duplicate_stop") {
    const inIt = within(o),
      group = all.filter((p) => p == o || inIt.includes(p)),
      // (An id names one element: what is in a copy has none.)
      copies: Want[] = group.map((g) => ({
        ...g,
        blocks: g.blocks.map((b) => b.replace(/ id=("[^"]*"|'[^']*')(?=[^<>]*>)/g, "")),
        id: fresh(),
        same: null,
        free: g == o,
      }));
    group.forEach((g, k) => {
      const c = copies[k]!,
        up = group.findIndex((p) => p != g && owns.has(p) && before.get(p) == g.in);
      if (g == o) {
        c.in = "";
        c.host = o.in ? all.find((p) => before.get(p) == o.in) : undefined;
      } else {
        c.in = up < 0 ? "" : copies[up]!.id;
        c.beside = { back: k - group.indexOf(o), dx: g.x - o.x, dy: g.y - o.y };
      }
    });
    all.splice(all.indexOf(group.at(-1)!) + 1, 0, ...copies);
    return all;
  }
  // style_stop: the stop's layout is one class of its classes, and its tone an attribute; "open" is a class. Its words stay.
  if (s.edit == "style_stop") {
    if (s.layout == null && s.tone == null && s.skip == null) return null;
    if ((s.layout != null && !LAYOUTS.includes(s.layout)) || (s.tone != null && !TONES.includes(s.tone))) return null;
    // What the stop should have: its own classes, the layout's name unless it is text, "open" for no paper and for
    // nothing else, and a tone that is soft, accent or ink. (The judge compares the classes in no order.)
    const has = new Set(o.cls.split(" ")),
      layout = s.layout ?? LAYOUTS.find((l) => has.has(l)) ?? "text",
      bare = s.tone == null ? has.has("open") : s.tone == "open",
      tone = s.tone == null ? o.tone : s.tone == "paper" || s.tone == "open" ? "" : s.tone;
    for (const l of [...LAYOUTS, "open"]) has.delete(l);
    if (layout != "text") has.add(layout);
    if (bare) has.add("open");
    // "skip" is a class too: the talk passes over the stop. Not over its last one.
    if (s.skip != null) has[s.skip ? "add" : "delete"]("skip");
    const cls = [...has].join(" "),
      sorted = (c: string) => c.split(" ").sort().join(" ");
    if (sorted(cls) == sorted(o.cls) && tone == o.tone) return null;
    Object.assign(o, { cls, tone, same: null });
    return s.skip && all.every(passed) ? null : all;
  }
  // split_stop: the blocks from `to` on go to a new stop after this one, under a copy of its heading. An image stays.
  const text = o.blocks.map((b, k) => ({ b, k: k + 1 })).filter((b) => !b.b.startsWith("IMG"));
  if (s.to < 2 || !text.some((b) => b.k >= s.to) || !text.some((b) => b.k < s.to)) return null;
  const head = text.find((b) => b.k < s.to && /^<h[1-6]>/.test(b.b)),
    id = fresh();
  name(o);
  const made: Want = {
    id,
    in: "",
    x: 0,
    y: 0,
    w: o.w,
    r: o.r,
    cls: "stop",
    tone: "",
    blocks: [
      ...(head ? [head.b.replace(/^<h[1-6]>/, "<h2>").replace(/<\/h[1-6]>$/, "</h2>")] : []),
      ...text.filter((b) => b.k >= s.to).map((b) => b.b),
    ],
    same: null,
    free: true,
  };
  o.blocks = o.blocks.filter((b, k) => b.startsWith("IMG") || k + 1 < s.to);
  o.same = null;
  all.splice(all.indexOf(o) + 1, 0, made);
  return all;
}

// ---------------------------------------------------------------- the real edits, and the law

type Made = { step: Step; before: string; after: string | null; said: string };
/** One edit on the page, as Erga makes it: the page after it, or what the edit said when it made none. */
function make(html: string, s: Step): Made {
  let answer: unknown;
  try {
    answer = api.apply(html, s.edit, input(s));
  } catch (e) {
    return { step: s, before: html, after: null, said: `threw: ${e}` };
  }
  if (!Array.isArray(answer)) {
    const why = (answer as { refused?: unknown } | null)?.refused;
    return { step: s, before: html, after: null, said: typeof why == "string" && why ? "refused" : `answered ${JSON.stringify(answer)}` };
  }
  const plan = planPageOps(html, answer);
  if ("error" in plan) return { step: s, before: html, after: null, said: `Erga refused its operations: ${plan.error}` };
  return { step: s, before: html, after: applyChanges(html, plan.changes), said: "" };
}

const LAW = "an-edit-changes-its-stop";
const near = (a: number, b: number, by: number) => Math.abs(a - b) <= by;
function judge(m: Made, page: History["page"], n: number): Verdict {
  const at = `step ${n + 1}: ${m.step.edit}`,
    talk = see(m.before),
    want = page == "open" || page == "none" ? null : expect(talk, m.step),
    fail = (difference: string, actual: unknown, expected: unknown) => violation(LAW, at, difference, { actual, expected });
  if (!want) return m.said == "refused" ? pass : fail("the edit is refused", m.said || "made a change", "refused");
  if (m.after == null) return fail("the edit makes its change", m.said, "a change");
  const now = see(m.after);
  const brief = (o: Box & { id: string; in: string; cls: string; tone: string; blocks: string[] }) =>
    `${o.id}${o.in ? ` in ${o.in}` : ""} [${o.cls.split(" ").sort().join(" ")}${o.tone ? ` ~${o.tone}` : ""}]: ${o.blocks.join(" ")}`;
  // (A zoom-in's copy is in the stop that its source is in, where it lies in that stop.)
  for (const [k, w] of want.entries()) if (w.host && now.stops[k] && holds(w.host, now.stops[k]!)) w.in = w.host.id;
  if (now.stops.map(brief).join("\n") != want.map(brief).join("\n"))
    return fail(
      "the stops, in order: each one's id, the stop it is in, its classes and tone, and its blocks",
      now.stops.map(brief),
      want.map(brief)
    );
  if (now.rest != talk.rest) return fail("the page around the stops stays as it is", now.rest, talk.rest);
  const canvas = canvasAfter(talk, m.step);
  if (now.canvas.join("\n") != canvas.join("\n")) return fail("the images on the canvas, in no stop", now.canvas, canvas);
  for (const [k, w] of want.entries()) {
    const o = now.stops[k]!;
    if (w.same) {
      if (o.outer != w.same.outer) return fail(`stop ${k + 1} is no part of the edit: its source stays`, o.outer, w.same.outer);
    } else if (w.beside) {
      const top = now.stops[k - w.beside.back]!;
      if (!near(o.x - top.x, w.beside.dx, 1.5) || !near(o.y - top.y, w.beside.dy, 1.5) || !near(o.w, w.w, 1) || !near(o.r, w.r, 0.11))
        return fail(
          `stop ${k + 1}, a copy in a copy, is in it as its source is in the source`,
          [o.x - top.x, o.y - top.y, o.w, o.r],
          w.beside
        );
    } else if (w.free) {
      // (The copies of the stops in it lie on it, and a zoom-in lies on the stops that hold it.)
      const hit = now.stops.find(
        (p, j) =>
          p != o &&
          want[j]!.beside?.back != j - k &&
          !(w.in && holds(p, o)) &&
          o.x < p.x + p.w &&
          o.x + o.w > p.x &&
          o.y < p.y + p.w / RATIO &&
          o.y + o.w / RATIO > p.y
      );
      if (hit || !near(o.w, w.w, 1) || !near(o.r, w.r, 0.11))
        return fail(`stop ${k + 1}, the new one, is on no other stop, with its width and turn`, [o.x, o.y, o.w, o.r, hit?.id], [w.w, w.r]);
    } else if (!near(o.x, w.x, 1) || !near(o.y, w.y, 1) || !near(o.w, w.w, 1) || !near(o.r, w.r, 0.11))
      return fail(`stop ${k + 1}'s place`, [o.x, o.y, o.w, o.r], [w.x, w.y, w.w, w.r]);
  }
  return pass;
}

const st = (edit: Step["edit"], stop: Step["stop"], more: Partial<Step> = {}): Step => ({
  edit,
  stop,
  to: 0,
  x: null,
  y: null,
  width: null,
  rotate: null,
  title: "",
  layout: null,
  tone: null,
  item: 0,
  skip: null,
  shape: null,
  ...more,
});
const fixed: { name: string; history: History }[] = [
  {
    name: "add: a free place, by id and by number, at the start",
    history: {
      page: "ids",
      steps: [st("add_stop", "s1"), st("add_stop", 5), st("add_stop", 0, { title: 'A <b> & "you"' }), st("add_stop", "s6", { width: 230 })],
    },
  },
  {
    name: "add: placed in a stop, a zoom-in of the smallest",
    history: {
      page: "ids",
      steps: [
        st("add_stop", "s5", { x: 2050, y: 30, width: 230 }),
        st("add_stop", 0, { x: 2110, y: 70, width: 60 }),
        st("add_stop", 1, { x: 5000, y: 1000 }),
      ],
    },
  },
  {
    name: "add: a small stop is in the way like any other",
    history: { page: "ids", steps: [st("add_stop", 5, { x: 40, y: -900, width: 230 }), st("add_stop", "s1")] },
  },
  {
    name: "start blank: one empty stop, and what else the canvas has stays; a stop is added after it",
    history: { page: "foreign", steps: [st("add_image", 0), st("start_blank", 0), st("add_stop", "s1"), st("start_blank", 0)] },
  },
  {
    name: "start blank: stops with no ids; the one stop then stays",
    history: { page: "bare", steps: [st("start_blank", 0), st("delete_stop", 1)] },
  },
  { name: "start blank: refused where a tag is left open", history: { page: "open", steps: [st("start_blank", 0)] } },
  {
    name: "add: refused",
    history: {
      page: "ids",
      steps: [
        st("add_stop", "nope"),
        st("add_stop", 9),
        st("add_stop", 1, { x: 40 }),
        st("add_stop", 1, { y: 30 }),
        st("add_stop", 1, { width: 20 }),
        st("add_stop", 1, { width: 30000 }),
      ],
    },
  },
  {
    name: "delete: a stop goes with its zoom-ins, and theirs; the last stops stay",
    history: { page: "ids", steps: [st("delete_stop", "s3"), st("delete_stop", 1), st("delete_stop", "s5"), st("delete_stop", "s2")] },
  },
  {
    name: "delete: the stop with zoom-ins",
    history: { page: "ids", steps: [st("delete_stop", "s2"), st("delete_stop", "s4"), st("delete_stop", 0), st("delete_stop", 3)] },
  },
  {
    name: "move: later, earlier, to its own place, out of the order",
    history: {
      page: "ids",
      steps: [
        st("move_stop", "s5", { to: 1 }),
        st("move_stop", 1, { to: 5 }),
        st("move_stop", "s3", { to: 3 }),
        st("move_stop", 2, { to: 4 }),
        st("move_stop", 2, { to: 6 }),
        st("move_stop", 2, { to: 0 }),
      ],
    },
  },
  {
    name: "place: its zoom-ins move, scale and turn with it",
    history: {
      page: "ids",
      steps: [
        st("place_stop", "s2", { x: 40, y: 30 }),
        st("place_stop", "s2", { width: 1500 }),
        st("place_stop", "s2", { rotate: 10 }),
        st("place_stop", 2, { x: 1600, y: -900, width: 230, rotate: -7.5 }),
        st("place_stop", "s2", { rotate: 0 }),
      ],
    },
  },
  {
    name: "place: into a stop, out of one, a width out of range, nothing",
    history: {
      page: "ids",
      steps: [
        st("place_stop", "s5", { x: 2050, y: 30, width: 230 }),
        st("place_stop", "s3", { x: 5000 }),
        st("place_stop", "s1", { width: 20 }),
        st("place_stop", "s1", { width: 30000 }),
        st("place_stop", "s1"),
        st("place_stop", "s4", { width: 60 }),
      ],
    },
  },
  {
    name: "split: the lines from a block on, under a copy of the heading; an image stays",
    history: {
      page: "ids",
      steps: [
        st("split_stop", "s1", { to: 3 }),
        st("add_image", "s5", { x: 40, y: 30 }),
        st("split_stop", "s5", { to: 5 }),
        st("split_stop", 5, { to: 2 }),
        st("split_stop", "s3", { to: 4 }),
        st("split_stop", "s1", { to: 1 }),
      ],
    },
  },
  {
    name: "split: no block goes, no block stays",
    history: {
      page: "ids",
      steps: [
        st("split_stop", "s1", { to: 5 }),
        st("split_stop", "s1", { to: 0 }),
        st("split_stop", "nope", { to: 2 }),
        st("split_stop", "s1", { to: 4 }),
        st("split_stop", "s1", { to: 2 }),
        st("split_stop", "s1", { to: 2 }),
      ],
    },
  },
  {
    name: "copy: a stop with the stops in it, after the last of them; a zoom-in, in its stop or on none; a copy of a copy",
    history: {
      page: "ids",
      steps: [
        st("duplicate_stop", "s2"),
        st("duplicate_stop", "s3"),
        st("duplicate_stop", 4),
        st("duplicate_stop", "s6"),
        st("duplicate_stop", "nope"),
        st("delete_stop", "s2"),
      ],
    },
  },
  {
    name: "copy: stops with no ids, and two with one id; a stop that is no stop stays out of it",
    history: {
      page: "bare",
      steps: [st("duplicate_stop", 2), st("duplicate_stop", "s1"), st("duplicate_stop", 0), st("move_stop", "s1", { to: 1 })],
    },
  },
  {
    name: "copy: the second of two stops with one id, by its number; a zoom-in two times, each copy on no other zoom-in",
    history: {
      page: "twins",
      steps: [
        st("duplicate_stop", "s2"),
        st("duplicate_stop", 5),
        st("duplicate_stop", "s3"),
        st("duplicate_stop", "s3"),
        st("duplicate_stop", 2),
      ],
    },
  },
  {
    name: "copy: an element in the stop has an id, the one in the copy has none",
    history: { page: "foreign", steps: [st("duplicate_stop", "s1"), st("duplicate_stop", 1)] },
  },
  {
    name: "look: a layout takes the place of the layout, a class of its own stays; a tone; no paper; the same look again",
    history: {
      page: "foreign",
      steps: [
        st("style_stop", "s5", { layout: "title" }),
        st("style_stop", "s5", { tone: "ink" }),
        st("style_stop", 5, { tone: "open" }),
        st("style_stop", "s5", { layout: "text", tone: "paper" }),
        st("style_stop", "s5", { layout: "text" }),
        st("duplicate_stop", "s5"),
      ],
    },
  },
  {
    name: "look: refused with nothing to change, a word that is none, a stop that is none; then a copy takes its look",
    history: {
      page: "ids",
      steps: [
        st("style_stop", "s1"),
        st("style_stop", "s1", { layout: "nope" }),
        st("style_stop", "s1", { tone: "nope" }),
        st("style_stop", "nope", { tone: "ink" }),
        st("style_stop", "s3", { layout: "quote", tone: "soft" }),
        st("duplicate_stop", "s3"),
      ],
    },
  },
  {
    name: "image: in a stop, on the canvas, in no stop",
    history: {
      page: "ids",
      steps: [st("add_image", "s2", { x: 40, y: 70 }), st("add_image", 0, { x: 1600, y: 1000 }), st("add_image", 9), st("add_image", 3)],
    },
  },
  {
    name: "no ids: an edit that places or splits a stop gives it one, and the stop it is in",
    history: {
      page: "bare",
      steps: [
        st("place_stop", 3, { x: 2050 }),
        st("split_stop", 1, { to: 3 }),
        st("add_stop", 2, { x: 2110, y: 70, width: 60 }),
        st("delete_stop", 2),
        st("move_stop", 1, { to: 3 }),
        st("place_stop", "s1", { rotate: 10 }),
      ],
    },
  },
  {
    name: "no ids: a stop has no zoom-ins",
    history: {
      page: "bare",
      steps: [
        st("delete_stop", 2),
        st("place_stop", 1, { x: 5000, y: 1000 }),
        st("add_stop", 1),
        st("add_image", 1),
        st("delete_stop", "s1"),
        st("split_stop", 4, { to: 2 }),
      ],
    },
  },
  {
    name: "sections that are no stops: the numbers count the stops",
    history: {
      page: "foreign",
      steps: [
        st("delete_stop", 2),
        st("move_stop", "s1", { to: 2 }),
        st("add_stop", "s5"),
        st("split_stop", "s1", { to: 5 }),
        st("place_stop", 1, { x: 40, y: 20 }),
        st("add_image", 0),
      ],
    },
  },
  {
    name: "sections that are no stops: first and last",
    history: {
      page: "foreign",
      steps: [
        st("add_stop", 0),
        st("move_stop", "s5", { to: 1 }),
        st("delete_stop", "s1"),
        st("add_image", "s2"),
        st("split_stop", 1, { to: 2 }),
        st("delete_stop", 1),
      ],
    },
  },
  {
    name: "two stops with one id: by number; the second gets its own",
    history: {
      page: "twins",
      steps: [
        st("place_stop", "s2", { x: 40 }),
        st("delete_stop", "s2"),
        st("place_stop", 5, { x: 40, y: 1000 }),
        st("delete_stop", 5),
        st("delete_stop", 2),
      ],
    },
  },
  {
    name: "two stops with one id: the zoom-ins are the first one's",
    history: { page: "twins", steps: [st("delete_stop", 5), st("place_stop", "s2", { x: 40, y: 20 }), st("split_stop", 2, { to: 3 })] },
  },
  { name: "a tag left open: every edit is refused", history: { page: "open", steps: EDITS.map((e) => st(e, 2, { to: 2, x: 40, y: 20 })) } },
  { name: "no canvas: every edit is refused", history: { page: "none", steps: EDITS.map((e) => st(e, 1, { to: 2, x: 40, y: 20 })) } },
  {
    name: "item: an image with a place moves and sizes; one in the flow takes all three; what cannot be is refused",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s1", { item: 2, x: 40 }),
        st("place_item", "s1", { item: 2, x: 40 }),
        st("place_item", 1, { item: 1, x: 40 }),
        st("place_item", "s1", { item: 1, x: 40, y: 20, width: 60 }),
        st("place_item", 1, { item: 2, width: 230 }),
        st("place_item", "s1", { item: 2, width: 960 }),
      ],
    },
  },
  {
    name: "item: no such image, nothing given, no such stop; a stop with no image",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s1", { item: 3, x: 40 }),
        st("place_item", "s1", { item: 0, x: 40 }),
        st("place_item", "s1", { item: 2 }),
        st("place_item", "nope", { item: 1, x: 40 }),
        st("place_item", "s2", { item: 1, x: 40 }),
        st("delete_item", "s2", { item: 1 }),
      ],
    },
  },
  {
    name: "item: the canvas's image moves and sizes in px, and goes; then the canvas has none",
    history: {
      page: "pics",
      steps: [
        st("place_item", 0, { item: 1, x: 1600, y: 1000 }),
        st("place_item", 0, { item: 1, width: 60 }),
        st("place_item", 0, { item: 1, width: 30000 }),
        st("delete_item", 0, { item: 2 }),
        st("delete_item", 0, { item: 1 }),
        st("delete_item", 0, { item: 1 }),
      ],
    },
  },
  {
    name: "item: the first image of a stop goes, and the second is the first; an image added is placed and goes",
    history: {
      page: "pics",
      steps: [
        st("delete_item", "s1", { item: 1 }),
        st("place_item", "s1", { item: 1, y: 70 }),
        st("delete_item", "s1", { item: 2 }),
        st("add_image", "s2", { x: 40, y: 30 }),
        st("place_item", "s2", { item: 1, x: 2050, width: 20 }),
        st("delete_item", 2, { item: 1 }),
      ],
    },
  },
  {
    name: "item: a shape is the image's ratio, round is round, whole takes both away; an image in the flow keeps no place with one; no such shape",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s1", { item: 2, shape: "round" }),
        st("place_item", "s1", { item: 2, shape: "wide", x: 40 }),
        st("place_item", "s1", { item: 2, shape: "nope" }),
        st("place_item", "s1", { item: 2, shape: "whole" }),
        st("place_item", "s1", { item: 2, shape: "whole" }),
        st("place_item", "s1", { item: 1, shape: "square" }),
        st("place_item", "s1", { item: 1, shape: "round", x: 40 }),
      ],
    },
  },
  {
    name: "item: the canvas's image is tall, then square; an image in the flow is round, then wide with its layout's corners, then tall in a place of all three",
    history: {
      page: "pics",
      steps: [
        st("place_item", 0, { item: 1, shape: "tall" }),
        st("place_item", 0, { item: 1, shape: "square" }),
        st("place_item", 0, { item: 1, shape: "square" }),
        st("place_item", 1, { item: 1, shape: "round" }),
        st("place_item", 1, { item: 1, shape: "wide" }),
        st("place_item", 1, { item: 1, shape: "tall", x: 40, y: 20, width: 60 }),
      ],
    },
  },
  {
    name: "item: another file in an image's place keeps its place and shape; its own file, and no file, are refused",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s1", { item: 2, shape: "round" }),
        st("replace_item", "s1", { item: 2, to: 0 }),
        st("replace_item", "s1", { item: 2, to: 0 }),
        st("replace_item", "s1", { item: 2, to: 7 }),
        st("replace_item", "s1", { item: 2, to: 2 }),
        st("replace_item", "s1", { item: 2, to: 3 }),
        st("replace_item", "s1", { item: 3, to: 0 }),
      ],
    },
  },
  {
    name: "item: another file in the canvas's image, and in an image of the flow; then the first with no size",
    history: {
      page: "pics",
      steps: [
        st("replace_item", 0, { item: 1, to: 3 }),
        st("replace_item", 1, { item: 1, to: 1 }),
        st("replace_item", 0, { item: 1, to: 4 }),
        st("replace_item", 9, { item: 1, to: 0 }),
      ],
    },
  },
  {
    name: "skip: a stop and the stops in it; the last stop that the talk gives is not skipped, nor deleted",
    history: {
      page: "ids",
      steps: [
        st("style_stop", "s2", { skip: true }),
        st("style_stop", "s2", { skip: true }),
        st("style_stop", 1, { skip: true, layout: "title" }),
        st("style_stop", "s5", { skip: true }),
        st("delete_stop", "s5"),
        st("style_stop", "s4", { skip: false }),
        st("style_stop", "s2", { skip: false, tone: "ink" }),
        st("style_stop", "s5", { skip: true }),
        st("delete_stop", "s2"),
        st("delete_stop", "s1"),
      ],
    },
  },
  {
    name: "tidy: five stops in rows of two, a zoom-in with its stop; again is refused; a wider stop makes the places wider",
    history: {
      page: "ids",
      steps: [
        st("tidy_stops", 0),
        st("tidy_stops", 0),
        st("place_stop", "s5", { width: 1500 }),
        st("tidy_stops", 0),
        st("move_stop", "s5", { to: 1 }),
        st("tidy_stops", 0),
        st("place_stop", "s1", { x: 40, y: 20, rotate: 10 }),
        st("tidy_stops", 0),
      ],
    },
  },
  {
    name: "tidy: with no ids, each stop is in no other",
    history: { page: "bare", steps: [st("tidy_stops", 0), st("delete_stop", 1), st("tidy_stops", 0)] },
  },
];

defineOracle<History>({
  id: "page.talk-edits",
  owns: ["templates/canvas-slides/api.js"],
  law: {
    id: LAW,
    statement:
      "An edit of the talk changes the stop it names and the stops in it, and no other: the other stops' source, their order and the page around them stay; an id that is one stop's names that stop wherever it is; a deleted stop takes its zoom-ins and nothing else; a split keeps every block once; a new stop lies on no other; a refused edit changes nothing.",
    authority: "templates/canvas-slides/api.js",
  },
  arbitrary: Arbitrary.schema(historySchema),
  histories: { fixedSeeds: [3, 11], runs: 40, fixed },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        let html = pageOf(h.page);
        for (const s of h.steps) {
          const m = make(html, s);
          observe("edit", m);
          html = m.after ?? html;
        }
      },
    },
  ],
  check: (h, trace: readonly Observation[]) => {
    for (const [n, o] of trace.entries()) {
      const v = judge(o.value as Made, h.page, n);
      if (!v.ok) return v;
    }
    return pass;
  },
});
