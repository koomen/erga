// Erga Oracle for Page Runtime room frame coordinator (`page-runtime/room/frame.ts`).
//
// Survivors: 205 of the 969 faults planted in page-runtime/room/frame.ts that a history reaches are not caught (763
//   are: 78.7%; 65 sites none reaches; 2026-12-13, after drop-files.ts and context.ts left it: 77 faults of theirs, 81.8%
//   caught, are counted below with them). On 2026-12-11: 182 of 973 (81%). Line numbers below are from before the split.
//   The lists below sorted 142 of them when the tool planted 818. It plants more kinds now; the others are not sorted
//   here yet (gaps.ts with --json lists each).
//   2  The page made from the text before the room's (enter, edit): `return go(null)` gives nothing that a caller
//      reads (438); a served text that is the room's own (669) never comes, as the editor asks only on a mismatch.
// Survivors in page-runtime/room/served.ts: 1 of 24 (23 are: 96%). Its listener of "" stays (18): no message has
//   that type, and its answer has come.
// Survivors in page-runtime/room/drop-files.ts (moved from frame.ts, 2026-12-13): 10 of 59 (49 are: 83%; 1 site no
//   history reaches). No history drops while the editor is away (46: refused, LOADING_AGAIN) or where the text changed
//   while the files were measured (71); a drop's place left in `drops` (54) moves with the text unseen; `!page` (58) is
//   `page != was` here, as a page that takes a drop was there at its start; a drop at a point is always a point
//   (74, 76, 104: `"point" in to`, `to.point` and `point &&` read alike).
// Survivors in page-runtime/room/context.ts (moved from frame.ts, 2026-12-13): 4 of 18 (14 are: 78%), all of line 21,
//   `!s || p === undefined`: the editor's state is there exactly while the frame edits a path, so either half says it.
//   4  The tool plants none and counts them: a `+` between two strings stays as it is (gaps.ts, __gmAdd).
//      Lines 127, 190, 538, 707.
//   8  A page on an origin of its own (reader.worker: 292, 309, 350, 388). Its copy of the page and its kept
//      replica need IndexedDB (kept.ts, shared/browser/offline.ts), which the page of these histories has not.
//   6  The text editor's half fails to load (320-325). Here it is loaded before the page asks, and no network fails.
//   8  Words for a person at DevTools, which no code reads: the performance marks (85, 306, 587), the error on a
//      page that is no document's (89), the log line of a stopped reload (903).
//   9  When the text editor's half loads, not whether the page gets it (300, 301, 313, 315): loaded early, edit()
//      asks the page again (line 488); `once: false` leaves a listener whose promise is settled; and a page that
//      is "complete" has a DOMContentLoaded time, so either half of line 300's test says so.
//  15  undefined for null, or a return value that no caller reads (102, 207, 351, 397, 464, 568, 619, 649, 688,
//      713, 716, 798, 831, 879, 1022): each reader takes both the same way (`?.`, `!x`, `== null`).
//  19  A second guard holds. The state machine drops what is not of its run and phase (frame-state.ts: 422, 816,
//      835, 850). send() takes the room's note down in the step that made it when nobody edits (417). A timer or
//      a listener that outlives the editor finds no page and no editor (607, 928, 952, 957). A second refresh
//      loop ends in a reload that reload() refuses (784, 793). collab and me are there together (185).
//  38  The same value, or the same picture. 0 for a size under 0, "" for no corner (145-152). At the edge the page
//      moves by 0 (266). `base` is read by no code, and the folders count the same (97). "idle" is never compared
//      (100). The comments know their own words (202). A timescale never set reads as 1 (208). What is in place
//      is placed again (240, 378, 619, 985-1000; 1035, 1039: the moves watcher hears the same scroll). The inner
//      test decides (478, 503, 510). The part is gone, or the next mount replaces it (558, 564, 582, 614).
//      Set.delete of what is not there (696). fileHandle answers null for no path (397).
//  15  Always so while a page is edited: the viewer's port (353-356), the room (289, 568, 656, 879), the page
//      (871), a list of held keys (833), a reload's reason (884: render.ts names one each time), the page's
//      folder under the prefix (705), `collab == c` while its watcher lives (457). A notice with a fix has ": "
//      (650: change.ts, refuse). A commenter makes no edit to watch (455).
//  16  Not played. A caret whose range has no box (263, 264: each has one on this page). The editor's text and
//      the room's apart after an own edit (503, 506: only if a change of the room's never reached the page; 457:
//      its watcher asked after the room changed). A picture of the page that changes and was not on its way
//      (373). The editor stopped in the task that rendered it (535).
//      A file pasted where the page has no point (746). A "/" choice in a paragraph that is no "/" any more
//      (752). A page that is no document's (89).
//   3  Throws in a task or a listener of its own where the original does nothing, and nothing shown, sent or
//      stored changes: no first word or zoom to read (272, 274), a change of the room's while standing by (362).
//   1  The same on a Mac, where the suite runs (624: isMac ? e.metaKey : e.ctrlKey).

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { Awareness } from "../../../contracts/room/yjs.ts";
import { authorOf, DocSet, introduce, putText, textAt } from "../../../document/model/content.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import {
  answer,
  BOT,
  CARRY,
  encodeAw,
  encodeStep2,
  FakePort,
  loadFrame,
  makeEditMode,
  makeHarness,
  makeServerDoc,
  type Mode,
  PAGE,
  remote,
  SHELL,
  textOf,
} from "./room-frame-page.ts";
import { MORE_EXPECTED, MORE_MODES, type MoreMode, playMore } from "./room-frame-more.ts";
import { playText, TEXT_EXPECTED, TEXT_MODES, type TextMode } from "./room-frame-text.ts";
import { flushMicrotasks, withFakeTimers } from "./room-timers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const DOC_HTML = `<!doctype html><html><head><meta name="erga-api" content="api.js"></head><body><p id="a">Hello</p></body></html>`;
const IMG = `<img src="images/pic.png">`;
const DOC_HTML_IMG = `<!doctype html><html><head></head><body><p>Pic</p><img src="../images/pic.png"></body></html>`;
const API_JS = `export default {
  apply(html, edit, input) {
    if (edit === "add-img") return [{ op: "insert", after: "#a", html: '<p><img src="' + input.file.src + '"></p>' }];
    if (edit === "add") return [{ op: "insert", after: "#a", html: "<p>" + input.text + "</p>" }];
    if (edit === "refuse") return { refused: "not today" };
    return [{ op: "replace", el: "#a", html: '<p id="a">Edited</p>' }];
  },
};`;

