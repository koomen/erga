// Erga Oracle: what live.ts keeps across a reload, and what its note says (client/live/live.ts). It holds the fixes of
// four bugs (oracle-layout's report):
//   - Storage too tight for the scripts' keeps: nothing was kept, not even the page's fields and scroll.
//   - A panel scrolled only sideways, its content still loading: its scroll was given up at once (only the height was
//     waited for), so it came back at the start.
//   - A panel scrolled only sideways with the room for it but taking no scroll yet: given up at once, since it was as
//     far down as it had been (0).
//   - The note kept an older connection's words for up to 4 s after that one was back, while a newer one was down.
// Imported by dev/oracles/client/client-machines.oracle.test.ts.
//
// Survivors (on the lines of the fixes: 25 of 27 caught for the first three; the fourth's lines, 562 and 573 of
// live.ts, 9 of 11; the rest of live.ts is client.live.release-and-reload's):
//   - `v ?? null` in the size of a keep: these scripts keep a value, never undefined.
//   - The room down as scrollHeight + clientHeight: a scroll set too soon is tried again until it's there, so the
//     panel ends where it was all the same.
//   - The done check's two `<= 2` as `< 2`: these panels land where they were or a pixel short, never two.

import { Arbitrary, Schema } from "effect";
import { mountLive } from "../../../client/live/live.ts";
import { RESTORE_KEY, type Saved } from "../../../client/live/restore.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type FakeDocument, FakeElement, FakeInputElement, withLiveEnv } from "./live-dom-harness.ts";

// (199,998 characters are 200,000 as JSON: the most a keep may be and still go with the page when the rest don't fit.)
const SIZES = [1000, 60_000, 150_000, 199_998, 250_000] as const;
const LIMITS = [1_000_000, 340_000, 100_000, 1000] as const;
const NOTE_AFTER_MS = 4000;

const HistorySchema = Schema.Union([
  // Scripts that keep things on every reload (their sizes), and the most the tab's storage takes in one entry.
  Schema.Struct({
    kind: Schema.Literal("keep"),
    sizes: Schema.Array(Schema.Literals(SIZES)).check(Schema.isMaxLength(3)),
    limit: Schema.Literals(LIMITS),
  }),
  // A panel kept scrolled (across, down or both); its content comes `after` ms into the restore, with room to scroll
  // that far, or one pixel less (`short`: a rounding).
  Schema.Struct({
    kind: Schema.Literal("sideways"),
    x: Schema.Literals([0, 40, 300]),
    y: Schema.Literals([0, 120]),
    after: Schema.Literals([0, 300, 2000]),
    short: Schema.Literals([0, 1]),
    // Until `stiff` ms into the restore the panel takes no scroll, room or not (its styles may still be loading).
    stiff: Schema.Literals([0, 300, 2000]),
    // Then the page's own script moves the panel back to its start: once the scroll is back, the restore lets it be.
    moves: Schema.Boolean,
    // The person turns the wheel 50 ms after the content came, before the restore's next try: the scroll is theirs.
    person: Schema.Boolean,
  }),
  // Connections going down and up, each with its own words or none, and time passing.
  Schema.Struct({
    kind: Schema.Literal("note"),
    ops: Schema.Array(
      Schema.Struct({
        name: Schema.Literals(["a", "b"]),
        state: Schema.Literals(["up", "down"]),
        words: Schema.Boolean,
        wait: Schema.Literals([0, 1000, 5000]),
      })
    ).check(Schema.isMaxLength(8)),
  }),
]);
type History = typeof HistorySchema.Type;

