// The Client oracle's law for a page whose live.js didn't load (client/inline/own-files.ts, client/common/module-retry.ts,
// and live.ts, which forgets the tries once it runs). Live.js is what loads a page again for a file that didn't load;
// when it didn't load itself (it, or a chunk it shares with the viewer's script), nothing else would: the live check
// "Offline reload" failed so twice on 2026-12-11. The page loads again by itself, after 1 s, 4 s and 15 s, then not
// again; offline not at all; in a tab with no storage to count in, not at all (never a loop); once live.js runs, the next
// failure starts with the first wait again. It waits for the person: not within 3 s of a key or the pointer (in the page
// or, as the editor says, in its frame), not while a script holds it (Live.hold), and only once the editor says its
// edits are on the server (Live.flush): the page's scripts tell a stand-in for live.js (own-files.ts).
//
// Survivors: own-files.ts's two `true`s (listen in the capture phase): the harness's window hears an element's error and
// the person's input either way. In a browser, an error on an element doesn't bubble (release.e2e.ts's live.js step
// shows it), and a key or press that a script of the page stops on its way would not reach a listener of the bubble phase.
// And module-retry.ts's "flushed" (a GoEvent's t): an event is a tick or an answer, so any other name is an answer too.

import { Arbitrary, Schema } from "effect";
import { RETRY_WAITS } from "../../../client/common/module-retry.ts";
import ownFiles from "../../../client/inline/own-files.ts";
import { live } from "../../../client/live/client.ts";
import { mountLive } from "../../../client/live/live.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { withLiveEnv } from "./live-dom-harness.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;
const LIVE_SRC = "https://app.example.com/_erga/live-abcd1234.js";
const KEY = "erga-module-retry:live";