type Answer = { ok: boolean; error?: string };
type Call = (edit: string, input?: unknown) => Promise<Answer>;
/** The edit's answer. One that never comes is no answer, not a wait for ever. */
async function answered(asked: Promise<Answer>): Promise<Answer> {
  let answer: Answer | undefined;
  void asked.then((a) => (answer = a));
  for (let i = 0; i < 200 && !answer; i++) await flushMicrotasks(8);
  return answer ?? { ok: false, error: "the page's edit got no answer" };
}

const OWN_MODES = [
  "edit-lifecycle-and-remote",
  "commenter-uploads-and-remove",
  "drop-files-and-page-place",
  "reload-flush-keep-pagehide-stale",
  "own-edits-undo-and-standby",
  "carry-into-the-next-page",
  "first-word-retry-and-signed-out",
] as const;
type OwnMode = (typeof OWN_MODES)[number];
/**
 * The histories: on a page with an editor of its own (here), and on one whose text people type in (room-frame-text.ts,
 * room-frame-more.ts).
 */
const MODES = [...OWN_MODES, ...TEXT_MODES, ...MORE_MODES] as const;
const FrameModeSchema = Schema.Struct({ mode: Schema.Literals(MODES) });

type FrameMode = typeof FrameModeSchema.Type;

/** What each history shows, if frame.ts is right. */
const EXPECTED: Record<OwnMode, Record<string, unknown>> = {
  "edit-lifecycle-and-remote": {
    asked: 1,
    handle: [true, "hi!", "hi!", "top", null, "i!", ["ada"]],
    modKey: [true, false, false],
    zoom: 1.5,
    context: true,
    agentEdit: [true, true],
    modes: [true, true, true, true, true, true, true],
    standbyEdits: [false, "the page changed while its edit was made. Try once more.", false, true, true, 1],
    toShellOnly: true,
  },
  "commenter-uploads-and-remove": {
    commenter: [true, 1, 1, false, "a person who may only comment makes no edit.", 0],
    filesApplied: [
      // (Each call of the page's first script, the last one for the file that came alone.)
      [["notes/style.css", "came images/other.png", "came images/pic.png"], ["came images/late.png"]],
      false,
      [["images/pic.png", "cancel"]],
      1,
      2,
    ],
    removed: [true, true, true, true, '[{"paths":["images/pic.png"],"cancelled":["images/pic.png"]}]'],
    opens: '[[[],[".typ"]],[{"path":"notes/ch.typ"}]]',
    caret: null,
  },
  "drop-files-and-page-place": {
    placed: ["images/drop.png", false, { x: 20, y: 30 }, true],
    asked: [
      { x: 20, y: 30, files: [{ kind: "image", type: "image/png", name: "drop.png", width: 320, height: 200 }], final: true },
      { x: 20, y: 30, files: [{ kind: "file", type: "application/pdf", name: "no.pdf" }], final: true },
    ],
    named: ["images/drop-2.png", "files/spec-2.pdf", "", "not today", true, 0],
    took: [
      ["../images/own.png", "own.png"],
      ["../files/no.bib", "no.bib"],
      ["../images/bad.png", "bad.png"],
      ["../images/next.png", "next.png"],
      [
        ["images/own.png", undefined],
        ["files/no.bib", "not this"],
        ["images/bad.png", "the page could not take the file"],
        // (The file after one that the page did not take has its own word.)
        ["images/next.png", undefined],
      ],
      true,
      ["images/own.png", "images/next.png"],
    ],
    gone: [{ type: "erga-upload-act", path: "images/drop.png", action: "gone" }],
    twins: ["files/twin.pdf", "files/twin-2.pdf"],
    taken: [9, true, [["images/swap.png", "the editor closed before the file went in"]], true],
    closed: [10, [["images/late.png", "the editor closed before the file went in"]], true],
  },
  "reload-flush-keep-pagehide-stale": {
    waitsForAgent: [0, false],
    reloading: [[{ type: "erga-reload", reason: "render" }], true, [PAGE, null, [], false, "ep-f4"], true],
    refusedDrop: [[["error", "upload"]], 0, false],
    stopped: [1, false, false, false, 1],
    outOfDate: [
      2,
      true,
      "error",
      "editor",
      "reload-stopped",
      "This page is out of date",
      "Erga couldn't refresh the page to match the saved file. Reload to keep editing.",
      true,
    ],
    pagehideSavedCarry: [PAGE, null, "ep-f4"],
    staleInEditReloaded: 1,
    staleInStandbyStopped: true,
  },
  "own-edits-undo-and-standby": {
    present: ["ada", "t1", 0, 0],
    keysTaken: [0, 1],
    ownEdit: [true, true, true, true],
    ownEditTold: [["edit"], ["saving"], ["ergaedit"]],
    caret: PAGE,
    saved: ["saving", "saved"],
    refused: [false, true, "error", "editor", "not today", true],
    remoteEdit: [true, false, 1, ["ergaedit", { remote: true, undo: false }]],
    undo: [true, true, true, ["ergaedit", { remote: false, undo: true }]],
    redo: [true, true],
    standby: [true, null, 2, 0],
    backIn: [true, "t1"],
    undoAfterStandby: [true, true, true],
    view: [["detach"], null],
  },
  "carry-into-the-next-page": { next: [true, true, false, true, true] },
  "first-word-retry-and-signed-out": {
    standbyWaits: [false, false, true, 0, 2],
    editWaits: [1, "The document's server didn't answer. Erga keeps trying: the editor opens once it does.", 0],
    opened: [true, 0, 1.25, 0],
    triesAgain: true,
    signedOut: [false, false],
    keysBack: [0, 1, true],
  },
};