function model(h: History): unknown {
  if (h.kind == "keep") {
    // A reload by hand keeps only for the scripts that asked (everyReload), and the page with them.
    if (!h.sizes.length) return null;
    // (The page's own state and the names take well under 1,000 characters; a keep of n characters is n + 2 as JSON.)
    const sum = (s: readonly number[]) => s.reduce((a, b) => a + b + 2, 300);
    const names = (s: readonly number[]) => h.sizes.map((n, i) => (s.includes(n) ? `k${i}` : null)).filter((n) => n != null);
    const small = h.sizes.filter((n) => n + 2 <= 200_000);
    const kept = sum(h.sizes) <= h.limit ? names(h.sizes) : sum(small) <= h.limit ? names(small) : [];
    return { kept: kept.sort(), field: "draft" };
  }
  // Put back as soon as there's room and the panel takes it, a pixel short or not: looked at 200 ms after that.
  if (h.kind == "sideways") return h.moves || h.person ? [0, 0] : [Math.max(0, h.x - h.short), Math.max(0, h.y - h.short)];
  const conns = new Map<string, { state: string; since: number; words: string | undefined }>();
  let t = 0;
  const out: (string | null)[] = [];
  for (const o of h.ops) {
    const c = conns.get(o.name);
    if (!c || c.state != o.state) conns.set(o.name, { state: o.state, since: t, words: o.words ? `${o.name} words` : undefined });
    t += o.wait;
    const down = [...conns.values()].filter((c) => c.state == "down");
    out.push(down.some((c) => c.since + NOTE_AFTER_MS <= t) ? (down.find((c) => c.words)?.words ?? "Reconnecting…") : null);
  }
  return out;
}

/** A panel that scrolls no further than its content lets it, as a browser's does. */
function panel(doc: FakeDocument, takes: () => boolean = () => true): FakeElement & { scrollWidth: number; clientWidth: number } {
  const el = Object.assign(new FakeElement(doc, "div"), { scrollWidth: 100, clientWidth: 100, scrollHeight: 100, clientHeight: 100 });
  let left = 0,
    top = 0;
  // (FakeElement's scroll is a field of each element: this one goes over it.)
  Object.defineProperty(el, "scrollLeft", {
    get: () => left,
    set: (v: number) => {
      if (takes()) left = Math.max(0, Math.min(v, el.scrollWidth - el.clientWidth));
    },
  });
  Object.defineProperty(el, "scrollTop", {
    get: () => top,
    set: (v: number) => {
      if (takes()) top = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight));
    },
  });
  return el;
}

const release = async () => new Response(JSON.stringify({ version: "v1", files: {} }), { headers: { "content-type": "application/json" } });

async function drive(h: History): Promise<unknown> {
  if (h.kind == "keep")
    return withLiveEnv({ url: "https://app.example.com/form", pollMs: 600_000, fetchImpl: release }, async (env) => {
      const field = new FakeInputElement(env.doc, "text");
      field.id = "f";
      env.doc.body.append(field);
      mountLive(() => null);
      await env.flushMicrotasks();
      field.value = "draft";
      h.sizes.forEach((n, i) => env.api().keep(`k${i}`, () => "x".repeat(n), { everyReload: true }));
      env.storageRejectAbove = h.limit;
      env.win.dispatchEvent({ type: "pagehide" });
      const raw = env.storage.get(RESTORE_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw) as Saved & { page: { fields: [string, string][] } };
      return { kept: Object.keys(s.keep).sort(), field: s.page.fields.find(([k]) => k == "#f")?.[1] ?? null };
    });
  if (h.kind == "sideways")
    return withLiveEnv({ url: "https://app.example.com/board", pollMs: 600_000, fetchImpl: release }, async (env) => {
      const from = env.nowMs();
      const lanes = panel(env.doc, () => env.nowMs() - from >= h.stiff);
      lanes.id = "lanes";
      env.doc.body.append(lanes);
      const saved: Saved = {
        url: "/board",
        at: env.nowMs(),
        keep: {},
        page: { scroll: [["#lanes", h.x, h.y]], fields: [], details: [] },
      };
      mountLive(() => saved);
      await env.advance(h.after);
      lanes.scrollWidth = 100 + Math.max(0, h.x - h.short);
      lanes.scrollHeight = 100 + Math.max(0, h.y - h.short);
      if (h.person) {
        await env.advance(50);
        env.win.dispatchEvent({ type: "wheel" });
      }
      await env.advance(Math.max(0, h.stiff - h.after) + 200);
      if (h.moves) {
        lanes.scrollLeft = 0;
        lanes.scrollTop = 0;
        await env.advance(500);
      }
      return [lanes.scrollLeft, lanes.scrollTop];
    });
  return withLiveEnv({ url: "https://app.example.com/docs", pollMs: 600_000, fetchImpl: release }, async (env) => {
    mountLive(() => null);
    await env.flushMicrotasks();
    const out: (string | null)[] = [];
    for (const o of h.ops) {
      env.api().connection(o.name, o.state, o.words ? `${o.name} words` : undefined);
      await env.advance(o.wait);
      const note = env.doc.body.children.find((c) => c.className == "erga-live-note");
      out.push(note ? note.textContent : null);
    }
    return out;
  });
}

