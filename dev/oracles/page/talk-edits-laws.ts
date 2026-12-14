// The Canvas Slides talk's own edits (templates/shared/talk/api.js): add, delete, move, place, split, copy,
// restyle and skip a stop, the stops in rows, an image (add, place, shape, replace, delete), and a start from one
// empty stop. An oracle, because a fault here loses a person's work: a delete that takes another stop, a split that
// drops a line, an edit that names one stop and changes another. The model is the talk as a list of stops (id, the
// stop it is in, its box, what its style has more, its blocks); each edit of a history runs on the real page (the
// edit's answer, made one change by contracts/page/ops.ts) and on the model, from the same page. The pages and what a
// page shows are in ./talk-edits-pages.ts, the steps and the histories that always run in ./talk-edits-steps.ts.
//
// Survivors: 1,255 of the 1,376 faults that gaps.ts plants in api.js's lines that run are caught (91.2%, 2026-12-14 UTC);
// one more ends in a loop with no end (line 443), and 120 get through (the lines are api.js's on that day):
//   - The words of a refusal (26: lines 419 to 425, 543, 544, 597, 600, 627, 630, 745): the laws hold that an edit
//     refuses and that the page stays; they read no sentence.
//   - A refusal either way (6: 485, 541, 631, 724): a later check refuses the same input.
//   - The same result by the code (31). `num`'s typeof (24), `<` as `<=` at a style's end (44), a script outside the
//     canvas (85), an end tag after the canvas's (95), "" among the ids (106), `found` where a tag is open (139, 140:
//     tags are kept only once the canvas is found), false or null as undefined (452, 458, 658), a search for null
//     (470, 505), x for x and y, which come together (471, 473), a pattern that always matches (527), an end tag with
//     no id to take out (532), a number that is not whole as no image's (596), a move to its own place, refused
//     before (673), an index of 0 (749), an attribute written with the value it has (435, 704, 715).
//   - The exact edge (15: 157, 172, 510, 512): a box that ends on another's edge to the px, or 1 px from it. The
//     histories' places seldom meet one.
//   - A form that no page and no history of the oracle has (25): a declaration with no name or no value (41), an
//     attribute with no value that an edit reads (90), the id s1 on an element in a stop or after the canvas (107:
//     start_blank alone asks, and only for s1), no free place in seven rings around a stop (185), the name "" where
//     one stop has no id (415), one stop named twice in one edit (432), a ring of zoom-ins (443, 448), a stop with
//     no id that others are in (450, 502, 528), an empty class (545), a file's name that is no string (616).
//   - Read by nothing (3: 140): the end of the canvas's own image, which the edits name by its place.
//   - The same page for a reader, another source (11): an attribute a second time in a copy's start tag (204, 206),
//     data-in="" or data-tone="" for none (530, 561, 704), no line break between copies (533, 535), a height of ""
//     for auto (643), a turn of 0deg for none (692). A law on the source's form would catch these.
//   - Where the caret goes (3: 488, 606): the laws read the page.
import { Arbitrary } from "effect";
import { applyChanges, planPageOps } from "../../../contracts/page/ops.ts";
import { defineOracle, type Observation, pass, type Verdict, violation } from "../index.ts";
import { type Box, pageOf, type Seen, see, type Talk } from "./talk-edits-pages.ts";
import { EDITS, fixed, type History, historySchema, LAYOUTS, type Step, TITLES, TONES } from "./talk-edits-steps.ts";

type Kind = { type?: string | string[]; enum?: string[]; description?: string; properties?: Record<string, Kind>; required?: string[] };
type Api = {
  name: string;
  description: string;
  edits: { name: string; description: string; input: Kind }[];
  apply(html: string, edit: string, input: unknown): unknown;
};
const api: Api = (await import("../../../templates/shared/talk/api.js" as string)).default;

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
 * A free place for a new stop `w` wide after stop `a`: beside it, 1 to 7 steps to its right, below it, to its left,
 * above it, or to a corner. A step is half of each of the two widths and 300 px (down: half of each height and 240).
 * It is the nearest step with a place 90 px clear of every stop (a turned one: 8% of its width more), and of those
 * places the one with its middle nearest the middle of `next`, the stop after: the first of equals.
 */
