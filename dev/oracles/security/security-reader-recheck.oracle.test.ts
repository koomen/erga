// Erga Oracle: a tab that only reads stops getting a document's edits soon after its person may no longer read it
// (worker/objects/room-socket-queue.ts, document/room/participants.ts and ends.ts). It holds the fix of a bug that showed a
// document to someone removed from it: the room checked a person again (at most once in ROOM_CHECK_MS) only when their
// socket sent something, and a reading tab sends nothing, so it kept getting every edit for as long as it stayed open.
// Now the same check runs before the room sends a socket new content: never more often, never with no sends, and not
// waited for (what goes while it's asked is within the bound).
//
// The real Room and Participants, with the real RoomSocketQueue in front of the sockets as worker/objects/document.ts
// puts it; the directory's answer is the person's state at the time it's asked.
//
// Survivors (room-socket-queue.ts lines 55-105: 35 of the 50 faults this law reaches; 5 of them survive
// ../worker/worker-objects.oracle.test.ts too, which holds a socket's messages; ends.ts's say: 5 of 7, and
// its two survivors are the ended tab's branch, which the room-participants and worker-room-tab laws hold, and
// `sending`'s condition as true: the planted fault still asks; taking the check out of say by hand fails 8 of 9 cases):
//   - A refused socket's guards before the room sends (`sending`'s and `stillAllowed`'s first lines, ends.ts
//     `say`'s): the refusal evicts and closes the person's tabs at once (evict marks them before it awaits), so nothing
//     is left to send to here; they hold a hibernated socket's window (4).
//   - What `ask` and `stillAllowed` give after a refusal (`return false`, `if (await asking)`), the key's kind (grant or
//     person) and `?? 0`: the evict marks the socket refused itself, and one reader tab has one key; they matter for two
//     tabs of one person, which this law doesn't open (8).
//   - The guard against an evict() that came while the directory was asked, and the cap on remembered checks
//     (checkedAt over 1,000): neither is reached by one reader (4).

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { Arbitrary, Schema } from "effect";
import { Participants, type Tab } from "../../../document/room/participants.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import { type AttachedSocket, tabSockets } from "../../../worker/objects/room-checks.ts";
import { ROOM_CHECK_MS, RoomSocketQueue } from "../../../worker/objects/room-socket-queue.ts";
import { defineOracle, differs, pass } from "../index.ts";