defineOracle<History>({
  id: "client.live.keep-and-note",
  owns: ["client/live/live.ts"],
  law: {
    id: "client-live-keeps-the-page-and-says-the-down-connection",
    statement:
      "Before a reload live.ts keeps the page's fields and scroll even when the scripts' keeps don't fit (dropping theirs first: the large, then all); puts back a panel's sideways scroll once its content is wide enough; and its note shows only while a connection has been down for 4 s, with the words of one that is down.",
    authority: "client/live/live.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["keeps-dropped", "sideways-late", "sideways-stiff", "note-after-other-back"],
  histories: {
    fixedSeeds: [31, 32],
    runs: 12,
    fixed: [
      {
        name: "tight-storage-keeps-the-fields",
        enters: ["keeps-dropped"],
        history: { kind: "keep", sizes: [60_000], limit: 1000 },
      },
      {
        name: "tight-storage-keeps-the-largest-keep-that-may-go",
        enters: ["keeps-dropped"],
        history: { kind: "keep", sizes: [199_998, 250_000], limit: 340_000 },
      },
      {
        name: "sideways-panel-whose-lanes-come-late",
        enters: ["sideways-late"],
        history: { kind: "sideways", x: 300, y: 0, after: 300, short: 0, stiff: 0, moves: false, person: false },
      },
      {
        name: "sideways-panel-a-little-way-across",
        enters: ["sideways-late"],
        history: { kind: "sideways", x: 40, y: 0, after: 300, short: 0, stiff: 0, moves: false, person: false },
      },
      {
        name: "a-panel-put-back-is-the-page-s-to-move",
        enters: ["sideways-late"],
        history: { kind: "sideways", x: 40, y: 120, after: 300, short: 1, stiff: 0, moves: true, person: false },
      },
      {
        name: "the-person-s-wheel-before-the-lanes-come-keeps-their-scroll",
        enters: ["sideways-late"],
        history: { kind: "sideways", x: 300, y: 120, after: 300, short: 0, stiff: 0, moves: false, person: true },
      },
      {
        name: "sideways-panel-with-room-that-takes-no-scroll-yet",
        enters: ["sideways-stiff"],
        history: { kind: "sideways", x: 300, y: 0, after: 0, short: 0, stiff: 300, moves: false, person: false },
      },
      {
        name: "note-goes-when-its-connection-is-back",
        enters: ["note-after-other-back"],
        history: {
          kind: "note",
          ops: [
            { name: "a", state: "up", words: false, wait: 0 },
            { name: "a", state: "down", words: true, wait: 5000 },
            { name: "b", state: "up", words: false, wait: 0 },
            { name: "b", state: "down", words: true, wait: 0 },
            { name: "a", state: "up", words: false, wait: 1000 },
            { name: "a", state: "up", words: false, wait: 5000 },
          ],
        },
      },
    ],
  },
  model,
  reached: (h) => {
    const s = new Set<string>();
    if (h.kind == "keep" && h.sizes.length && h.sizes.reduce((a, b) => a + b, 0) > h.limit) s.add("keeps-dropped");
    if (h.kind == "sideways" && h.after > 0 && h.x > 0) s.add("sideways-late");
    if (h.kind == "sideways" && h.stiff > h.after && h.x > 0 && h.y == 0) s.add("sideways-stiff");
    if (
      h.kind == "note" &&
      h.ops.some(
        (o, i) =>
          o.state == "up" &&
          h.ops.slice(0, i).some((p) => p.name == o.name && p.state == "down") &&
          h.ops.slice(0, i).some((p) => p.name != o.name && p.state == "down")
      )
    )
      s.add("note-after-other-back");
    return s;
  },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("seen", await drive(h)) }],
  check: (_h, trace, expected) => differs("seen", "seen", trace.find((t) => t.checkpoint == "seen")?.value, expected) ?? pass,
});
