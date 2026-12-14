// The pages that the talk's oracle starts from (./talk-edits-laws.ts), and what a page shows of its talk: read with no
// code of the edits'.

export const PAGES = ["ids", "bare", "foreign", "twins", "pics", "open", "none", "empty", "styles"] as const;
type Page = (typeof PAGES)[number];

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
 * "bare": no stop has an id, and a line of stop 2 has the id s1. "foreign": the canvas has a div of class stop, a path
 * with stop 1's id (in single quotes, with no end tag), a style, a comment and a section that is no stop (its ID, in
 * capitals and with no quotes, counts for a new one), stop 1 has a section in it (with ids of its own, and a title that reads like an id), stop 3 a line break in a line,
 * and stop 5 a layout, a class of its own, a tone and a rule; after the canvas comes a section of class stop. "twins": stop 5 has stop 2's id. "open": a line
 * of stop 1 has no end tag. "pics": the canvas has an image, stop 1 two: one in its flow, one with a place and a part that shows; and
 * stop 5 four, each with a part of a place.
 * "none": no canvas. "empty": a canvas with no stops. "styles": stop 1 is turned, and its style and stop 2's have
 * more: a ";" in a text, of either quote, and in brackets. In "foreign" stop 4's heading is its second block.
 */
export function pageOf(kind: Page): string {
  const f = kind == "foreign";
  const stop = (s: (typeof SEEDS)[number], n: number) => {
    const id = kind == "bare" ? "" : kind == "twins" && n == 5 ? "s2" : s.id,
      home = kind == "bare" ? "" : s.in,
      blocks = [`<h2>T${n}</h2>`, kind == "open" && n == 1 ? `<p>W${n}a` : `<p>W${n}a</p>`, `<p>W${n}b</p>`, `<ul><li>W${n}c</li></ul>`];
    if (kind == "pics" && n == 1)
      blocks.push(
        `<img src="flow.png" alt="">`,
        `<img src="a.png" width="640" height="480" alt="" style="position: absolute; left: 10%; top: 20%; width: 25%; height: auto; border-radius: 6px; object-position: 20% 80%">`
      );
    if (f && n == 1) blocks.push(`<section class="stop" id="n1"><p title="x id=s77" id='n2'>W1n</p></section>`);
    if (f && n == 4) blocks.splice(0, 2, blocks[1]!, "<h3>T4</h3>");
    if (f && n == 3) blocks[1] = "<p>W3a<br>W3d</p>";
    if (f && n == 5) blocks.push("<hr>");
    if (kind == "bare" && n == 2) blocks[1] = `<p id="s1">W2a</p>`;
    // (Images with a part of a place: no left, no position, no top, no width.)
    if (kind == "pics" && n == 5)
      for (const part of [
        "position: absolute; top: 20%; width: 25%",
        "left: 10%; top: 20%; width: 25%",
        "position: absolute; left: 10%; width: 25%",
        "position: absolute; left: 10%; top: 20%",
      ])
        blocks.push(`<img src="p.png" alt="" style="${part}">`);
    const more =
      kind != "styles"
        ? ["", ""]
        : n == 1
          ? ["rotate: 10deg; font-family: &quot;A;B&quot;; ", ""]
          : n == 2
            ? ["background: url(e;f.png); ", "; font-family: 'C;D'"]
            : ["", ""];
    return `    <section class="stop${f && n == 5 ? " mine stat" : ""}"${id ? ` id="${id}"` : ""}${f && n == 5 ? ' data-tone="soft"' : ""}${home ? ` data-in="${home}"` : ""} style="${more[0]}left: ${s.x}px; top: ${s.y}px; width: ${s.w}px${more[1]}">\n${blocks.map((b) => `      ${b}\n`).join("")}    </section>\n`;
  };
  const stops = (kind == "empty" ? [] : SEEDS)
    .map((s, i) => stop(s, i + 1) + (f && i == 0 ? `    <section class="note" ID=s9><p id="n77">N1</p></section>\n` : ""))
    .join("");
  return `<!doctype html>\n<html><head><meta name="erga-api" content="api.js"><style>.stop { position: absolute }</style></head>\n<body>\n<div class="stage">\n  <div class="${kind == "none" ? "board" : "canvas"}">\n${kind == "pics" ? `    <img src="c.png" alt="" style="position: absolute; left: 100px; top: 50px; width: 480px; height: auto">\n` : ""}${f ? `    <div class="stop note"><p>D1</p></div>\n    <svg class="path" id='s1' />\n    <style>.x { color: red }</style>\n    <!-- <section class="stop"> is no stop here -->\n` : ""}${stops}  </div>\n${f ? `  <aside><section class="stop" id="s8"><p>A1</p></section></aside>\n` : ""}</div>\n</body></html>\n`;
}

// ---------------------------------------------------------------- what a page shows of its talk

export type Box = { x: number; y: number; w: number; r: number };
/** `keeps`: what the stop's style has more than its place. */
export type Seen = Box & { id: string; in: string; cls: string; tone: string; keeps: string; blocks: string[]; outer: string };
/**
 * `canvas`: the images in no stop. An image is "IMG", its address, its left, top and width, its shape (the style's
 * aspect-ratio, object-fit and border-radius), its alt, its size in px, the style's position and the part of it that shows (object-position; "-": none).
 * `ids`: every id of the page; `otherIds`: those of no stop, and of nothing in one.
 */
export type Talk = { stops: Seen[]; rest: string; canvas: string[]; ids: string[]; otherIds: string[] };
const pic = (tag: string) => {
  const of = (name: string) => (new RegExp(`(?:"|; )${name}: ([^;"]*)`).exec(tag)?.[1] ?? "-").replace(/ /g, ""),
    attr = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] || "-";
  return `IMG ${attr("src").replace(/&amp;/g, "&")} ${of("left")} ${of("top")} ${of("width")} ${of("aspect-ratio")} ${of("object-fit")} ${of("border-radius")} ${attr("alt")} ${attr("width")}x${attr("height")} ${of("position")} ${of("object-position")}`;
};
/** The page's stops, read with no code of the edits': the sections of class stop that are children of the canvas. */
export function see(html: string): Talk {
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
        keeps: attr("style")
          .split("; ")
          .filter((d) => !/^(?:left|top|width|rotate): /.test(d))
          .join("; "),
        tone: attr("data-tone"),
        x: px("left", 0),
        y: px("top", 0),
        w: px("width", 960),
        r: px("rotate", 0),
        blocks: (inner.match(/<(h[1-6]|p|ul|section)\b[^>]*>[\s\S]*?<\/\1>|<img\b[^>]*>|<hr>/g) ?? []).map((b) =>
          b.startsWith("<img") ? pic(b) : b.replace(/\s+/g, " ")
        ),
        outer,
      });
      cuts.push([start, m.index + m[0].length]);
      start = -1;
    }
    if (!depth) break;
  }
  const rest = cuts.reduceRight((s, [a, b]) => s.slice(0, a) + s.slice(b), html),
    // (Tag by tag, past each value in quotes: a name in another attribute's value is no id.)
    ids = (text: string) =>
      [...text.matchAll(/<[a-z][^<>]*>/gi)].flatMap((t) => {
        const m = /^(?:[^"']|"[^"]*"|'[^']*')*?\sid=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(t[0]);
        return m ? [m[1] ?? m[2] ?? m[3]!] : [];
      });
  return {
    stops,
    rest: rest.replace(/<img\b[^>]*>/g, "").replace(/\s+/g, " "),
    canvas: (rest.match(/<img\b[^>]*>/g) ?? []).map(pic),
    ids: ids(html),
    otherIds: ids(rest),
  };
}
