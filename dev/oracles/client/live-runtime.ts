// Oracle for client/live/live.ts (`client.live.release-and-reload`): what keeps a person's open page in step with a
// new release. Three scripts (below), and four kinds of history that each have a small model:
//   - asks (./live-asks-histories.ts): when the page asks the server about its code, and what it does with the
//     answer: nothing, a new stylesheet in place, or a reload.
//   - said (./live-asks-histories.ts): the note in the corner while a connection is down or the person is signed out.
//   - moment (./live-moment-histories.ts): when the reload comes: not while the person types, points or composes, not
//     while a script holds it back, and only after what they wrote was sent.
//   - kept (./live-kept-histories.ts): what the page that goes keeps (fields, scroll, focus, what scripts ask it to
//     keep) and what the page that comes puts back, never over what the person did since.
// It holds the fixes of four bugs: a storage too small for what the scripts keep kept nothing, not even the page's
// fields and scroll (kept); a panel scrolled only sideways came back at the start when its content came late (kept),
// and when it had the room but took no scroll yet (kept); the note went on with the words of a connection that was
// back while a newer one was down (said).
// And one thing of the tests' own: the quiet moment follows their timescale (shared/browser/timescale.ts), as the
// other waits do. A journey that sat through its 2.5 s cost the suite 3 s of its 60, and no journey fails without it.
// Imported by dev/oracles/client/machines-laws.ts.
//
// Survivors: 626 of the 707 faults that gaps.ts plants in client/live/live.ts are caught (88.5%, 2026-12-11).
//   - text joined with `+` (6): the tool's fault changes only a sum of numbers, so these run as written.
//   - `return false`, `return {}` and `return 0` as undefined (3): the caller asks only whether it is true, spreads
//     it (nothing adds nothing), or does not read it.
//   - `wasUp` of a connection first heard of as up (1): it is read only while the connection is down, and going
//     down writes it again.
//   - `if (out) return` in signedOut (1): the second time the list of listeners is empty and the note has its link.
//   - the note's link made again each time (1): the note ends with the same words and the same link.
//   - how the note and its link look (4): the oracle does not read their styles.
//   - `passive`, and `once` and `passive` of the next page's touch listeners (3): no listener here stops an event,
//     and a second touch sets the same mark.
//   - the two guards of inUse (2): no address gives a path outside /_erga/, and such a path is in the list but
//     never looked up: the server names only files under /_erga/.
//   - `>=` of MISS_MS as `>` (2): the ask MISS_MS after a miss answers a moment after its timer, so its answer is
//     always more than MISS_MS after the miss.
//   - the guard `if (confirming) return` of a 404's ask again (1): without it each 404 asks again on its own, and each
//     answer does what the one ask would: only the number of requests differs.
//   - the refetch's `cache: "reload"` and `credentials: "omit"` (2): the histories' fetch does not read its options;
//     the browser's does (tests/e2e/shell/release.e2e.ts, Pete's chunk).
//   - the misses' guard `changed.every(style.css only) &&`, dropped or its `==` swapped (2): with any other change
//     the page reloads for the release anyway, the same reload.
//   - the names of the reasons "later" (2), "loaded" (2), "shown" and "every minute" (6): only "a request failed" and
//     "reconnected" change a check, and a check for "loaded" runs before the page knows any release.
//   - the console lines' words (3): the oracle does not read the console.
//   - `version ?? null` (1): undefined is "not known yet" too.
//   - `|| "[]"` (2): JSON.parse of "" throws, and the catch leaves the empty list.
//   - loopDelay with no reload before (1): the result is not a number, and a timer set for that fires at once, as
//     for 0.
//   - keyOf's `if (!p)` and last `null`, and the four `if (k)` of its callers (6): every element under the body has
//     a parent, so keyOf always gives a key.
//   - the size test of a scrolled element (2): differs only for an element with a pixel or less to scroll.
//   - `instanceof HTMLDetailsElement` when saving (1): the next page opens only a real details element.
//   - the caret read for an element that is no field (1): it has none, and JSON drops the two undefined values.
//   - `typeof v == "string"` (1): differs only when a kept tick meets a field of another kind; no history has one.
//   - `bubbles` (1): the histories listen on the field itself.
//   - the caret's guards and `focus.end ?? focus.start` (3): differ only for a focused field with no caret (a
//     checkbox), where the browser refuses the call inside the try.
//   - `!touched` in the test for another step (2): more steps follow with nothing left to do; the page ends the
//     same.
//   - `readyState == "loading"` and its `once` (3): no history loads live.ts into a document that is still loading.
//   - `typeof document != "undefined"` (2): every history has a document.

