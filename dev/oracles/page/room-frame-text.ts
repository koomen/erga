// The histories of the room frame's oracle (room-frame.ts) on a page whose text people type in: frame.ts with the text
// editor's half (templates/shared/text/ui/text.ts) on the page of room-frame-page.ts, a person at the keys. No law is
// defined here: room-frame.ts plays these with its own.

import * as Y from "yjs";
import { anchorOf, anchorToJSON } from "../../../contracts/page/anchors.ts";
import { authors, files } from "../../../document/model/content.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { CARRY, loadFrame, makeServerDoc, makeStage, PAGE, remote, textOf, type Timers } from "./room-frame-page.ts";
import { flushMicrotasks } from "./room-helpers.ts";

const TEXT_HTML = `<!doctype html><html><head></head><body><h1>Title</h1><p id="a">Hello</p><p id="b">World</p></body></html>`;
const SCRIPT = "<script>1</script>";
/** A key as the page's first script and the editor hold it. */
const held = (key: string) => ({ key, shift: false, alt: false, ctrl: false, meta: false });
/** The platform's own modifier (⌘ on a Mac, Ctrl elsewhere), and the other one. */
const MOD = isMac ? { meta: true } : { ctrl: true },
  OTHER = isMac ? { ctrl: true } : { meta: true };

export const TEXT_MODES = [
  "text-typing-reaches-the-room-once",
  "text-keys-while-the-page-loads-again",
  "text-files-go-in-at-the-caret",
  "text-comments-and-their-keys",
] as const;
export type TextMode = (typeof TEXT_MODES)[number];

/** What each history shows, if frame.ts is right. */
export const TEXT_EXPECTED: Record<TextMode, Record<string, unknown>> = {
  "text-typing-reaches-the-room-once": {
    heldKeys: [true, true, 0, 1],
    parts: [
      ["erga-controls", "erga-slash", "erga-comments", "erga-caret"],
      ["stylesheet", "https://pages.example.com/erga/fonts.css"],
      "12px",
      ["14px", "24px"],
      "true",
    ],
    typed: [true, true, true, [3, ["saving"]], ["ergaedit"]],
    between: [true, true, ["ergaedit", { remote: true, undo: false }, "ergaedit"]],
    undone: [true, true, true, ["ergaedit", { remote: false, undo: true }]],
    redone: [true, true],
    selected: ["Oh", 1, 1, "notes/index.html"],
  },
  "text-keys-while-the-page-loads-again": {
    asked: [0, true, false],
    handed: [
      [{ type: "erga-reload", reason: "render" }],
      "notes/index.html",
      [{ key: "a", shift: false, alt: false, ctrl: false, meta: false }],
      true,
      true,
      "ep-t2",
      true,
      -10,
    ],
    left: [
      [
        { key: "a", shift: false, alt: false, ctrl: false, meta: false },
        { key: "b", shift: false, alt: false, ctrl: false, meta: false },
      ],
      true,
    ],
    once: true,
    came: [true, true, false, "true"],
    view: [1, 100],
    focused: [1, 2, 2],
    undo: [true, true, true],
  },
  "text-comments-and-their-keys": {},
  "text-files-go-in-at-the-caret": {
    inWord: [true, [[[["files/spec-2.pdf", null]], false]], 0],
    picture: [true, [[["images/drop.png", null]], false]],
    gone: [true, 2, [["The file wasn't added", "The text where the file was dropped changed meanwhile. Drop it again.", "upload"]]],
    pasted: [true, [[["files/pasted.pdf", null]], false]],
    menus: [["image"], ["heading"], ["image"]],
    picked: [true, [[["images/pick.png", null]], false], 1, true, 1, 2, 4],
    inRoom: true,
    late: [3, 4, ["The file wasn't added", "The page is loading again. Drop or paste the file again in a moment.", "upload"], true],
  },
};

/** One history, on a page of its own: what it shows. */
export async function playText(mode: TextMode, timers: Timers): Promise<Record<string, unknown>> {
  return JSON.parse(JSON.stringify(await play(mode, timers)));
}