const RetryEventSchema = Schema.Union([
  /** Live.js's script element says it didn't load, in a page loaded afresh. `online`: what the browser says of the
   * network; `storage`: whether the tab has a sessionStorage; `busy`: what the person and the page do from then on:
   * keys for 6 s (in the page, or in its frame as the editor says), a script holding the page for 7 s, or edits that
   * reach the server only after 12 s, or a flush that fails (no word that the edits are there: never a yes). */
  Schema.Struct({
    type: Schema.Literal("fail"),
    online: Schema.Boolean,
    storage: Schema.Boolean,
    busy: Schema.Literals(["none", "keys", "pointerdown", "pointermove", "wheel", "frame-keys", "held", "unsaved", "flush-fails"]),
  }),
  /** Another file didn't load: one of Erga's (a script, a stylesheet) is live.js's to recover; a file of another
   * origin's (also one named as live.js), of the document's, or an image is none of this page's code. Never a load of the page here. */
  Schema.Struct({
    type: Schema.Literal("other"),
    file: Schema.Literals(["erga-script", "erga-style", "foreign-live", "page-file", "image"]),
  }),
  /** Live.js runs (the page loaded again, and it came). */
  Schema.Struct({ type: Schema.Literal("run") }),
]);
const RetryHistorySchema = Schema.Struct({
  events: Schema.Array(RetryEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
type RetryHistory = typeof RetryHistorySchema.Type;
/** For each event: after how many ms the page loaded again (null: it didn't), the tries the tab counts after it, and
 * whether live.js was told of a missed file. */
type Step = { reloadAfter: number | null; tries: string | null; missed: boolean };
const OTHER = {
  "erga-script": { tagName: "SCRIPT", src: "https://app.example.com/_erga/main-abcd1234.js" },
  "erga-style": { tagName: "LINK", href: "https://app.example.com/_erga/style-abcd1234.css" },
  // (An origin of the same length as the page's: only its name tells it from the page's own.)
  "foreign-live": { tagName: "SCRIPT", src: "https://cdn.example.net/_erga/live-abcd1234.js" },
  "page-file": { tagName: "SCRIPT", src: "https://app.example.com/ada/doc/files/app.js" },
  // (An image of Erga's: neither a script nor a stylesheet, so no file of the page's code.)
  image: { tagName: "IMG", src: "https://app.example.com/_erga/logo-abcd1234.png" },
} as const;

/** When the person is done, after the failure: the last key 6 s in, and 3 s of quiet after it; the hold's end; the edits'. */
const BUSY_ENDS = {
  none: 0,
  keys: 9000,
  pointerdown: 9000,
  pointermove: 9000,
  wheel: 9000,
  "frame-keys": 9000,
  held: 7000,
  unsaved: 12_000,
  // (Never: the page waits on, past the 20 s a step is watched.)
  "flush-fails": Number.POSITIVE_INFINITY,
} as const;
/** The person's input of each kind of busy, at the page's top. */
const INPUT = { keys: "keydown", pointerdown: "pointerdown", pointermove: "pointermove", wheel: "wheel" } as const;
const failing = (busy: keyof typeof BUSY_ENDS, storage = true, online = true) => ({ type: "fail" as const, online, storage, busy });

function model(plan: RetryHistory): Step[] {
  let tries = 0;
  return plan.events.map((e) => {
    let reloadAfter: number | null = null;
    if (e.type == "fail" && e.online && e.storage && tries < RETRY_WAITS.length)
      reloadAfter = Math.max(RETRY_WAITS[tries++]!, BUSY_ENDS[e.busy]);
    if (reloadAfter == Number.POSITIVE_INFINITY) reloadAfter = null;
    if (e.type == "run") tries = 0;
    const missed = e.type == "other" && (e.file == "erga-script" || e.file == "erga-style");
    return { reloadAfter, tries: tries ? String(tries) : null, missed };
  });
}

defineOracle({
  id: "client.live.load-again",
  owns: ["client/common/module-retry.ts", "client/inline/own-files.ts"],
  law: {
    id: "client-live-load-again-when-live-did-not-load",
    statement:
      "A page whose live.js didn't load loads again by itself after 1 s, 4 s and 15 s, three times in a row at most, not while the browser is offline and never in a tab without storage; only once the person has been 3 s without a key or the pointer, no script holds the page, and the editor says its edits are on the server; another file of Erga's that didn't load never loads the page from here; once live.js runs, the count starts over.",
    authority: "client/inline/own-files.ts",
  },
  arbitrary: Arbitrary.schema(RetryHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    fixed: [
      {
        name: "three-fail-then-stop-run-clears",
        enters: ["stopped", "cleared", "offline", "other", "no-storage", "busy"],
        history: {
          events: [
            failing("none", false),
            failing("held"),
            failing("keys"),
            { type: "other", file: "erga-script" },
            { type: "other", file: "erga-style" },
            { type: "other", file: "foreign-live" },
            { type: "other", file: "page-file" },
            { type: "other", file: "image" },
            failing("none", true, false),
            { type: "run" },
            failing("frame-keys"),
            failing("unsaved"),
            failing("none"),
            failing("keys"),
            { type: "run" },
            failing("pointerdown"),
            failing("pointermove"),
            { type: "run" },
            failing("wheel"),
            failing("flush-fails"),
            failing("none", false),
            failing("none"),
          ],
        },
      },
    ],
  },
  states: ["stopped", "cleared", "offline", "other", "no-storage", "busy"],
  reached(plan: RetryHistory) {
    const r = new Set<string>();
    let tries = 0;
    for (const e of plan.events) {
      if (e.type == "fail" && !e.online) r.add("offline");
      if (e.type == "fail" && !e.storage) r.add("no-storage");
      if (e.type == "fail" && e.busy != "none" && e.online && e.storage && tries < RETRY_WAITS.length) r.add("busy");
      if (e.type == "other") r.add("other");
      if (e.type == "fail" && e.online && e.storage && tries >= RETRY_WAITS.length) r.add("stopped");
      if (e.type == "run" && tries) r.add("cleared");
      if (e.type == "fail" && e.online && e.storage && tries < RETRY_WAITS.length) tries++;
      if (e.type == "run") tries = 0;
    }
    return r;
  },
  model: (plan) => model(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan: RetryHistory, observe) {
        const steps: Step[] = await withLiveEnv(
          {
            url: "https://app.example.com/ada/doc",
            fetchImpl: async (input) =>
              String(input) == "/api/release"
                ? new Response(JSON.stringify({ version: "v1", files: {} }), { headers: { "content-type": "application/json" } })
                : new Response("", { headers: { "x-erga-build": "b1" } }),
          },
          async (env) => {
            ownFiles();
            let missed = 0;
            const out: Step[] = [];
            for (const e of plan.events) {
              const before = env.reloaded;
              const heard = missed;
              const at = env.nowMs();
              if (e.type == "run") {
                // (A page loaded again: no live.js of the page before.)
                delete env.win.ergaLive;
                delete env.win.ergaLiveQueue;
                mountLive(() => null);
                await env.flushMicrotasks();
              } else if (e.type == "other") {
                // (Live.js's word of a missed file, heard here: what it does then is its own law, live-runtime.ts.)
                const was = env.win.ergaLive;
                env.win.ergaLive = { missed: () => void missed++ };
                env.win.dispatchEvent({ type: "error", target: OTHER[e.file] } as { type: string });
                env.win.ergaLive = was;
              } else {
                // A page loaded afresh: its scripts tell live.js (not there yet) what holds it and what flushes it.
                delete env.win.ergaLive;
                delete env.win.ergaLiveQueue;
                // (A page with no such script: none, and nothing queued for live.js.)
                if (e.busy == "held") live((l) => l.hold(() => (env.nowMs() < at + BUSY_ENDS.held ? "a drag" : null)));
                if (e.busy == "unsaved") live((l) => l.flush(async () => env.nowMs() >= at + BUSY_ENDS.unsaved));
                if (e.busy == "flush-fails") live((l) => l.flush(() => Promise.reject(new Error("the room is down"))));
                env.navigator.onLine = e.online;
                env.storageThrow = !e.storage;
                env.win.dispatchEvent({ type: "error", target: { tagName: "SCRIPT", src: LIVE_SRC } } as { type: string });
              }
              const key = () => {
                if (e.type != "fail") return;
                if (e.busy in INPUT) env.win.dispatchEvent({ type: INPUT[e.busy as keyof typeof INPUT] });
                if (e.busy == "frame-keys") live((l) => l.activity());
              };
              key();
              let reloadAfter: number | null = null;
              for (let t = 500; t <= 20_000 && reloadAfter == null; t += 500) {
                await env.advance(500);
                if (env.reloaded > before) reloadAfter = t;
                else if (t % 1000 == 0 && t <= 6000) key();
              }
              env.storageThrow = false;
              out.push({ reloadAfter, tries: env.storage.get(KEY) ?? null, missed: missed > heard });
            }
            return out;
          }
        );
        observe("steps", steps);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("client-live-load-again-when-live-did-not-load", "steps", obsOf(trace, "steps"), expected, "the page's loads again diverged") ??
    pass,
});