type Timers = Parameters<Parameters<typeof withFakeTimers>[0]>[0];
const isText = (mode: FrameMode["mode"]): mode is TextMode => (TEXT_MODES as readonly string[]).includes(mode);
const isMore = (mode: FrameMode["mode"]): mode is MoreMode => (MORE_MODES as readonly string[]).includes(mode);

/** One history, on a page of its own: what it shows. */
async function play(mode: OwnMode, timers: Timers): Promise<Record<string, unknown>> {
  let harness = makeHarness(mode === "commenter-uploads-and-remove" ? DOC_HTML_IMG : DOC_HTML);
  let restore = harness.install();
  try {
    /** Time passes: every wait of up to `ms` ends. */
    const elapse = async (ms: number) => {
      for (const e of timers.pending()) if (e.delay <= ms) (e.fired = true), e.fn();
      await flushMicrotasks(30);
    };
    const say = (m: unknown) => harness.sendShell(m);
    /** The viewer's word. */
    const word = async (mode: Mode | "view") => {
      say(mode === "view" ? { type: "erga-mode", mode } : makeEditMode(mode));
      await flushMicrotasks(24);
    };
    /** What the page told the viewer, of one type. */
    const told = (type: string) => harness.told(type);
    const fh = () => harness.frame();
    const shown = () => harness.shown();
    /** The page's own edit, as its first script asks for it (page-editing-api.ts): with no editor, it waits for the next. */
    const call: Call = (edit, input) => {
      const w = harness.win;
      if (w.__ergaCall) return (w.__ergaCall as Call)(edit, input);
      w.__ergaCallQueue ??= [];
      return new Promise((done) => w.__ergaCallQueue.push([edit, input, done]));
    };
    /** The viewer's word (edit, if no other), and the room's answer on a new port. */
    const boot = async (room: DocSet, epoch: string, mode: Mode = {}) => {
      const port = new FakePort();
      harness.resetRun(port);
      await word(mode);
      answer(port, room, epoch);
      await flushMicrotasks(40);
      harness.flushRafs();
      return port;
    };
    /** The page's presence, as the room has it from what the page sent. */
    const aw = new Awareness(new Y.Doc());
    const presence = () => [...aw.getStates().values()].find((s) => s.tab) ?? null;
    const sync = async (port: FakePort, room: DocSet) => {
      await flushMicrotasks(20);
      return port.take(room, aw);
    };
    const dropOn = (name: string, type: string, ...more: string[]) =>
      harness.fireDoc("drop", {
        dataTransfer: {
          types: ["Files"],
          files: [name, ...more].map((n) => new File(["x"], n, { type })),
          items: [name, ...more].map(() => ({ kind: "file", type })),
        },
        clientX: 20,
        clientY: 30,
        preventDefault() {},
      });
    const first = mode === "first-word-retry-and-signed-out";
    const port0 = new FakePort();
    // (The word and the zoom that loaded the script: the page's first script kept them.)
    if (first) {
      harness.resetRun(port0);
      harness.readyState = "loading";
      harness.scriptsRanAt = 0;
      Object.assign(harness.win.__ergaReader as object, {
        mode: makeEditMode({ mode: "standby" }),
        zoomed: { type: "erga-zoomed", zoom: 1.25, shows: { left: 0, right: 500 } },
      });
    }
    await loadFrame();
    const asked = told("erga-uploads-ask").length;
    let out: Record<string, unknown>;

    if (mode === "edit-lifecycle-and-remote") {
      const room = makeServerDoc("ep-f1", { [PAGE]: DOC_HTML, "notes/api.js": API_JS, "notes/data.txt": "hi", "data.txt": "top" });
      const port = await boot(room, "ep-f1");
      // The page's script gets the files of the page's own folder, and none outside the document; what it
      // writes goes to that file in the room.
      const file = harness.win.__ergaFile as (p: string) => { text: string; replace(a: number, b: number, s: string): void } | null;
      const data = file("data.txt");
      data?.replace(2, 2, "!");
      await sync(port, room);
      const handle: unknown[] = [
        !!fh()?.page,
        data?.text,
        textOf(room, "notes/data.txt"),
        textOf(room, "data.txt"),
        file("../../data.txt"),
      ];
      // (What the script takes out of the file is this person's deletion, for the others.)
      const by: unknown[] = [];
      const whose = (tr: Y.Transaction) => by.push(authorOf(room.tree, tr)?.user ?? null);
      room.tree.on("afterTransaction", whose);
      data?.replace(0, 1, "");
      await sync(port, room);
      room.tree.off("afterTransaction", whose);
      handle.push(textOf(room, "notes/data.txt"), by);

      // The key that follows a link is held: only the viewer's own word counts.
      const mod = () => harness.html.hasAttribute("data-erga-mod");
      say({ type: "erga-mod", on: true });
      const modKey = [mod()];
      say({ type: "erga-mod", on: false });
      modKey.push(mod());
      harness.fireWin("message", {
        source: harness.parent,
        origin: "https://evil.example.com",
        data: { type: "erga-mod", on: true },
      });
      harness.fireWin("message", { source: { other: true }, origin: SHELL, data: { type: "erga-mod", on: true } });
      modKey.push(mod());

      say({ type: "erga-zoomed", zoom: 1.5, shows: { left: 0, right: 600 } });
      const zoom = fh()!.zoom;

      // An agent's edit shows on the page.
      remote(port, room, () => {
        introduce(room.tree, BOT);
        textAt(room, PAGE)!.insert(DOC_HTML.indexOf("Hello") + 5, " world");
      });
      await flushMicrotasks(20);
      const agentEdit = [
        shown()!.includes("Hello world"),
        harness.events.some((e) => e.type === "erga-edited" && (e.detail as { remote?: boolean })?.remote === true),
      ];

      // Standby: the editor is off the page and the room is kept. The page's script has no file, and its own edit is
      // not the stopped editor's: one under way as it stops is refused, one asked for now waits for the next editor.
      const underWay = call("add", { text: "under way" });
      await word({ mode: "standby" });
      const modes = [fh()!.page === null && !!fh()!.collab, file("data.txt") === null, harness.win.__ergaCall === undefined];
      const later = call("add", { text: "later" });
      await sync(port, room);
      const refused = await answered(underWay);
      const standbyEdits: unknown[] = [refused.ok, refused.error, /under way|later/.test(textOf(room))];
      // Back in the editor: the page and its files are there again, and the edit that waited is made, one time.
      await word({});
      standbyEdits.push((await answered(later)).ok);
      await sync(port, room);
      standbyEdits.push(shown() === textOf(room), textOf(room).split("<p>later</p>").length - 1);
      modes.push(!!fh()!.page && !fh()!.reloading, file("data.txt") !== null);
      // View: out of the room, the page's script has no file, also not by the handle's maker it had.
      await word("view");
      modes.push(harness.win.ergaFrame === undefined && harness.win.__ergaFile === undefined, file("data.txt") === null);
      const toShellOnly = harness.posted.every((p) => p.origin === SHELL);
      out = { asked, handle, modKey, zoom, context: told("erga-context").length > 0, agentEdit, modes, standbyEdits, toShellOnly };
    } else if (mode === "commenter-uploads-and-remove") {
      // (The picture is on three files: this page, in a folder; a page at the top; and a file that is no page.)
      const room = makeServerDoc("ep-f2", {
        [PAGE]: DOC_HTML_IMG,
        "index.html": `<p>x</p>${IMG}`,
        "notes/note.txt": DOC_HTML_IMG,
        "notes/style.css": "p{}",
      });
      const port = await boot(room, "ep-f2", { comment: true } as Mode);
      // (Read-only, and the page says "comment" to its own script: ergaEditor.editing is false, and it shows no tool.)
      const readOnly = fh()!.page!.readOnly && harness.doc.documentElement.getAttribute("data-erga-editing") === "comment";
      // (How often the page's picture asked for its file, at its address from this page.)
      let asks = 0;
      const pic = harness.doc.querySelector("img")!;
      Object.defineProperty(pic, "src", { get: () => new URL(pic.getAttribute("src")!, `https://pages.example.com/d/doc1/${PAGE}`).href });
      pic.rect = { left: 0, top: 30, right: 400, bottom: 130, width: 400, height: 100, x: 0, y: 30, toJSON: () => ({}) };
      const setAttribute = pic.setAttribute.bind(pic);
      pic.setAttribute = (name: string, value: string) => {
        if (name == "src") asks++;
        setAttribute(name, value);
      };
      // (The room says that the comments changed: the page asks the viewer for them again.)
      const lists = told("erga-comment-op").length;
      port.deliver({ type: "text", data: `{"type":"comments"}` });

      // Files on their way, the others' and this person's: when they come, their elements load them, and the page's
      // first script hears of them apart (a page that fetched one is told). Any other file of the folder that is no
      // page is that script's to apply; a new look needs no reload.
      say({
        type: "erga-uploads-of",
        files: { "images/other.png": { size: 10, login: "bob", name: "Bob", until: Date.now() + 5000 } },
      });
      say({
        type: "erga-uploads",
        files: [{ path: "images/pic.png", p: 0.5, text: "4 s left" }],
        landed: ["images/other.png"],
      });
      // (This person's file shows how far it is on its picture, with Cancel: the viewer hears the press.)
      harness.part("erga-pending")?.querySelector("[data-action=cancel]")?.click();
      const cancel = told("erga-upload-act").map((m) => [m.path, m.action]);
      remote(port, room, () => {
        for (const path of ["images/other.png", "images/pic.png", "notes/b.html"]) putText(room, path, new Y.Text());
        textAt(room, "notes/style.css")!.insert(0, "/*v2*/");
      });
      await flushMicrotasks(20);
      const filesApplied: unknown[] = [harness.applied, fh()!.reloading, cancel, asks];
      // (The viewer says that this person's file landed: its picture asks for it again, too.)
      say({ type: "erga-uploads", files: [], landed: ["images/pic.png"] });
      filesApplied.push(asks);
      // A file that was on its way comes alone: the page's first script hears of it all the same.
      say({ type: "erga-uploads-of", files: { "images/late.png": { size: 10, login: "bob", name: "Bob", until: Date.now() + 5000 } } });
      remote(port, room, () => putText(room, "images/late.png", new Y.Text()));
      await flushMicrotasks(20);

      // A page's own editor says which files of its folder it opens: the viewer hears it when the editor comes on the
      // page and when the page says others, and the file tree's click on such a file is the page's event.
      harness.win.__ergaOpens = () => [".typ"];
      harness.win.__ergaOpensSaid();
      say({ type: "erga-open-file", path: "notes/ch.typ" });
      const opens = JSON.stringify([
        told("erga-opens").map((m) => m.ends),
        harness.events.filter((e) => e.type == "erga-open-file").map((e) => e.detail),
      ]);

      // The viewer takes a file's element out of each page that shows it, by the page's own address of it.
      say({ type: "erga-upload-remove", path: "images/pic.png" });
      await sync(port, room);
      const removed = [
        textOf(room) === DOC_HTML_IMG.replace(`<img src="../images/pic.png">`, ""),
        textOf(room, "index.html") === "<p>x</p>",
        textOf(room, "notes/note.txt") === DOC_HTML_IMG,
        shown() === textOf(room),
        // (A page that took the file itself hears that it will not come: it reads it again, and takes out what it put in.)
        JSON.stringify(harness.events.filter((e) => e.type == "erga-files-changed").map((e) => e.detail)),
      ];
      // (A commenter's caret is not shown to the others.)
      harness.flushRafs();
      await sync(port, room);
      const caret = presence()?.cursor ?? null;
      // (A commenter's page makes no edit of its own: its script's is refused, and a commenter hears nothing of it.)
      const none = await answered(call("add"));
      const commenter = [
        readOnly,
        told("erga-commenting").length,
        told("erga-comment-op").length - lists,
        none.ok,
        none.error,
        told("erga-alert").length,
      ];

      await word("view");
      // (Out of the room, there is nothing to take out, and nothing breaks.)
      say({ type: "erga-upload-remove", path: "images/pic.png" });
      out = { commenter, filesApplied, removed, opens, caret };
    } else if (mode === "drop-files-and-page-place") {
      const room = makeServerDoc("ep-f3", { [PAGE]: DOC_HTML, "notes/api.js": API_JS, "files/Spec.pdf": "x" });
      await boot(room, "ep-f3");
      const asks: unknown[] = [];
      const place = (edit: string) => (ask: unknown) => {
        asks.push(ask);
        return { box: { x: 10, y: 10, width: 100, height: 80 }, label: "slot", edit, input: { slot: 1 } };
      };
      const sent = async (n: number) => {
        for (let i = 0; i < 200 && told("erga-upload").length < n; i++) await flushMicrotasks(8);
        return told("erga-upload")[n - 1] as { files: { path: string; noPlace?: string }[]; point?: unknown };
      };
      const drop = async (name: string, type: string, n: number, ...more: string[]) => {
        dropOn(name, type, ...more);
        return sent(n);
      };
      const img = (path: string) => `<p><img src="../${path}"></p>`;

      // The page places the file itself (window.ergaDrop): one of its own edits puts it there, by its address from this page.
      harness.win.ergaDrop = place("add-img");
      const up1 = await drop("drop.png", "image/png", 1);
      const one = DOC_HTML.replace("</p>", `</p>${img("images/drop.png")}`);
      const placed = [up1.files[0].path, "noPlace" in up1.files[0], up1.point, shown() === one];
      // A second file of that name gets a path of its own; it lands, and the first is still on its way.
      const sending = { type: "erga-uploads", files: [{ path: "images/drop.png", p: 0.1, text: "9 s left" }] };
      say(sending);
      const up2 = await drop("drop.png", "image/png", 2);
      say(sending);
      // A file with no place on the page (and a name that the document has, in other letters) goes to the files all the same.
      harness.win.ergaDrop = undefined;
      const up3 = await drop("spec.pdf", "application/pdf", 3);
      // The page's API refuses the edit: the file has no place, and the viewer hears why.
      harness.win.ergaDrop = place("refuse");
      const up4 = await drop("no.pdf", "application/pdf", 4);
      const two = one.replace("</p>", `</p>${img("images/drop-2.png")}`);
      // A page that takes the files itself (its content is another file than its HTML): it has each file's address
      // and its bytes, and its own word on each; the page's text stays, and an Undo there stops no upload of these
      // (below: only drop.png is gone).
      const took: unknown[] = [];
      const tookSaid: string[] = [];
      Object.assign(harness.win.__ergaReader as object, { took: (path: string) => tookSaid.push(path) });
      harness.win.ergaDrop = () => ({
        box: { x: 10, y: 10, width: 100, height: 80 },
        label: "own",
        take(f: { src: string; name: string }, bytes: File) {
          took.push([f.src, bytes.name]);
          if (f.name == "bad.png") throw new Error("boom");
          return f.name == "no.bib" ? "not this" : undefined;
        },
      });
      const errors = console.error;
      console.error = () => {};
      const own = [await drop("own.png", "image/png", 5), await drop("no.bib", "", 6), await drop("bad.png", "image/png", 7, "next.png")];
      console.error = errors;
      took.push(
        own.flatMap((u) => u.files.map((f) => [f.path, f.noPlace])),
        shown() === two,
        // (The reader hears which files the page took: the page hears of a later change of one, as of a file it fetched.)
        tookSaid
      );
      const named: unknown[] = [up2.files[0].path, up3.files[0].path, up3.files[0].noPlace, up4.files[0].noPlace, shown() === two];
      named.push(told("erga-upload-act").length);

      // Undo takes the second picture out (it has landed), then the first: its upload stops.
      fh()!.page!.undo();
      fh()!.page!.undo();
      const gone = told("erga-upload-act");
      // Two files of one name, the second before the viewer says the first is on its way: each has a path of its own.
      harness.win.ergaDrop = undefined;
      const twins = [
        (await drop("twin.pdf", "application/pdf", 8)).files[0].path,
        (await drop("twin.pdf", "application/pdf", 9)).files[0].path,
      ];

      // Another editor takes the page's place while a dropped picture is measured (standing by, then editing again):
      // no place on the new editor's page is the file's, so it goes to the document's files all the same, and the
      // viewer hears why.
      let measured = () => {};
      harness.win.createImageBitmap = () =>
        new Promise((size) => {
          measured = () => size({ width: 320, height: 200, close() {} });
        });
      harness.win.ergaDrop = undefined;
      const text = textOf(room);
      const was = fh()!.page;
      dropOn("swap.png", "image/png");
      await word({ mode: "standby" });
      await word({});
      const taken: unknown[] = [told("erga-upload").length, !!fh()!.page && fh()!.page !== was];
      measured();
      const swapped = await sent(10);
      taken.push(
        swapped.files.map((f) => [f.path, f.noPlace]),
        textOf(room) === text
      );

      // The editor closes while a dropped picture is measured: the file goes to the document's files all the same,
      // with no place on the page, and the viewer hears why.
      dropOn("late.png", "image/png");
      await word("view");
      const closed: unknown[] = [told("erga-upload").length];
      measured();
      const late = await sent(11);
      closed.push(
        late.files.map((f) => [f.path, f.noPlace]),
        textOf(room) === text
      );
      out = { placed, asked: JSON.parse(JSON.stringify([asks[1], asks.at(-1)])), named, took, gone, twins, taken, closed };
    } else if (mode === "reload-flush-keep-pagehide-stale") {
      const serverDoc = makeServerDoc("ep-f4", { [PAGE]: DOC_HTML, "notes/app.js": "console.log(1)" });
      const port = await boot(serverDoc, "ep-f4");
      // (A page whose first script applies no files loads again for each one.)
      (harness.win.__ergaReader as { applyFiles?: unknown }).applyFiles = undefined;
      const carry = () => JSON.parse(harness.storage.get(CARRY) ?? "{}");

      // While an agent works, the page waits with the reload; once it is done, the page loads again.
      const dBot = new Y.Doc();
      const awBot = new Awareness(dBot);
      awBot.setLocalState({ user: BOT, busy: true });
      port.deliver(encodeAw(awBot, [dBot.clientID]));
      remote(port, serverDoc, () => textAt(serverDoc, "notes/app.js")!.insert(0, "/*2*/"));
      await elapse(300);
      const waitsForAgent = [told("erga-reload").length, fh()!.reloading];
      awBot.setLocalState({ user: BOT, busy: false });
      port.deliver(encodeAw(awBot, [dBot.clientID]));
      for (let i = 0; i < 4; i++) await elapse(300);
      // What it keeps for the page that comes: its text with the undo history, and what it holds of the room.
      const kept = carry();
      const reloading = [
        told("erga-reload"),
        fh()!.reloading,
        [kept.path, kept.view, kept.held, kept.focus, kept.room?.epoch],
        kept.state?.doc === textOf(serverDoc),
      ];

      // A file dropped now has nowhere to go in: an alert says so. And the page that goes keeps nothing more.
      dropOn("late.png", "image/png");
      await flushMicrotasks(20);
      harness.storage.clear();
      harness.fireWin("pagehide");
      const refusedDrop = [
        told("erga-alert").map((a) => [a.alert.kind, a.alert.source]),
        told("erga-upload").length,
        harness.storage.has(CARRY),
      ];

      // The viewer stops the reload: the page stays as it is, in the editor, and what it kept is dropped.
      say({ type: "erga-leave" });
      harness.storage.set(CARRY, JSON.stringify(kept));
      say({ type: "erga-reload-stop" });
      await flushMicrotasks(16);
      const stopped = [harness.placedCalls, harness.storage.has(CARRY), fh()!.reloading, fh()!.page!.readOnly, told("erga-alert").length];

      // A change that the page can't show in place (a script) asks for the reload too; stopped again, the page
      // is out of date: nobody may edit it, and an alert says so.
      remote(port, serverDoc, () => textAt(serverDoc, PAGE)!.insert(DOC_HTML.indexOf("</body>"), "<script>1</script>"));
      for (let i = 0; i < 4; i++) await elapse(300);
      say({ type: "erga-reload-stop" });
      await flushMicrotasks(16);
      const { kind, source, key, title, detail } = told("erga-alert").at(-1)?.alert ?? {};
      const outOfDate = [told("erga-reload").length, fh()!.page!.readOnly, kind, source, key, title, detail];
      // (Out of the editor and back in, the page is still not the text's: it asks to load again.)
      await word({ mode: "standby" });
      await word({});
      outOfDate.push(fh()!.reloading);
      say({ type: "erga-reload-stop" });

      harness.fireWin("pagehide");
      const pagehideSavedCarry = [carry().path, carry().view, carry().room?.epoch];

      // The room is of another history now (4409). Editing, the page opens again; standing by, it leaves the room.
      port.deliver({ type: "close", code: 4409 });
      await flushMicrotasks(24);
      const staleInEditReloaded = harness.reloads;
      await word("view");

      const port2 = await boot(serverDoc, "ep-f4", { mode: "standby" });
      port2.deliver({ type: "close", code: 4409 });
      await flushMicrotasks(24);
      const staleInStandbyStopped = harness.win.ergaFrame === undefined;
      await word("view");

      out = {
        waitsForAgent,
        reloading,
        refusedDrop,
        stopped,
        outOfDate,
        pagehideSavedCarry,
        staleInEditReloaded,
        staleInStandbyStopped,
      };
    } else if (mode === "own-edits-undo-and-standby") {
      // An edit of the page's own goes to the room once, in the page's file; undo takes back that edit alone.
      const room = makeServerDoc("ep-f5", { [PAGE]: DOC_HTML, "notes/api.js": API_JS, "index.html": DOC_HTML });
      const port = await boot(room, "ep-f5");
      const heard = () =>
        harness.events
          .splice(0)
          .filter((e) => e.type !== "erga-editing")
          .map((e) => e.detail ?? e.type);
      await sync(port, room);
      const present = [presence()?.user.user, presence()?.tab, heard().length, told("erga-commenting").length];
      const keysTaken = [harness.held.length, harness.letGo];

      const made = await answered(call("add", { text: "mine" }));
      await sync(port, room);
      harness.flushRafs();
      await sync(port, room);
      const A = DOC_HTML.replace("</p>", "</p><p>mine</p>");
      const ownEdit = [made.ok, shown() === A, textOf(room) === A, textOf(room, "index.html") === DOC_HTML];
      const saves = () => told("erga-save").map((m) => m.at);
      const activity = () => told("erga-activity").map((m) => m.kind);
      const ownEditTold = [activity(), saves(), heard()];
      const caret = presence()?.cursor?.path;
      // (The room has the edit: the save mark says so once the socket has sent it.)
      await elapse(150);
      const saved = saves();
      // An edit that the page's API refuses is not made at all, and an alert says why, with a fix to ask for.
      const no = await answered(call("refuse"));
      const { kind, source, detail, fix } = told("erga-alert").at(-1)?.alert ?? {};
      const refused = [no.ok, shown() === A, kind, source, detail, !!fix];

      remote(port, room, () => textAt(room, PAGE)!.insert(textOf(room).indexOf("Hello"), "Oh, "));
      await sync(port, room);
      const B = A.replace("Hello", "Oh, Hello");
      const remoteEdit = [shown() === B, fh()!.reloading, activity().length, heard()];

      const mine = "<p>mine</p>";
      const undo = [fh()!.page!.undo(), shown() === B.replace(mine, ""), false, heard()];
      await sync(port, room);
      undo[2] = textOf(room) === shown();
      fh()!.page!.redo();
      await sync(port, room);
      const redo = [shown() === B, textOf(room) === B];

      // Standby: the editor is off the page and nobody sees it in the room; what others write meanwhile is the
      // page's text on the way back in, and is none of this editor's to undo.
      await word({ mode: "standby" });
      await sync(port, room);
      remote(port, room, () => {
        textAt(room, PAGE)!.insert(textOf(room).indexOf("Hello"), "my ");
        textAt(room, "notes/api.js")!.insert(0, " ");
      });
      const standby = [fh()!.page === null, presence(), harness.letGo, harness.applied.length];
      const C = B.replace("Hello", "my Hello");
      await word({});
      await sync(port, room);
      const backIn = [shown() === C, presence()?.tab];
      const undone = fh()!.page!.undo();
      await sync(port, room);
      const undoAfterStandby = [undone, shown() === C.replace(mine, ""), textOf(room) === shown()];

      say({ type: "erga-mode", mode: "view" });
      const view = [await sync(port, room), presence()];
      out = {
        present,
        keysTaken,
        ownEdit,
        ownEditTold,
        caret,
        saved,
        refused,
        remoteEdit,
        undo,
        redo,
        standby,
        backIn,
        undoAfterStandby,
        view,
      };
    } else if (mode === "carry-into-the-next-page") {
      // The tab goes (a new release) with an edit that the room never got: the page keeps its editor for the
      // page that comes in its place.
      const room = makeServerDoc("ep-f6", { [PAGE]: DOC_HTML, "notes/api.js": API_JS });
      await boot(room, "ep-f6");
      await answered(call("add", { text: "mine" }));
      harness.fireWin("pagehide");
      const kept = harness.storage.get(CARRY)!;
      // The page that comes, in a window of its own; someone wrote meanwhile.
      restore();
      room.transact(() => textAt(room, PAGE)!.insert(DOC_HTML.indexOf("Hello"), "Oh, "));
      harness = makeHarness(textOf(room));
      restore = harness.install();
      await loadFrame();
      harness.storage.set(CARRY, kept);
      const port = await boot(room, "ep-f6");
      await sync(port, room);
      // The edit is back, on the page and in the room, and it is still this editor's to undo: it alone.
      const B = DOC_HTML.replace("Hello</p>", "Oh, Hello</p><p>mine</p>");
      const next = [shown() === B, textOf(room) === B, harness.storage.has(CARRY), fh()!.page!.undo()];
      next.push(shown() === B.replace("<p>mine</p>", ""));
      await word("view");
      out = { next };
    } else {
      // Loaded by the word "standby": the page goes to the room once its own scripts have run and it has loaded. The
      // room doesn't answer: nobody waits for the editor, so nothing says so.
      const room = makeServerDoc("ep-f7", { [PAGE]: DOC_HTML });
      const noteEls = () => harness.html.children.filter((c) => c.localName === "erga-note");
      const notes = () => noteEls().length;
      const atPort = async () => {
        await flushMicrotasks(24);
        return port0.onmessage !== null;
      };
      const standbyWaits: unknown[] = [await atPort()];
      harness.scriptsRanAt = 10;
      harness.fireDoc("DOMContentLoaded", { cancelable: false });
      standbyWaits.push(await atPort());
      harness.readyState = "complete";
      harness.fireWin("load");
      standbyWaits.push(await atPort());
      await elapse(8000);
      standbyWaits.push(notes(), harness.held.length);
      // "edit": now someone waits, and a note says that the room didn't answer, until the viewer says standby.
      await word({});
      await elapse(1000);
      await elapse(8000);
      const editWaits: unknown[] = [notes(), noteEls()[0]?.shadowRoot?.querySelector(".note")?.textContent];
      await word({ mode: "standby" });
      editWaits.push(notes());
      // The room answers: the editor opens at the next try, at the zoom the page was loaded with.
      await word({});
      answer(port0, room, "ep-f7");
      await elapse(1000);
      const opened = [!!fh()?.page, notes(), fh()?.zoom, harness.held.length];
      // A socket that closes is tried again: until the viewer says that this browser is signed out.
      port0.sent.length = 0;
      port0.deliver({ type: "close", code: 1006 });
      await elapse(60_000);
      const triesAgain = port0.take(room).includes("attach");
      port0.deliver({ type: "open" });
      port0.deliver(encodeStep2(room));
      await flushMicrotasks(20);
      say({ type: "erga-out" });
      port0.deliver({ type: "close", code: 1006 });
      await elapse(60_000);
      const signedOut = [port0.take(room).includes("attach")];
      // (Signed out is for the page's life: the room it joins next is not tried again either.)
      await word("view");
      const port1 = await boot(room, "ep-f7");
      port1.sent.length = 0;
      port1.deliver({ type: "close", code: 1006 });
      await elapse(60_000);
      signedOut.push(port1.take(room).includes("attach"));
      await word("view");
      // "view" before the editor is up: the keys held for it go back to the page, and a late answer opens nothing.
      const port2 = new FakePort();
      harness.resetRun(port2);
      await word({});
      await word("view");
      answer(port2, room, "ep-f7");
      await flushMicrotasks(40);
      const keysBack = [harness.held.length, harness.letGo, harness.win.ergaFrame === undefined];
      out = { standbyWaits, editWaits, opened, triesAgain, signedOut, keysBack };
    }
    return out;
  } finally {
    restore();
  }
}