import { Arbitrary, Schema } from "effect";
import { mountLive } from "../../../client/live/live.ts";
import { RESTORE_KEY, type Saved } from "../../../client/live/restore.ts";
import { agentPanel } from "../../../server/pages/agent.ts";
import type { Session } from "../../../server/platform.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  asksDrive,
  asksFixed,
  asksModel,
  AsksSchema,
  backWhileAnotherIsDown,
  saidDrive,
  saidFixed,
  saidModel,
  SaidSchema,
} from "./live-asks-histories.ts";
import { FakeDetailsElement, FakeInputElement, FakeSelectElement, FakeTextAreaElement, withLiveEnv } from "./live-dom-harness.ts";
import { keptDrive, keptFixed, keptModel, KeptSchema, keptStates } from "./live-kept-histories.ts";
import { momentDrive, momentFixed, momentModel, MomentSchema } from "./live-moment-histories.ts";

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// ================================================================ 2. Release check, restyle, safe reload, keepAll & savePage/restorePage

const ReloadCaseSchema = Schema.Literals(["restyle-poll-visibility", "blockers-flush-loop-keep", "save-restore-security"]);
// A history is one of three scripts (below), or one with a model of its own: ./live-asks-histories.ts, ./live-moment-histories.ts, ./live-kept-histories.ts.
const ReloadHistorySchema = Schema.Union([
  Schema.Struct({ kind: ReloadCaseSchema, flag: Schema.Boolean }),
  AsksSchema,
  MomentSchema,
  KeptSchema,
  SaidSchema,
]);
type ReloadHistory = typeof ReloadHistorySchema.Type;