function freePlace(stops: Box[], a: Box, next: Box | undefined, w: number): { x: number; y: number } {
  const h = w / RATIO,
    reach = Math.max(a.w, w),
    far = (p: { x: number; y: number }) => (next ? Math.hypot(p.x + w / 2 - mid(next).x, p.y + h / 2 - mid(next).y) : 0),
    clear = (p: { x: number; y: number }) =>
      stops.every((o) => {
        const pad = 90 + (o.r ? o.w * 0.08 : 0);
        return p.x >= o.x + o.w + pad || p.x + w <= o.x - pad || p.y >= o.y + o.w / RATIO + pad || p.y + h <= o.y - pad;
      });
  for (let k = 1; k < 8; k++) {
    const free = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
      [1, 1],
      [-1, 1],
      [1, -1],
      [-1, -1],
    ]
      .map(([dx, dy]) => ({
        x: mid(a).x + dx! * k * (reach / 2 + w / 2 + 300) - w / 2,
        y: mid(a).y + dy! * k * (reach / RATIO / 2 + h / 2 + 240) - h / 2,
      }))
      .filter(clear);
    if (free.length) return free.reduce((best, p) => (far(p) < far(best) ? p : best));
  }
  return { x: a.x + reach + 300, y: a.y };
}
/** A stop the model expects: `same`, the stop of the page before that it is, byte for byte. */
type Want = Box & { id: string; in: string; cls: string; tone: string; keeps: string; blocks: string[]; same: Seen | null };
/**
 * A file, from the step's `to`: its address (one is no address, one an image of the "pics" page), with a name and a
 * size, or with none; then with a size that is none (a 0, a number in words), an address that is no text, and no file.
 */
type File = { src: unknown; name?: string; width?: unknown; height?: unknown };
const FILES: (File | null)[] = [
  ...["n&w.png", "a.png", "", "pic.png"].map((src) => ({ src, name: "new", width: 300.4, height: 200 })),
  ...["n&w.png", "a.png", "", "pic.png"].map((src) => ({ src })),
  { src: "w0.png", width: 0, height: 200 },
  { src: "h0.png", width: 300, height: 0 },
  { src: "ws.png", width: "300", height: 200 },
  { src: "hs.png", width: 300, height: "200" },
  { src: 5 },
  null,
];
const fileOf = (s: Step) => FILES[s.to]!;
/** A file as an image shows it: its address, null where it has none; its name; its size, of two numbers above 0, in whole px. */
const shown = (f: File | null) =>
  f && typeof f.src == "string" && f.src
    ? {
        src: f.src,
        name: f.name || "-",
        size:
          typeof f.width == "number" && typeof f.height == "number" && f.width > 0 && f.height > 0
            ? `${Math.round(f.width)}x${Math.round(f.height)}`
            : "-x-",
      }
    : null;
