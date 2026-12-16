// The histories of the room frame's oracle (room-frame.ts) on a page whose text people type in: frame.ts with the text
// editor's half (templates/shared/text/ui/text.ts) on the page of room-frame-page.ts, a person at the keys. No law is
// defined here: room-frame.ts plays these with its own.

import * as Y from "yjs";
import { anchorOf, anchorToJSON } from "../../../contracts/page/anchors.ts";
import { authors, textAt } from "../../../document/model/content.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { Awareness } from "../../../contracts/room/yjs.ts";
import type { Author } from "../../../shared/author.ts";
import { ADA, BOT, CARRY, encodeAw, loadFrame, makeServerDoc, makeStage, PAGE, remote, textOf, type Timers } from "./room-frame-page.ts";
import { flushMicrotasks } from "./room-timers.ts";

const TEXT_HTML = `<!doctype html><html><head></head><body><h1>Title</h1><p id="a">Hello</p><p id="b">World</p></body></html>`;
const SCRIPT = "<script>1</script>";
/** The page with a link in its text. */
const LINK_HTML = TEXT_HTML.replace("World", `Wor<a href="https://example.com/">link</a>ld`);
const BOB: Author = { user: "bob", name: "Bob", kind: "person", color: "#111111" };
/** A key as the page's first script and the editor hold it. */
const held = (key: string) => ({ key, code: "", shift: false, alt: false, ctrl: false, meta: false });
/** The platform's own modifier (⌘ on a Mac, Ctrl elsewhere), and the other one. */
const MOD = isMac ? { meta: true } : { ctrl: true },
  OTHER = isMac ? { ctrl: true } : { meta: true };

export const TEXT_MODES = [
  "text-typing-reaches-the-room-once",
  "text-keys-while-the-page-loads-again",
  "text-files-go-in-at-the-caret",
  "text-comments-and-their-keys",
  "text-commenter-after-an-editor",
  "text-bars-keys-and-escape",
  "text-viewer-words-pan-and-full-screen",
  "text-context-carets-and-presses",
  "text-agent-at-work-and-the-pill",
] as const;
export type TextMode = (typeof TEXT_MODES)[number];

/** What each history shows, if frame.ts is right. */
export const TEXT_EXPECTED: Record<TextMode, Record<string, unknown>> = {
  "text-typing-reaches-the-room-once": {
    heldKeys: [true, true, 0, 1],
    parts: [
      // (In any order: the "/" menu's mounts once its script is in, and its menu has a z-index of its own.)
      ["erga-caret", "erga-comments", "erga-controls", "erga-slash", "erga-undo-status"],
      ["stylesheet", "https://pages.example.com/erga/fonts.css"],
      "12px",
      ["14px", "24px"],
      "true",
    ],
    typed: [true, true, true, [3, ["saving"]], ["ergaedit"]],
    between: [true, true, ["ergaedit", { remote: true, undo: false }, "ergaedit"]],
    undone: [true, true, true, ["ergaedit", { remote: false, undo: true }], "Undo. Removed “?”."],
    redone: [true, true, ""],
    selected: ["Oh", 1, 1, "notes/index.html"],
  },
  "text-keys-while-the-page-loads-again": {
    asked: [0, true, false],
    handed: [[{ type: "erga-reload", reason: "render" }], "notes/index.html", [held("a")], true, true, "ep-t2", true, -10],
    left: [[held("a"), held("b")], true],
    once: true,
    came: [true, true, false, "true"],
    view: [1, 100],
    focused: [1, 2, 2],
    undo: [true, true, true],
    refused: [false, true, true, true],
    privateAlert: [true, "Show typed text", false],
    overflow: ["abc", "d", true, true],
  },
  "text-files-go-in-at-the-caret": {
    inWord: [true, [[[["files/spec-2.pdf", null]], false]], 0],
    picture: [true, [[["images/drop.png", null]], false]],
    gone: [true, 2, [["The file wasn't added", "The text where the file was dropped changed meanwhile. Drop it again.", "upload"]]],
    pasted: [true, [[["files/pasted.pdf", null]], false]],
    menus: [["image"], ["heading"], ["image"]],
    picked: [true, [[["images/pick.png", null]], false], 1, true, 1, 2, 4, 1],
    inRoom: true,
    late: [3, 4, ["The file wasn't added", "The page is loading again. Drop or paste the file again in a moment.", "upload"], true],
  },
  "text-comments-and-their-keys": {
    asked: [["list", 1]],
    shown: [["Bob", "cy", "dee"], [], ["Bob", "cy", "dee"]],
    again: [1, 2, 1],
    keys: [true, "Select the text to comment on, then press Comment.", null, false, null, false, null, true, ["add", "Hello", true]],
    waits: [false, true],
    escape: [true, null, ["true", 1], 1, [["add", "Hello", true], null], [null, 0]],
    tags: [
      ["add", "@agent", true, true],
      null,
      true,
      null,
      null,
      null,
      ["add", "@agent", true, true],
      true,
      true,
      ["add", "@agent", true, true],
      true,
      ["add", "@agent", true, true],
      true,
    ],
    off: [0, 0, 0],
    loadedHidden: [0, 1],
  },
  "text-commenter-after-an-editor": {
    asEditor: [["erga-caret", "erga-comments", "erga-controls", "erga-slash", "erga-undo-status"], 0, false],
    asCommenter: [["erga-comments"], 1, true, 0, true, true, null],
    commenting: [["Bob"], true, 1, 0, false, ["add", "World", true], 0],
  },
  "text-bars-keys-and-escape": {
    press: [[false, false, true, true], true, false, true, false, true, false, false],
    link: [
      false,
      [false, false, true, true],
      false,
      true,
      [false, false, true, true],
      true,
      [false, true, false, true],
      "erga-controls",
      [false, false, true, true],
    ],
    caretLink: [[false, false, false, true], true, [true, false, true, true], ["true", 1]],
    menu: [[false, false, true, false], true, [false, false, true, true], ["true", 1], true, ["true", 1], [null, 0]],
    app: [true, false, true],
    slash: [["true", 1], "heading", true, "list", true, null, ["true", 1], true],
    said: ["Nothing to undo — another edit replaced your last change.", 0, 0],
  },
  "text-viewer-words-pan-and-full-screen": {
    room4: [["true", 1], "12px", ["14px", "24px"], "30px", "0px", "0px", "0px", ["403px", "5px"], ["", ""], ["", "12px"], ["", ""]],
    pan: [2, 0, [[-248, 0]], 1, [28, 0], 2, 2, 2],
    full: [
      [null, 0],
      ["true", 1],
      ["true", 1],
      ["true", 1],
    ],
  },
  "text-context-carets-and-presses": {
    throttle: [1, true, false, 1, 2, true, 2, 4, true, 4, 1, 0],
    carets: [1, "Bob", 1, true, true, true],
    used: [0, 1001, 1001, 1001],
  },
  "text-agent-at-work-and-the-pill": {
    elsewhere: [1, null],
    waits: [1, "Page changes will show when Agent finishes · Refresh now", 2, null],
    now: [2, true, 2, 3, null],
    cancelled: [3, null, 4, false, null],
  },
};

