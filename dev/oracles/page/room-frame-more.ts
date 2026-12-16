// More histories of the room frame's oracle (room-frame.ts) on a page whose text people type in: an agent's writing
// as it plays, the tab that goes with the reader's place, a page that takes the text editor no more, a device with
// no mouse, what the editor hears on a page whose own script keeps its presses and keys, and a page made from the text
// before an edit that the room has (the editor takes it as the shell served it, then the room's text). No law is defined
// here: room-frame.ts plays these with its own.

import * as Y from "yjs";
import { anchorOf, anchorToJSON } from "../../../contracts/page/anchors.ts";
import { Awareness } from "../../../contracts/room/yjs.ts";
import { authors, DocSet, introduce, textAt } from "../../../document/model/content.ts";
import type { Author } from "../../../shared/author.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { pageOf, sourceDigest } from "../../../shared/page-html.ts";
import {
  ADA,
  answer,
  BOT,
  CARRY,
  encodeAw,
  FakePort,
  loadFrame,
  type Mode,
  makeEditMode,
  makeServerDoc,
  makeStage,
  PAGE,
  remote,
  SHELL,
  textOf,
  type Timers,
  until,
} from "./room-frame-page.ts";
import { sizeOf } from "./input-sim.ts";
import { flushMicrotasks } from "./room-timers.ts";

const TEXT_HTML = `<!doctype html><html><head></head><body><h1>Title</h1><p id="a">Hello</p><p id="b">World</p></body></html>`;
const BOB: Author = { user: "bob", name: "Bob", kind: "person", color: "#111111" };
/** The platform's own modifier (⌘ on a Mac, Ctrl elsewhere). */
const MOD = isMac ? { meta: true } : { ctrl: true };

export const MORE_MODES = [
  "text-tag-before-comments",
  "text-comment-asked-before-comments",
  "text-a-selection-past-its-nodes-end",
  "text-an-agent-writes-as-typing",
  "text-the-tab-goes-with-the-readers-place",
  "text-a-page-takes-an-editor-of-its-own",
  "text-no-mouse-or-no-focus",
  "text-a-page-that-keeps-its-presses-and-keys",
  "text-a-page-made-from-the-text-before-the-rooms",
] as const;
export type MoreMode = (typeof MORE_MODES)[number];

/** What each history shows, if frame.ts is right. */
export const MORE_EXPECTED: Record<MoreMode, Record<string, unknown>> = {
  "text-tag-before-comments": { drafts: [0, 0, 0, 0, 0, 1, 1] },
  "text-comment-asked-before-comments": {
    asks: [
      [true, 2, ["add", "Hello", true], null],
      [true, 2, ["add", "Hello", true], null],
      [true, 2, ["add", "Hello", true], null],
      [true, 0, null, "Select the text to comment on, then press Comment."],
      [true, 1, null, null],
      [true, 1, null, null],
    ],
  },
  "text-a-selection-past-its-nodes-end": {
    steps: [
      [true, true, null, false, 29, 0],
      [true, true, [0, 15], true, 15, 0],
      [true, true, [3, 0], true, 0, 0],
    ],
    reload: [{ type: "erga-reload", reason: "render" }],
  },
  "text-an-agent-writes-as-typing": {
    person: [true, []],
    agent: [true, [[true, "Agent · writing", "Ada, via their agent · writing"]], 3, []],
  },
  "text-the-tab-goes-with-the-readers-place": {
    top: ["notes/index.html", true, null, "ep-m2"],
    down: [true, -10],
    came: [true, true, false, true, [{ type: "erga-reload", reason: "source-mismatch" }], true, [true, -10]],
    waits: [false, false, true],
    there: [true, "true", false, 0, [70]],
  },
  "text-a-page-takes-an-editor-of-its-own": {
    asText: [
      ["erga-caret", "erga-comments", "erga-controls", "erga-slash", "erga-undo-status"],
      [["https://pages.example.com/erga/fonts.css", true]],
      "true",
    ],
    between: [[], []],
    asOwn: [["erga-comments"], [], null, true],
    said: [false, ["Nothing to undo — another edit replaced your last change."], []],
  },
  "text-no-mouse-or-no-focus": {
    loads: [false, true],
    touch: [
      ["true", 0],
      ["true", 1],
    ],
    mouse: [
      ["true", 0],
      ["true", 1],
    ],
  },
  "text-a-page-that-keeps-its-presses-and-keys": {
    press: [true, false, true, false, true, false, true],
    used: [0, 1001, 1001, 1001],
    pan: [
      [-248, 0],
      [-28, 0],
    ],
    follows: ["151px 46px", "151px 36px", "151px 26px", "151px 21px"],
    letter: [true, ["add", "Hello"]],
    slash: [true, false],
    none: [1, true, 0, 0],
  },
  "text-a-page-made-from-the-text-before-the-rooms": {
    inPlace: [[["/d/doc1/notes/index.html", "number", SHELL]], true, true, [], 60],
    none: [[["/d/doc1/notes/index.html", "number", SHELL]], true, false, [{ type: "erga-reload", reason: "source-mismatch" }], 60],
    other: [[["/d/doc1/notes/index.html", "number", SHELL]], true, false, [{ type: "erga-reload", reason: "source-mismatch" }], 60],
    silent: [[["/d/doc1/notes/index.html", "number", SHELL]], true, false, [{ type: "erga-reload", reason: "source-mismatch" }], 60],
    late: [false, 1, false, true, true, 0],
    same: [0, true, 0],
  },
};

