// Erga Oracle: a tab that may only read holds a document's room without its files for editors only
// (document/model/editors-only.ts). The reason for a law: the room sends its whole shared doc to every tab, a viewer's
// and a commenter's too, and a piece of a file under editors-only/ that reached one would show it to the wrong person.
//
// An editor's history: files made, typed in, moved (into the folder, out of it, inside it), taken away, folders made,
// each in a transaction of its own as a tab's would be. The model is what a reader may see after each step: every file
// that is not under editors-only/, with its text. The real code is the reader's replica: it takes each update as the
// room sends it to a reader (readersUpdate), and loads again from the room's whole state (readersUpdate of it) when a
// change crosses the folder's edge (crossed), as the room closes its tab then. Each step, its files and texts are the
// model's, its state vector is the room's (it stays in step), no step sends a piece of a hidden file's text, and no
// byte that it was sent names a file or folder under editors-only/ ("x/editors-only/c.txt" and "editors-only.html" are
// everyone's: the rule is the top folder's).
//
// Survivors (81% killed), each giving the same bytes or a filter that only does more: the cursor's moves and fall-back
// search; the cache of a text's hiddenness; the watch's second-call guard, its scan of a room as it opens (the
// history's room opens empty: tests/unit/document/editors-only.test.ts holds it; a doc never watched is filtered) and each way it marks a room more
// often (a folder there for a moment: no history makes one); `named`'s checks; `hidden`'s guards for an item outside a
// root map, and `return false` for a root not keyed by a file's id, as `undefined`; the `changed` flag and the
// same-bytes shortcuts; the non-Item, GC and ContentDeleted checks (each re-encoded gives the same struct); `crossed`'s
// `?? 0` and `?? assets` (a history makes no binary file); `readersMessage`'s kind and type checks (step 1 and query
// messages carry no file bytes); `readersEvent`'s keys "broken" and "recentExternalSaves", which no event of a history
// carries (the unit test holds them).

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { DocSet, dropFile, filePaths, movePath, putText, textAt, texts } from "../../../document/model/content.ts";
import {
  crossed,
  readersEvent,
  readersFiles,
  readersMessage,
  readersPresence,
  watchEditorsOnly,
} from "../../../document/model/editors-only.ts";
import { Decoder, MSG_AWARENESS, MSG_SYNC, mapAwarenessUpdate, roomMessage, SYNC_UPDATE } from "../../../contracts/room/yjs.ts";
import { defineOracle, differs, pass } from "../index.ts";

const PATHS = [
  "notes.txt",
  "editors-only/a.txt",
  "editors-only/x/b.txt",
  "editors-only.html",
  "x/editors-only/c.txt",
  "editors-only",
] as const;
const StepSchema = Schema.Struct({
  act: Schema.Literals(["make", "split", "flash", "type", "move", "drop", "folder", "title"]),
  path: Schema.Literals(PATHS),
  to: Schema.Literals(PATHS),
});
const HistorySchema = Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12));
type History = typeof HistorySchema.Type;
/** The names under editors-only/ that a history can make (its files, and the folder of one); none is a part of another name. */
const HIDDEN = ["editors-only/a.txt", "editors-only/x/b.txt", "editors-only/x"];

/** The rule, as the model has it: the top folder's name. */
const hides = (path: string) => path.split("/")[0] == "editors-only";
/** What a reader may see: each file not for editors only, with its text, and the room's title. */
const shown = (doc: DocSet) => ({
  files: Object.fromEntries(texts(doc).flatMap(([p, t]) => (hides(p) ? [] : [[p, t.toString()]]))),
  folders: [...doc.tree.getMap<boolean>("folders").keys()].filter((p) => !hides(p)).sort(),
  title: doc.tree.getMap<string>("room").get("title") ?? null,
});

/** The JSON messages that every tab hears, about the paths of the room and of the step (participants.ts, tellAll). */
const events = (paths: string[], s: History[number]) => [
  { type: "file-edit", paths: [s.path] },
  {
    type: "tree",
    entries: paths.map((path) => ({ path })),
    moved: [{ from: s.path, to: s.to }],
    files: Object.fromEntries(paths.map((p) => [p, 1])),
    digests: Object.fromEntries(paths.map((p) => [p, "d"])),
  },
  { type: "tree", moved: { from: s.path, to: s.to } },
  { type: "tree", deleted: s.path },
  { type: "hello", tree: { entries: paths.map((path) => ({ path })) } },
];
/** What a reader hears of them, by the model's rule: what names a hidden path left out, or nothing. */
function heard(paths: string[], s: History[number]): unknown[] {
  const shown = paths.filter((p) => !hides(p));
  const by = (p: string) => !hides(p);
  return [
    by(s.path) ? { type: "file-edit", paths: [s.path] } : null,
    {
      type: "tree",
      entries: shown.map((path) => ({ path })),
      moved: by(s.path) && by(s.to) ? [{ from: s.path, to: s.to }] : [],
      files: Object.fromEntries(shown.map((p) => [p, 1])),
      digests: Object.fromEntries(shown.map((p) => [p, "d"])),
    },
    by(s.path) && by(s.to) ? { type: "tree", moved: { from: s.path, to: s.to } } : null,
    by(s.path) ? { type: "tree", deleted: s.path } : null,
    { type: "hello", tree: { entries: shown.map((path) => ({ path })) } },
  ];
}

