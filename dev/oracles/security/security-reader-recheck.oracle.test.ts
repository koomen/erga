// Erga Oracle: a tab that only reads stops getting a document's edits soon after its person may no longer read it
// (worker/objects/room-socket-queue.ts, document/room/participants.ts and ends.ts). It holds the fix of a bug that showed a
// document to someone removed from it: the room checked a person again (at most once in ROOM_CHECK_MS) only when their
// socket sent something, and a reading tab sends nothing, so it kept getting every edit for as long as it stayed open.
// Now the same check runs before the room sends a socket new content: never more often, never with no sends, and not
// waited for (what goes while it's asked is within the bound).
// It holds a second fix: a refused tab's page comes back (4403 reloads the page's frame, which opens the room again), and
// the app let it in on a yes that one of its isolates still remembered (up to 10 s: staging, 2026-12-10 13:28Z, "Dee's
// tab showed an edit made after it closed"). Now the room remembers whom it refused, and lets them in again only on a
// fresh yes (RoomSocketQueue.admits): what the app remembers can't bring them back. The refusals are kept in the
// object's storage for REFUSED_MS: an object that sleeps and wakes in that time (a new queue) still refuses; after it,
// the app's word is fresh. The law holds that length with its own number (30 s), and that a directory error lets no
// refused person in again (admits' catch), and closes the tab of one whose check it errs on, to come back (1013), with
// no refusal kept: that page is let in again as the app lets it. The page's view (refusedViewer) and its socket (refusedRequest) are asked as
// worker/objects/document.ts asks them, from the request's headers.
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
//   - Whom the room refused (room-socket-queue.ts lines 55-90, kept refusals and admits: 25 of the 30 faults the law
//     reaches; room-checks.ts refusedRequest and refusedViewer, the object's glue: 11 of 12): markEvicted's loop over
//     checkedAt (1): one reader reaches it the same either way; `return false` as undefined (2): callers ask whether it
//     is true; the token's refusal ended or kept after a yes, and the yes kept as the person's check (3): the page's
//     view, which has no token, ends the person's refusal first, and a token once revoked never lives again here.
//     (The refusals' table itself: tests/unit/worker/room-socket-queue.test.ts.)

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { Arbitrary, Schema } from "effect";
import { Participants, type Tab } from "../../../document/room/participants.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { type AttachedSocket, refusedRequest, refusedViewer, tabSockets } from "../../../worker/objects/room-checks.ts";
import { memoryRefusals, ROOM_CHECK_MS, RoomSocketQueue } from "../../../worker/objects/room-socket-queue.ts";
import { defineOracle, differs, pass } from "../index.ts";