async function play(mode: TextMode, timers: Timers): Promise<Record<string, unknown>> {
  const s = await makeStage(timers, TEXT_HTML, { text: true });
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
      const fonts = h().doc.head.children.find((c) => c.localName === "link") as unknown as { rel: string; href: string } | undefined;
      const parts = [
        h()
          .html.children.map((c) => c.localName)
          .filter((n) => n.startsWith("erga-")),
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
      remote(port, room, () =>
        files(room)
          .get(PAGE)!
          .insert(at("Hello!", textOf(room)), "Oh, ")
      );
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
      const undone = [notUndone, h().shown() === C.replace("?", ""), textOf(room) === h().shown(), heard()];
      h().key("z", { ...MOD, shift: true });
      await s.sync(port, room);
      const redone = [h().shown() === C, textOf(room) === C];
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
      remote(port, room, () =>
        files(room)
          .get(PAGE)!
          .delete(at("<h1>", textOf(room)), "<h1>Title</h1>".length)
      );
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
      // (No file chosen: nothing goes in, and the viewer hears of none.)
      h().key("z", MOD);
      menus.push(await slash("im"));
      pick();
      await flushMicrotasks(20);
      const G = h().shown();
      picked.push(h().pickers.length, uploads().length);
      await s.sync(port, room);
      const inRoom = textOf(room) === G;
      // Files chosen while the page loads again (a script came meanwhile) have nowhere to go in: an alert says so.
      h().key("z", MOD);
      await slash("im");
      remote(port, room, () =>
        files(room)
          .get(PAGE)!
          .insert(at("</body>", textOf(room)), SCRIPT)
      );
      await flushMicrotasks(20);
      pick("late.png");
      await flushMicrotasks(20);
      const late = [h().pickers.length, uploads().length, alerts().at(-1), h().frame()!.reloading];
      await s.word("view");
      return { inWord, picture, gone, pasted, menus, picked, inRoom, late };
    }

    if (mode === "text-comments-and-their-keys") {
      const room = makeServerDoc("ep-t5", { [PAGE]: TEXT_HTML });
      room.transact(() => {
        authors(room).set("101", { user: "bob", name: "Bob", kind: "person", color: "#111111" });
        authors(room).set("102", { user: "cy", name: "Cy, via their agent", kind: "agent", color: "#222222", via: "their agent" });
      });
      const port = await s.boot(room, "ep-t5");
      const ops = () => told("erga-comment-op");
      const thread = (id: string, by: string, word: string) => {
        const from = at(word, textOf(room));
        const anchor = anchorToJSON(anchorOf(files(room).get(PAGE)!, from, from + word.length)!);
        return { id, quote: word, anchor, created_by: by, comments: [{ id: `${id}-1`, by, text: `On ${word}`, at: "2026-01-01T00:00:00Z" }] };
      };
      const cards = () =>
        h()
          .part("erga-comments")!
          .querySelectorAll(".th")
          .map((c) => c.querySelector(".nm")?.textContent);
      s.say({
        type: "erga-comment-op-answer",
        id: ops()[0].id,
        ok: true,
        result: { threads: [thread("t1", "bob", "Hello"), thread("t2", "cy", "World"), thread("t3", "dee", "Title")] },
      });
      await flushMicrotasks(20);
      h().flushRafs();
      console.log("cards", JSON.stringify(cards()), h().part("erga-comments")!.querySelectorAll("*").map((e) => e.localName + "." + e.className).join(" "));
      s.say({ type: "erga-comments", show: false });
      h().flushRafs();
      console.log("hidden", JSON.stringify(cards()));
      s.say({ type: "erga-comments", show: true });
      h().flushRafs();
      console.log("shown", JSON.stringify(cards()));
      port.deliver({ type: "text", data: `{"type":"other"}` });
      const n1 = ops().length;
      port.deliver({ type: "text", data: `{"type":"comments"}` });
      console.log("ops", n1, ops().length, JSON.stringify(ops()));
      // compose
      h().caret(at("Hello"));
      const k0 = h().key("m", { ...MOD, alt: true, code: "KeyM" });
      h().flushRafs();
      console.log("collapsed", k0.defaultPrevented, h().part("erga-controls", "note")?.textContent, h().part("erga-controls", "note")?.hidden, JSON.stringify(told("erga-comment-box")));
      h().caret(at("Hello"), at("Hello") + 5);
      const k1 = h().key("µ", { ...MOD, alt: true, code: "KeyM" });
      h().flushRafs();
      console.log("compose", k1.defaultPrevented, JSON.stringify(told("erga-comment-box")));
      const k2 = h().key("Escape");
      h().flushRafs();
      console.log("esc1", k2.defaultPrevented, JSON.stringify(told("erga-comment-box").at(-1)), h().doc.body.getAttribute("contenteditable"), h().doc.getSelection().rangeCount);
      const k3 = h().key("Escape");
      h().flushRafs();
      console.log("esc2", k3.defaultPrevented, h().doc.body.getAttribute("contenteditable"), h().doc.getSelection().rangeCount);
      await s.word("view");
      return {};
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
    remote(port, room, () =>
      files(room)
        .get(PAGE)!
        .insert(at("</body>", textOf(room)), SCRIPT)
    );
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
    room.transact(() =>
      files(room)
        .get(PAGE)!
        .insert(at("<p id=", textOf(room)), "<p>New paragraph here</p>")
    );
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
    await s.word("view");
    return { asked, handed, left, once, came, view, focused, undo };
  } finally {
    s.close();
  }
}
