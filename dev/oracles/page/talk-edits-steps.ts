// The steps of the talk's oracle (./talk-edits-laws.ts): what an edit of a history can be, and the histories that the
// oracle always runs.
import { Schema } from "effect";
import { PAGES } from "./talk-edits-pages.ts";

export const EDITS = [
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
export const LAYOUTS = ["text", "title", "split", "stat", "quote", "blank"],
  TONES = ["paper", "soft", "accent", "ink", "open"];
export const TITLES = { "": "<h2></h2>", 'A <b> & "you"': "<h2>A &lt;b&gt; &amp; &quot;you&quot;</h2>" } as const;
const stepSchema = Schema.Struct({
  edit: Schema.Literals([...EDITS, "nope"]),
  stop: Schema.Literals([0, 1, 1.5, 2, 3, 4, 5, 6, 9, "", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "nope"]),
  to: Schema.Literals([0, 1, 2, 2.5, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
  x: Schema.NullOr(Schema.Literals([-1200, 40, 1600, 2050, 2110, 2340, 5000])),
  y: Schema.NullOr(Schema.Literals([-1440, -900, -250, 20, 30, 70, 1000])),
  width: Schema.NullOr(Schema.Literals([0, 1, 8, 20, 40, 60, 100, 230, 400, 960, 1500, 20000, 30000])),
  rotate: Schema.NullOr(Schema.Literals([0, 10, -7.5])),
  title: Schema.Literals(["", 'A <b> & "you"']),
  layout: Schema.NullOr(Schema.Literals(["text", "title", "stat", "quote", "nope"])),
  tone: Schema.NullOr(Schema.Literals(["paper", "soft", "ink", "open", "nope"])),
  item: Schema.Literals([-1, 0, 1, 1.5, 2, 3, 4]),
  skip: Schema.NullOr(Schema.Boolean),
  shape: Schema.NullOr(Schema.Literals(["whole", "square", "wide", "tall", "round", "nope"])),
  // What is odd in the input: that argument, where it is given, is no number (Infinity), or a skip in words; no input
  // at all; no stop named.
  odd: Schema.NullOr(Schema.Literals(["x", "y", "width", "rotate", "skip", "none", "nostop"])),
});
export const historySchema = Schema.Struct({
  page: Schema.Literals(PAGES),
  steps: Schema.Array(stepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
export type Step = typeof stepSchema.Type;
export type History = typeof historySchema.Type;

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
  odd: null,
  ...more,
});
export const fixed: { name: string; history: History }[] = [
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
  {
    name: "odd: a place, a width or a turn that is no number is refused; with no input only an edit that takes none is made; with no stop named an image's edit is of the canvas",
    history: {
      page: "ids",
      steps: [
        st("add_stop", 1, { x: 40, y: 30, odd: "x" }),
        st("add_stop", 1, { x: 40, y: 30, odd: "y" }),
        st("add_stop", 1, { width: 960, odd: "width" }),
        st("place_stop", 1, { x: 40, odd: "x" }),
        st("place_stop", 1, { y: 30, odd: "y" }),
        st("place_stop", 1, { rotate: 10, odd: "rotate" }),
        st("place_stop", 1, { width: 960, odd: "width" }),
        st("place_stop", 1, { x: 40, odd: "rotate" }),
        st("delete_stop", 1, { odd: "none" }),
        st("add_stop", 0, { odd: "none" }),
        st("add_image", 0, { odd: "none" }),
        st("delete_stop", 5, { odd: "nostop" }),
        st("add_stop", 1, { odd: "nostop" }),
        st("add_image", 1, { odd: "nostop" }),
        st("tidy_stops", 0, { odd: "none" }),
        st("start_blank", 0, { odd: "none" }),
      ],
    },
  },
  {
    name: "odd names: 1.5 is no stop's number; an empty name is the start for a new stop, the canvas for an image, and no stop",
    history: {
      page: "pics",
      steps: [
        st("delete_stop", 1.5),
        st("move_stop", 1.5, { to: 2 }),
        st("add_stop", ""),
        st("add_image", "", { x: 40, y: 70 }),
        st("place_item", "", { item: 1, x: 40 }),
        st("delete_item", "", { item: 1 }),
        st("delete_stop", ""),
        st("style_stop", "", { tone: "ink" }),
      ],
    },
  },
  {
    name: "image: its file's name and size, and a size is two numbers above 0; no address, no file; one of several is a step on; a width given, if it is a number above 0",
    history: {
      page: "ids",
      steps: [
        st("add_image", "s2", { to: 0 }),
        st("add_image", 0, { to: 8 }),
        st("add_image", "s1", { to: 9 }),
        st("add_image", 0, { to: 10 }),
        st("add_image", "s1", { to: 11 }),
        st("add_image", "s1", { to: 12 }),
        st("add_image", 0, { to: 13 }),
        st("add_image", "s1", { to: 2 }),
        st("add_image", 0, { to: 6 }),
        st("add_image", "s1", { to: 1, item: 2, x: 40, y: 70 }),
        st("add_image", 0, { to: 3, item: 3 }),
        st("add_image", "s1", { to: 5, width: 60 }),
        st("add_image", 0, { to: 7, width: 230 }),
        st("add_image", "s1", { to: 4, width: 0 }),
        st("add_image", 0, { to: 4, width: 0 }),
        st("add_image", "s1", { to: 4, width: 60, odd: "width" }),
        st("add_image", 0, { to: 4, x: 40, odd: "x" }),
        st("add_image", 0, { to: 4, odd: "y" }),
        st("add_image", "s1", { to: 4, x: 40, odd: "x" }),
      ],
    },
  },
  {
    name: "item: a file with a size that is none has none in an image's place; no file, an address that is no text, a place that is no number",
    history: {
      page: "pics",
      steps: [
        st("replace_item", "s1", { item: 2, to: 8 }),
        st("replace_item", "s1", { item: 2, to: 9 }),
        st("replace_item", "s1", { item: 2, to: 10 }),
        st("replace_item", 0, { item: 1, to: 11 }),
        st("replace_item", "s1", { item: 2, to: 12 }),
        st("replace_item", 0, { item: 1, to: 13 }),
        st("place_item", "s1", { item: 2, x: 40, odd: "x" }),
        st("place_item", "s1", { item: 2, y: 30, odd: "y" }),
        st("place_item", "s1", { item: 2, width: 60, odd: "width" }),
        st("place_item", 0, { item: 1, x: 40, odd: "x" }),
      ],
    },
  },
  {
    name: "widths: the least and the most are taken, and nothing past them",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s1", { item: 2, width: 1 }),
        st("place_item", "s1", { item: 2, width: 400 }),
        st("place_item", "s1", { item: 2, width: 0 }),
        st("place_item", 0, { item: 1, width: 8 }),
        st("place_item", 0, { item: 1, width: 20000 }),
        st("place_item", 0, { item: 1, width: 1 }),
        st("place_stop", 1, { width: 40 }),
        st("add_stop", 1, { width: 40 }),
        st("place_stop", 5, { width: 20000 }),
        st("add_stop", 5, { width: 20000 }),
      ],
    },
  },
  {
    name: "no stops: what names a stop is refused, and Tidy; an image goes on the canvas, a stop at its start, another after it, and one at the start: below the first, of two places as near",
    history: {
      page: "empty",
      steps: [
        st("delete_stop", 1),
        st("duplicate_stop", "s1"),
        st("tidy_stops", 0),
        st("add_image", 0),
        st("add_stop", 1),
        st("add_stop", 0, { title: 'A <b> & "you"' }),
        st("add_stop", 1),
        st("add_stop", 0),
      ],
    },
  },
  { name: "no stops: a blank start gives the one stop", history: { page: "empty", steps: [st("start_blank", 0), st("add_stop", "s1")] } },
  {
    name: "skip: a stop in a skipped stop is no stop that the talk gives",
    history: {
      page: "ids",
      steps: [
        st("style_stop", "s2", { skip: true }),
        st("style_stop", "s5", { skip: true }),
        st("delete_stop", "s1"),
        st("style_stop", "s1", { skip: true }),
      ],
    },
  },
  {
    name: "split: a stop whose heading is its second block: the heading goes, or stays and is copied; a number that is no whole number, to split at and to move to; a section of class stop after the canvas is no stop 6; a copy has the line with a break in it; a rule goes with the list",
    history: {
      page: "foreign",
      steps: [
        st("split_stop", "s4", { to: 2 }),
        st("split_stop", "s3", { to: 2.5 }),
        st("move_stop", "s3", { to: 2.5 }),
        st("split_stop", "s3", { to: 3 }),
        st("delete_stop", 6),
        st("duplicate_stop", "s2"),
        st("split_stop", "s5", { to: 4 }),
      ],
    },
  },
  {
    name: "split: the heading stays with one line, and its copy goes with the rest",
    history: { page: "foreign", steps: [st("split_stop", "s4", { to: 3 })] },
  },
  {
    name: "copy: a zoom-in's copy stays beside it with stops in line with that place, right of it and below; with a stop on that place, it goes above",
    history: {
      page: "ids",
      steps: [
        st("add_stop", 1, { x: 5000, y: 20, width: 230 }),
        st("add_stop", 1, { x: 1600, y: 1000, width: 230 }),
        st("duplicate_stop", "s3"),
        st("duplicate_stop", "s3"),
      ],
    },
  },
  {
    name: "copy: a zoom-in at its stop's right edge has its copy below it",
    history: { page: "ids", steps: [st("add_stop", 1, { x: 2340, y: -250, width: 100 }), st("duplicate_stop", "s6")] },
  },
  {
    name: "add: a turned stop takes more room: a place 90 px from it is not free",
    history: { page: "ids", steps: [st("place_stop", "s2", { x: 40, y: -1440, rotate: 10 }), st("add_stop", 0)] },
  },
  {
    name: "styles: what a stop's style has more than its place stays, with a ; in a text or in brackets; a turn that comes first goes",
    history: {
      page: "styles",
      steps: [
        st("place_stop", "s1", { x: 40 }),
        st("place_stop", "s1", { rotate: 0 }),
        st("place_stop", "s2", { y: 30 }),
        st("duplicate_stop", "s2"),
        st("split_stop", "s2", { to: 3 }),
        st("tidy_stops", 0),
      ],
    },
  },
  {
    name: "item: an image with a part of a place has none: no left, no position, no top, no width; then all three place it",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s5", { item: 1, x: 40 }),
        st("place_item", "s5", { item: 2, x: 40 }),
        st("place_item", "s5", { item: 3, y: 30 }),
        st("place_item", "s5", { item: 4, width: 60 }),
        st("place_item", "s5", { item: 2, x: 40, y: 30, width: 60 }),
        st("place_item", "s5", { item: 1.5, x: 40, y: 30, width: 60 }),
        st("delete_item", "s5", { item: -1 }),
      ],
    },
  },
  {
    name: "item: a round image with a place is square with the template's corners; a move keeps its shape; a round image of the flow, placed and wide in one, has them too",
    history: {
      page: "pics",
      steps: [
        st("place_item", "s1", { item: 2, shape: "round" }),
        st("place_item", "s1", { item: 2, shape: "square" }),
        st("place_item", "s1", { item: 2, x: 40 }),
        st("place_item", "s1", { item: 1, shape: "round" }),
        st("place_item", "s1", { item: 1, shape: "wide", x: 40, y: 30, width: 60 }),
      ],
    },
  },
  {
    name: "look: a layout leaves no paper and a skip as they are; a skip in words is none; the one stop that the talk gives takes a layout",
    history: {
      page: "ids",
      steps: [
        st("style_stop", "s1", { tone: "open" }),
        st("style_stop", "s1", { layout: "stat" }),
        st("style_stop", "s5", { skip: true }),
        st("style_stop", "s5", { layout: "quote" }),
        st("style_stop", "s2", { skip: true, odd: "skip" }),
        st("style_stop", "s2", { skip: true }),
        st("style_stop", "s1", { layout: "title" }),
      ],
    },
  },
  {
    name: "place: a stop made small, onto a stop that was in it, is not in that stop; an edit that the talk has not",
    history: { page: "ids", steps: [st("place_stop", "s2", { x: 2050, y: 20, width: 60 }), st("nope", 1, { x: 40, y: 30 })] },
  },
  {
    name: "image: one of several by a number that is no whole number, or below 0, is the first",
    history: { page: "ids", steps: [st("add_image", "s1", { item: 1.5 }), st("add_image", 0, { item: -1 })] },
  },
];
