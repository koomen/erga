// The Client oracle's law for the zoom of a Typst paper: the same actions give it the zoom of a normal document.
//
// Why here, for code that no oracle owns: the law holds the fix of a bug (Pete, 2026-12-12: "zoom on typst documents
// should work just like normal documents"). A paper's text is the engine's picture in a shadow root, so the viewer
// found no column in it, laid it out again at each level (its lines broke anew), and on a phone typeset it again at
// every step. The law runs a document and a paper with the same column through the same history: what the page says
// of its column (page-runtime/reader/page-edges.ts on a small made-up page; the paper names its own, as
// templates/shared/typeset/zoom.js does), what the viewer keeps of its layout (keepFor), the zoom's one function
// (zoomStep) and where the picture then is (pictureOf), side by side, with a small model of a column page.

import { Arbitrary, Schema } from "effect";
import { watchPageEdges } from "../../../page-runtime/reader/page-edges.ts";
import { keepFor, layOf, pictureOf, zoomStep, type Band, type Zoom, type ZoomEvent } from "../../../shared/browser/zoom.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

const { underZoom } = await import("../../../templates/shared/typeset/zoom.js" as string);

const LAW = "CLIENT.ZOOM_PAPER_AS_DOCUMENT";
const STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const TOP = 56;
/** The room beside the text in a place `w` px wide (shared/browser/zoom.ts, gutterOf). */
const gutter = (w: number) => Math.round(Math.min(64, Math.max(18, w / 25)));

const Action = Schema.Union([
  Schema.Struct({ t: Schema.Literal("key"), dir: Schema.Literals([1, -1]) }),
  Schema.Struct({ t: Schema.Literal("reset") }),
  Schema.Struct({ t: Schema.Literal("menu"), level: Schema.Literals(STEPS) }),
  Schema.Struct({
    t: Schema.Literal("pinch"),
    by: Schema.Literals([0.8, 0.93, 0.99, 1.01, 1.08, 1.25]),
    x: Schema.Literals([0, 0.3, 0.5, 1]),
    y: Schema.Literals([0, 0.4, 1]),
  }),
  Schema.Struct({ t: Schema.Literal("rest") }),
  Schema.Struct({ t: Schema.Literal("wheel"), dx: Schema.Literals([-300, -40, 0, 40, 300]), dy: Schema.Literals([-200, 0, 90]) }),
  Schema.Struct({ t: Schema.Literal("edit"), on: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("reload") }),
]);
const History = Schema.Struct({
  /** A phone's window (390 px), or a desk's (1100 px). */
  phone: Schema.Boolean,
  /** The agent's panel at the window's left, px (a phone: it covers the page, and starts closed). */
  pane: Schema.Literals([0, 320, 400]),
  actions: Schema.Array(Action).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
});
type History = typeof History.Type;

/** The window, and the page's column in the part of it that the panel leaves clear: px from that part's left. */
function sizes(p: History) {
  const W = p.phone ? 390 : 1100,
    H = 800,
    pane = p.phone ? 0 : p.pane,
    w = W - pane,
    side = p.phone ? 18 : 28,
    cw = Math.min(630, w - 2 * side),
    l = (w - cw) / 2;
  return { W, H, pane, w, band: { l, t: 0, r: l + cw, b: 0 } };
}

// ---- a made-up page, for the reader's own code (page-edges.ts)

type Rect = { l: number; w: number };
/** How far the made-up page is scrolled: an element's box is from the window's corner, its edges from the page's. */
const SCROLL = { x: 7.25, y: 40 };
/** A part of a px that a column's box is off by, as a browser's boxes are: the page says its edges to a hundredth. */
const FINE = 0.004;
class El {
  children: El[] = [];
  shadowRoot: El | null = null;
  position = "static";
  constructor(
    readonly localName: string,
    readonly rect: Rect,
    readonly attrs: string[] = []
  ) {}
  hasAttribute = (n: string) => this.attrs.includes(n);
  getBoundingClientRect() {
    const { l, w } = this.rect;
    return { left: l - SCROLL.x, right: l + w - SCROLL.x, top: 100 - SCROLL.y, bottom: 400 - SCROLL.y, width: w, height: 300 };
  }
  /** The elements in it with one of the names (a list of names: what page-edges asks for). Never those of a shadow root. */
  querySelectorAll(names: string): El[] {
    const set = new Set(names.split(",").map((n) => n.trim()));
    return this.children.flatMap((c) => [...(set.has(c.localName) ? [c] : []), ...c.querySelectorAll(names)]);
  }
}
/** What is on every page and is no part of its text or its slide: Erga's own parts, a bar fixed to the window, a hidden line. */
function others(w: number): El[] {
  const wide = { l: -100, w: w + 200 },
    bar = new El("p", { l: 0, w });
  bar.position = "fixed";
  return [
    new El("erga-steps", wide),
    new El("deck-editor", wide),
    new El("script", wide),
    new El("style", wide),
    new El("div", wide, ["data-erga"]),
    bar,
    new El("p", { l: -50, w: 0 }),
  ];
}