/** One history, on a page of its own: what it shows. */
export async function playText(mode: TextMode, timers: Timers): Promise<Record<string, unknown>> {
  return JSON.parse(JSON.stringify(await play(mode, timers)));
}

async function play(mode: TextMode, timers: Timers): Promise<Record<string, unknown>> {
  const html = mode === "text-bars-keys-and-escape" ? LINK_HTML : TEXT_HTML;
  const s = await makeStage(timers, html, { text: true });
  try {
    const h = () => s.harness;
    const told = (type: string) => h().told(type);
    const at = (text: string, of = h().shown()!) => of.indexOf(text);
    /** The caret of the page's person, as the room shows it to the others: its place in the room's text. */
    const caretInRoom = (room: Y.Doc) => {
      const c = s.presence()?.cursor;
      const abs = c && Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(c.anchor), room);
      return abs ? abs.index : null;
    };
    /** What the page's own scripts heard on the window since the last time. */
    const heard = () =>
      h()
        .events.splice(0)
        .filter((e) => e.type !== "erga-editing")
        .map((e) => e.detail ?? e.type);
    /** The waits of a reload end: the room has the page's edits. */
    const settle = async () => {
      for (let i = 0; i < 4; i++) await s.elapse(300);
    };
    await loadFrame();

    if (mode === "text-typing-reaches-the-room-once") {
      const room = makeServerDoc("ep-t1", { [PAGE]: TEXT_HTML });
      // The keys typed before the editor was up (the page's first script held them) go in first, at the caret.
      const port = await s.boot(room, "ep-t1", {}, [held("O"), held("h")]);
      await s.sync(port, room);
      const A = TEXT_HTML.replace("Title", "OhTitle");
      const heldKeys = [h().shown() === A, textOf(room) === A, h().held.length, h().letGo];
      // The editor's own parts are on the page, over the viewer's alerts and clear of its button; the text has the focus.
      // (The "/" menu's once its script is in, just after the editor's: templates/shared/text/ui/text.ts.)
      for (let i = 0; i < 50 && !h().html.children.some((c) => c.localName === "erga-slash"); i++)
        await new Promise((r) => setImmediate(r));
      const fonts = h().doc.head.children.find((c) => c.localName === "link") as unknown as { rel: string; href: string } | undefined;
      const parts = [
        h()
          .html.children.map((c) => c.localName)
          .filter((n) => n.startsWith("erga-"))
          .sort(),
        [fonts?.rel, fonts?.href],
        h().part("erga-controls", "c")?.style["--lift"],
        [h().part("erga-controls", "dock-row")?.style.paddingLeft, h().part("erga-controls", "dock-row")?.style.paddingRight],
        h().doc.body.getAttribute("contenteditable"),
      ];
      heard();
      const mark = () => [told("erga-activity").length, told("erga-save").map((m) => m.at)];

      // A letter typed at the end of a paragraph: on the page, in the room one time, and the others see the caret after it.
      h().caret(at("Hello") + 5);
      h().type("!");
      await s.sync(port, room);
      h().flushRafs();
      await s.sync(port, room);
      const B = A.replace("Hello", "Hello!");
      const typed = [h().shown() === B, textOf(room) === B, caretInRoom(room) === at("Hello!") + 6, mark(), heard()];
      // Someone writes before it meanwhile: the next letter goes where the caret is, after the first.
      remote(port, room, () => textAt(room, PAGE)!.insert(at("Hello!", textOf(room)), "Oh, "));
      await s.elapse(600);
      h().type("?");
      await s.sync(port, room);
      const C = B.replace("Hello!", "Oh, Hello!?");
      const between = [h().shown() === C, textOf(room) === C, heard()];
      // Undo (the platform's key, not the other one) takes back this person's letter alone; redo puts it back.
      h().key("z", OTHER);
      const notUndone = h().shown() === C;
      h().key("z", MOD);
      await s.sync(port, room);
      const announcement = () => h().html.children.find((c) => c.localName === "erga-undo-status")?.textContent;
      const undone = [notUndone, h().shown() === C.replace("?", ""), textOf(room) === h().shown(), heard(), announcement()];
      h().key("z", { ...MOD, shift: true });
      await s.sync(port, room);
      const redone = [h().shown() === C, textOf(room) === C, announcement()];
      // The viewer hears what is selected, with its line, for the agent's context.
      await s.elapse(150);
      h().caret(at("Oh, "), at("Oh, ") + 2);
      await s.elapse(150);
      const context = told("erga-context").at(-1)?.context;
      const selected = [context?.selected, context?.line, context?.endLine, told("erga-context").at(-1)?.path];
      await s.word("view");
      return { heldKeys, parts, typed, between, undone, redone, selected };
    }

    if (mode === "text-files-go-in-at-the-caret") {
      const room = makeServerDoc("ep-t3", { [PAGE]: TEXT_HTML, "files/Spec.pdf": "x" });
      const port = await s.boot(room, "ep-t3");
      h().layout();
      const page = () => h().frame()!.page!;
      const uploads = () => told("erga-upload").map((m) => [m.files.map((f: any) => [f.path, f.noPlace]), "point" in m]);
      const alerts = () => told("erga-alert").map((m) => [m.alert.title, m.alert.detail, m.alert.source]);
      const link = (path: string, name: string) => `<a href="../${path}">${name}</a>`;
      const img = (path: string, name: string) =>
        `<p style="text-align: center"><img style="max-width: 100%; height: auto" src="../${path}" width="320" height="200" alt="${name}"></p>`;

      // A file dropped in a word goes in there, as a link by its address from this page: also when this person
      // types before it while the file is read.
      h().caretPoint = page().domAtPos(at("Hello") + 2);
      s.dropOn("spec.pdf", "application/pdf");
      h().caret(at("Hello"));
      h().type("x");
      await flushMicrotasks(20);
      const A = TEXT_HTML.replace("Hello", `xHe${link("files/spec-2.pdf", "spec-2.pdf")}llo`);
      const inWord = [h().shown() === A, uploads(), alerts().length];
      // A picture dropped on the lower half of a paragraph goes in after it, in a paragraph of its own, with its size.
      h().caretPoint = page().domAtPos(at("World") + 1);
      s.dropOn("drop.png", "image/png", { x: 20, y: 85 });
      await flushMicrotasks(20);
      const B = A.replace("World</p>", `World</p>\n${img("images/drop.png", "drop.png")}`);
      const picture = [h().shown() === B, uploads().at(-1)];
      // Someone takes the paragraph out while the file is read: it has no place any more, and an alert says so.
      h().caretPoint = page().domAtPos(at("Title") + 1);
      s.dropOn("late.pdf", "application/pdf");
      remote(port, room, () => textAt(room, PAGE)!.delete(at("<h1>", textOf(room)), "<h1>Title</h1>".length));
      await flushMicrotasks(20);
      const C = B.replace("<h1>Title</h1>", "");
      const gone = [h().shown() === C, uploads().length, alerts()];

      // A file pasted goes in at the caret. Where the text there can't take it (the page's script wrote over the
      // paragraph: it is not the text's any more), it has no place on the page, and goes to the document's files
      // all the same.
      const paste = (name: string) =>
        h().fireDoc("paste", { clipboardData: { getData: () => "", files: [new File(["x"], name, { type: "application/pdf" })] } });
      h().caret(at("World") + 5);
      paste("pasted.pdf");
      await flushMicrotasks(20);
      const D = C.replace("World", `World${link("files/pasted.pdf", "pasted.pdf")}`);
      const pasted = [h().shown() === D, uploads().at(-1)];
      // "/" in a new paragraph opens the menu of blocks; the letters after it choose. "Image" asks the person for
      // files, which go in there as dropped ones do; any other block asks for none.
      const menu = () => {
        const list = h().part("erga-slash", "menu")!;
        return list.hidden ? null : list.children.map((li) => li.dataset.kind);
      };
      const pick = (...names: string[]) => {
        const input = h().pickers.at(-1) as unknown as { files: File[] } & EventTarget;
        input.files = names.map((n) => new File(["x"], n, { type: "image/png" }));
        input.dispatchEvent(new Event(names.length ? "change" : "cancel"));
      };
      const slash = async (letters: string) => {
        h().caret(at("pasted.pdf</a>") + "pasted.pdf</a>".length);
        h().key("Enter");
        h().type(`/${letters}`);
        h().flushRafs();
        const shown = menu();
        h().key("Enter");
        await flushMicrotasks(20);
        return shown;
      };
      const menus = [await slash("im")];
      pick("pick.png");
      await flushMicrotasks(20);
      const E = D.replace("pasted.pdf</a></p>", `pasted.pdf</a></p>\n<p>${img("images/pick.png", "pick.png").slice(30)}`);
      const picked = [h().shown() === E, uploads().at(-1), h().pickers.length];
      menus.push(await slash("he"));
      const F = E.replace("pasted.pdf</a></p>", "pasted.pdf</a></p>\n<h2></h2>");
      picked.push(h().shown() === F, h().pickers.length);
      // (No file chosen: nothing goes in, the viewer hears of none, and no alert is raised.)
      h().key("z", MOD);
      menus.push(await slash("im"));
      pick();
      await flushMicrotasks(20);
      const G = h().shown();
      picked.push(h().pickers.length, uploads().length, alerts().length);
      await s.sync(port, room);
      const inRoom = textOf(room) === G;
      // Files chosen while the page loads again (a script came meanwhile) have nowhere to go in: an alert says so.
      h().key("z", MOD);
      await slash("im");
      remote(port, room, () => textAt(room, PAGE)!.insert(at("</body>", textOf(room)), SCRIPT));
      await flushMicrotasks(20);
      pick("late.png");
      await flushMicrotasks(20);
      const late = [h().pickers.length, uploads().length, alerts().at(-1), h().frame()!.reloading];
      await s.word("view");
      return { inWord, picture, gone, pasted, menus, picked, inRoom, late };
    }

    /** The people the room knows, a thread on a word of the page, and what the comments show. */
    const people = (room: Y.Doc) =>
      room.transact(() => {
        authors(room).set("101", { user: "bob", name: "Bob", kind: "person", color: "#111111" });
        authors(room).set("102", { user: "cy", name: "Cy, via their agent", kind: "agent", color: "#222222", via: "their agent" });
      });
    const thread = (room: Y.Doc, id: string, by: string, word: string) => {
      const from = at(word, textOf(room));
      const anchor = anchorToJSON(anchorOf(textAt(room, PAGE)!, from, from + word.length)!);
      return { id, quote: word, anchor, created_by: by, comments: [{ id: `${id}-1`, by, text: `On ${word}`, at: "2026-01-01T00:00:00Z" }] };
    };
    const ops = () => told("erga-comment-op");
    /** The viewer's answer to the page's last question for the comments. */
    const list = async (threads: unknown[]) => {
      s.say({ type: "erga-comment-op-answer", id: ops().at(-1)!.id, ok: true, result: { threads } });
      await flushMicrotasks(20);
      h().flushRafs();
    };
    const cards = () =>
      h()
        .part("erga-comments")!
        .querySelectorAll(".th")
        .map((c) => c.querySelector(".nm")?.textContent);
    const boxes = () => told("erga-comment-box").map((m) => m.box && [m.box.act, m.box.anchor.quote, !!m.box.focus]);
    const inText = () => [h().doc.body.getAttribute("contenteditable"), h().doc.getSelection().rangeCount];
    const notesOnPage = () => h().html.children.filter((c) => c.localName === "erga-note").length;
    const note = () => {
      const el = h().part("erga-controls", "note")!;
      return el.hidden ? null : el.textContent;
    };

    if (mode === "text-comments-and-their-keys") {
      const room = makeServerDoc("ep-t5", { [PAGE]: TEXT_HTML });
      people(room);
      const port = await s.boot(room, "ep-t5");
      // The page asks the viewer for the comments, and shows each with its person's name as the room knows it (an
      // agent's name is not its person's; a login that the room doesn't know stands for itself).
      const asked = ops().map((m) => [m.op, m.id]);
      await list([thread(room, "t1", "bob", "Hello"), thread(room, "t2", "cy", "World"), thread(room, "t3", "dee", "Title")]);
      const shown: unknown[] = [cards()];
      // The viewer's word hides them and shows them; a word that is none breaks nothing.
      s.say({ type: "erga-comments", show: false });
      h().flushRafs();
      shown.push(cards());
      s.say({ type: "erga-comments", show: true });
      s.say(null);
      s.say({ type: 5 });
      h().flushRafs();
      shown.push(cards());
      // The room says that the comments changed (and not with any other word): the page asks again.
      port.deliver({ type: "text", data: `{"type":"other"}` });
      const again = [ops().length];
      port.deliver({ type: "text", data: `{"type":"comments"}` });
      again.push(ops().length);
      await list([thread(room, "t1", "bob", "Hello")]);
      again.push(cards().length);

      // ⌘⌥M (the platform's key) starts a comment on the selection: the viewer draws its box, and has the keys.
      // With nothing selected, the editor's note says what to do.
      h().caret(at("Hello"));
      const keys = [h().key("m", { ...MOD, alt: true, code: "KeyM" }).defaultPrevented, note(), boxes().at(-1)];
      h().caret(at("Hello"), at("Hello") + 5);
      keys.push(h().key("m", { ...OTHER, alt: true, code: "KeyM" }).defaultPrevented, boxes().at(-1));
      keys.push(h().key("m", { ...MOD, alt: true, shift: true, code: "KeyM" }).defaultPrevented, boxes().at(-1));
      // (The Option key changes the letter: the key's place counts.)
      keys.push(h().key("µ", { ...MOD, alt: true, code: "KeyM" }).defaultPrevented);
      h().flushRafs();
      keys.push(boxes().at(-1));
      // The style bar waits while the comment's box has the keys.
      const bar = () => h().part("erga-controls", "fmt")!.hidden;
      const waits = [bar()];
      h().doc.setFocused(false);
      h().fireDoc("selectionchange", { cancelable: false });
      h().flushRafs();
      waits.push(bar());
      h().doc.setFocused(true);
      // Escape closes the comment first, and the text keeps the focus; the viewer's own cancel does the same.
      const focus = h().win.focusCalls;
      const escape: unknown[] = [h().key("Escape").defaultPrevented];
      h().flushRafs();
      escape.push(boxes().at(-1), inText(), h().win.focusCalls - focus);
      h().key("µ", { ...MOD, alt: true, code: "KeyM" });
      h().flushRafs();
      s.say({ type: "erga-comment-cancel", card: "" });
      h().flushRafs();
      escape.push(boxes().slice(-2));
      // (Nothing open: Escape takes the focus off the text.)
      h().key("Escape");
      escape.push(inText());

      // "@agent" typed in the text starts a comment on the tag itself: the viewer's box has the keys and starts with
      // the tag (the page says `tag`, never text), and its quote is the tag. The viewer's cancel leaves the text as
      // typed. A tag whose last letter alone is typed, onto letters that stood there, starts none. Sent, the tag stays
      // in the text, alone on its line too.
      const tagBox = () => {
        const b = told("erga-comment-box").at(-1)!.box;
        return b && [b.act, b.anchor.quote, !!b.focus, b.tag];
      };
      const typed = async (text: string) => {
        h().type(text);
        await flushMicrotasks(20);
        h().flushRafs();
        return tagBox();
      };
      h().click(at("Hello") + 5);
      const tags: unknown[] = [await typed(" @agent")];
      s.say({ type: "erga-comment-cancel", card: "" });
      h().flushRafs();
      tags.push(tagBox(), h().shown()!.includes(">Hello @agent</p>"));
      // The tag is whole at the caret still: someone else's edit, and a letter deleted after it, start nothing.
      await s.sync(port, room);
      remote(port, room, () => textAt(room, PAGE)!.insert(at("Title", textOf(room)), "A "));
      await flushMicrotasks(20);
      h().flushRafs();
      tags.push(tagBox());
      h().type("s");
      h().key("Backspace");
      tags.push(await typed(""));
      h().caret(at("World"));
      h().caret(at("Hello @agent") + 12);
      h().key("Backspace");
      tags.push(await typed("t"));
      h().caret(at("World") + 5);
      tags.push(await typed(" @agent"));
      s.say({ type: "erga-comment-sent", card: "", text: "@agent shorter" });
      h().flushRafs();
      tags.push(h().shown()!.includes(">World @agent</p>"), h().shown()!.includes(">Hello @agent</p>"));
      s.say({ type: "erga-comment-answered", card: "", action: "add", thread: thread(room, "t4", "ada", "World") });
      h().key("Escape");
      h().flushRafs();
      // A tag that someone changed before its comment went is no tag: its letters stay.
      h().click(at("Title") + 5);
      tags.push(await typed(" @agent"));
      await s.sync(port, room);
      remote(port, room, () => textAt(room, PAGE)!.insert(at("@agent</h1>", textOf(room)) + 3, "X"));
      await flushMicrotasks(20);
      s.say({ type: "erga-comment-sent", card: "", text: "@agent a subtitle" });
      h().flushRafs();
      tags.push(h().shown()!.includes(">A Title @agXent</h1>"));
      s.say({ type: "erga-comment-answered", card: "", action: "add", thread: thread(room, "t5", "ada", "Title") });
      h().key("Escape");
      h().flushRafs();
      h().click(at("World") + 5);
      h().key("Enter");
      tags.push(await typed("@agent"));
      s.say({ type: "erga-comment-sent", card: "", text: "@agent an intro" });
      h().flushRafs();
      tags.push(h().shown()!.includes(">@agent"));
      s.say({ type: "erga-comment-cancel", card: "" });
      h().key("Escape");
      h().flushRafs();

      // Out of the editor, the comments are off the page, and the room's word asks for nothing.
      await s.word({ mode: "standby" });
      const n = ops().length;
      port.deliver({ type: "text", data: `{"type":"comments"}` });
      s.say({ type: "erga-comments", show: false });
      const off = [h().html.children.filter((c) => c.localName.startsWith("erga-")).length, ops().length - n];
      // (Back in, they are hidden: the viewer's last word holds.)
      await s.word({});
      h().flushRafs();
      await list([thread(room, "t1", "bob", "Hello")]);
      off.push(cards().length);
      await s.word("view");

      // A page that the viewer loaded with the comments hidden shows none, until its word.
      await s.next(textOf(room), true, (w) => {
        w.__ergaReader.comments = { show: false };
      });
      await s.boot(room, "ep-t5");
      await list([thread(room, "t1", "bob", "Hello")]);
      const loadedHidden = [cards().length];
      s.say({ type: "erga-comments" });
      h().flushRafs();
      loadedHidden.push(cards().length);
      await s.word("view");
      return { asked, shown, again, keys, waits, escape, tags, off, loadedHidden };
    }

    if (mode === "text-commenter-after-an-editor") {
      // The person edits, leaves the editor, and comes back as someone who may only comment: no caret, no bars and
      // no "/" menu of the text editor's are left on the page; the comments are, with their button.
      const room = makeServerDoc("ep-t6", { [PAGE]: TEXT_HTML });
      people(room);
      const port = await s.boot(room, "ep-t6");
      const parts = () =>
        h()
          .html.children.map((c) => c.localName)
          .filter((n) => n.startsWith("erga-") && n !== "erga-note")
          .sort();
      const asEditor = [parts(), told("erga-commenting").length, h().frame()!.page!.readOnly];
      await s.word({ mode: "standby" });
      const focus = h().win.focusCalls;
      await s.word({ comment: true } as never);
      h().flushRafs();
      await s.sync(port, room);
      const asCommenter = [parts(), told("erga-commenting").length, h().frame()!.page!.readOnly, h().win.focusCalls - focus];
      // (A key typed changes nothing; its caret is not shown to the others.)
      h().caret(at("Hello") + 5);
      h().type("!");
      h().flushRafs();
      await s.sync(port, room);
      asCommenter.push(h().shown() === TEXT_HTML, textOf(room) === TEXT_HTML, s.presence()?.cursor ?? null);
      await list([thread(room, "t1", "bob", "Hello")]);
      // The Comment button is at the selection; with nothing selected, a note on the page says what to do, for a
      // few seconds (there are no controls to say it).
      const button = () => h().part("erga-comments", "cbtn")!.hidden;
      const commenting: unknown[] = [cards(), button()];
      h().doc.getSelection().removeAllRanges();
      h().part("erga-comments", "cbtn")!.click();
      commenting.push(notesOnPage());
      await s.elapse(5000);
      commenting.push(notesOnPage());
      h().caret(at("World"), at("World") + 5);
      h().flushRafs();
      commenting.push(button());
      h().part("erga-comments", "cbtn")!.click();
      h().flushRafs();
      commenting.push(boxes().at(-1), notesOnPage());
      await s.word("view");
      return { asEditor, asCommenter, commenting };
    }

    if (mode === "text-bars-keys-and-escape") {
      const room = makeServerDoc("ep-t7", { [PAGE]: LINK_HTML });
      const port = await s.boot(room, "ep-t7");
      const part = (id: string) => h().part("erga-controls", id)!;
      const bars = () => [part("fmt").hidden, part("style").hidden, part("link").hidden, part("types").hidden];
      const frame = () => (h().flushRafs(), bars());
      // A notice of the editor's shows in its controls: this person's one letter is in text that someone took out,
      // and there is nothing of theirs to undo.
      h().click(at("Title") + 5);
      h().type("X");
      await s.sync(port, room);
      remote(port, room, () => textAt(room, PAGE)!.delete(at("TitleX", textOf(room)), 6));
      await flushMicrotasks(20);
      h().key("z", MOD);
      const said = [note(), notesOnPage(), told("erga-alert").length];
      const gone = LINK_HTML.replace("Title", "");
      // Text selected: the style bar shows. A press on the page hides it until the press ends (a mouse's, a
      // finger's); a press on the editor's own controls leaves it.
      h().caret(at("Hello"), at("Hello") + 5);
      const press: unknown[] = [frame()];
      for (const up of ["mouseup", "pointerup", "pointercancel"]) {
        h().fireDoc("pointerdown", { target: h().doc.body });
        press.push(frame()[0]);
        h().fireDoc(up);
        press.push(frame()[0]);
      }
      h().fireDoc("pointerdown", { target: h().html.children.find((c) => c.localName === "erga-controls") });
      press.push(frame()[0]);
      h().fireDoc("mouseup");
      h().flushRafs();
      // ⌘⇧K (the platform's key, with no Option) opens the link bar on the selection, and its field has the keys.
      // (⌘K alone is the viewer's.)
      const link: unknown[] = [h().key("K", { ...OTHER, shift: true }).defaultPrevented, frame()];
      link.push(h().key("K", { ...MOD, shift: true, alt: true }).defaultPrevented, h().key("k", MOD).defaultPrevented, frame());
      link.push(h().key("K", { ...MOD, shift: true }).defaultPrevented);
      await s.elapse(300);
      link.push(frame(), h().doc.activeElement?.localName);
      part("link").querySelector("[data-link=close]")!.click();
      h().flushRafs();
      await s.elapse(300);
      link.push(frame());
      // The caret in a link: its link bar shows. Escape closes it first, and the caret stays in the text.
      h().click(at("link") + 2);
      const caretLink: unknown[] = [frame()];
      caretLink.push(h().key("Escape").defaultPrevented, frame(), inText());
      // The menu of text types is open: Escape closes it first, and the bar stays. ⌘Escape is not the editor's.
      // With nothing open, Escape takes the focus off the text (the page's own keys work).
      h().caret(at("Hello"), at("Hello") + 5);
      h().flushRafs();
      part("type").click();
      const menu: unknown[] = [frame()];
      menu.push(h().key("Escape").defaultPrevented, frame(), inText());
      menu.push(h().key("Escape", MOD).defaultPrevented, inText());
      h().key("Escape");
      menu.push(inText());
      // The viewer's own shortcuts are not the page's: the editor leaves them (the page's first script passes them on).
      const app = [h().key("s", MOD).defaultPrevented, h().key("s", OTHER).defaultPrevented, h().shown() === gone];
      // The "/" menu has its own keys while it is open: the arrows choose, Escape closes it and leaves the "/".
      h().click(at("ld</p>") + 2);
      h().key("Enter");
      h().type("/");
      h().flushRafs();
      const chosen = () => {
        const on = h().part("erga-slash", "menu")!;
        return on.hidden ? null : on.querySelector(".on")?.dataset.kind;
      };
      const slash: unknown[] = [inText(), chosen()];
      slash.push(h().key("ArrowDown").defaultPrevented, chosen());
      slash.push(h().key("Escape").defaultPrevented, chosen(), inText(), h().shown()!.includes("<p>/</p>"));
      await s.word("view");
      return { press, link, caretLink, menu, app, slash, said };
    }

    if (mode === "text-viewer-words-pan-and-full-screen") {
      const room = makeServerDoc("ep-t8", { [PAGE]: TEXT_HTML });
      // (Full screen before the editor is on the page counts for nothing.)
      s.say({ type: "erga-full", on: true });
      await s.boot(room, "ep-t8");
      const lift = () => h().part("erga-controls", "c")!.style["--lift"];
      const pads = () => [
        h().part("erga-controls", "dock-row")!.style.paddingLeft,
        h().part("erga-controls", "dock-row")!.style.paddingRight,
      ];
      // How much of the window's bottom the viewer's alerts and its button take: the controls stay clear of them.
      const room4 = [inText(), lift(), pads()];
      for (const notes of [30, -5, "9", 0]) {
        s.say({ type: "erga-notes", notes });
        room4.push(lift());
      }
      for (const corners of [[399, 1], [400, -1], ["7", 8], 5]) {
        s.say({ type: "erga-corners", corners });
        room4.push(pads());
      }
      // Zoomed in, only part of the page shows across: a key that moves the caret out of it brings the page across
      // (px of the screen); a click's caret, and one in sight, move nothing.
      const pans = () => told("erga-pan").map((m) => [m.dx, m.dy]);
      const zoomed = (zoom: number, left: number, right: number) => s.say({ type: "erga-zoomed", zoom, shows: { left, right } });
      const arrow = (to: number) => {
        h().fireDoc("keydown", { key: "ArrowRight" });
        h().caret(to);
      };
      zoomed(1.5, 100, 600);
      zoomed(2, 100, 600);
      h().caret(at("Hello") + 1);
      const pan: unknown[] = [h().frame()!.zoom, pans().length];
      arrow(at("Hello") + 2);
      pan.push(pans());
      zoomed(2, -500, 600);
      arrow(at("Hello") + 3);
      pan.push(pans().length);
      zoomed(2, -500, 10);
      arrow(at("Hello") + 4);
      pan.push(pans().at(-1));
      // (The focus in a page's own editor, in a shadow root: that editor brings the page across, this one never.)
      const focus = h().doc.activeElement;
      h().doc.activeElement = h().html.children.find((c) => c.shadowRoot)!;
      arrow(at("Hello") + 5);
      pan.push(pans().length);
      h().doc.activeElement = focus;
      // (A while after the key, the caret's move is not the key's.)
      await s.elapse(300);
      h().caret(at("Hello") + 1);
      pan.push(pans().length);
      zoomed(1, 100, 600);
      arrow(at("Hello") + 2);
      pan.push(pans().length);
      // The page went full screen under the editor (the editor stops for it): back in, the text is left, as after
      // Escape. The next time, the text has the focus again.
      const full: unknown[] = [];
      for (const on of [true, false]) {
        s.say({ type: "erga-full", on });
        await s.word({ mode: "standby" });
        await s.word({});
        h().flushRafs();
        full.push(inText());
        await s.word({ mode: "standby" });
        await s.word({});
        h().flushRafs();
        full.push(inText());
      }
      await s.word("view");
      return { room4, pan, full };
    }

    if (mode === "text-context-carets-and-presses") {
      const room = makeServerDoc("ep-t9", { [PAGE]: TEXT_HTML });
      const port = await s.boot(room, "ep-t9");
      h().layout();
      await s.sync(port, room);
      const contexts = () => told("erga-context").length;
      const column = () => told("erga-context").at(-1)!.context.near.column;
      const col = (pos: number) => pos + 1;
      // The viewer hears where the caret is at most every 150 ms, and the last place always; at once when the
      // window loses the focus.
      await s.elapse(150);
      const n = contexts();
      h().caret(at("Hello") + 1);
      const throttle: unknown[] = [contexts() - n, column() === col(at("Hello") + 1), "selected" in told("erga-context").at(-1)!.context];
      h().caret(at("Hello") + 2);
      h().caret(at("Hello") + 3);
      throttle.push(contexts() - n);
      await s.elapse(150);
      throttle.push(contexts() - n, column() === col(at("Hello") + 3));
      await s.elapse(150);
      throttle.push(contexts() - n);
      h().caret(at("Hello") + 4);
      h().caret(at("Hello") + 5);
      h().fireWin("blur");
      throttle.push(contexts() - n, column() === col(at("Hello") + 5));
      await s.elapse(150);
      throttle.push(contexts() - n);
      // (Out of the editor with a caret's place still to say: it is not said, also not back in.)
      await s.elapse(150);
      h().caret(at("Hello") + 1);
      h().caret(at("Hello") + 2);
      const m = contexts();
      await s.word({ mode: "standby" });
      h().flushRafs();
      await s.word({});
      h().flushRafs();
      const back = contexts();
      await s.elapse(150);
      throttle.push(back - m, contexts() - back);

      // The others' carets show on the page, each frame as they are; this person's caret is shown to them.
      const other = new Awareness(new Y.Doc());
      const rel = (pos: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(textAt(room, PAGE)!, pos));
      const peerAt = (pos: number) => {
        other.setLocalState({ user: BOB, cursor: { path: PAGE, anchor: rel(pos), head: null }, active: 1 });
        port.deliver(encodeAw(other, [other.clientID]));
      };
      const peers = () =>
        h()
          .html.querySelectorAll("erga-peer")
          .map((p) => [p.textContent, JSON.stringify(p.style)]);
      peerAt(at("Title"));
      h().flushRafs();
      const one = peers();
      peerAt(at("World"));
      h().flushRafs();
      const two = peers();
      const carets: unknown[] = [one.length, one[0]?.[0], two.length, JSON.stringify(one) !== JSON.stringify(two)];
      h().caret(at("World") + 2);
      h().flushRafs();
      await s.sync(port, room);
      carets.push(caretInRoom(room) === at("World") + 2);
      h().caret(at("Title") + 2);
      h().flushRafs();
      await s.sync(port, room);
      carets.push(caretInRoom(room) === at("Title") + 2);
      // (A frame that comes when the editor has stopped draws nothing, and breaks nothing.)
      h().caret(at("Title") + 3);
      peerAt(at("Hello"));
      await s.word({ mode: "standby" });
      h().flushRafs();
      await s.word({});
      h().flushRafs();

      // This person has another tab, used later: a press, a key or the focus here makes this tab the one they are
      // shown by.
      const mine = new Awareness(new Y.Doc());
      const active = async (by: () => void) => {
        await s.sync(port, room);
        const was = s.presence()!.active as number;
        mine.setLocalState({ user: ADA, tab: null, active: was + 1000 });
        port.deliver(encodeAw(mine, [mine.clientID]));
        by();
        await s.sync(port, room);
        return (s.presence()!.active as number) - was;
      };
      const used = [
        await active(() => {}),
        await active(() => h().fireDoc("pointerdown", { target: h().doc.body })),
        await active(() => h().fireDoc("keydown", { key: "Shift" })),
        await active(() => h().fireWin("focus")),
      ];
      await s.word("view");
      return { throttle, carets, used };
    }

    if (mode === "text-agent-at-work-and-the-pill") {
      // A file of the page changed (a script): the page must load again, but not while an agent works on this page.
      const room = makeServerDoc("ep-t10", { [PAGE]: TEXT_HTML, "notes/app.js": "1" });
      const port = await s.boot(room, "ep-t10");
      h().win.__ergaReader.applyFiles = undefined;
      const bots = [new Awareness(new Y.Doc()), new Awareness(new Y.Doc())];
      const bot = (i: number, busy: boolean, path?: string) => {
        bots[i].setLocalState({ user: BOT, busy, ...(path ? { cursor: { path, anchor: null, head: null } } : {}) });
        port.deliver(encodeAw(bots[i], [bots[i].clientID]));
      };
      const change = () => remote(port, room, () => textAt(room, "notes/app.js")!.insert(0, "/**/"));
      const pill = () => {
        const el = h().part("erga-controls", "refresh-pill")!;
        return el.hidden ? null : el.textContent;
      };
      const asked = () => told("erga-reload").length;
      const stop = async () => {
        s.say({ type: "erga-reload-stop" });
        await flushMicrotasks(16);
      };
      // An agent busy on another page is not waited for.
      bot(0, true, "other.html");
      change();
      await settle();
      const elsewhere = [asked(), pill()];
      await stop();
      // Two of the person's agents busy here: the pill names them one time, and the page waits.
      bot(0, true, PAGE);
      bot(1, true);
      change();
      await s.elapse(300);
      const waits: unknown[] = [asked(), pill()];
      // Out of the editor meanwhile, and back in when the agents are done: the next change shows at once.
      await s.word({ mode: "standby" });
      await s.elapse(300);
      bot(0, false);
      bot(1, false);
      await s.word({});
      h().flushRafs();
      change();
      await settle();
      waits.push(asked(), pill());
      await stop();
      // "Refresh now" on the pill shows the change without waiting, and the pill is gone for good.
      bot(0, true, PAGE);
      change();
      await s.elapse(300);
      const now: unknown[] = [asked(), pill() !== null];
      // The browser still owns the unfinished word. Even Refresh now must wait for confirmation or cancellation.
      h().caret(at("Hello") + 3);
      h().fireDoc("compositionstart", { data: "" });
      h().part("erga-controls", "refresh-pill")!.click();
      await settle();
      now.push(asked());
      h().fireDoc("compositionend", { data: "" });
      await settle();
      now.push(asked(), pill());
      await stop();
      // Leave and return before the 300 ms check. The old wait must not bring its button back.
      bot(0, true);
      change();
      await s.elapse(0);
      await s.word({ mode: "standby" });
      await s.word({});
      h().flushRafs();
      await s.elapse(300);
      const cancelled: unknown[] = [asked(), pill()];

      // A refresh waiting for a word is cancelled when the viewer stops a reload requested
      // meanwhile. Finishing the word must not restart that cancelled reload.
      change();
      await s.elapse(0);
      h().caret(at("Hello") + 3);
      h().fireDoc("compositionstart", { data: "" });
      h().part("erga-controls", "refresh-pill")!.click();
      h().frame()!.page!.render();
      await settle();
      await stop();
      h().fireDoc("compositionend", { data: "" });
      await settle();
      cancelled.push(asked(), h().frame()!.reloading, pill());
      await s.word("view");
      return { elsewhere, waits, now, cancelled };
    }

    // The page can't show a change in place (a script came): it loads again. The keys typed from then on are the
    // page's that comes: none is lost, none goes in twice. The reader was down the page, at "World".
    const room = makeServerDoc("ep-t2", { [PAGE]: TEXT_HTML });
    const port = await s.boot(room, "ep-t2");
    const carry = () => JSON.parse(h().storage.get(CARRY) ?? "null");
    h().caret(at("Hello") + 5);
    h().type("!");
    await s.sync(port, room);
    h().win.scrollY = 70;
    h().layout();
    h().caretPoint = h().frame()!.page!.domAtPos(at("World"));
    remote(port, room, () => textAt(room, PAGE)!.insert(at("</body>", textOf(room)), SCRIPT));
    await flushMicrotasks(20);
    // (It has asked for nothing yet: the room gets its edits first.)
    h().type("a");
    const asked = [told("erga-reload").length, h().frame()!.reloading, h().shown()!.includes("!a")];
    await settle();
    const first = carry();
    const handed = [told("erga-reload"), first.path, first.held, first.focus, first.state.doc === textOf(room), first.room.epoch];
    handed.push(first.view.pos === at("World"), first.view.top);
    // This page still shows while the next one loads: a key typed now goes with it too, when the viewer says so.
    h().type("b");
    s.say({ type: "erga-leave" });
    const left = [carry().held, h().shown() === first.state.doc];
    // (One time: what is typed after that, and the page going, change nothing of what it kept.)
    h().type("c");
    s.say({ type: "erga-leave" });
    h().fireWin("pagehide");
    const once = JSON.stringify(carry().held) === JSON.stringify(left[0]);

    // The page that comes, made from the room's text, where someone put a paragraph in meanwhile. It is not in
    // front yet, and takes the focus for its text all the same; the keys go in at the caret, in order, one time:
    // the ones that the page before held, then the one that this page's first script held.
    room.transact(() => textAt(room, PAGE)!.insert(at("<p id=", textOf(room)), "<p>New paragraph here</p>"));
    await s.next(textOf(room));
    h().doc.setFocused(false);
    h().layout();
    const port2 = await s.boot(room, "ep-t2", {}, [held("c")]);
    await s.sync(port2, room);
    const D = TEXT_HTML.replace("<p id=", "<p>New paragraph here</p><p id=")
      .replace("Hello", "Hello!abc")
      .replace("</body>", `${SCRIPT}</body>`);
    const came = [h().shown() === D, textOf(room) === D, h().storage.has(CARRY), h().doc.body.getAttribute("contenteditable")];
    // The reader's line is where it was: the page scrolls to it (it is two blocks further down now).
    const view = [h().placedCalls, h().scrolls[0]];
    const focused = [h().win.focusCalls];
    // (As the page shows, the browser gives it the focus: the text takes it then, one time.)
    h().doc.setFocused(true);
    h().fireWin("ergaplaced");
    focused.push(h().win.focusCalls);
    h().fireWin("ergaplaced");
    focused.push(h().win.focusCalls);
    // The undo history came too: the keys are a step of this person's, and the letter before them another.
    h().key("z", MOD);
    const undo = [h().shown() === D.replace("!abc", "!")];
    h().key("z", MOD);
    await s.sync(port2, room);
    undo.push(h().shown() === D.replace("!abc", ""), textOf(room) === h().shown());

    // A full tab must not replace the page or consume the key held while it waited to save.
    h().caret(at("World"));
    const before = textOf(room);
    h().win.sessionStorage.setItem = () => {
      throw new Error("full");
    };
    h().frame()!.page!.render();
    h().type("k");
    await settle();
    const refused = [h().frame()!.reloading, told("erga-reload").length === 0, h().shown() === before.replace("World", "kWorld")];
    h().key("z", MOD);
    refused.push(h().shown() === before);

    // A new script makes this page read-only. Its queued word can be shown locally but the
    // alert reaching the viewer (logged in full) must contain none of the word.
    remote(port2, room, () => textAt(room, PAGE)!.insert(at("</body>", textOf(room)), SCRIPT));
    await flushMicrotasks(20);
    h().type("orchard");
    await settle();
    const alerts = told("erga-alert");
    const privateAlert = [
      h().frame()!.page!.readOnly,
      alerts.at(-1)?.alert.actions?.[0]?.label,
      JSON.stringify(alerts).includes("orchard"),
    ];

    // The first snapshot fits with "a". When "b" won't fit too, the arriving page already
    // holds "c". Another document's reader in the same tab must get none of those keys.
    await s.next(textOf(room));
    await s.boot(room, "ep-t2");
    h().caret(at("World"));
    h().frame()!.page!.render();
    h().type("a");
    await settle();
    const peer = (pathname: string, key: string) => ({ location: { pathname }, __ergaReader: { keys: { held: [held(key)] } } });
    const other = peer(`/d/doc2/${PAGE}`, "d"),
      arriving = peer(h().win.location.pathname, "c");
    h().win.parent.frames = [h().win, other, arriving];
    h().win.sessionStorage.setItem = () => {
      throw new Error("full");
    };
    h().type("b");
    s.say({ type: "erga-leave" });
    const queued = arriving.__ergaReader.keys.held;
    const overflow: unknown[] = [
      [...carry().held, ...queued].map((k) => k.key).join(""),
      other.__ergaReader.keys.held.map((k) => k.key).join(""),
    ];
    const expected = textOf(room).replace("World", "abcWorld");
    await s.next(textOf(room));
    const port3 = await s.boot(room, "ep-t2", {}, queued);
    await s.sync(port3, room);
    overflow.push(h().shown() === expected, textOf(room) === expected);
    await s.word("view");
    return { asked, handed, left, once, came, view, focused, undo, refused, privateAlert, overflow };
  } finally {
    s.close();
  }
}