/** The carets of two tabs, one in the step's file and one in none, as a reader hears them (presence, readersMessage). */
function carets(room: DocSet, path: string): (string | null)[] {
  const states: (string | null)[] = [];
  const said = roomMessage(MSG_AWARENESS, (e) => {
    e.writeUint(2);
    for (const [client, cursor] of [
      [1, { path, anchor: 1 }],
      [2, null],
    ] as const) {
      e.writeUint(client);
      e.writeUint(1);
      e.writeString(JSON.stringify({ user: { name: "Ada" }, cursor }));
    }
  });
  const d = new Decoder(
    readersMessage(
      room,
      roomMessage(MSG_AWARENESS, (e) => e.writeBytes(said.subarray(1)))
    )!
  );
  d.readUint();
  mapAwarenessUpdate(d.readBytes(), (_, state) => (states.push((state?.cursor as { path: string } | null)?.path ?? null), state));
  states.push((readersPresence(null) as null) ?? null);
  return states;
}

/** One step of the editor's, on `doc`: each in a transaction of its own, as a tab's update is. */
function act(doc: DocSet, s: History[number], n: number): void {
  if (s.act == "split") {
    // A file whose text comes in one update and its path in the next (a tab's, off the network).
    if (filePaths(doc).includes(s.path)) return;
    doc.transact(() => doc.tree.getMap<Y.Text>("files").set(`split${n}`, new Y.Text(`<split ${n}>`)));
    doc.transact(() => doc.tree.getMap<string>("paths").set(`split${n}`, s.path));
    return;
  }
  doc.transact(() => {
    if (s.act == "make") putText(doc, s.path, new Y.Text(`<text ${n}>`));
    // A file made at one path and moved to another in the same transaction: the reader hears only of the second.
    else if (s.act == "flash" && !filePaths(doc).some((p) => p == s.path || p == s.to)) {
      putText(doc, s.path, new Y.Text(`<text ${n}>`));
      if (s.to != s.path) movePath(doc, s.path, s.to);
    } else if (s.act == "type") textAt(doc, s.path)?.insert(0, `<typed ${n}>`);
    else if (s.act == "move" && !filePaths(doc).includes(s.to)) movePath(doc, s.path, s.to);
    else if (s.act == "drop") dropFile(doc, s.path);
    else if (s.act == "folder") doc.tree.getMap<boolean>("folders").set(s.to.replace(/\/?[^/]*$/, "") || "top", true);
    else if (s.act == "title") doc.tree.getMap<string>("room").set("title", `title ${n}`);
  });
}

