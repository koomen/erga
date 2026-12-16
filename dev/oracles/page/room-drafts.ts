// Offline recovery is private. Drive the page frame with the same room update on both sides
// of sign-out and check the actual panel, its stored rows and what reaches the room.
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { DocSet, docsUpdate, textAt } from "../../../document/model/content";
import type { Collab } from "../../../page-runtime/room/collab";
import type { Page } from "../../../page-runtime/room/page";
import { readDrafts } from "../../../page-runtime/room/kept";
import { base64 } from "../../../shared/bytes";
import { defineOracle, differs, pass } from "../index";
import { ADA, loadFrame, makeServerDoc, makeStage, PAGE, SHELL, textOf, type Timers } from "./room-frame-page";
import { createFakeIndexedDB } from "../../../tests/helpers/fake-indexeddb.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-timers";

const html = "<!doctype html><html><head></head><body><p>East</p></body></html>";
const epoch = "drafts";
const scenario = Schema.Struct({ word: Schema.Literals(["map", "道"]), reverse: Schema.Boolean });
type Scenario = typeof scenario.Type;

async function drive({ word, reverse }: Scenario, timers: Timers) {
  const saved = saveGlobals(["indexedDB"]);
  const idb = createFakeIndexedDB();
  saved.set("indexedDB", idb.indexedDB);
  const s = await makeStage(timers, html, { text: true });
  let h = s.harness;
  const room = makeServerDoc(epoch, { [PAGE]: html.replace("East", "East</p><p>old") });
  const old = Y.encodeStateAsUpdate(room.tree);
  const at = textOf(room).indexOf("<p>old");
  textAt(room, PAGE)!.delete(at, "<p>old</p>".length);
  // Each late copy contains a fresh insertion into the paragraph deleted above.
  const arrive = async (text: string) => {
    const local = new DocSet();
    Y.applyUpdate(local.tree, old);
    textAt(local, PAGE)!.insert(at + 4, text);
    const c: Collab = h.win.ergaFrame.collab;
    c.merge({ epoch, update: base64(docsUpdate(local)) });
    local.destroy();
    await flushMicrotasks(80);
  };
  const rows = async (doc = "d1") => (await readDrafts(JSON.stringify([doc, ADA.user])))?.map((x) => x.text);
  const panel = () => h.part("erga-draft")?.querySelector(".card");
  const visible = () => panel()?.hidden === false;
  const words = () => panel()?.querySelector("textarea")?.value;
  const insert = () => h.part("erga-draft", "insert")!.click();
  const note = () => panel()?.querySelector("p")?.textContent;
  const passage = (path: string) => {
    let ok: boolean | null = null;
    h.fireWin("message", {
      source: h.parent,
      origin: SHELL,
      data: { type: "erga-passage", path, text: "!" },
      ports: [
        {
          postMessage: (v: boolean) => {
            ok = v;
          },
        },
      ],
    });
    return ok;
  };
  try {
    h.win.__ergaReader.config.worker = true;
    await loadFrame();
    const boot = async (me = ADA) => {
      const port = await s.boot(room, epoch, { me });
      await flushMicrotasks(100);
      return port;
    };
    const leave = async () => {
      await s.word("view");
      await flushMicrotasks(80);
    };
    await s.boot(room, epoch, { comment: true, doc: "another" });
    await flushMicrotasks(100);
    await arrive("commenter");
    const commenter = [visible(), await rows("another")];
    await leave();
    await s.next(html, true, (w) => {
      w.__ergaReader.config.worker = true;
    });
    h = s.harness;
    await boot();
    await arrive(word);
    const kept = [visible(), words(), await rows()];
    await leave();
    await boot({ ...ADA, user: "bob", name: "Bob" });
    const other = visible();
    await leave();
    const port = await boot();
    const page: Page = h.win.ergaFrame.page;
    const start = html.indexOf("East");
    h.caret(start);
    const wrongPage = [passage("elsewhere.html"), h.shown() === html];
    page.setReadOnly(true);
    const locked = [passage(PAGE), h.shown() === html];
    insert();
    await flushMicrotasks(40);
    const blocked = [visible(), await rows(), h.shown() === html];
    page.setReadOnly(false);
    // A page may refuse insertion. The card and the database must both keep the draft.
    const write = page.editor!.insertText;
    page.editor!.insertText = () => false;
    insert();
    page.editor!.insertText = write;
    await flushMicrotasks(40);
    const refused = [note(), visible(), await rows()];
    h.caret(reverse ? start + 4 : start, reverse ? start : start + 4);
    insert();
    await s.sync(port, room);
    await flushMicrotasks(60);
    const placed = [visible(), await rows(), h.shown(), textOf(room)];
    idb.setAbortNextTx(true);
    await arrive("unsaved");
    const warning = [visible(), words(), note(), await rows()];
    s.say({ type: "erga-out" });
    const out = !!panel();
    await arrive("late");
    const late = [!!panel(), await rows()];
    await leave();
    return { commenter, kept, other, wrongPage, locked, blocked, refused, placed, warning, out, late };
  } finally {
    s.close();
    idb.resetKeptConnection();
    saved.restore();
  }
}

defineOracle<Scenario>({
  id: "page.draft-privacy",
  owns: ["page-runtime/room/recovery.ts", "page-runtime/room/frame.ts"],
  law: {
    id: "only-owner-places-draft",
    authority: "page-runtime/room/recovery.ts, page-runtime/room/frame.ts",
    statement:
      "Only the author can place a draft. A refused insertion keeps it, a successful insertion preserves the selection’s text and removes the draft. Sign-out removes the card and rejects late writes.",
  },
  arbitrary: Arbitrary.schema(scenario),
  histories: {
    fixedSeeds: [12],
    runs: 2,
    fixed: [
      { name: "forward", history: { word: "map", reverse: false } },
      { name: "backward", history: { word: "道", reverse: true } },
    ],
  },
  model: ({ word, reverse }) => {
    const after = html.replace("East", reverse ? word + "East" : "East" + word);
    return {
      commenter: [false, []],
      kept: [true, word, [word]],
      other: false,
      wrongPage: [false, true],
      locked: [false, true],
      blocked: [true, [word], true],
      refused: ["Click in an editable paragraph first.", true, [word]],
      placed: [false, [], after, after],
      warning: [true, "unsaved", "Copy these words before leaving. This browser couldn't save them.", []],
      out: false,
      late: [false, []],
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        observe("out", await withFakeTimers((t) => drive(h, t)));
      },
    },
  ],
  check: (_h, trace, expected) =>
    differs("only-owner-places-draft", "out", trace.find((x) => x.checkpoint === "out")?.value, expected, "draft privacy or placement") ??
    pass,
  calibrations: [
    {
      name: "late-write",
      law: "only-owner-places-draft",
      history: "forward",
      difference: "draft privacy",
      corrupt: (trace) =>
        trace.map((x) => (x.checkpoint === "out" ? { ...x, value: { ...(x.value as object), late: [false, ["late"]] } } : x)),
    },
  ],
});