const StepSchema = Schema.Struct({
  // What happens: another person edits the page; the reader's tab sends the room something (it reads, so it's
  // dropped, but only once the check let it through); the reader is removed from (or given back) the document; the
  // token its tab came in with is revoked; nothing.
  act: Schema.Literals(["edit", "speak", "remove", "allow", "revoke", "idle"]),
  // Then time passes.
  wait: Schema.Literals([0, 500, 1000, 2500, 4000, 15_000]),
});
const HistorySchema = Schema.Struct({
  // The reader's tab came in with an agent's token (a grant), or as the person.
  grant: Schema.Boolean,
  steps: Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type History = typeof HistorySchema.Type;

/**
 * For each edit: whether the reader got it; for each of its sends: whether the room took it. Then what the directory
 * was asked, in order ("g" the grant, "u" the person), and whether the reader's tab closed. A tab with no person
 * (`who`) beside it gets every edit, and nobody is asked about it.
 */
function model(h: History) {
  let t = 1_000_000,
    allowed = true,
    live = true,
    revoked = false,
    last = 0;
  let asks = "";
  const check = () => {
    if (revoked || t - last < ROOM_CHECK_MS) return;
    if (h.grant) asks += "g";
    if (h.grant && !live) revoked = true;
    else {
      asks += "u";
      if (allowed) last = t;
      else revoked = true;
    }
  };
  check(); // (joining sends the room's first messages)
  const got: boolean[] = [],
    heard: boolean[] = [],
    other: boolean[] = [];
  for (const s of h.steps) {
    if (s.act == "remove") allowed = false;
    if (s.act == "allow") allowed = true;
    if (s.act == "revoke") live = false;
    if (s.act == "edit") {
      got.push(!revoked);
      other.push(true);
      check();
    }
    if (s.act == "speak") {
      check();
      heard.push(!revoked);
      other.push(true);
    }
    t += s.wait;
  }
  return { got, heard, other, asks, closed: revoked };
}

defineOracle<History>({
  id: "security.reader-recheck",
  owns: ["worker/objects/room-socket-queue.ts", "document/room/participants.ts", "document/room/ends.ts"],
  law: {
    id: "security-removed-reader-stops-getting-edits",
    statement:
      "A tab that only reads gets a document's edits until its person is found removed: the room asks about them before it sends new content, at most once in ROOM_CHECK_MS and never while nothing is sent; once refused, nothing more goes to the tab and it closes. A reader who still may read gets every edit.",
    authority: "worker/objects/room-socket-queue.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["removed-reader-cut-off", "idle-asks-nothing"],
  histories: {
    fixedSeeds: [51, 52],
    runs: 10,
    fixed: [
      {
        name: "removed-reader-gets-no-edit-after-the-check",
        enters: ["removed-reader-cut-off"],
        history: {
          grant: false,
          steps: [
            { act: "edit", wait: 1000 },
            { act: "remove", wait: 4000 },
            { act: "edit", wait: 1000 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "an-idle-room-asks-nothing",
        enters: ["idle-asks-nothing"],
        history: {
          grant: true,
          steps: [
            { act: "idle", wait: 15_000 },
            { act: "remove", wait: 15_000 },
            { act: "revoke", wait: 15_000 },
            { act: "idle", wait: 15_000 },
          ],
        },
      },
      {
        name: "a-reader-who-may-read-gets-every-edit",
        enters: [],
        history: {
          grant: true,
          steps: [
            { act: "edit", wait: 4000 },
            { act: "edit", wait: 1000 },
            { act: "speak", wait: 2500 },
            { act: "edit", wait: 500 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "a-revoked-token-stops-the-tab-at-its-next-send",
        enters: ["removed-reader-cut-off"],
        history: {
          grant: true,
          steps: [
            { act: "revoke", wait: 4000 },
            { act: "speak", wait: 0 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "a-removed-reader-that-speaks-is-refused",
        enters: ["removed-reader-cut-off"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 2500 },
            { act: "speak", wait: 500 },
            { act: "speak", wait: 0 },
            { act: "edit", wait: 0 },
          ],
        },
      },
    ],
  },
  model,
  reached: (h) => {
    const s = new Set<string>();
    if (model(h).closed) s.add("removed-reader-cut-off");
    if (!h.steps.some((x) => x.act == "edit" || x.act == "speak") && h.steps.some((x) => x.act == "remove" || x.act == "revoke"))
      s.add("idle-asks-nothing");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        let t = 1_000_000,
          allowed = true,
          live = true,
          asks = "";
        type Sock = AttachedSocket & { tab: Tab; sent: unknown[]; closed: number | null; send(m: unknown): void; close(c?: number): void };
        const socks = new Set<Sock>();
        const sock = (tab: Tab): Sock => {
          const s: Sock = {
            tab,
            serializeAttachment: (v) => void (s.tab = v as Tab),
            deserializeAttachment: () => s.tab,
            sent: [],
            closed: null,
            send: (m) => void s.sent.push(m),
            close: (c) => {
              s.closed = c ?? 1000;
              socks.delete(s);
            },
          };
          socks.add(s);
          return s;
        };
        // As worker/objects/document.ts: the queue in front of the sockets, and a refusal evicts the person's tabs.
        const queue: RoomSocketQueue<Sock> = new RoomSocketQueue<Sock>({
          grantLive: async () => {
            asks += "g";
            return live;
          },
          userAllowed: async () => {
            asks += "u";
            return allowed;
          },
          onRevoked: (who, grant) => {
            const theirs = [...socks].filter((s) => s.tab.who?.login == who && (grant == null || s.tab.grant == grant));
            queue.markEvicted(who, grant, theirs);
            participants.evict(who, grant);
          },
          now: () => t,
        });
        const participants: Participants<Sock> = new Participants<Sock>(
          // The document object's own sockets (worker/objects/document.ts): the tab in the attachment, the queue's check.
          tabSockets(() => [...socks], queue),
          {
            isOpen: () => true,
            reopen: () => Effect.succeed(true),
            activity: () => {},
            viewed: () => Effect.succeed(null),
            greet: () => {},
            avatarOf: () => undefined,
            hello: async () => ({ type: "hello" }),
            joined: () => {},
            left: () => {},
            cutVersion: async () => null,
            setTitle: async () => true,
          }
        );
        const files = new Map<string, string>([["index.html", "<p>hi</p>"]]);
        const fileLayer = Layer.succeed(FileStore, {
          list: Effect.sync(() => [...files.keys()]),
          read: (p) => Effect.sync(() => (files.has(p) ? new TextEncoder().encode(files.get(p)) : null)),
          write: (p, text) => Effect.sync(() => void files.set(p, text)),
          remove: (p) => Effect.sync(() => void files.delete(p)),
        });
        const scope = Effect.runSync(Scope.make());
        const settle = async () => {
          for (let i = 0; i < 10; i++) await Promise.resolve();
        };
        try {
          const room = await Effect.runPromise(
            Room.make({ writeDelay: 600_000, fileDelay: 600_000 }).pipe(
              Effect.provide(StateStore.none.pipe(Layer.provideMerge(fileLayer))),
              Scope.provide(scope)
            )
          );
          participants.opened(room, null);
          const reader = sock({
            id: "t-bo",
            readOnly: true,
            epoch: null,
            person: { id: "bo", name: "Bo" },
            events: false,
            who: { login: "bo" },
            ...(h.grant ? { grant: "g1" } : {}),
          });
          participants.join(reader, reader.tab);
          // (A tab with no person named: the dev server's, say. It's never asked about.)
          const plain = sock({ id: "t-plain", readOnly: true, epoch: null, person: { id: "cy", name: "Cy" }, events: false });
          participants.join(plain, plain.tab);
          await settle();
          const ada = participants.of({ id: "ada", name: "Ada" }, "their agent", true);
          const got: boolean[] = [],
            heard: boolean[] = [],
            other: boolean[] = [];
          let n = 0;
          for (const s of h.steps) {
            if (s.act == "remove") allowed = false;
            if (s.act == "allow") allowed = true;
            if (s.act == "revoke") live = false;
            if (s.act == "speak") {
              let handled = false;
              await queue.message(
                reader,
                () => reader.tab,
                async () => {
                  handled = true;
                }
              );
              // (The tab with no person named speaks too: always taken.)
              let plainHandled = false;
              await queue.message(
                plain,
                () => plain.tab,
                async () => {
                  plainHandled = true;
                }
              );
              heard.push(handled);
              other.push(plainHandled);
              await settle();
            }
            if (s.act == "edit") {
              const before = reader.sent.length,
                plainBefore = plain.sent.length;
              await participants.during(ada, { turn: "t", activity: "editing", changes: true }, async () => {
                await Effect.runPromise(participants.workspace(ada).write("index.html", `<p>edit ${++n}</p>`));
              });
              got.push(reader.sent.length > before);
              other.push(plain.sent.length > plainBefore);
              await settle();
            }
            t += s.wait;
          }
          observe("seen", { got, heard, other, asks, closed: reader.closed != null });
        } finally {
          participants.detach();
          await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
        }
      },
    },
  ],
  check: (_h, trace, expected) => differs("seen", "seen", trace.find((t) => t.checkpoint == "seen")?.value, expected) ?? pass,
});