const StepSchema = Schema.Struct({
  // What happens: another person edits the page; the reader's tab sends the room something (it reads, so it's
  // dropped, but only once the check let it through); the reader is removed from (or given back) the document; the
  // token its tab came in with is revoked; the reader's page comes back (its view, then a new socket, both of which
  // the app let in); the document's object sleeps and wakes (what it holds in memory goes, its storage stays); the
  // directory errors on each question from now (down), or answers again (up); nothing.
  act: Schema.Literals(["edit", "speak", "remove", "allow", "revoke", "reconnect", "wake", "down", "up", "idle"]),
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
 * For each edit: whether the reader got it; for each of its sends: whether the room took it; for each time the
 * reader's page comes back: whether its view showed the document, and whether its socket got it. Then what the directory was asked,
 * in order ("g" the grant, "u" the person), and how the reader's tab closed (its code; null: open). A tab with no person
 * (`who`) beside it gets every edit, and nobody is asked about it.
 */
/**
 * How long a refusal lasts: the law's own number, not the code's (REFUSED_MS), so the length is held. It is more than
 * an isolate of the app remembers a yes (10 s: server/directory/settings.ts, REMEMBER_MS), with a margin.
 */
const REFUSED = 30_000;

function model(h: History) {
  let t = 1_000_000,
    allowed = true,
    live = true,
    revoked = false,
    /** How the reader's socket closed (null: open): 4403 refused, which the pages take as final; 1013 to come back. */
    code: number | null = null,
    down = false,
    last = 0;
  /** When the room refused the person, and the token (null: not refused). */
  let personAt: number | null = null,
    tokenAt: number | null = null;
  let asks = "";
  // (A check the directory doesn't answer fails closed: the tab closes to come back, and nothing is refused, so the
  // page that comes back is let in as the app lets it. Letting a refused person in again: an error is a no.)
  const check = () => {
    if (revoked || t - last < ROOM_CHECK_MS) return;
    if (h.grant) asks += "g";
    if (down) {
      if (!h.grant) asks += "u";
      revoked = true;
      code = 1013;
    } else if (h.grant && !live) {
      revoked = true;
      code = 4403;
      tokenAt = t;
    } else {
      asks += "u";
      if (allowed) last = t;
      else {
        revoked = true;
        code = 4403;
        personAt = t;
      }
    }
  };
  const active = (at: number | null) => at != null && t - at < REFUSED;
  /** A request of the reader (with the token or not) as the room takes it: refused ones asked again, now. */
  const admits = (withGrant: boolean) => {
    if (!active(personAt) && !(withGrant && active(tokenAt))) return true;
    if (withGrant) asks += "g";
    const tokenOk = !withGrant || (live && !down);
    if (tokenOk) asks += "u";
    const yes = tokenOk && allowed && !down;
    if (!yes) return false;
    personAt = null;
    if (withGrant) tokenAt = null;
    // (Its yes counts as the socket's check when it is of the socket's own key.)
    if (withGrant == h.grant) last = t;
    return true;
  };
  check(); // (joining sends the room's first messages)
  const got: boolean[] = [],
    heard: boolean[] = [],
    other: boolean[] = [],
    viewed: boolean[] = [],
    back: boolean[] = [],
    pub: boolean[] = [];
  for (const s of h.steps) {
    // The reader's page comes back: its view (a page has no token), then its socket. Let in, the socket joins, and
    // joining sends the room's first messages (check: what goes while it's asked).
    if (s.act == "reconnect") {
      // (A file of a public document, which the app checked itself: nobody is asked.)
      pub.push(true);
      viewed.push(admits(false));
      const yes = admits(h.grant);
      back.push(yes);
      revoked = !yes;
      // (Let in: a new socket. Refused: the page's socket stays the one it closed itself, or the room did.)
      code = yes ? null : (code ?? 1000);
      if (yes) check();
    }
    // (What it remembered of its checks goes with the memory.)
    if (s.act == "wake") last = 0;
    if (s.act == "down") down = true;
    if (s.act == "up") down = false;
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
  return { got, heard, other, viewed, back, pub, asks, closed: code };
}

defineOracle<History>({
  id: "security.reader-recheck",
  owns: ["worker/objects/room-socket-queue.ts", "document/room/participants.ts", "document/room/ends.ts"],
  law: {
    id: "security-removed-reader-stops-getting-edits",
    statement:
      "A tab that only reads gets a document's edits until its person is found removed: the room asks about them before it sends new content, at most once in ROOM_CHECK_MS and never while nothing is sent; once refused, nothing more goes to the tab and it closes, and the person's page that comes back is let in only on a yes asked then. A reader who still may read gets every edit.",
    authority: "worker/objects/room-socket-queue.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["removed-reader-cut-off", "idle-asks-nothing", "refused-reader-comes-back"],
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
        name: "a-refused-reader-that-comes-back-gets-nothing-until-a-yes",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 4000 },
            { act: "edit", wait: 500 },
            { act: "reconnect", wait: 500 },
            { act: "edit", wait: 4000 },
            { act: "reconnect", wait: 0 },
            { act: "allow", wait: 0 },
            { act: "reconnect", wait: 500 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "a-reader-whose-token-lives-comes-back-after-a-refusal-and-is-not-asked-again-at-once",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: true,
          steps: [
            { act: "reconnect", wait: 4000 },
            { act: "remove", wait: 0 },
            { act: "edit", wait: 500 },
            { act: "allow", wait: 0 },
            { act: "reconnect", wait: 500 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "a-room-that-sleeps-and-wakes-still-refuses-until-the-time-is-up",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 4000 },
            { act: "edit", wait: 1000 },
            { act: "wake", wait: 1000 },
            { act: "reconnect", wait: 15_000 },
            { act: "wake", wait: 15_000 },
            { act: "reconnect", wait: 0 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        // (A random history of the gate of 2026-12-10: the harness spoke on the closed socket to the woken queue.)
        name: "a-socket-the-room-closed-says-nothing-after-a-wake",
        enters: ["removed-reader-cut-off"],
        history: {
          grant: false,
          steps: [
            { act: "wake", wait: 500 },
            { act: "remove", wait: 500 },
            { act: "edit", wait: 15_000 },
            { act: "wake", wait: 2500 },
            { act: "speak", wait: 15_000 },
          ],
        },
      },
      {
        name: "a-revoked-tokens-page-that-comes-back-is-asked-about-its-token",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: true,
          steps: [
            { act: "revoke", wait: 4000 },
            { act: "speak", wait: 500 },
            { act: "reconnect", wait: 0 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        // (The merger's note of 2026-12-10: no test held the length; a refusal of 5 s passed.)
        name: "a-refusal-holds-half-a-second-before-30-s",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 4000 },
            { act: "edit", wait: 15_000 },
            { act: "idle", wait: 4000 },
            { act: "idle", wait: 4000 },
            { act: "idle", wait: 4000 },
            { act: "idle", wait: 2500 },
            { act: "reconnect", wait: 0 },
          ],
        },
      },
      {
        // (The merger's note: a directory error that let a refused person back in passed.) Given back, but the
        // directory errors: the page that comes back is not let in, and it is once the directory answers.
        name: "a-refused-reader-is-not-let-in-on-a-directory-error",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 4000 },
            { act: "edit", wait: 1000 },
            { act: "allow", wait: 0 },
            { act: "down", wait: 1000 },
            { act: "reconnect", wait: 1000 },
            { act: "up", wait: 1000 },
            { act: "reconnect", wait: 0 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        // (The manager's question of 2026-12-10: the room's check before a send took a directory error as a yes, so a
        // removed reader kept getting edits for as long as the directory erred.) Now the tab closes to come back, and
        // the next edit doesn't reach it; given back with the directory up, the page that comes back gets it all.
        name: "a-removed-reader-gets-nothing-more-while-the-directory-errs",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 0 },
            { act: "down", wait: 4000 },
            { act: "edit", wait: 4000 },
            { act: "edit", wait: 4000 },
            { act: "speak", wait: 1000 },
            { act: "allow", wait: 0 },
            { act: "up", wait: 0 },
            { act: "reconnect", wait: 4000 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "a-tokens-tab-gets-nothing-more-while-the-directory-errs",
        enters: ["removed-reader-cut-off"],
        history: {
          grant: true,
          steps: [
            { act: "down", wait: 4000 },
            { act: "edit", wait: 4000 },
            { act: "edit", wait: 0 },
          ],
        },
      },
      {
        name: "a-refused-tokens-page-is-not-let-in-on-a-directory-error",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: true,
          steps: [
            { act: "revoke", wait: 4000 },
            { act: "edit", wait: 1000 },
            { act: "down", wait: 1000 },
            { act: "reconnect", wait: 0 },
          ],
        },
      },
      {
        name: "a-refusal-ends-at-the-time-and-the-apps-word-counts-again",
        enters: ["refused-reader-comes-back"],
        history: {
          grant: false,
          steps: [
            { act: "remove", wait: 4000 },
            { act: "edit", wait: 15_000 },
            { act: "idle", wait: 15_000 },
            { act: "reconnect", wait: 0 },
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
    const m = model(h);
    if (m.closed != null) s.add("removed-reader-cut-off");
    if (h.steps.some((x, i) => x.act == "reconnect" && model({ ...h, steps: h.steps.slice(0, i) }).closed != null))
      s.add("refused-reader-comes-back");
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
          down = false,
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
        // As worker/objects/document.ts: the queue in front of the sockets, and a refusal evicts the person's tabs. Its
        // refusals are the object's storage, which outlives a wake; the queue is its memory, which doesn't.
        const refusals = memoryRefusals();
        const newQueue = (): RoomSocketQueue<Sock> =>
          new RoomSocketQueue<Sock>({
            grantLive: async () => {
              asks += "g";
              if (down) throw new Error("D1 is down");
              return live;
            },
            userAllowed: async () => {
              asks += "u";
              if (down) throw new Error("D1 is down");
              return allowed;
            },
            onUnsure: (who, grant) => void participants.recheck(who, grant),
            onRevoked: (who, grant) => {
              const theirs = [...socks].filter((s) => s.tab.who?.login == who && (grant == null || s.tab.grant == grant));
              queue.markEvicted(who, grant, theirs);
              participants.evict(who, grant);
            },
            refusals,
            now: () => t,
          });
        let queue = newQueue();
        const participants: Participants<Sock> = new Participants<Sock>(
          // The document object's own sockets (worker/objects/document.ts): the tab in the attachment, the queue's check.
          tabSockets(() => [...socks], { sending: (ws, tab) => queue.sending(ws, tab) }),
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
          const readerTab: Tab = {
            id: "t-bo",
            readOnly: true,
            epoch: null,
            person: { id: "bo", name: "Bo" },
            events: false,
            who: { login: "bo" },
            ...(h.grant ? { grant: "g1" } : {}),
          };
          let reader = sock(readerTab);
          participants.join(reader, reader.tab);
          // (A tab with no person named: the dev server's, say. It's never asked about.)
          const plain = sock({ id: "t-plain", readOnly: true, epoch: null, person: { id: "cy", name: "Cy" }, events: false });
          participants.join(plain, plain.tab);
          await settle();
          const ada = participants.of({ id: "ada", name: "Ada" }, "their agent", true);
          const got: boolean[] = [],
            heard: boolean[] = [],
            other: boolean[] = [],
            viewed: boolean[] = [],
            back: boolean[] = [],
            pub: boolean[] = [];
          let n = 0,
            gone = false;
          /** The page's socket request, as the app forwards it: who, and the token. */
          const asked = new Headers({
            [DOC_HEADERS.who]: JSON.stringify({ login: "bo" }),
            ...(h.grant ? { [DOC_HEADERS.grant]: "g1" } : {}),
          });
          for (const s of h.steps) {
            // As worker/objects/document.ts: the app let the page in (on what an isolate of its remembers); the room asks.
            if (s.act == "reconnect") {
              // (Not refused: the page reloads, its socket closes, and a new one comes.)
              if (reader.closed == null) {
                participants.closed(reader);
                reader.close(1000);
              }
              const checked = new Headers(asked);
              checked.set(DOC_HEADERS.checked, "1");
              pub.push(!(await refusedRequest(queue, checked)));
              viewed.push(!(await refusedViewer(queue, { login: "bo" })));
              if (!(await refusedRequest(queue, asked))) {
                reader = sock({ ...readerTab, id: `t-bo-${n}` });
                gone = false;
                participants.join(reader, reader.tab);
                await settle();
                back.push(reader.sent.length > 0);
              } else back.push(false);
              // (What it got is what it saw: the room sends the document as it joins, before any answer comes back.)
            }
            // (A socket the room closed is gone when the object wakes: the runtime gives a woken object only its open
            // ones, so nothing comes from it to the new queue.)
            if (s.act == "wake") {
              queue = newQueue();
              gone = reader.closed != null;
            }
            if (s.act == "down") down = true;
            if (s.act == "up") down = false;
            if (s.act == "remove") allowed = false;
            if (s.act == "allow") allowed = true;
            if (s.act == "revoke") live = false;
            if (s.act == "speak") {
              let handled = false;
              if (!gone)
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
          observe("seen", { got, heard, other, viewed, back, pub, asks, closed: reader.closed });
        } finally {
          participants.detach();
          await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
        }
      },
    },
  ],
  check: (_h, trace, expected) => differs("seen", "seen", trace.find((t) => t.checkpoint == "seen")?.value, expected) ?? pass,
});
