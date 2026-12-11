// The Client oracle's law for a page whose live.js didn't load (client/inline/own-files.ts, client/common/module-retry.ts,
// and live.ts, which forgets the tries once it runs). Live.js is what loads a page again for a file that didn't load;
// when it didn't load itself (it, or a chunk it shares with the viewer's script), nothing else would: the live check
// "Offline reload" failed so twice on 2026-12-11. The page loads again by itself, after 1 s, 4 s and 15 s, then not
// again; offline not at all; once live.js runs, the next failure starts with the first wait again.
//
// Survivors: own-files.ts's `true` (listen in the capture phase): the harness's window hears an element's error either
// way; a browser's doesn't (an error on an element doesn't bubble), which release.e2e.ts's live.js step shows.

import { Arbitrary, Schema } from "effect";
import { RETRY_WAITS } from "../../../client/common/module-retry.ts";
import ownFiles from "../../../client/inline/own-files.ts";
import { mountLive } from "../../../client/live/live.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { withLiveEnv } from "./live-dom-harness.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;
const LIVE_SRC = "https://app.example.com/_erga/live-abcd1234.js";
const KEY = "erga-module-retry:live";

const RetryEventSchema = Schema.Union([
  /** Live.js's script element says it didn't load; `online`: what the browser says of the network. */
  Schema.Struct({ type: Schema.Literal("fail"), online: Schema.Boolean }),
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

function model(plan: RetryHistory): Step[] {
  let tries = 0;
  return plan.events.map((e) => {
    let reloadAfter: number | null = null;
    if (e.type == "fail" && e.online && tries < RETRY_WAITS.length) reloadAfter = RETRY_WAITS[tries++]!;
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
      "A page whose live.js didn't load loads again by itself after 1 s, 4 s and 15 s, three times in a row at most, and not while the browser is offline; another file of Erga's that didn't load never loads the page from here; once live.js runs, the count starts over.",
    authority: "client/inline/own-files.ts",
  },
  arbitrary: Arbitrary.schema(RetryHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    fixed: [
      {
        name: "three-fail-then-stop-run-clears",
        enters: ["stopped", "cleared", "offline", "other"],
        history: {
          events: [
            { type: "fail", online: true },
            { type: "other", file: "erga-script" },
            { type: "other", file: "erga-style" },
            { type: "other", file: "foreign-live" },
            { type: "other", file: "page-file" },
            { type: "other", file: "image" },
            { type: "fail", online: false },
            { type: "fail", online: true },
            { type: "fail", online: true },
            { type: "fail", online: true },
            { type: "run" },
            { type: "fail", online: true },
          ],
        },
      },
    ],
  },
  states: ["stopped", "cleared", "offline", "other"],
  reached(plan: RetryHistory) {
    const r = new Set<string>();
    let tries = 0;
    for (const e of plan.events) {
      if (e.type == "fail" && !e.online) r.add("offline");
      if (e.type == "other") r.add("other");
      if (e.type == "fail" && e.online && tries >= RETRY_WAITS.length) r.add("stopped");
      if (e.type == "run" && tries) r.add("cleared");
      if (e.type == "fail" && e.online && tries < RETRY_WAITS.length) tries++;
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
            // (Live.js's word of a missed file, heard here: what it does then is its own law, live-runtime.ts.)
            const hear = () => {
              env.win.ergaLive = { ...(env.win.ergaLive as object), missed: () => void missed++ };
            };
            hear();
            const out: Step[] = [];
            for (const e of plan.events) {
              const before = env.reloaded;
              const heard = missed;
              if (e.type == "run") {
                // (A page loaded again: no live.js of the page before.)
                delete env.win.ergaLive;
                delete env.win.ergaLiveQueue;
                mountLive(() => null);
                await env.flushMicrotasks();
                hear();
              } else {
                env.navigator.onLine = e.type == "other" || e.online;
                const target = e.type == "other" ? OTHER[e.file] : { tagName: "SCRIPT", src: LIVE_SRC };
                env.win.dispatchEvent({ type: "error", target } as { type: string });
              }
              let reloadAfter: number | null = null;
              for (let t = 500; t <= 20_000 && reloadAfter == null; t += 500) {
                await env.advance(500);
                if (env.reloaded > before) reloadAfter = t;
              }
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