type Said = { text: Band | null; slide: Band | null };
/** The box of an element from `l` to `r`, as the page says it. */
const box = (l: number, r: number): Band => ({ l, t: 100, r, b: 400 });

/**
 * What a page says of its edges over a small life (the real watchPageEdges), with `body` as the page and `own` as its
 * window's parts. `script`: the page's own script, which runs first, and gives what it does when its column changed
 * (none: the event erga-edges). The life: its column, the box `column`, moves four times, 10 px each, and the page
 * hears of it as it loads, by the window's size, by its own height and by its own word; the window's size again, with
 * nothing new; then `more`, each step with the page's word after it.
 */
function lifeOf(body: El, own: Record<string, unknown>, column: Rect, script?: () => () => void, more: (() => void)[] = []): Said[] {
  const g = globalThis as Record<string, unknown>,
    heard = new Map<string, () => void>(),
    said: Said[] = [];
  let sized = () => {};
  const stub: Record<string, unknown> = {
      document: { body },
      window: Object.assign(own, { dispatchEvent: (e: Event) => heard.get(e.type)?.() }),
      getComputedStyle: (el: El) => ({ position: el.position }),
      scrollX: SCROLL.x,
      scrollY: SCROLL.y,
      addEventListener: (name: string, f: () => void) => heard.set(name, f),
      ResizeObserver: class {
        constructor(f: () => void) {
          sized = f;
        }
        observe() {}
      },
      console: { error: () => {} },
    },
    was = Object.fromEntries(Object.keys(stub).map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]));
  try {
    for (const [k, v] of Object.entries(stub)) Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
    const word = script?.() ?? (() => heard.get("erga-edges")?.());
    watchPageEdges((m) => said.push({ text: (m as Said).text, slide: (m as Said).slide }), body as unknown as Element);
    for (const hears of [() => heard.get("load")?.(), () => heard.get("resize")?.(), () => sized(), word]) {
      column.l += 10;
      hears();
    }
    // (Nothing new: no word.)
    heard.get("resize")?.();
    for (const step of more) {
      step();
      word();
    }
  } finally {
    for (const [k, d] of Object.entries(was)) d ? Object.defineProperty(g, k, d) : delete g[k];
  }
  return said;
}

/** A normal document in a frame `w` wide: its paragraphs are its column. */
function documentPage(w: number, band: Band): Said[] {
  const body = new El("body", { l: 0, w }),
    main = new El("main", { l: band.l + FINE, w: band.r - band.l });
  main.children = ["h1", "p", "p"].map((n) => new El(n, main.rect));
  body.children = [main, ...others(w)];
  return lifeOf(body, {}, main.rect);
}

/**
 * A paper (templates/shared/typeset.js) in a frame over the whole window, `left` px of it under the agent's panel: its
 * text is the engine's picture, in a shadow root on the page's one element. It names its column itself (the real
 * underZoom, with the element around its text). At its life's end its hook fails, then works again, and then it is
 * side by side: no one column.
 */
function paperPage(W: number, left: number, band: Band): Said[] {
  const body = new El("body", { l: 0, w: W }),
    host = new El("main", { l: 0, w: W }, ["data-typeset"]),
    paper = new El("div", { l: left + band.l + FINE, w: band.r - band.l }),
    own: Record<string, unknown> = { addEventListener: () => {}, innerHeight: 800 };
  host.shadowRoot = new El("#shadow-root", host.rect);
  host.shadowRoot.children = [paper];
  body.children = [host, ...others(W)];
  let side = false,
    hook: unknown;
  return lifeOf(body, own, paper.rect, () => underZoom({ style: {} }, () => (side ? null : paper)).column, [
    () => {
      hook = own.ergaColumn;
      own.ergaColumn = () => {
        throw new Error("the page's hook failed");
      };
    },
    () => (own.ergaColumn = hook),
    () => (side = true),
  ]);
}