defineOracle<FrameMode>({
  id: "page.room-frame",
  owns: ["page-runtime/room/frame.ts", "page-runtime/room/served.ts", "page-runtime/room/drop-files.ts", "page-runtime/room/context.ts"],
  law: {
    id: "room-frame-coordinator-lifecycle-uploads-drops-and-reload",
    statement:
      "frame.ts coordinates room sync over the shell MessagePort, exposes ergaFrame and __ergaFile, applies remote/agent edits and file restyles, enforces commenter read-only and upload removal (the page hears that the file changed), routes dropped files through placeAt/dropEdit (or the page's own take)/erga-upload, tells the page's first script of files that came, handles reload/flush/keep/pagehide carry state, and reacts to stale epochs per mode; with the text editor on the page, a newly typed @agent opens one draft even if comments load late, only while the writer stays at the tag. The keys held while it loads, typing, carets, comments, bars and files at the caret go through it the same way; a page served older than the room shows the room's text with no reload (it asks the shell's origin only, never another window, for the text the shell served it from, then takes the room's in place), and loads again only where the shell has no such text. A change from the room is the page's whole also where WebKit left the selection past its node's end: nothing is logged, the editor reads that end as the node's end, a key puts the caret back in the text, and the page loads again for what it cannot show in place.",
    authority: "page-runtime/room/frame.ts, page-runtime/room/drop-files.ts, page-runtime/room/context.ts",
  },
  arbitrary: Arbitrary.schema(FrameModeSchema),
  states: MODES,
  histories: {
    fixedSeeds: [0, 1],
    runs: 8,
    fixed: MODES.map((mode) => ({ name: mode, enters: [mode], history: { mode } })),
  },
  model: (h) => (isMore(h.mode) ? MORE_EXPECTED[h.mode] : isText(h.mode) ? TEXT_EXPECTED[h.mode] : EXPECTED[h.mode]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const origErr = console.error;
        console.error = () => {};
        try {
          const mode = h.mode;
          const out = await withFakeTimers((timers) =>
            isMore(mode) ? playMore(mode, timers) : isText(mode) ? playText(mode, timers) : play(mode, timers)
          );
          observe("reach", h.mode);
          observe("out", out);
        } finally {
          console.error = origErr;
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("room-frame-coordinator-lifecycle-uploads-drops-and-reload", "out", obsOf(trace, "out"), exp, "room frame diverged") ?? pass,
  calibrations: [
    {
      name: "escape-file-handle-allowed-caught",
      law: "room-frame-coordinator-lifecycle-uploads-drops-and-reload",
      difference: "diverged",
      history: "edit-lifecycle-and-remote",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: { ...(o.value as Record<string, unknown>), handle: [true, "hi!", "hi!", "top", {}, "i!", ["ada"]] },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