defineOracle({
  id: "client.live.release-and-reload",
  owns: ["client/live/live.ts"],
  law: {
    id: "client-live-restyle-safe-reload-and-state-restore",
    statement:
      "An open page asks the server about its code as it loads, every minute (hidden or shown), as the tab is hidden, when it is shown again after more than half a minute, when a connection that was down is back, and when a request fails as a server that is going away fails. A click on Sign in pauses these checks and automatic reloads for up to a minute, even while hidden. A new stylesheet alone is taken in place. Any other change reloads the page only once the person is away (the tab hidden, or no input for 10 minutes), unless the page's code can no longer work with the server's (another WIRE, or a request or file failed); then at the first safe moment: not while the person types, points or composes, not while a script holds it back, and only after what they wrote was sent; a hidden page does not wait for the person. A page that reloaded a moment ago waits longer each time; the reloaded page says \"Erga was updated\" for a few seconds. The page that goes keeps the fields the person changed, the scroll, the focus and what scripts asked it to keep, but no password, file, hidden field or field marked to skip. When the storage is too small, what the scripts keep goes first, the largest before the rest, and the page's own fields and scroll stay. The page that comes puts them back, never over what the person did since, and a scroll once there is room for it down and across, again until the panel takes it. While a connection stays down, or the person is signed out, a note at the foot of the page says so; it does not go on with the words of a connection that is back.",
    authority: "client/live/live.ts",
  },
  arbitrary: Arbitrary.schema(ReloadHistorySchema),
  histories: {
    fixedSeeds: [4503, 4504],
    runs: 40,
    fixed: [
      ...asksFixed,
      ...momentFixed,
      ...keptFixed,
      ...saidFixed,
      {
        name: "live-restyle-poll-vis-dataset-for",
        enters: ["live:restyle", "live:poll-vis"],
        history: { kind: "restyle-poll-visibility", flag: true },
      },
      {
        name: "live-restyle-poll-vis-fallback-url",
        enters: ["live:restyle", "live:poll-vis"],
        history: { kind: "restyle-poll-visibility", flag: false },
      },
      {
        name: "live-blockers-flush-keep-visible",
        enters: ["live:blockers", "live:reload-keep"],
        history: { kind: "blockers-flush-loop-keep", flag: true },
      },
      {
        name: "live-blockers-flush-keep-hidden",
        enters: ["live:blockers", "live:reload-keep"],
        history: { kind: "blockers-flush-loop-keep", flag: false },
      },
      {
        name: "live-save-restore-complete",
        enters: ["live:save-sec", "live:restore"],
        history: { kind: "save-restore-security", flag: true },
      },
      {
        name: "live-save-restore-loading-touched",
        enters: ["live:save-sec", "live:restore"],
        history: { kind: "save-restore-security", flag: false },
      },
    ],
  },
  states: [
    "live:restyle",
    "live:poll-vis",
    "live:blockers",
    "live:reload-keep",
    "live:save-sec",
    "live:restore",
    "live:asked-and-reloaded",
    "live:asked-and-restyled",
    "live:signed-out",
    "live:waited",
    "live:held-back",
    "live:put-back",
    "live:note",
    "live:keepers-dropped",
    "live:sideways-late",
    "live:sideways-stiff",
    "live:note-after-another-is-back",
  ],
  model: (h: ReloadHistory): unknown =>
    h.kind == "asks"
      ? asksModel(h)
      : h.kind == "moment"
        ? momentModel(h)
        : h.kind == "kept"
          ? keptModel(h)
          : h.kind == "said"
            ? saidModel(h)
            : { kind: h.kind },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ReloadHistory, observe) => {
        if (h.kind == "asks") {
          const seen = await asksDrive(h);
          if (seen.reloads) observe("reach", "live:asked-and-reloaded");
          else if (seen.sheets.join() != "/_erga/style-aaaa1111.css") observe("reach", "live:asked-and-restyled");
          if (seen.heard) observe("reach", "live:signed-out");
          return observe("reload", seen);
        }
        if (h.kind == "moment") {
          const seen = await momentDrive(h);
          observe("reach", seen.reloadAt == null ? "live:held-back" : "live:waited");
          return observe("reload", seen);
        }
        if (h.kind == "kept") {
          const seen = await keptDrive(h);
          if (seen.fields.some((f) => f.inputs) || seen.keeps.some((k) => k != "nothing")) observe("reach", "live:put-back");
          for (const state of keptStates(h)) observe("reach", state);
          return observe("reload", seen);
        }
        if (h.kind == "said") {
          const seen = await saidDrive(h);
          if (seen.seen.some((n) => n)) observe("reach", "live:note");
          if (backWhileAnotherIsDown(h)) observe("reach", "live:note-after-another-is-back");
          return observe("reload", seen);
        }
        let kind = "bad";
        if (h.kind == "restyle-poll-visibility") {
          let relStatus = 200;
          let relVersion = "v1";
          let relFiles: Record<string, string> = {
            "style.css": "/_erga/style-aaaa1111.css",
            "main.js": "/_erga/main-aaaa1111.js",
            "frame.js": "/_erga/frame-aaaa1111.js",
          };
          let pageBuild = "build-1";
          let pageStatus = 200;
          const releaseOpts: { cache?: string; credentials?: string }[] = [];
          const buildChecks: { url: string; checkHeader: string | null; redirect?: string; cache?: string; credentials?: string }[] = [];
          let releaseFetches = 0;

          await withLiveEnv(
            {
              url: "https://app.example.com/doc/a?edit=1",
              pollMs: 60_000,
              fetchImpl: async (input, init) => {
                const u = String(input);
                if (u == "/api/release") {
                  releaseFetches++;
                  releaseOpts.push({ cache: init?.cache, credentials: init?.credentials });
                  return relStatus == 200 ? jsonRes({ version: relVersion, files: relFiles }) : new Response("err", { status: relStatus });
                }
                buildChecks.push({
                  url: u,
                  checkHeader: new Headers(init?.headers).get("X-Erga-Check"),
                  redirect: init?.redirect,
                  cache: init?.cache,
                  credentials: init?.credentials,
                });
                return new Response("", { status: pageStatus, headers: { "x-erga-build": pageBuild } });
              },
            },
            async (env) => {
              const meta = env.doc.createElement("meta");
              meta.setAttribute("name", "erga-build");
              meta.setAttribute("content", "build-1");
              if (h.flag) meta.setAttribute("data-for", "/doc/a");
              env.doc.head.append(meta);

              const cssOld = env.doc.createElement("link");
              cssOld.setAttribute("rel", "stylesheet");
              cssOld.setAttribute("href", "/_erga/style-aaaa1111.css");
              const cssOtherOrigin = env.doc.createElement("link");
              cssOtherOrigin.setAttribute("rel", "stylesheet");
              cssOtherOrigin.setAttribute("href", "https://cdn.example.net/_erga/style-aaaa1111.css");
              const cssOtherStem = env.doc.createElement("link");
              cssOtherStem.setAttribute("rel", "stylesheet");
              cssOtherStem.setAttribute("href", "/_erga/fonts-aaaa1111.css");
              const script = env.doc.createElement("script");
              script.setAttribute("src", "/_erga/main-aaaa1111.js");
              env.doc.head.append(cssOld, cssOtherOrigin, cssOtherStem, script);
              env.win.ergaBuilt = { "frame.js": "/_erga/frame-aaaa1111.js" };

              mountLive(() => null);
              await env.flushMicrotasks();
              // Initial "loaded" must NOT perform X-Erga-Check: build; same-version minute poll also skips build check
              const initialNoBuildCheck =
                releaseFetches == 1 &&
                buildChecks.length == 0 &&
                releaseOpts[0]?.cache == "no-store" &&
                releaseOpts[0]?.credentials == "same-origin";
              await env.advance(60_000);
              const sameVerNoBuildCheck = releaseFetches == 2 && buildChecks.length == 0;

              // /api/release 500 must fail cleanly without reloading; let its backoff retry settle on v1
              relStatus = 500;
              await env.advance(60_000);
              const rel500Safe = env.reloaded == 0 && buildChecks.length == 0;
              relStatus = 200;
              await env.advance(10_000);

              // CSS-only change -> restyle() swaps ONLY matching same-origin stem link in place, removes old on onload, zero reload
              relVersion = "v2";
              relFiles = { ...relFiles, "style.css": "/_erga/style-bbbb2222.css" };
              await env.advance(50_000); // completes the 60s visible interval poll
              const linksAfterSwap = env.doc.head.querySelectorAll('link[rel="stylesheet"]');
              const freshLinks = linksAfterSwap.filter((l) => l.href == "/_erga/style-bbbb2222.css");
              const freshLink = freshLinks[0] ?? null;
              const oldStillBeforeLoad = env.doc.head.children.includes(cssOld);
              freshLink?.onload?.();
              const oldRemovedAfterLoad = !env.doc.head.children.includes(cssOld);
              const restyleOk =
                initialNoBuildCheck &&
                sameVerNoBuildCheck &&
                rel500Safe &&
                buildChecks.length == 1 &&
                buildChecks[0]!.url == (h.flag ? "/doc/a" : "/doc/a?edit=1") &&
                buildChecks[0]!.checkHeader == "build" &&
                buildChecks[0]!.redirect == "manual" &&
                buildChecks[0]!.cache == "no-store" &&
                buildChecks[0]!.credentials == "same-origin" &&
                linksAfterSwap.length == 4 &&
                freshLinks.length == 1 &&
                oldStillBeforeLoad &&
                oldRemovedAfterLoad &&
                env.doc.head.children.includes(cssOtherOrigin) &&
                env.doc.head.children.includes(cssOtherStem) &&
                env.reloaded == 0;
              if (restyleOk) observe("reach", "live:restyle");

              // Hidden tab: asks as it is hidden, and every minute while hidden; shown again after <= 30s asks nothing
              // more, after > 30s asks ("shown")
              const relBeforeHide = releaseFetches;
              env.doc.visibilityState = "hidden";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.advance(5000); // (the poll just before: the gap between two asks)
              const hideAsked = releaseFetches == relBeforeHide + 1;
              await env.advance(15_000);
              env.doc.visibilityState = "visible";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.flushMicrotasks();
              const shortHideIgnored = releaseFetches == relBeforeHide + 1;

              env.doc.visibilityState = "hidden";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.advance(65_000); // passes the 60s interval while hidden: it asks
              const hiddenPolled = releaseFetches == relBeforeHide + 3;
              env.doc.visibilityState = "visible";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.flushMicrotasks();
              const longHideChecked = releaseFetches == relBeforeHide + 4;

              // Page build 500 throws (caught as failed check), then page build change triggers reload
              await env.advance(5000);
              pageStatus = 500;
              env.api().check("reconnected");
              await env.flushMicrotasks();
              const s500NoReload = env.reloaded == 0;

              await env.advance(5000);
              pageStatus = 200;
              pageBuild = "build-2";
              env.api().check("reconnected");
              await env.advance(20_000);
              await env.runIdle();
              const pageBuildReloaded = env.reloaded == 1;
              const pollVisOk = hideAsked && shortHideIgnored && hiddenPolled && longHideChecked && s500NoReload && pageBuildReloaded;
              if (pollVisOk) observe("reach", "live:poll-vis");
              if (restyleOk && pollVisOk) kind = h.kind;
            }
          );
        } else if (h.kind == "blockers-flush-loop-keep") {
          let jsUrl = "/_erga/main-11111111.js";
          await withLiveEnv(
            {
              url: "https://app.example.com/board",
              pollMs: 600_000,
              withIdle: h.flag,
              fetchImpl: async (input) => {
                if (String(input) == "/api/release") return jsonRes({ version: "v1", files: { "main.js": jsUrl } });
                return new Response("", { status: 200 });
              },
            },
            async (env) => {
              const script = env.doc.createElement("script");
              script.setAttribute("src", "/_erga/main-11111111.js");
              env.doc.head.append(script);

              // Pre-seed loopDelay history with 1 recent reload (5s ago -> delay = 20s - 5s = 15s) + 1 expired (>15m)
              env.storage.set("erga:live:reloads", JSON.stringify([env.nowMs() - 20 * 60_000, env.nowMs() - 5000]));

              mountLive(() => null);
              await env.flushMicrotasks();
              const api = env.api();

              // Register keepers (one everyReload, one big >200KB, one throwing)
              api.keep("small", () => ({ ok: 1 }), { everyReload: true });
              api.keep("huge", () => "x".repeat(210_000));
              api.keep("broken", () => {
                throw new Error("keeper-err");
              });

              // pagehide BEFORE reloading saves ONLY everyReload keepers with hand: true
              env.win.dispatchEvent({ type: "pagehide" });
              const handSaved = JSON.parse(env.storage.get(RESTORE_KEY) ?? "null") as Saved | null;
              const pagehideBeforeOk =
                handSaved !== null &&
                handSaved.hand === true &&
                Object.keys(handSaved.keep).join(",") == "small" &&
                (handSaved.keep.small as { ok: number }).ok == 1;
              env.storage.delete(RESTORE_KEY);

              // Register holds (one throwing, one toggleable) and flush (pass initially so each blocker is tested in isolation!)
              let holdReason: string | null = null;
              let flushPass = true;
              api.hold(() => {
                throw new Error("bad-hold");
              });
              api.hold(() => holdReason);
              api.flush(async () => flushPass);

              // Trigger stale release
              jsUrl = "/_erga/main-22222222.js";
              await env.advance(5000);
              api.check("shown");
              await env.flushMicrotasks();

              // Still inside loopDelay (1 recent reload 10s ago -> 20s - 10s = 10s remaining!): must NOT reload at 9999ms!
              await env.advance(9999);
              await env.runIdle();
              const delayedByLoop = env.reloaded == 0;

              let blockersOk = false;
              if (h.flag) {
                // Test each blocker INDEPENDENTLY (holdReason=null, flushPass=true) so deleting any single guard reloads prematurely!
                env.win.dispatchEvent({ type: "compositionstart" });
                await env.advance(5000);
                await env.runIdle();
                const blockedComposing = env.reloaded == 0;
                env.win.dispatchEvent({ type: "compositionend" });

                env.win.dispatchEvent({ type: "pointerdown" });
                await env.advance(5000);
                await env.runIdle();
                const blockedPointer = env.reloaded == 0;
                env.win.dispatchEvent({ type: "pointercancel" });

                // Test each activity event type keeps page active (< 2500ms)
                let activityTypesOk = true;
                for (const evType of ["keydown", "input", "wheel", "touchmove"]) {
                  env.win.dispatchEvent({ type: evType });
                  await env.advance(2400);
                  await env.runIdle();
                  if (env.reloaded != 0) activityTypesOk = false;
                }
                api.activity();
                await env.advance(2400);
                await env.runIdle();
                const blockedActive = env.reloaded == 0 && activityTypesOk;

                // Now test hold alone (after activity window > 2500ms expires)
                holdReason = "editing";
                await env.advance(5000);
                await env.runIdle();
                const blockedHold = env.reloaded == 0;
                holdReason = null;

                // Now test flush alone returning false
                flushPass = false;
                await env.advance(5000);
                await env.runIdle();
                const blockedFlush = env.reloaded == 0;
                blockersOk = delayedByLoop && blockedComposing && blockedPointer && blockedActive && blockedHold && blockedFlush;
              } else {
                // Hidden tab bypasses composing/pointer/activity/hold AND skips requestIdleCallback; only flush blocks!
                holdReason = "editing";
                flushPass = false;
                env.win.dispatchEvent({ type: "compositionstart" });
                env.doc.visibilityState = "hidden";
                await env.advance(5000);
                const blockedFlushHidden = env.reloaded == 0;
                blockersOk = delayedByLoop && blockedFlushHidden;
              }
              if (blockersOk) observe("reach", "live:blockers");

              // Force quota error on >50_000 bytes so keepAll prunes "huge" (>200_000) and saves "small"!
              env.storageRejectAbove = 50_000;
              let scaledQuietOk = true;
              if (h.flag) {
                // The tests' timescale shortens the quiet moment as it does the other waits (shared/browser/timescale.ts):
                // at 0.1 the person is quiet 250 ms after their last key, and the page loads again then.
                const g = globalThis as { __ergaTimescale?: number };
                g.__ergaTimescale = 0.1;
                try {
                  await env.advance(2500);
                  api.activity();
                  flushPass = true;
                  await env.advance(200);
                  await env.runIdle();
                  const held = env.reloaded == 0;
                  await env.advance(700);
                  await env.runIdle();
                  scaledQuietOk = held && env.reloaded == 1;
                } finally {
                  delete g.__ergaTimescale;
                }
              }
              flushPass = true;
              await env.advance(10_000);
              await env.runIdle();
              // pagehide AFTER reloading must NOT overwrite RESTORE_KEY with hand: true!
              env.win.dispatchEvent({ type: "pagehide" });

              const savedAfter = JSON.parse(env.storage.get(RESTORE_KEY) ?? "null") as Saved | null;
              const reloadHistory = JSON.parse(env.storage.get("erga:live:reloads") ?? "[]") as number[];
              const reloadKeepOk =
                pagehideBeforeOk &&
                scaledQuietOk &&
                env.reloaded == 1 &&
                savedAfter !== null &&
                savedAfter.hand === undefined &&
                savedAfter.url == "/board" &&
                "small" in savedAfter.keep &&
                !("huge" in savedAfter.keep) &&
                reloadHistory.length == 3;
              if (reloadKeepOk) observe("reach", "live:reload-keep");
              if (blockersOk && reloadKeepOk) kind = h.kind;
            }
          );
        } else {
          // save-restore-security: verify savePage excludes secrets/default/[data-live-skip] and restorePage handles delayed arrival, user edits, touch, and DOMContentLoaded
          let savedSnapshot = null as Saved | null;
          let jsUrl = "/_erga/main-11111111.js";
          await withLiveEnv(
            {
              url: "https://app.example.com/form",
              pollMs: 600_000,
              withIdle: false,
              fetchImpl: async (input) => {
                if (String(input) == "/api/release") return jsonRes({ version: "v1", files: { "main.js": jsUrl } });
                return new Response("", { status: 200 });
              },
            },
            async (env) => {
              const script = env.doc.createElement("script");
              script.setAttribute("src", "/_erga/main-11111111.js");
              env.doc.head.append(script);

              // Build form elements: secret/excluded fields + valid changed fields + unchanged default + skipped + scrollable panel + details + duplicate id
              const pw = new FakeInputElement(env.doc, "password");
              pw.id = "pw";
              pw.value = "top-secret-password";
              const fileIn = new FakeInputElement(env.doc, "file");
              fileIn.id = "f-up";
              fileIn.value = "secret.pdf";
              const hiddenIn = new FakeInputElement(env.doc, "hidden");
              hiddenIn.id = "csrf";
              hiddenIn.value = "tok-123";
              const defIn = new FakeInputElement(env.doc, "text");
              defIn.id = "unchanged";
              defIn.defaultValue = "same";
              defIn.value = "same";

              const skipWrap = env.doc.createElement("div");
              skipWrap.setAttribute("data-live-skip", "");
              const skippedIn = new FakeInputElement(env.doc, "text");
              skippedIn.id = "skipped";
              skippedIn.value = "do-not-save";
              skipWrap.append(skippedIn);

              const titleIn = new FakeInputElement(env.doc, "text");
              titleIn.id = "title.1"; // exercises CSS.escape
              titleIn.value = "Edited Title";
              titleIn.selectionStart = 2;
              titleIn.selectionEnd = 6;

              const chk = new FakeInputElement(env.doc, "checkbox");
              chk.id = "agree";
              chk.checked = true;

              const sel = new FakeSelectElement(env.doc);
              sel.id = "role";
              sel.options = [
                { value: "read", selected: false, defaultSelected: true },
                { value: "edit", selected: true, defaultSelected: false },
              ];

              const ta = new FakeTextAreaElement(env.doc);
              ta.id = "dup"; // duplicate id forces :root>...:nth-child fallback!
              ta.value = "Draft note";
              const dup2 = env.doc.createElement("div");
              dup2.id = "dup";

              const det = new FakeDetailsElement(env.doc);
              det.id = "more";
              det.open = true;

              const panel = env.doc.createElement("div");
              panel.id = "pane";
              panel.scrollHeight = 800;
              panel.clientHeight = 200;
              panel.scrollTop = 180;
              panel.scrollLeft = 12;

              // The agent's log, with the marks the server's page gives it (server/pages/agent.ts): it keeps its own place
              // (it opens at its newest, client/agent), so its scroll is not kept.
              const own = env.doc.createElement("div");
              own.id = "agent-log";
              const marks = /<div [^>]*id="agent-log"[^>]*>/.exec(agentPanel({ login: "ada" } as Session))![0];
              for (const [, name] of marks.matchAll(/ (data-[a-z-]+)/g)) own.setAttribute(name!, "");
              own.scrollHeight = 800;
              own.clientHeight = 200;
              own.scrollTop = 40;

              env.doc.body.append(pw, fileIn, hiddenIn, defIn, skipWrap, titleIn, chk, sel, ta, dup2, det, panel, own);
              env.setWindowScroll(5, 120);
              env.doc.activeElement = titleIn;

              mountLive(() => null);
              await env.flushMicrotasks();
              jsUrl = "/_erga/main-22222222.js";
              await env.advance(5000);
              env.api().check("shown");
              await env.flushMicrotasks();
              await env.advance(10_000);
              savedSnapshot = JSON.parse(env.storage.get(RESTORE_KEY) ?? "null") as Saved | null;
            }
          );

          const page = savedSnapshot?.page as {
            scroll: [string, number, number][];
            fields: [string, string | boolean][];
            details: [string, boolean][];
            focus?: { key: string; start?: number | null; end?: number | null };
          } | null;
          const fieldMap = new Map(page?.fields ?? []);
          const allFieldJson = JSON.stringify(page?.fields ?? []);
          const saveSecOk =
            page !== null &&
            !allFieldJson.includes("top-secret-password") &&
            !allFieldJson.includes("secret.pdf") &&
            !allFieldJson.includes("tok-123") &&
            !allFieldJson.includes("do-not-save") &&
            !fieldMap.has("#unchanged") &&
            fieldMap.get("#title\\.1") == "Edited Title" &&
            fieldMap.get("#agree") === true &&
            fieldMap.get("#role") == "edit" &&
            [...fieldMap.entries()].some(([k, v]) => k.startsWith(":root>") && v == "Draft note") &&
            page.details.some(([k, open]) => k == "#more" && open === true) &&
            page.scroll.some(([k, x, y]) => k == "" && x == 5 && y == 120) &&
            page.scroll.some(([k, x, y]) => k == "#pane" && x == 12 && y == 180) &&
            !page.scroll.some(([k]) => k == "#agent-log") &&
            page.focus?.key == "#title\\.1" &&
            page.focus.start == 2 &&
            page.focus.end == 6;
          if (saveSecOk) observe("reach", "live:save-sec");

          // Restore pass: delayed DOM elements, user-edited field protected, scroll waits for scrollHeight, touch aborts scroll/focus
          const restoreOk = await withLiveEnv(
            {
              url: "https://app.example.com/form",
              readyState: h.flag ? "complete" : "loading",
              pollMs: 600_000,
              fetchImpl: async () => jsonRes({ version: "v1", files: {} }),
            },
            async (env) => {
              // Mount with empty body first; elements arrive later!
              mountLive(() => savedSnapshot);
              if (!h.flag) {
                env.doc.readyState = "complete";
                env.win.dispatchEvent({ type: "DOMContentLoaded" });
              }
              await env.advance(100);

              // Add fields (title.1 untouched -> restored; agree already edited by user -> NOT overwritten? Wait: checkbox user edited to false with defaultChecked=true)
              const titleIn = new FakeInputElement(env.doc, "text");
              titleIn.id = "title.1";
              let inputFired = 0;
              titleIn.addEventListener("input", () => {
                inputFired++;
              });
              const chk = new FakeInputElement(env.doc, "checkbox");
              chk.id = "agree";
              chk.defaultChecked = false;
              const sel = new FakeSelectElement(env.doc);
              sel.id = "role";
              sel.options = [
                { value: "read", selected: false, defaultSelected: true },
                { value: "admin", selected: true, defaultSelected: false }, // user already changed select!
                { value: "edit", selected: false, defaultSelected: false },
              ];
              const det = new FakeDetailsElement(env.doc);
              det.id = "more";
              const pane = env.doc.createElement("div");
              pane.id = "pane";
              pane.scrollHeight = 100; // too short for y=180 initially!
              pane.clientHeight = 100;
              env.doc.scrollingElement.scrollHeight = 1000;
              env.doc.scrollingElement.clientHeight = 300;
              env.doc.body.append(titleIn, chk, sel, det, pane);

              if (!h.flag) {
                // User touches before restore applies scroll/focus -> scroll & focus must NOT override user!
                env.win.dispatchEvent({ type: "wheel" });
              }
              await env.advance(150);
              const paneTooShortSkipped = pane.scrollTop == 0;
              pane.scrollHeight = 800; // now tall enough!
              await env.advance(150);

              return (
                titleIn.value == "Edited Title" &&
                inputFired == 1 &&
                chk.checked === true &&
                sel.value == "admin" && // preserved user edit!
                det.open === true &&
                paneTooShortSkipped &&
                (h.flag
                  ? pane.scrollTop == 180 &&
                    pane.scrollLeft == 12 &&
                    env.scrollCalls.some(([x, y]) => x == 5 && y == 120) &&
                    titleIn.focused &&
                    titleIn.selectionSet?.[0] == 2 &&
                    titleIn.selectionSet?.[1] == 6
                  : pane.scrollTop == 0 && !titleIn.focused)
              );
            }
          );
          if (restoreOk) observe("reach", "live:restore");
          if (saveSecOk && restoreOk) kind = h.kind;
        }
        observe("reload", { kind });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "reload")?.value;
    return differs("client-live-restyle-safe-reload-and-state-restore", "reload", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "a-reload-while-the-person-types-is-caught",
      law: "client-live-restyle-safe-reload-and-state-restore",
      history: "moment-waits-for-the-typing-to-end",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "reload" ? { ...o, value: { ...(o.value as object), reloadAt: 0, reloads: [0] } } : o)),
    },
    {
      name: "a-field-put-back-over-what-the-person-typed-since-is-caught",
      law: "client-live-restyle-safe-reload-and-state-restore",
      history: "kept-fields-typed-in-again-are-left-alone",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "reload"
            ? {
                ...o,
                value: {
                  ...(o.value as object),
                  fields: (o.value as { fields: object[] }).fields.map((f) => ({ ...f, value: "typed 0", inputs: 1 })),
                },
              }
            : o
        ),
    },
    {
      name: "password-field-saved-caught",
      law: "client-live-restyle-safe-reload-and-state-restore",
      history: "live-save-restore-complete",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "reload" ? { ...o, value: { kind: "bad" } } : o)),
    },
  ],
});