/** What the two pages say over their lives, by the rule (page-edges.ts, its comment). */
function saysOf(p: History): { document: Said[]; paper: Said[] } {
  const { W, pane, band } = sizes(p),
    moves = [0, 10, 20, 30, 40],
    window = box(0, W);
  return {
    // (A document's body shows its one column.)
    document: moves.map((d) => ({ text: box(band.l + d, band.r + d), slide: box(band.l + d, band.r + d) })),
    paper: [
      ...moves.map((d) => ({ text: box(pane + band.l + d, pane + band.r + d), slide: window })),
      { text: null, slide: window },
      { text: box(pane + band.l + 40, pane + band.r + 40), slide: window },
      { text: null, slide: window },
    ],
  };
}

// ---- the viewer's part (client/viewer/zoom.ts), without its window: the events it makes of the actions

type Step = {
  keep: string;
  level: number;
  lay: { w: number; h: number };
  /** The column's edges on the screen: px from the window's left. */
  text: [number, number] | null;
  /** The part of the screen that the page's picture shows in (its bars stay in it): down, and zoomed in also across. */
  sight: { l?: number; r?: number; t: number; b: number };
  effects: string[];
  kept: number;
};

/**
 * A page through the history, as the viewer has it (client/viewer/zoom.ts: `keep`, `place`, `draw`). `frame`: where its
 * frame starts in the window, its width, and how much of its left the agent's panel covers; `said`: what the page said
 * of its column, px from its frame's left.
 */
function run(p: History, frame: { left: number; w: number; pad: number }, said: Band | null): Step[] {
  const { H, W, pane } = sizes(p),
    out: Step[] = [];
  let editing = false,
    kept = 1,
    zoom: Zoom;
  const start = () => (zoom = { phase: "still", keep: "none", band: null, level: kept, x: 0, y: 0, fit: false });
  const kind = () => keepFor({ fits: false, column: !!said, editing, narrow: p.phone }),
    // (A column page's place: the part of its frame beside the panel; its column's edges are from that place's corner.)
    pad = () => (kind() == "column" ? frame.pad : 0),
    w = () => frame.w - pad();
  const keep = (): ZoomEvent => ({
    type: "keep",
    keep: kind(),
    band: said && { ...said, l: said.l - frame.pad, r: said.r - frame.pad },
    w: w(),
    h: H,
  });
  const send = (e: ZoomEvent) => {
    const next = zoomStep(zoom, e);
    zoom = next.state;
    if (next.effects.includes("save")) kept = zoom.level == 1 ? 1 : Math.round(zoom.level * 1000) / 1000;
    const lay = layOf(zoom),
      L = zoom.level,
      pic = pictureOf({ keep: zoom.keep, level: L, lay, x: zoom.x, y: zoom.y, w: frame.w, h: H, pad: { l: frame.pad, r: 0 } }),
      on = (v: number) => frame.left + pic.x + v * L;
    out.push({
      keep: zoom.keep,
      level: L,
      lay,
      text: said ? [on(said.l), on(said.r)] : null,
      sight: {
        ...(L > 1 ? { l: on(pic.shows.left), r: on(pic.shows.right) } : {}),
        t: zoom.y + pic.shows.top * L,
        b: zoom.y + pic.shows.bottom * L,
      },
      effects: next.effects,
      kept,
    });
  };
  start();
  send(keep());
  for (const a of p.actions) {
    if (a.t == "key") send({ type: "zoom", by: { step: a.dir }, at: null, w: w(), h: H });
    else if (a.t == "reset") send({ type: "reset" });
    else if (a.t == "menu") send({ type: "to", level: a.level, w: w(), h: H });
    // (A point of the screen, in the part that the panel leaves clear: from the place's own corner.)
    else if (a.t == "pinch")
      send({ type: "zoom", by: { by: a.by }, at: { x: pane + a.x * (W - pane) - frame.left - pad(), y: a.y * H }, w: w(), h: H });
    else if (a.t == "rest") send({ type: "rest", w: w(), h: H });
    else if (a.t == "wheel") send({ type: "pan", dx: a.dx, dy: a.dy, w: w(), h: H });
    else if (a.t == "edit") {
      editing = a.on;
      send(keep());
    } else {
      start();
      send(keep());
    }
  }
  return out;
}