defineOracle<History, History, Record<string, unknown>[]>({
  id: "security.editors-only",
  owns: ["document/model/editors-only.ts"],
  law: {
    id: "security-a-reader-holds-no-file-for-editors-only",
    statement:
      "A tab that may only read holds, after each change of the room, every file and folder outside editors-only/ with its text, and the title, and no file under it; it is sent no byte that names a file or folder there, and its doc stays in step with the room's. It loads again exactly when a file that it held hidden is shown now (moved out of the folder, or a text given its first path outside it).",
    authority: "document/model/editors-only.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    fixedSeeds: [41, 42, 43],
    runs: 150,
    fixed: [
      {
        name: "made-typed-moved-out-and-back",
        history: [
          { act: "make", path: "editors-only/a.txt", to: "notes.txt" },
          { act: "make", path: "notes.txt", to: "notes.txt" },
          { act: "type", path: "editors-only/a.txt", to: "notes.txt" },
          { act: "move", path: "editors-only/a.txt", to: "editors-only.html" },
          { act: "type", path: "editors-only.html", to: "notes.txt" },
          { act: "move", path: "notes.txt", to: "editors-only/x/b.txt" },
          { act: "folder", path: "notes.txt", to: "editors-only/x/b.txt" },
          { act: "drop", path: "editors-only/x/b.txt", to: "notes.txt" },
          { act: "split", path: "x/editors-only/c.txt", to: "notes.txt" },
          { act: "split", path: "editors-only", to: "notes.txt" },
          { act: "title", path: "notes.txt", to: "notes.txt" },
          { act: "make", path: "editors-only.html", to: "notes.txt" },
        ],
      },
    ],
  },
  model: (h) => {
    const doc = new DocSet();
    // Whether a file or folder for editors only was ever in the room, if only inside one transaction (a flash).
    let touched = false;
    return h.map((s, n) => {
      const before = filePaths(doc);
      act(doc, s, n);
      // The reader loads again when a file that it held hidden is shown now: moved out of the folder, or a text that
      // had no path given one outside it.
      const moved = s.act == "move" && before.includes(s.path) && !before.includes(s.to);
      const named = s.act == "split" && !before.includes(s.path);
      const reload = (moved && hides(s.path) && !hides(s.to)) || (named && !hides(s.path));
      const flashed = s.act == "flash" && !before.includes(s.path) && !before.includes(s.to) && hides(s.path);
      touched ||= flashed || filePaths(doc).some(hides) || [...doc.tree.getMap("folders").keys()].some(hides);
      const paths = [...new Set([...filePaths(doc), s.path, s.to])];
      return {
        ...shown(doc),
        reload,
        // Until then, each update goes to a reader as it is (but a text that has no path yet): no filter to pay for.
        plain: !touched && !named,
        heard: heard(paths, s),
        caret: [hides(s.path) ? null : s.path, null, null],
        listed: paths.filter((p) => !hides(p)),
      };
    });
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        // (Its deleted pieces kept, as each participant's undo keeps them: document/room/participants.ts.)
        const room = new DocSet({ gc: false });
        watchEditorsOnly(room.tree);
        let reader = new DocSet();
        let stale = false,
          asIs = true;
        const sent: Uint8Array[] = [];
        // Each update as the room sends it to a reader: a sync message, the reader's (readersMessage).
        const take = (u: Uint8Array) => {
          const raw = roomMessage(MSG_SYNC, (e) => (e.writeUint(SYNC_UPDATE), e.writeBytes(u)));
          const out = readersMessage(room, raw)!;
          asIs &&= out === raw;
          const m = new Decoder(out);
          m.readUint();
          m.readUint();
          const shown = m.readBytes();
          sent.push(shown);
          Y.applyUpdate(reader.tree, shown);
        };
        room.tree.getMap<string>("paths").observe((e) => void (stale ||= crossed(e)));
        room.tree.on("update", (u: Uint8Array) => {
          if (!stale) take(u);
        });
        h.forEach((s, n) => {
          const from = sent.length;
          asIs = true;
          act(room, s, n);
          const reload = stale;
          if (stale) {
            reader = new DocSet();
            take(Y.encodeStateAsUpdate(room.tree));
            stale = false;
          }
          const paths = [...new Set([...filePaths(room), s.path, s.to])];
          observe("step", {
            shown: {
              ...shown(reader),
              reload,
              heard: events(paths, s).map(readersEvent),
              caret: carets(room, s.path),
              listed: Object.keys(readersFiles(Object.fromEntries(paths.map((p) => [p, 1])))),
            },
            asIs,
            hidden: filePaths(reader).filter(hides),
            inStep: Y.encodeStateVector(reader.tree).join() == Y.encodeStateVector(room.tree).join(),
            named: sent.some((u) => HIDDEN.some((name) => new TextDecoder().decode(u).includes(name))),
            // What this step sent holds no piece of a hidden file's text (each piece is marked: "<typed 3>").
            typed: filePaths(room)
              .filter(hides)
              .flatMap(
                (p) =>
                  textAt(room, p)
                    ?.toString()
                    .match(/<[a-z]+ \d+>/g) ?? []
              )
              .filter((piece) => sent.slice(from).some((u) => new TextDecoder().decode(u).includes(piece))),
          });
        });
      },
    },
  ],
  check: (_h, trace, model) => {
    const law = "security-a-reader-holds-no-file-for-editors-only";
    for (let i = 0; i < model.length; i++) {
      const got = trace[i]?.value as
        | { shown: unknown; asIs: boolean; hidden: string[]; inStep: boolean; named: boolean; typed: string[] }
        | undefined;
      const { plain, ...want } = model[i];
      const no =
        differs(law, `shown ${i}`, got?.shown, want) ??
        (plain ? differs(law, `as it is ${i}`, got?.asIs, true) : undefined) ??
        differs(law, `hidden ${i}`, got?.hidden, []) ??
        differs(law, `in step ${i}`, got?.inStep, true) ??
        differs(law, `named ${i}`, got?.named, false) ??
        differs(law, `typed ${i}`, got?.typed, []);
      if (no) return no;
    }
    return pass;
  },
});