/** The step names the canvas itself, where an image can be. */
const onCanvas = (s: Step) => s.odd == "nostop" || s.stop === 0 || s.stop === "";
/** The step gives an argument of `names` that is no number. */
const noNumber = (s: Step, ...names: ("x" | "y" | "width" | "rotate")[]) => names.some((n) => s.odd == n && s[n] != null);
const input = (s: Step) => {
  const some = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
  const o: Record<string, unknown> =
    s.edit == "add_stop"
      ? some({ after: s.stop, title: s.title || null, x: s.x, y: s.y, width: s.width })
      : s.edit == "delete_stop" || s.edit == "duplicate_stop"
        ? { stop: s.stop }
        : s.edit == "move_stop"
          ? { stop: s.stop, to: s.to }
          : s.edit == "place_stop"
            ? some({ stop: s.stop, x: s.x, y: s.y, width: s.width, rotate: s.rotate })
            : s.edit == "split_stop"
              ? { stop: s.stop, from: s.to }
              : s.edit == "style_stop"
                ? some({ stop: s.stop, layout: s.layout, tone: s.tone, skip: s.skip })
                : s.edit == "start_blank" || s.edit == "tidy_stops"
                  ? {}
                  : s.edit == "place_item"
                    ? some({ stop: s.stop, item: s.item, x: s.x, y: s.y, width: s.width, shape: s.shape })
                    : s.edit == "replace_item"
                      ? some({ stop: s.stop, item: s.item, file: fileOf(s) })
                      : s.edit == "delete_item"
                        ? { stop: s.stop, item: s.item }
                        : some({ stop: s.stop, x: s.x ?? 10, y: s.y ?? 20, width: s.width, file: fileOf(s), index: s.item });
  if (s.odd == "none") return undefined;
  if (s.odd == "nostop") for (const k of ["stop", "after"]) delete o[k];
  else if (s.odd && o[s.odd] != null) o[s.odd] = s.odd == "skip" ? "yes" : Infinity;
  return o;
};
const RATIOS = { whole: "-", square: "1", wide: "16/9", tall: "3/4", round: "1" };
/**
 * An image after an edit of it ("": it goes); null where the edit is refused. place_item: what is given changes (a
 * place to one decimal, in % in a stop and in px on the canvas), and an image with no place takes all three, or a
 * shape alone, which leaves it where its layout puts it; a shape is its ratio, which the image covers, and round
 * corners are the round shape's alone (after them an image with a place has 6px, and one with none its layout's).
 * The part of it that its style shows (object-position) stays. Refused: nothing given, a width out of range, a shape
 * that is none, no change. replace_item: the file's address, name and size; refused with no address, or with the
 * image's own (an address with & in it too).
 */
function itemAfter(image: string, s: Step, unit: "%" | "px"): string | null {
  if (s.edit == "delete_item") return "";
  const [, src, x, y, w, ratio, fit, radius, alt, size, pos, part] = image.split(" ") as [string, ...string[]] & { length: 12 };
  if (s.edit == "replace_item") {
    const f = shown(fileOf(s));
    return !f || f.src == src ? null : `IMG ${f.src} ${x} ${y} ${w} ${ratio} ${fit} ${radius} ${f.name} ${f.size} ${pos} ${part}`;
  }
  const given = [s.x, s.y, s.width],
    was = [x, y, w],
    [least, most] = unit == "%" ? [1, 400] : [8, 20000];
  if (noNumber(s, "x", "y", "width") || s.shape == "nope" || (s.shape == null && given.every((v) => v == null))) return null;
  if (s.width != null && (s.width < least || s.width > most)) return null;
  if (given.some((v) => v != null) && (was.includes("-") || pos != "absolute") && given.includes(null)) return null;
  const place = given.map((v, k) => (v == null ? was[k] : `${Math.round(v * 10) / 10}${unit}`)).join(" "),
    shape =
      s.shape == null
        ? `${ratio} ${fit} ${radius}`
        : `${RATIOS[s.shape]} ${s.shape == "whole" ? "-" : "cover"} ${s.shape == "round" ? "50%" : radius == "50%" ? (pos != "-" || given.some((v) => v != null) ? "6px" : "-") : radius}`,
    now = `IMG ${src} ${place} ${shape} ${alt} ${size} ${given.some((v) => v != null) ? "absolute" : pos} ${part}`;
  return now == image ? null : now;
}
/**
 * A new image; null where add_image is refused: no file with an address, or a place that is no number. Its width is
 * the one given, if that is a number above 0; one of several at once (`item`: which, a whole number from 0) is a
 * step further on.
 */