// ---- the model: a column page (shared/browser/zoom.ts, its comment), until the first pinch

function model(p: History): (Step | null)[] {
  const { H, pane, w, band } = sizes(p),
    clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v)),
    across = (x: number, L: number) => {
      if (L <= 1) return (w * (1 - L)) / 2;
      const lo = w - gutter(w) - band.r * L,
        hi = gutter(w) - band.l * L;
      return lo >= hi ? clamp(((band.l + band.r) / 2) * (1 - L), hi, lo) : clamp(x, lo, hi);
    },
    upDown = (y: number, L: number) => (L < 1 ? clamp(y, 0, TOP * (1 - L)) : clamp(y, H * (1 - L), 0)),
    out: (Step | null)[] = [];
  let L = 1,
    x = 0,
    y = 0,
    kept = 1,
    pinched = false;
  const say = (effects: string[]) => {
    if (effects.includes("save")) kept = L;
    out.push(
      pinched
        ? null
        : {
            keep: "column",
            level: L,
            lay: { w: 1, h: Math.min(1, L) },
            text: [pane + band.l * L + x, pane + band.r * L + x],
            sight: {
              ...(L > 1 ? { l: pane + Math.max(x, 0), r: pane + Math.min(w, w * L + x) } : {}),
              t: Math.max(y, 0),
              b: Math.min(H, H * Math.max(1, L) + y),
            },
            effects,
            kept,
          }
    );
  };
  const to = (level: number, effects: string[]) => {
    if (level == L) return say([]);
    const k = level / L;
    x = across(w / 2 - (w / 2 - x) * k, level);
    y = level < 1 ? TOP * (1 - level) : upDown(y * k, level);
    L = level;
    say(effects);
  };
  const open = () => {
    L = kept;
    x = across((w * (1 - L)) / 2, L);
    y = L < 1 ? TOP * (1 - L) : 0;
    say(["draw"]);
  };
  open();
  for (const a of p.actions) {
    if (a.t == "key")
      to(a.dir > 0 ? (STEPS.find((s) => s > L + 0.001) ?? 2) : ([...STEPS].reverse().find((s) => s < L - 0.001) ?? 0.5), [
        "draw",
        "save",
        "say",
      ]);
    else if (a.t == "menu") to(a.level, ["draw", "save"]);
    else if (a.t == "reset") {
      if (L == 1) say([]);
      else {
        L = 1;
        x = y = 0;
        say(["draw", "save", "say"]);
      }
    } else if (a.t == "wheel") {
      const nx = L > 1 ? across(x - a.dx, L) : x,
        ny = upDown(y - a.dy, L),
        moved = nx != x || ny != y;
      x = nx;
      y = ny;
      say(moved ? ["draw"] : []);
    } else if (a.t == "edit") say([]);
    else if (a.t == "reload") open();
    else {
      pinched = true;
      say([]);
    }
  }
  return out;
}