/** One history, on a page of its own: what it shows. */
export async function playMore(mode: MoreMode, timers: Timers): Promise<Record<string, unknown>> {
  return JSON.parse(JSON.stringify(await play(mode, timers)));
}

async function play(mode: MoreMode, timers: Timers): Promise<Record<string, unknown>> {
  const s = await makeStage(timers, TEXT_HTML, { text: true });
  try {
    const h = () => s.harness;
    const told = (type: string) => h().told(type);
    const at = (text: string, of = h().shown()!) => of.indexOf(text);
    /** The element of the page that shows the text at a place. */
    const elementAt = (pos: number) => h().frame()!.page!.domAtPos(pos)!.node.parentElement!;
    /** The editor's parts on the page, in any order: the "/" menu's and the comments' scripts come in their own time. */
    const parts = () =>
      h()
        .html.children.map((c) => c.localName)
        .filter((n) => n.startsWith("erga-") && n !== "erga-note")
        .sort();
    const inText = () => [h().doc.body.getAttribute("contenteditable"), h().doc.getSelection().rangeCount];
    /** Whether the page is at its port to the room, a while on. */
    const atPort = async (port: FakePort) => {
      for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r));
      return !!port.onmessage;
    };
    /** The page has loaded: it goes to the room, and the room answers. */
    const loaded = async (port: FakePort, room: DocSet, epoch: string) => {
      h().readyState = "complete";
      h().fireWin("load");
      await until(() => !!port.onmessage);
      answer(port, room, epoch);
      await flushMicrotasks(40);
      h().flushRafs();
    };
    await loadFrame();

    if (mode === "text-tag-before-comments") {
      const room = makeServerDoc("ep-tag", { [PAGE]: TEXT_HTML });
      const port = await s.boot(room, "ep-tag", { mode: "standby" });
      const drafts = [];
      for (const after of ["blur", "move", "delete", "hidden", "hide", "remote", "stay"]) {
        h().doc.setFocused(true);
        s.say({ type: "erga-comments", show: after !== "hidden" });
        s.say(makeEditMode());
        // After the text takes keys but before the comments module has mounted.
        await Promise.resolve();
        h().layout();
        h().click(at("Hello") + 5);
        const start = told("erga-comment-box").length;
        h().type(" @agent");
        if (after === "hidden") s.say({ type: "erga-comments", show: true });
        if (after === "hide") s.say({ type: "erga-comments", show: false });
        if (after === "blur") h().doc.setFocused(false);
        if (after === "move") {
          // The browser moved the caret but hasn't sent selectionchange yet.
          const point = h().frame()!.page!.domAtPos(at("World"))!;
          h().doc.getSelection().collapse(point.node, point.offset);
        }
        if (after === "remote") remote(port, room, () => textAt(room, PAGE)!.insert(at("Title", textOf(room)), "New "));
        if (after === "delete") {
          h().type("s");
          h().key("Backspace");
        }
        await flushMicrotasks(40);
        h().flushRafs();
        drafts.push(
          told("erga-comment-box")
            .slice(start)
            .filter((m) => m.box?.tag && m.box.focus).length
        );
        await s.word({ mode: "standby" });
      }
      return { drafts };
    }

    if (mode === "text-comment-asked-before-comments") {
      // ⌘⌥M after the text takes keys but before the comments module has mounted: the box opens as it mounts, on that
      // selection, which lost the keys at the ask (and again as the box takes them); also a selection that the browser
      // made just before the key, and with another person's change meanwhile. A caret alone keeps the keys, and gets
      // the note. A click elsewhere or a letter typed meanwhile: no box.
      const room = makeServerDoc("ep-ask", { [PAGE]: TEXT_HTML });
      const port = await s.boot(room, "ep-ask", { mode: "standby" });
      const asks = [];
      for (const then of ["", "late", "remote", "caret", "click", "type"]) {
        h().doc.setFocused(true);
        s.say(makeEditMode());
        await Promise.resolve();
        h().layout();
        let blurs = 0;
        h().doc.body.blur = () => void blurs++;
        const start = told("erga-comment-box").length;
        const hello = at("Hello");
        h().caret(hello, hello + (then === "caret" || then === "late" ? 0 : 5));
        if (then === "late") {
          // The browser made the selection but hasn't sent selectionchange yet.
          const page = h().frame()!.page!,
            [a, b] = [page.domAtPos(hello)!, page.domAtPos(hello + 5)!];
          h().doc.getSelection().setBaseAndExtent(a.node, a.offset, b.node, b.offset);
        }
        // (With another person's change: the bar's button, not the key.)
        const button = then === "remote" && h().part("erga-controls")!.querySelector("[data-act=comment]");
        const taken = button ? (button.click(), true) : h().key("µ", { ...MOD, alt: true, code: "KeyM" }).defaultPrevented;
        if (then === "late") h().fireDoc("selectionchange", { cancelable: false });
        if (then === "remote") {
          // (Just before the selected word, and the browser's word of its selection after it.)
          remote(port, room, () => textAt(room, PAGE)!.insert(at("Hello", textOf(room)), "Oh "));
          await flushMicrotasks(4);
          h().fireDoc("selectionchange", { cancelable: false });
        }
        if (then === "click") h().click(at("World"));
        if (then === "type") h().type("x");
        await flushMicrotasks(40);
        h().flushRafs();
        const box = told("erga-comment-box").slice(start).at(-1)?.box;
        const note = h().part("erga-controls", "note")!;
        asks.push([taken, blurs, box ? [box.act, box.anchor.quote, !!box.focus] : null, note.hidden ? null : note.textContent]);
        await s.word({ mode: "standby" });
      }
      return { asks };
    }

    if (mode === "text-a-selection-past-its-nodes-end") {
      // WebKit: the selection's end is at a list's end (where it leaves the caret of an item that a change from the
      // room took out), and the list's last item goes: WebKit keeps the offset, now past the list's end, where a Range
      // throws, and says nothing of it (no selectionchange). The change is still the page's whole: the page shows it,
      // what draws after it draws, the editor reads that end as the list's end, nothing is logged, and the page loads
      // again for a script. Each step: the selection is past its node's end, the page shows the room's text, what the
      // editor reads, and after a key: still past, the editor's caret, the errors logged. As a caret (a key puts it
      // in the text before, as a caret between blocks), as a selection's focus and as its anchor; the keys are in the
      // window's comment box. (Live, 2026-12-14: each change from the room failed in the tab from then on, and it did
      // not load again for one that it could not show.)
      const room = makeServerDoc("ep-past", { [PAGE]: TEXT_HTML });
      const port = await s.boot(room, "ep-past");
      const list = "<ul><li>One</li><li>Two</li><li>Three</li><li>Four</li></ul>";
      remote(port, room, () => textAt(room, PAGE)!.insert(at("</body>", textOf(room)), list));
      await flushMicrotasks(20);
      h().layout();
      h().doc.setFocused(false);
      const errors: string[] = [];
      const say = console.error;
      console.error = (...a) => void errors.push(String(a[0]));
      const steps = [];
      try {
        for (const [item, shape] of [
          ["Four", "caret"],
          ["Three", "focus"],
          ["Two", "anchor"],
        ]) {
          const ul = h().doc.querySelector("ul")!,
            end = ul.childNodes.length,
            one = ul.firstChild!.firstChild!,
            sel = h().doc.getSelection();
          if (shape === "caret") sel.collapse(ul, end);
          else if (shape === "focus") sel.setBaseAndExtent(one, 0, ul, end);
          else sel.setBaseAndExtent(ul, end, one, 0);
          remote(port, room, () => textAt(room, PAGE)!.delete(at(`<li>${item}</li>`, textOf(room)), item.length + 9));
          await flushMicrotasks(20);
          const past = () => sel.anchorOffset > sizeOf(sel.anchorNode!) || sel.focusOffset > sizeOf(sel.focusNode!);
          const step: unknown[] = [past(), h().shown() === textOf(room)];
          try {
            h().flushRafs();
            const read = h().frame()!.page!.readSelection()?.main;
            step.push(read ? [read.anchor - at("One"), read.head - at("One")] : null);
            // (A key that moves nothing: the editor looks at the caret after it.)
            h().fireDoc("keydown", { key: "Shift" });
            h().flushRafs();
            step.push(past(), h().frame()!.page!.state.selection.main.head - at("One"));
          } catch (e) {
            step.push(String(e));
          }
          steps.push([...step, errors.length]);
        }
        remote(port, room, () => textAt(room, PAGE)!.insert(at("</body>", textOf(room)), "<script>1</script>"));
        for (let i = 0; i < 4; i++) await s.elapse(300);
      } finally {
        console.error = say;
      }
      return { steps, reload: told("erga-reload") };
    }

    if (mode === "text-an-agent-writes-as-typing") {
      // (The viewer's word sets how fast the page's waits run: here twice as fast, as the tests of the whole app do.)
      const room = makeServerDoc("ep-m1", { [PAGE]: TEXT_HTML });
      const port = await s.boot(room, "ep-m1", { timescale: 0.5 } as Mode);
      h().layout();
      const carets = () => {
        h().flushRafs();
        return h()
          .html.querySelectorAll("erga-peer")
          .map((p) => [p.hasAttribute("data-agent"), p.textContent, (p.children[0] as unknown as { title?: string }).title]);
      };
      const write = async (by: Author, where: number, text: string) => {
        remote(port, room, () => {
          introduce(room.tree, by);
          textAt(room, PAGE)!.insert(where, text);
        });
        await flushMicrotasks(20);
      };
      // What a person wrote shows as it comes, with no caret of its own.
      await write(BOB, at("Hello"), "Oh, ");
      const person = [h().shown() === textOf(room), carets()];
      // What an agent wrote plays as typing behind a caret with the agent's name and what it does, a few letters each
      // step of 16.5 ms; then the caret goes.
      await write(BOT, at("World") + 5, " of ours, and of theirs");
      const agent: unknown[] = [h().shown() === textOf(room), carets()];
      let steps = 0;
      for (; steps < 20 && carets().length; steps++) await s.elapse(17);
      agent.push(steps, carets());
      await s.word("view");
      return { person, agent };
    }

    if (mode === "text-the-tab-goes-with-the-readers-place") {
      // The tab goes (a new release) with a letter that the room never got. At the page's top, it keeps no place.
      const room = makeServerDoc("ep-m2", { [PAGE]: TEXT_HTML });
      await s.boot(room, "ep-m2");
      const carry = () => JSON.parse(h().storage.get(CARRY) ?? "null");
      h().layout();
      h().caret(at("Hello") + 5);
      h().type("!");
      const typed = h().shown()!;
      h().caretPoint = h().frame()!.page!.domAtPos(at("Title"));
      h().fireWin("pagehide");
      const top = [carry().path, carry().state.doc === typed, carry().view, carry().room.epoch];
      // Down the page, the reader's place goes with it: the text at the window's top, and how far under the top it is.
      h().storage.clear();
      h().win.scrollY = 70;
      h().layout();
      h().caretPoint = h().frame()!.page!.domAtPos(at("World"));
      h().fireWin("pagehide");
      const down = [carry().view?.pos === at("World"), carry().view?.top];
      // The page that comes in its place was made from the text before the letter. The letter is in its editor and
      // goes to the room; to show it, the page loads again, and hands the reader's place on.
      // (Its first script has put it where the reader was.)
      await s.next(textOf(room));
      h().win.scrollY = 70;
      h().layout();
      h().caretPoint = { node: h().doc.body.children[2].childNodes[0], offset: 0 };
      const port = await s.boot(room, "ep-m2");
      await s.sync(port, room);
      const came: unknown[] = [h().shown() === typed, textOf(room) === typed, h().storage.has(CARRY), h().frame()!.reloading];
      for (let i = 0; i < 4; i++) await s.elapse(300);
      came.push(told("erga-reload"), carry()?.state.doc === typed, [carry()?.view?.pos === at("World"), carry()?.view?.top]);
      // The page made from the room's text now shows the letter, and is the text's to type in: once its own scripts
      // have run (they may register an editor of the page's own), and it has loaded. It scrolls to the reader's place.
      await s.next(textOf(room));
      h().layout();
      h().readyState = "loading";
      h().scriptsRanAt = 0;
      const port3 = new FakePort();
      h().resetRun(port3, []);
      await s.word({});
      const waits = [await atPort(port3)];
      h().scriptsRanAt = 10;
      h().fireDoc("DOMContentLoaded", { cancelable: false });
      waits.push(await atPort(port3));
      await loaded(port3, room, "ep-m2");
      waits.push(!!port3.onmessage);
      const there = [h().shown() === typed, inText()[0], h().storage.has(CARRY), told("erga-reload").length, h().scrolls];
      await s.word("view");
      return { top, down, came, waits, there };
    }

    if (mode === "text-a-page-takes-an-editor-of-its-own") {
      const room = makeServerDoc("ep-m3", { [PAGE]: TEXT_HTML });
      room.transact(() => authors(room.tree).set("101", BOB));
      const port = await s.boot(room, "ep-m3");
      /** The typeface of the editor's controls on the page: its address, marked as the editor's own. */
      const fonts = () =>
        h()
          .doc.head.children.filter((c) => c.localName === "link")
          .map((l) => [(l as unknown as { href: string }).href, l.hasAttribute("data-erga")]);
      const cards = () =>
        h()
          .part("erga-comments")!
          .querySelectorAll(".th")
          .map((c) => c.querySelector(".nm")?.textContent);
      const asText = [parts(), fonts(), inText()[0]];
      h().click(at("Title") + 5);
      h().type("X");
      await s.sync(port, room);
      await s.word({ mode: "standby" });
      const between = [parts(), fonts()];
      // The page's script registers an editor of its own (its first script says so): from the next time, the text
      // editor's caret, bars and menu are not on it. The comments are, on the page's own selection. (And this viewer
      // has no typeface for the controls: none is asked for.)
      h().win.__ergaText = () => false;
      h().win.__ergaReader.config.editor = undefined;
      await s.word({});
      h().flushRafs();
      const from = at("Hello", textOf(room));
      const anchor = anchorToJSON(anchorOf(textAt(room, PAGE)!, from, from + 5)!);
      const thread = (id: string, by: string, anchor: unknown) => ({
        id,
        quote: "Hello",
        anchor,
        created_by: by,
        comments: [{ id: `${id}-1`, by, text: "On Hello", at: "2026-01-01T00:00:00Z" }],
      });
      // (A comment on the page as a whole shows, beside one on its text.)
      const threads = [thread("t1", "bob", anchor), thread("t2", "dee", null)];
      s.say({ type: "erga-comment-op-answer", id: told("erga-comment-op").at(-1)!.id, ok: true, result: { threads } });
      await flushMicrotasks(20);
      h().flushRafs();
      const asOwn = [parts(), fonts(), inText()[0], cards().includes("dee")];
      // There are no controls to say the editor's notice: a note on the page does, for a few seconds. (This person's
      // letter is in text that someone took out: there is nothing of theirs to undo.)
      const notes = () =>
        h()
          .html.children.filter((c) => c.localName === "erga-note")
          .map((n) => n.shadowRoot?.querySelector(".note")?.textContent);
      remote(port, room, () => textAt(room, PAGE)!.delete(at("TitleX", textOf(room)), 6));
      await flushMicrotasks(20);
      const said: unknown[] = [h().frame()!.page!.undo(), notes()];
      await s.elapse(5000);
      said.push(notes());
      await s.word("view");
      return { asText, between, asOwn, said };
    }

    if (mode === "text-no-mouse-or-no-focus") {
      // On a device with no mouse, the text takes no focus by itself (the keyboard would come up): a tap on it does.
      const room = makeServerDoc("ep-m4", { [PAGE]: TEXT_HTML });
      h().touch = true;
      // (The page's own scripts had run before the viewer's word came, and it has not loaded yet: the editor waits
      // for the load alone.)
      h().readyState = "interactive";
      const port = new FakePort();
      h().resetRun(port, []);
      await s.word({});
      const loads = [await atPort(port)];
      await loaded(port, room, "ep-m4");
      loads.push(!!port.onmessage);
      const touch: unknown[] = [inText()];
      h().click(at("Hello") + 1);
      touch.push(inText());
      // With a mouse, the text takes the focus that the page has: none, if the person is in another window.
      const again = async (focused: boolean) => {
        await s.word({ mode: "standby" });
        h().doc.getSelection().removeAllRanges();
        h().doc.setFocused(focused);
        await s.word({});
        h().flushRafs();
        return inText();
      };
      h().touch = false;
      const mouse = [await again(false), await again(true)];
      await s.word("view");
      return { loads, touch, mouse };
    }

    if (mode === "text-a-page-made-from-the-text-before-the-rooms") {
      // An edit reached the room as the page loaded: the page was made from the text before it. The shell has the
      // page as it served it: the editor takes that, and the room's text in place, where the reader is, with no reload.
      const room = makeServerDoc("ep-m6", { [PAGE]: TEXT_HTML });
      room.transact(() => textAt(room, PAGE)!.insert(TEXT_HTML.indexOf("Hello"), "Oh, "));
      const newer = textOf(room);
      /** The page as the pages origin served it: Erga's head first in its <head>, and the text it was made from. */
      const served = (text: string) =>
        pageOf(text, `<script data-erga>window.__c={"prefix":"/d/doc1/","src":"${sourceDigest(text)}"}</script>`);
      /** The editor asks the shell for the page it served; the shell answers `text` (null: it has none; undefined: nothing). */
      const comes = async (text: string | null | undefined) => {
        // (Not after a reload of the editor's own: the page that comes takes the editor's state it kept.)
        h().storage.clear();
        h().win.scrollY = 60;
        h().layout();
        const port = await s.boot(room, "ep-m6");
        // (The question goes to the shell's origin only: the page's path is for no other window.)
        const asked = h()
          .posted.filter((p) => (p.msg as { type?: string }).type === "erga-served")
          .map(({ msg, origin }) => [(msg as { path: string }).path, typeof (msg as { id: unknown }).id, origin]);
        // (An answer from another window, from another origin, or to another question is none.)
        const id = told("erga-served").at(-1)?.id;
        h().fireWin("message", { source: {}, origin: SHELL, data: { type: "erga-served-text", id, text: null } });
        h().fireWin("message", {
          source: h().parent,
          origin: "https://evil.example.com",
          data: { type: "erga-served-text", id, text: null },
        });
        s.say({ type: "erga-served-text", id: `${id}`, text: null });
        s.say({ type: "erga-keep-page-done", id, text: null });
        if (text === undefined) await s.elapse(1000);
        else s.say({ type: "erga-served-text", id: told("erga-served").at(-1)?.id, text });
        await flushMicrotasks(40);
        h().flushRafs();
        await s.sync(port, room);
        for (let i = 0; i < 4; i++) await s.elapse(300);
        const out = [asked, h().shown() === newer, h().doc.body.textContent.includes("Oh, Hello"), told("erga-reload"), h().win.scrollY];
        await s.word("view");
        return out;
      };
      const inPlace = await comes(served(TEXT_HTML));
      // The shell has no such page, one made from another text, or says nothing in a second: the page loads again, as it did.
      await s.next(TEXT_HTML);
      const none = await comes(null);
      await s.next(TEXT_HTML);
      const other = await comes(served(TEXT_HTML.replace("World", "Earth")));
      await s.next(TEXT_HTML);
      const silent = await comes(undefined);
      // Answers that come late make no editor: to an editor that left and came again since (its own question goes on),
      // to one that stands by, or to the first of two questions while the second's answer made it.
      await s.next(TEXT_HTML);
      h().storage.clear();
      h().layout();
      const ask = () => told("erga-served").at(-1)?.id;
      const answerAs = async (id: unknown, text: string | null) => {
        s.say({ type: "erga-served-text", id, text });
        await flushMicrotasks(40);
        h().flushRafs();
      };
      await s.boot(room, "ep-m6");
      const before = ask();
      await s.word("view");
      const port = await s.boot(room, "ep-m6");
      const now = ask();
      await answerAs(before, served(TEXT_HTML));
      const late: unknown[] = [!!h().frame()?.page];
      await answerAs(now, null);
      await s.sync(port, room);
      for (let i = 0; i < 4; i++) await s.elapse(300);
      late.push(told("erga-reload").length);
      await s.word("view");
      await s.next(TEXT_HTML);
      h().storage.clear();
      h().layout();
      await s.boot(room, "ep-m6");
      await s.word({ mode: "standby" });
      await answerAs(ask(), served(TEXT_HTML));
      late.push(!!h().frame()?.page);
      await s.word("view");
      await s.next(TEXT_HTML);
      h().storage.clear();
      h().layout();
      await s.boot(room, "ep-m6");
      const first = ask();
      await s.word({ mode: "standby" });
      await s.word({});
      await answerAs(ask(), served(TEXT_HTML));
      const made = h().frame()?.page;
      await answerAs(first, served(TEXT_HTML));
      late.push(!!made && h().frame()?.page === made, h().shown() === newer, told("erga-reload").length);
      await s.word("view");
      // The page as made from the room's text: the editor asks the shell for nothing.
      await s.next(newer);
      h().layout();
      await s.boot(room, "ep-m6");
      const same = [told("erga-served").length, h().shown() === newer, told("erga-reload").length];
      await s.word("view");
      return { inPlace, none, other, silent, late, same };
    }

    // The page's own script keeps its presses and keys from going up the page (a game, a deck): the editor has them
    // all the same, before the page does.
    const room = makeServerDoc("ep-m5", { [PAGE]: TEXT_HTML, "notes/style.css": "p{}" });
    const port = await s.boot(room, "ep-m5");
    h().layout();
    for (const type of ["pointerdown", "mouseup", "pointerup", "pointercancel", "keydown"])
      h().doc.body.addEventListener(type, (e) => e.stopPropagation());
    const p = () => elementAt(at("Hello") + 1);
    /** Where the style bar is, a frame on; null: not shown. */
    const bar = () => {
      h().flushRafs();
      const fmt = h().part("erga-controls", "fmt")!;
      return fmt.hidden ? null : `${fmt.style.left} ${fmt.style.top}`;
    };
    // A press on the text hides the style bar until it ends (a mouse's, a finger's).
    h().caret(at("Hello"), at("Hello") + 5);
    const press: unknown[] = [bar() !== null];
    for (const up of ["mouseup", "pointerup", "pointercancel"]) {
      h().fireAt(p(), "pointerdown");
      press.push(bar() !== null);
      h().fireAt(p(), up);
      press.push(bar() !== null);
    }
    // This person has another tab, used later: a press, a key, or the focus in a field of the page, makes this tab
    // the one they are shown by.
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
      await active(() => h().fireAt(p(), "pointerdown")),
      await active(() => h().fireAt(p(), "keydown", { key: "Shift" })),
      await active(() => h().fireAt(p(), "focus", { bubbles: false })),
    ];
    h().fireAt(p(), "mouseup");
    // Zoomed in, a key that moves the caret out of sight brings the page across to it.
    await s.elapse(300);
    s.say({ type: "erga-zoomed", zoom: 2, shows: { left: 100, right: 600 } });
    h().fireAt(p(), "keydown", { key: "ArrowRight" });
    h().caret(at("Hello") + 2);
    // (Also to a caret that is in sight, but less than 24 px from the edge.)
    s.say({ type: "erga-zoomed", zoom: 2, shows: { left: -10, right: 600 } });
    h().fireAt(p(), "keydown", { key: "ArrowRight" });
    h().caret(at("Hello") + 3);
    const pan = told("erga-pan").map((m) => [m.dx, m.dy]);
    s.say({ type: "erga-zoomed", zoom: 1, shows: { left: 0, right: 1000 } });
    await s.elapse(300);

    // The style bar follows the selected text when the page moves it: a wheel that pans the page, a window of
    // another size, a stylesheet that changed.
    const move = (y: number) => {
      h().win.scrollY = y;
      h().layout();
    };
    h().caret(at("Hello"), at("Hello") + 5);
    const follows: unknown[] = [bar()];
    move(10);
    h().fireDoc("wheel", { cancelable: false });
    follows.push(bar());
    move(20);
    h().fireWin("resize");
    follows.push(bar());
    move(25);
    remote(port, room, () => textAt(room, "notes/style.css")!.insert(0, "/*v2*/"));
    await flushMicrotasks(20);
    follows.push(bar());
    move(0);

    // ⌘⌥M by its letter too (a keyboard whose M is on another key) starts a comment on the selection.
    const boxes = () => told("erga-comment-box").map((m) => m.box && [m.box.act, m.box.anchor.quote]);
    const letter = [h().key("m", { ...MOD, alt: true, code: "Semicolon" }).defaultPrevented, boxes().at(-1)];
    h().key("Escape");
    // The "/" menu closes when the caret leaves its paragraph by a click.
    const menu = () => {
      h().flushRafs();
      return !h().part("erga-slash", "menu")!.hidden;
    };
    h().click(at("World") + 5);
    h().key("Enter");
    h().type("/");
    const slash = [menu()];
    h().click(at("Hello") + 1);
    slash.push(menu());
    // "Image" in the menu asks for files. The person closes the picker with none: nothing is added, the viewer hears
    // of no file, and no alert is raised.
    h().click(at("/</p>") + 1);
    h().type("im");
    h().key("Enter");
    await flushMicrotasks(20);
    const picker = h().pickers.at(-1) as unknown as EventTarget;
    const before = h().shown();
    picker.dispatchEvent(new Event("cancel"));
    await flushMicrotasks(20);
    const none = [h().pickers.length, h().shown() === before, told("erga-upload").length, told("erga-alert").length];
    await s.word("view");
    return { press, used, pan, follows, letter, slash, none };
  } finally {
    s.close();
  }
}