function imageOf(s: Step, unit: "%" | "px"): string | null {
  const f = shown(fileOf(s)),
    by = (unit == "%" ? 2.5 : 24) * (Number.isInteger(s.item) && s.item > 0 ? s.item : 0),
    w = s.width && s.odd != "width" ? s.width : unit == "%" ? 25 : 480,
    at = (v: number) => `${Math.round((v + by) * 10) / 10}${unit}`;
  return !f || s.odd == "x" || s.odd == "y"
    ? null
    : `IMG ${f.src} ${at(s.x ?? 10)} ${at(s.y ?? 20)} ${Math.round(w * 10) / 10}${unit} - - 6px ${f.name} ${f.size} absolute -`;
}
/** The canvas's images after an edit that is not refused. */
function canvasAfter(talk: Talk, s: Step): string[] {
  const all = [...talk.canvas];
  if (!onCanvas(s)) return all;
  if (s.edit == "add_image") all.push(imageOf(s, "px")!);
  if (s.edit == "place_item" || s.edit == "replace_item" || s.edit == "delete_item") {
    const now = itemAfter(all[s.item - 1]!, s, "px")!;
    all.splice(s.item - 1, 1, ...(now ? [now] : []));
  }
  return all;
}
/** The talk after an edit; null where the edit is refused. */
function expect(talk: Talk, s: Step): Want[] | null {
  const all: Want[] = talk.stops.map((o) => ({ ...o, blocks: [...o.blocks], same: o }));
  // (An id that two stops have is the first one's.)
  const owns = new Set(all.filter((o) => o.id && all.find((p) => p.id == o.id) == o));
  const find = (name: string | number | null) =>
    typeof name == "string"
      ? name && all.filter((o) => o.id == name).length == 1
        ? all.find((o) => o.id == name)!
        : null
      : name != null && Number.isInteger(name) && name >= 1 && name <= all.length
        ? all[name - 1]!
        : null;
  // (With no input an edit that takes none is made. With no stop named, an image's edit is of the canvas.)
  if (s.edit == "nope" || (s.odd == "none" && s.edit != "tidy_stops" && s.edit != "start_blank")) return null;
  const stop = s.odd == "nostop" ? null : s.stop;
  let last = Math.max(0, ...talk.ids.map((id) => (/^s\d+$/.test(id) ? Number(id.slice(1)) : 0)));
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
    const start = stop === 0 || stop === "",
      near = start ? null : find(stop);
    if ((!start && !near) || noNumber(s, "x", "y", "width") || (s.x == null) != (s.y == null) || !width(s.width)) return null;
    // (With no place given it takes a free one: beside the stop before it, or the first; with no stops, the corner.)
    const w = s.width ?? 960,
      id = fresh(),
      k = near ? all.indexOf(near) : -1,
      home = s.x != null && s.y != null ? smallest({ x: s.x, y: s.y, w, r: 0 }, all) : undefined,
      at =
        s.x != null && s.y != null ? { x: s.x, y: s.y } : all.length ? freePlace(all, all[Math.max(k, 0)]!, all[k + 1], w) : { x: 0, y: 0 };
    const made: Want = {
      id,
      in: home ? name(home) : "",
      ...at,
      w,
      r: 0,
      cls: "stop",
      tone: "",
      keeps: "",
      blocks: [TITLES[s.title], "<p></p>"],
      same: null,
    };
    all.splice(k + 1, 0, made);
    return all;
  }
  if (s.edit == "add_image") {
    const o = onCanvas(s) ? null : find(stop),
      image = imageOf(s, o ? "%" : "px");
    if ((!onCanvas(s) && !o) || !image) return null;
    if (o) {
      o.blocks.push(image);
      o.same = null;
    }
    return all;
  }
  // place_item, replace_item, delete_item: the image of that number among its stop's (or the canvas's) images, and no other.
  if (s.edit == "place_item" || s.edit == "replace_item" || s.edit == "delete_item") {
    const o = onCanvas(s) ? null : find(stop);
    if (!onCanvas(s) && !o) return null;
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
        keeps: "",
        blocks: ["<h1></h1>", "<p></p>"],
        same: null,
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
  const o = find(stop);
  if (!o) return null;
  if (s.edit == "delete_stop") {
    const gone = [o, ...within(o)],
      stay = all.filter((p) => !gone.includes(p));
    // (A talk keeps a stop, and one that it does not pass over.)
    return stay.some((p) => !passed(p)) ? stay : null;
  }
  if (s.edit == "move_stop") {
    if (!Number.isInteger(s.to) || s.to < 1 || s.to > all.length || all.indexOf(o) + 1 == s.to) return null;
    all.splice(all.indexOf(o), 1);
    all.splice(s.to - 1, 0, o);
    return all;
  }
  if (s.edit == "place_stop") {
    if (noNumber(s, "x", "y", "width", "rotate") || !width(s.width) || [s.x, s.y, s.width, s.rotate].every((v) => v == null)) return null;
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
  // duplicate_stop: a copy of the stop and of the stops in it, each with a new id, after the last of them. The copy
  // takes a free place, and the copies of the stops in it lie in it as they lie in the stop. A zoom-in's copy is a
  // zoom-in of the same stop where it has room there: a quarter of its width to the right, below, to the left or
  // above, with its four corners in that stop, and on no stop but those that hold it.
  if (s.edit == "duplicate_stop") {
    const inIt = within(o),
      group = all.filter((p) => p == o || inIt.includes(p)),
      h = o.w / RATIO,
      host = o.in ? all.find((p) => before.get(p) == o.in) : undefined,
      around = host ? [host, ...all.filter((q) => within(q).includes(host))] : [],
      fits = (p: { x: number; y: number }) =>
        [0, o.w].every((dx) =>
          [0, h].every((dy) => {
            const d = turn(p.x + dx - mid(host!).x, p.y + dy - mid(host!).y, -host!.r);
            return Math.abs(d.x) <= host!.w / 2 && Math.abs(d.y) <= host!.w / RATIO / 2;
          })
        ) &&
        all.every(
          (q) =>
            group.includes(q) || around.includes(q) || p.x >= q.x + q.w || p.x + o.w <= q.x || p.y >= q.y + q.w / RATIO || p.y + h <= q.y
        ),
      beside =
        host &&
        [
          [1, 0],
          [0, 1],
          [-1, 0],
          [0, -1],
        ]
          .map(([dx, dy]) => ({ x: o.x + dx! * o.w * 1.25, y: o.y + dy! * (h + o.w / 4) }))
          .find(fits),
      at = beside ?? freePlace(all, o, all[all.indexOf(group.at(-1)!) + 1], o.w),
      // (An id names one element: what is in a copy has none.)
      copies: Want[] = group.map((g) => ({
        ...g,
        blocks: g.blocks.map((b) => b.replace(/ id=("[^"]*"|'[^']*')(?=[^<>]*>)/g, "")),
        id: fresh(),
        x: g.x + at.x - o.x,
        y: g.y + at.y - o.y,
        same: null,
      }));
    group.forEach((g, k) => {
      const up = group.findIndex((p) => p != g && owns.has(p) && before.get(p) == g.in);
      copies[k]!.in = g == o ? (beside ? o.in : "") : up < 0 ? "" : copies[up]!.id;
    });
    all.splice(all.indexOf(group.at(-1)!) + 1, 0, ...copies);
    return all;
  }
  // style_stop: the stop's layout is one class of its classes, and its tone an attribute; "open" is a class. Its words stay.
  if (s.edit == "style_stop") {
    if ((s.layout == null && s.tone == null && s.skip == null) || (s.odd == "skip" && s.skip != null)) return null;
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
  if (!Number.isInteger(s.to) || !text.some((b) => b.k >= s.to) || !text.some((b) => b.k < s.to)) return null;
  const head = text.find((b) => b.k < s.to && /^<h[1-6]>/.test(b.b)),
    id = fresh(),
    at = freePlace(all, o, all[all.indexOf(o) + 1], o.w);
  name(o);
  const made: Want = {
    id,
    in: "",
    ...at,
    w: o.w,
    r: o.r,
    cls: "stop",
    tone: "",
    keeps: o.keeps,
    blocks: [
      ...(head ? [head.b.replace(/^<h[1-6]>/, "<h2>").replace(/<\/h[1-6]>$/, "</h2>")] : []),
      ...text.filter((b) => b.k >= s.to).map((b) => b.b),
    ],
    same: null,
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

/** What the manual says each edit takes, in its order: an argument's name, with a * where the edit needs it. */
const TAKES: Record<(typeof EDITS)[number], string> = {
  add_stop: "after* title text x y width",
  delete_stop: "stop*",
  move_stop: "stop* to*",
  place_stop: "stop* x y width rotate",
  split_stop: "stop* from*",
  duplicate_stop: "stop*",
  style_stop: "stop* layout tone skip",
  tidy_stops: "",
  start_blank: "",
  add_image: "stop* x* y* width file* index",
  place_item: "stop* item* x y width shape",
  replace_item: "stop* item* file*",
  delete_item: "stop* item*",
};
/** An argument's kind, by its name: a type, or the words it can be. */
const KINDS: Record<string, string> = {
  ...Object.fromEntries(["x", "y", "width", "rotate", "height"].map((k) => [k, "number"])),
  ...Object.fromEntries(["to", "from", "item", "index"].map((k) => [k, "integer"])),
  ...Object.fromEntries(["title", "text", "src", "name"].map((k) => [k, "string"])),
  after: "string,integer",
  stop: "string,integer",
  skip: "boolean",
  file: "object: src* name width height",
  layout: `one of ${LAYOUTS}`,
  tone: `one of ${TONES}`,
  shape: `one of ${Object.keys(RATIOS)}`,
};
/** What manual() said, asked one time: the manual is the same for every history. */
let said: string | undefined;
/**
 * The manual that an agent reads, against what the edits take: "" where it is right. Each edit, and each argument of
 * it, says what it is; an argument has its kind; the arguments an edit needs are named as that.
 */
function manual(): string {
  const takes = (k: Kind) =>
    Object.keys(k.properties ?? {})
      .map((n) => n + (k.required?.includes(n) ? "*" : ""))
      .join(" ");
  const kind = (k: Kind): string => (k.enum ? `one of ${k.enum}` : k.type == "object" ? `object: ${takes(k)}` : String(k.type));
  if (api.name != "talk" || !api.description) return "the talk's name and what it is";
  if (api.edits.map((e) => e.name).join() != EDITS.join()) return `the edits: ${api.edits.map((e) => e.name)}`;
  for (const e of api.edits) {
    if (
      !e.description ||
      e.input.type != "object" ||
      takes(e.input) != TAKES[e.name as (typeof EDITS)[number]] ||
      e.input.required?.length == 0
    )
      return `${e.name}: ${e.description ? takes(e.input) : "no description"}`;
    const args = Object.entries(e.input.properties!);
    for (const [n, k] of [...args, ...Object.entries(e.input.properties!.file?.properties ?? {})])
      if (kind(k) != KINDS[n]) return `${e.name}.${n}: ${kind(k)}`;
    for (const [n, k] of args) if (!k.description) return `${e.name}.${n}: no description`;
  }
  return "";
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
  const brief = (o: Seen | Want) =>
    `${o.id}${o.in ? ` in ${o.in}` : ""} [${o.cls.split(" ").sort().join(" ")}${o.tone ? ` ~${o.tone}` : ""}]${o.keeps && ` {${o.keeps}}`}: ${o.blocks.join(" ")}`;
  if (now.stops.map(brief).join("\n") != want.map(brief).join("\n"))
    return fail(
      "the stops, in order: each one's id, the stop it is in, its classes and tone, what its style has more than its place, and its blocks",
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
    } else if (!near(o.x, w.x, 1) || !near(o.y, w.y, 1) || !near(o.w, w.w, 1) || !near(o.r, w.r, 0.11))
      return fail(`stop ${k + 1}'s place`, [o.x, o.y, o.w, o.r], [w.x, w.y, w.w, w.r]);
  }
  return pass;
}

defineOracle<History>({
  id: "page.talk-edits",
  owns: ["templates/shared/talk/api.js"],
  law: {
    id: LAW,
    statement:
      "An edit of the talk changes the stop it names and the stops in it, and no other: the other stops' source, their order and the page around them stay; an id that is one stop's names that stop wherever it is; a deleted stop takes its zoom-ins and nothing else; a split keeps every block once; a new stop takes the free place beside the stop before it, and a zoom-in's copy a place in the same stop where it has room; what a stop's style has more than its place stays, and the part of an image that its style shows (object-position); a new id is no id of the page; an input that is no number, no file or no stop is refused, and a refused edit changes nothing; the manual names what each edit takes.",
    authority: "templates/shared/talk/api.js",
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
    const wrong = (said ??= manual());
    if (wrong) return violation(LAW, "the manual", "the manual says what each edit takes", { actual: wrong, expected: TAKES });
    for (const [n, o] of trace.entries()) {
      const v = judge(o.value as Made, h.page, n);
      if (!v.ok) return v;
    }
    return pass;
  },
});