/** The first place where two values differ by more than a hundredth (numbers), or at all; null: they are the same. */
function apart(a: unknown, b: unknown, at = ""): string | null {
  if (typeof a == "number" && typeof b == "number") return Math.abs(a - b) <= 0.01 ? null : `${at}: ${a} and ${b}`;
  if (a && b && typeof a == "object" && typeof b == "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = apart((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], at ? `${at}.${k}` : k);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : `${at}: ${JSON.stringify(a)} and ${JSON.stringify(b)}`;
}

const STATES = ["in", "out", "wider", "panned", "pinched", "reloaded", "editing", "pane", "phone"];

defineOracle({
  id: "client.zoom-paper",
  owns: ["page-runtime/reader/page-edges.ts"],
  law: {
    id: LAW,
    statement:
      "The same window and the same actions (the zoom keys, the menu's levels, ⌘0, a pinch and its rest, the wheel, into the editor and out, a reload) give a Typst paper the zoom of a normal document with the same column: at each step the page is only magnified (a column page), at the same level, kept the same, with its text at the same place on the screen, in the same part of the screen.",
    authority: "shared/browser/zoom.ts",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    fixed: [
      {
        name: "desk-keys-reload",
        enters: ["in", "out", "wider", "reloaded", "editing", "panned"],
        history: {
          phone: false,
          pane: 0,
          actions: [
            { t: "key", dir: 1 },
            { t: "key", dir: 1 },
            { t: "key", dir: 1 },
            { t: "reload" },
            { t: "edit", on: true },
            { t: "key", dir: 1 },
            { t: "key", dir: 1 },
            { t: "wheel", dx: 300, dy: 0 },
            { t: "reset" },
            { t: "menu", level: 0.75 },
            { t: "edit", on: false },
          ],
        },
      },
      {
        name: "panel-open",
        enters: ["pane", "in", "wider"],
        history: {
          phone: false,
          pane: 400,
          actions: [
            { t: "menu", level: 1.5 },
            { t: "wheel", dx: 40, dy: 90 },
            { t: "key", dir: 1 },
            { t: "reload" },
            { t: "key", dir: -1 },
          ],
        },
      },
      {
        name: "phone-pinch",
        enters: ["phone", "pinched", "in", "wider"],
        history: {
          phone: true,
          pane: 0,
          actions: [
            { t: "key", dir: 1 },
            { t: "pinch", by: 1.25, x: 0.3, y: 0.4 },
            { t: "pinch", by: 1.25, x: 0.3, y: 0.4 },
            { t: "rest" },
            { t: "edit", on: true },
            { t: "wheel", dx: -40, dy: 0 },
            { t: "reload" },
          ],
        },
      },
    ],
  },
  states: STATES,
  reached(p: History) {
    const r = new Set<string>(),
      { w, band, pane } = sizes(p);
    if (p.phone) r.add("phone");
    if (pane) r.add("pane");
    const steps = run(p, { left: pane, w, pad: 0 }, band);
    for (const s of steps) {
      if (s.level > 1) r.add("in");
      if (s.level < 1) r.add("out");
      if ((band.r - band.l) * s.level > w - 2 * gutter(w)) r.add("wider");
    }
    let L = 1;
    for (const [i, a] of p.actions.entries()) {
      const s = steps[i + 1]!;
      if (a.t == "pinch") r.add("pinched");
      if (a.t == "wheel" && s.effects.length) r.add("panned");
      if (a.t == "reload" && L != 1) r.add("reloaded");
      if (a.t == "edit" && a.on) r.add("editing");
      L = s.kept;
    }
    return r;
  },
  model,
  targets: [
    {
      name: "real",
      kind: "real",
      drive(p: History, observe) {
        const { W, pane, w, band } = sizes(p);
        // A document's frame is beside the agent's panel: its place is its frame.
        const document = documentPage(w, band),
          paper = paperPage(W, pane, band);
        observe("says", { document, paper });
        // (Each page's zoom: with what it said first.)
        observe("document", run(p, { left: pane, w, pad: 0 }, document[0]?.text ?? null));
        // A paper's frame is the whole window (it keeps clear of the panel itself: window.ergaInset).
        observe("paper", run(p, { left: 0, w: W, pad: pane }, paper[0]?.text ?? null));
      },
    },
  ],
  check(p: History, trace: readonly Observation[], expected: (Step | null)[]) {
    const of = (name: string) => trace.find((o) => o.checkpoint == name)!.value as Step[],
      doc = of("document"),
      paper = of("paper"),
      says = trace.find((o) => o.checkpoint == "says")!.value as ReturnType<typeof saysOf>,
      want = saysOf(p);
    for (const page of ["document", "paper"] as const)
      if (JSON.stringify(says[page]) != JSON.stringify(want[page]))
        return violation(LAW, "says", `the ${page} does not say its edges by the rule, over its life`, {
          actual: says[page],
          expected: want[page],
        });
    for (const [i, want] of expected.entries()) {
      const d = want && apart(doc[i], want);
      if (d)
        return violation(LAW, "document", `step ${i}: a document is not zoomed as a column page is (${d})`, {
          actual: doc[i],
          expected: want,
        });
    }
    for (const [i, d] of doc.entries()) {
      const diff = apart(paper[i], d);
      if (diff)
        return violation(LAW, "paper", `step ${i}: the paper's zoom is not the document's (${diff})`, { actual: paper[i], expected: d });
    }
    return pass;
  },
});
