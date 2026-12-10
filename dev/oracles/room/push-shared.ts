// A file that arrives whole (Room.push) made from storage's text (`from` "storage"), while the room has a person's
// typing that storage has not yet. Storage's text is the merge's base; if the file has that typing too (the sender
// read the room's text and said "storage"), it must be in the room one time. That is a guess (withShared), right for
// these cases and wrong for about one random room-made file in four: the same bytes can need two merges. So
// Room.push takes its base with no default, and a sender that made the file from the room's text names that text
// (push-from.ts's law). Used by room-core.oracle.test.ts.

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { applyChanges, files } from "../../../document/model/content.ts";
import { changesBetween } from "../../../document/model/merge.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";

const HEAD = "<title>Old</title>\n";
const NEW_HEAD = "<title>New title</title>\n";
const P = "<p>one two three</p>\n";
const TYPED = "<p>one two NEW three</p>\n";
const LAST = "<p>Last point.</p>\n";

/** `stored`: storage's text; `room`: the room's, with typing not written yet; `sent`: the file; `text`: the room after. */
export const PUSH_CASES = {
  // The file was made from the room's text.
  "the-rooms-own-text-sent-back": { stored: P, room: TYPED, sent: TYPED, text: TYPED },
  "a-new-title-beside-a-word-just-typed": { stored: HEAD + P, room: HEAD + TYPED, sent: NEW_HEAD + TYPED, text: NEW_HEAD + TYPED },
  "a-new-title-beside-a-line-just-typed": {
    stored: HEAD + P,
    room: HEAD + P + LAST,
    sent: NEW_HEAD + P + LAST,
    text: NEW_HEAD + P + LAST,
  },
  "a-word-after-the-word-just-typed": {
    stored: P,
    room: TYPED,
    sent: "<p>one two NEW word three</p>\n",
    text: "<p>one two NEW word three</p>\n",
  },
  "a-word-at-the-lines-end-and-the-word-just-typed": {
    stored: P,
    room: TYPED,
    sent: "<p>one two NEW three four</p>\n",
    text: "<p>one two NEW three four</p>\n",
  },
  "a-line-after-the-line-just-typed": {
    stored: P,
    room: P + LAST,
    sent: P + LAST + "<p>More.</p>\n",
    text: P + LAST + "<p>More.</p>\n",
  },
  "a-new-title-beside-a-word-just-taken-out": {
    stored: HEAD + "<p>one NEW point</p>\n",
    room: HEAD + "<p>one point</p>\n",
    sent: NEW_HEAD + "<p>one point</p>\n",
    text: NEW_HEAD + "<p>one point</p>\n",
  },
  // The file was made from storage's text: the typing stays, beside the file's change.
  "a-file-of-storages-text-keeps-the-word-just-typed": {
    stored: HEAD + P,
    room: HEAD + TYPED,
    sent: NEW_HEAD + P,
    text: NEW_HEAD + TYPED,
  },
  "a-file-of-storages-text-keeps-the-line-just-typed": {
    stored: P,
    room: P + LAST,
    sent: "<h1>T</h1>\n" + P,
    text: "<h1>T</h1>\n" + P + LAST,
  },
  "a-file-of-storages-text-with-another-word-there": {
    stored: P,
    room: TYPED,
    sent: "<p>one two OTHER three</p>\n",
    text: "<p>one two NEW OTHER three</p>\n",
  },
  "a-file-of-storages-text-takes-a-word-out-far-from-the-typing": {
    stored: P + "<p>four five six</p>\n",
    room: TYPED + "<p>four five six</p>\n",
    sent: P + "<p>four six</p>\n",
    text: TYPED + "<p>four six</p>\n",
  },
} as const;

export type PushCase = keyof typeof PUSH_CASES;
export const PUSH_CASE_NAMES = Object.keys(PUSH_CASES) as [PushCase, ...PushCase[]];

/** The real room on storage in memory: a person types (not written yet), the file arrives; the room's text, and storage's. */
export async function drivePush(name: PushCase): Promise<{ text: string; stored: string; partial: boolean }> {
  const c = PUSH_CASES[name];
  const data = new Map([["index.html", new TextEncoder().encode(c.stored)]]);
  const store = Layer.succeed(FileStore, {
    list: Effect.sync(() => [...data.keys()]),
    read: (p: string) => Effect.sync(() => data.get(p) ?? null),
    write: (p: string, text: string) => Effect.sync(() => void data.set(p, new TextEncoder().encode(text))),
  } as never);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const room = yield* Room.make({ writeDelay: 60_000, fileDelay: 60_000 });
        const t = files(room.doc).get("index.html")!;
        room.doc.transact(() => applyChanges(t, changesBetween(c.stored, c.room)));
        const r = yield* room.push("index.html", c.sent, "storage", null, null);
        return {
          text: t.toString(),
          stored: new TextDecoder().decode(data.get("index.html")),
          partial: r.ok && r.partial === true,
        };
      })
    ).pipe(Effect.provide(StateStore.none.pipe(Layer.provideMerge(store))))
  );
}
