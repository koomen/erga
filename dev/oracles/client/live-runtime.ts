// Oracles for client/live/live.ts:
//   1. client.live.sign-out-and-notes  — 401 asMe() sign-out boundary, fetch failure rechecks, connection notes, queue drain
//   2. client.live.release-and-reload  — release checks, CSS hot-swap restyle, blockers, loopDelay, flush, keepAll/pagehide, savePage/restorePage
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { mountLive } from "../../../client/live/live.ts";
import { RESTORE_KEY, type Saved } from "../../../client/live/restore.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { FakeDetailsElement, FakeInputElement, FakeSelectElement, FakeTextAreaElement, withLiveEnv } from "./live-dom-harness.ts";

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// ================================================================ 1. Sign-out 401 boundary, fetch rechecks & connection notes

const SignOutNoteSchema = Schema.Struct({
  signedInPage: Schema.Boolean,
  startOnline: Schema.Boolean,
  useRequestObj: Schema.Boolean,
  customNote: Schema.Boolean,
});
type SignOutNoteHistory = typeof SignOutNoteSchema.Type;

defineOracle({
  id: "client.live.sign-out-and-notes",
  owns: ["client/live/live.ts"],
  law: {
    id: "client-live-401-as-me-and-connection-notes",
    statement:
      "live.ts triggers signedOut() ONLY on 401 responses to same-origin cookie requests without Authorization on signed-in pages (never on cross-origin, Authorization, credentials:'omit', or signed-out pages), fires queued and late signedOut listeners once while showing a persistent Sign-in alert with ?next=, triggers release rechecks on 5xx, /api/ 400/404, and non-abort/timeout fetch errors, manages connection notes (4s online delay, immediate offline/gone, note:null suppression, down->up recheckSoon), and drains ergaLiveQueue safely.",
    authority: "client/live/live.ts",
  },
  arbitrary: Arbitrary.schema(SignOutNoteSchema),
  histories: {
    fixedSeeds: [4501, 4502],
    runs: 8,
    fixed: [
      {
        name: "live-signed-in-online-request-obj",
        enters: ["live:queue", "live:notes", "live:fetch-recheck", "live:signout"],
        history: { signedInPage: true, startOnline: true, useRequestObj: true, customNote: true },
      },
      {
        name: "live-signed-out-offline-string-url",
        enters: ["live:queue", "live:notes", "live:fetch-recheck", "live:signout-ignored"],
        history: { signedInPage: false, startOnline: false, useRequestObj: false, customNote: false },
      },
    ],
  },
  states: ["live:queue", "live:notes", "live:fetch-recheck", "live:signout", "live:signout-ignored"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: SignOutNoteHistory, observe) => {
        const releaseCalls: string[] = [];
        let fetchBehavior: (u: string, init?: RequestInit) => Promise<Response> = async () => jsonRes({ ok: true });
        const queueOrder: string[] = [];

        const ok = await withLiveEnv(
          {
            url: "https://app.example.com/docs/42?tab=edit#sec",
            onLine: h.startOnline,
            pollMs: 600_000,
            preQueue: [
              () => {
                queueOrder.push("thrower");
                throw new Error("boom-queue");
              },
              (l) => {
                queueOrder.push(`ran:${typeof l.keep}`);
              },
            ],
            fetchImpl: async (input, init) => {
              const u = input instanceof Request ? input.url : String(input);
              if (u.endsWith("/api/release")) {
                releaseCalls.push(u);
                return jsonRes({ version: "v1", files: {} });
              }
              return fetchBehavior(u, init);
            },
          },
          async (env) => {
            if (h.signedInPage) {
              const acct = env.doc.createElement("div");
              acct.setAttribute("data-erga-account", "in");
              env.doc.body.append(acct);
            }
            mountLive(() => null);
            await env.flushMicrotasks();

            // 1. ergaLiveQueue pre-drain & post-mount push (catching errors)
            const qObj = env.win.ergaLiveQueue as unknown as { push: (fn: (l: unknown) => void) => number };
            qObj.push(() => {
              throw new Error("late-throw");
            });
            qObj.push(() => {
              queueOrder.push("late-ok");
            });
            const queueOk = queueOrder.join(",") == "thrower,ran:function,late-ok" && releaseCalls.length == 1;
            if (queueOk) observe("reach", "live:queue");

            // 2. Connection notes: first up does not recheck; note:null suppressed; 4s delay online vs 0s offline; gone immediate; down->up rechecks
            const api = env.api();
            const findNote = () => env.doc.body.children.find((c) => c.className == "erga-live-note") ?? null;
            api.connection("silent-room", "down", null);
            await env.advance(5000);
            const nullSuppressed = findNote() === null;
            api.connection("silent-room", null);

            // First "up" is no news (does not call /api/release) and never shows a note
            const relBeforeUp = releaseCalls.length;
            api.connection("main", "up");
            api.connection("main", "up"); // duplicate state no-op
            await env.advance(5000);
            const firstUpNoRecheck = releaseCalls.length == relBeforeUp && findNote() === null;

            // Down: delayed 4000ms online, immediate offline
            const customCopy = h.customNote ? "Edits sync later" : undefined;
            api.connection("main", "down", customCopy);
            const noteAt0 = findNote();
            let delayOk = false;
            if (h.startOnline) {
              await env.advance(3999);
              const noteAt3999 = findNote();
              await env.advance(1);
              const noteAt4000 = findNote();
              delayOk =
                noteAt0 === null &&
                noteAt3999 === null &&
                noteAt4000 !== null &&
                noteAt4000.tagName == "DIV" &&
                noteAt4000.getAttribute("role") == "status" &&
                noteAt4000.textContent == (customCopy ?? "Reconnecting…");
            } else {
              delayOk =
                noteAt0 !== null &&
                noteAt0.tagName == "DIV" &&
                noteAt0.getAttribute("role") == "status" &&
                noteAt0.textContent == (customCopy ?? "Reconnecting…");
            }

            // Going offline triggers immediate note even if online timer was pending; state==null clears it permanently
            api.connection("main", null);
            await env.advance(5000);
            const clearedOnNull = findNote() === null;
            env.navigator.onLine = true;
            api.connection("sub", "down");
            const beforeOffline = findNote();
            env.navigator.onLine = false;
            env.win.dispatchEvent({ type: "offline" });
            const afterOffline = findNote();
            env.navigator.onLine = true;
            env.win.dispatchEvent({ type: "online" });
            api.connection("sub", null);

            // "gone" shows immediately even online and overrides "down"
            api.connection("other", "down", "Down note");
            api.connection("doc", "gone", "Document deleted");
            const goneNote = findNote();
            const goneOk =
              goneNote !== null &&
              goneNote.textContent == "Document deleted" &&
              env.doc.body.children.filter((c) => c.className == "erga-live-note").length == 1;
            api.connection("doc", null);
            api.connection("other", null);

            // down -> up triggers immediate recheck + recheckSoon at 10s & 60s, and clears down note permanently
            await env.advance(5000);
            const relBeforeReconn = releaseCalls.length;
            api.connection("sock", "down", null);
            api.connection("sock", "up");
            await env.flushMicrotasks();
            const afterReconn = releaseCalls.length;
            await env.advance(10_000);
            const after10s = releaseCalls.length;
            const noNoteWhileUp = findNote() === null;
            await env.advance(50_000);
            const after60s = releaseCalls.length;
            api.connection("sock", null);
            const reconnOk = noNoteWhileUp && afterReconn == relBeforeReconn + 1 && after10s == afterReconn + 1 && after60s == after10s + 1;
            const notesOk =
              nullSuppressed &&
              firstUpNoRecheck &&
              delayOk &&
              clearedOnNull &&
              beforeOffline === null &&
              afterOffline !== null &&
              goneOk &&
              reconnOk;
            if (notesOk) observe("reach", "live:notes");

            // 3. window.fetch failure-triggered rechecks (5xx, /api/ 400/404, non-/api/ 404 ignored, Abort/Timeout ignored, network error rechecks)
            const wFetch = env.win.fetch as typeof fetch;
            await env.advance(5000);
            const r0 = releaseCalls.length;
            fetchBehavior = async () => new Response("nope", { status: 404 });
            await wFetch("/docs/missing"); // non-/api/ 404 must NOT recheck
            await env.flushMicrotasks();
            const nonApi404Ignored = releaseCalls.length == r0;

            await wFetch(new URL("https://app.example.com/api/item")); // /api/ 404 MUST recheck
            await env.flushMicrotasks();
            const api404Checked = releaseCalls.length == r0 + 1;

            await env.advance(5000);
            fetchBehavior = async () => new Response("bad", { status: 400 });
            await wFetch(new Request("https://app.example.com/api/save")); // /api/ 400 MUST recheck
            await env.flushMicrotasks();
            const api400Checked = releaseCalls.length == r0 + 2;

            await env.advance(5000);
            fetchBehavior = async () => new Response("err", { status: 502 });
            await wFetch("/page-502"); // 5xx MUST recheck
            await env.flushMicrotasks();
            const s502Checked = releaseCalls.length == r0 + 3;

            await env.advance(5000);
            fetchBehavior = async () => {
              throw Object.assign(new Error("aborted"), { name: "AbortError" });
            };
            let abortThrew = false;
            try {
              await wFetch("/api/aborted");
            } catch {
              abortThrew = true;
            }
            fetchBehavior = async () => {
              throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
            };
            let timeoutThrew = false;
            try {
              await wFetch("/api/timeout");
            } catch {
              timeoutThrew = true;
            }
            await env.flushMicrotasks();
            const abortTimeoutIgnored = abortThrew && timeoutThrew && releaseCalls.length == r0 + 3;

            fetchBehavior = async () => {
              throw new TypeError("network down");
            };
            let netThrew = false;
            try {
              await wFetch("/api/down");
            } catch {
              netThrew = true;
            }
            await env.flushMicrotasks();
            const netErrChecked = netThrew && releaseCalls.length == r0 + 4;
            const fetchRecheckOk =
              nonApi404Ignored && api404Checked && api400Checked && s502Checked && abortTimeoutIgnored && netErrChecked;
            if (fetchRecheckOk) observe("reach", "live:fetch-recheck");

            // 4. 401 sign-out interception & asMe() boundary
            const signedOutHits: string[] = [];
            api.signedOut(() => {
              signedOutHits.push("thrower");
              throw new Error("listener-err");
            });
            api.signedOut(() => {
              signedOutHits.push("ok-1");
            });
            fetchBehavior = async () => new Response("unauth", { status: 401 });

            // Non-asMe 401s must NEVER trigger sign-out
            await wFetch("https://other.example.com/api/me");
            await wFetch(
              h.useRequestObj
                ? new Request("https://app.example.com/api/me", { headers: { Authorization: "Bearer tok" } })
                : "https://app.example.com/api/me",
              h.useRequestObj ? undefined : { headers: { Authorization: "Bearer tok" } }
            );
            const omitReq = new Request("https://app.example.com/api/me");
            Object.defineProperty(omitReq, "credentials", { value: "omit" });
            await wFetch(
              h.useRequestObj ? omitReq : "https://app.example.com/api/me",
              h.useRequestObj ? undefined : { credentials: "omit" }
            );
            const nonAsMeSafe = signedOutHits.length == 0 && findNote() === null;

            // Real same-origin cookie 401
            await wFetch(h.useRequestObj ? new Request("https://app.example.com/api/me") : "/api/me");
            await env.flushMicrotasks();

            let signOutOk = false;
            if (h.signedInPage) {
              // Second 401 must not fire listeners twice; late listener fires immediately
              await wFetch("/api/me");
              api.signedOut(() => {
                signedOutHits.push("late");
              });
              const alertNote = findNote();
              const link = alertNote?.querySelector("a") ?? null;
              const hrefBeforeClick = link?.href ?? "";
              link?.dispatchEvent({ type: "click" });
              const hrefAfterClick = link?.href ?? "";
              // Subsequent showNote() via connection change must preserve exact link instance and single alert node
              api.connection("x", "down", "Should not overwrite");
              await env.advance(5000);
              const linksAfter = alertNote?.querySelectorAll("a") ?? [];
              const notesCount = env.doc.body.children.filter((c) => c.className == "erga-live-note").length;
              signOutOk =
                nonAsMeSafe &&
                signedOutHits.join(",") == "thrower,ok-1,late" &&
                alertNote !== null &&
                notesCount == 1 &&
                alertNote.getAttribute("role") == "alert" &&
                alertNote.style.pointerEvents == "auto" &&
                alertNote.textContent.includes("You are signed out.") &&
                link?.textContent == "Sign in" &&
                hrefBeforeClick == "/auth/sign-in" &&
                hrefAfterClick == `/auth/sign-in?next=${encodeURIComponent("/docs/42?tab=edit#sec")}` &&
                linksAfter.length == 1 &&
                linksAfter[0] === link;
              if (signOutOk) observe("reach", "live:signout");
            } else {
              signOutOk = nonAsMeSafe && signedOutHits.length == 0 && findNote() === null;
              if (signOutOk) observe("reach", "live:signout-ignored");
            }

            return queueOk && notesOk && fetchRecheckOk && signOutOk;
          }
        );
        observe("signout_notes", { ok });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "signout_notes")?.value;
    return differs("client-live-401-as-me-and-connection-notes", "signout_notes", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "cross-origin-401-signs-out-caught",
      law: "client-live-401-as-me-and-connection-notes",
      history: "live-signed-in-online-request-obj",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "signout_notes" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 2. Release check, restyle, safe reload, keepAll & savePage/restorePage

const ReloadCaseSchema = Schema.Literals(["restyle-poll-visibility", "blockers-flush-loop-keep", "save-restore-security"]);
const ReloadHistorySchema = Schema.Struct({
  kind: ReloadCaseSchema,
  flag: Schema.Boolean,
});
type ReloadHistory = typeof ReloadHistorySchema.Type;

defineOracle({
  id: "client.live.release-and-reload",
  owns: ["client/live/live.ts"],
  law: {
    id: "client-live-restyle-safe-reload-and-state-restore",
    statement:
      "live.ts hot-swaps CSS-only release changes via restyle() without reloading, skips X-Erga-Check on initial load and checks MADE_FOR on version change or strong trigger, respects visibilitychange (>30s) and visible-only polling, defers reloads while composing/pointerHeld/active/held or when flush() fails (bypassing blockers when hidden), applies exponential loopDelay backoff, prunes >200KB keepers on storage quota failure, saves only everyReload keepers on pagehide, excludes password/file/hidden/default/[data-live-skip] fields in savePage(), and restores delayed fields/details/scroll/focus without overwriting user edits or fighting user touch.",
    authority: "client/live/live.ts",
  },
  arbitrary: Arbitrary.schema(ReloadHistorySchema),
  histories: {
    fixedSeeds: [4503, 4504],
    runs: 8,
    fixed: [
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
  states: ["live:restyle", "live:poll-vis", "live:blockers", "live:reload-keep", "live:save-sec", "live:restore"],
  model: (h: ReloadHistory) => ({ kind: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ReloadHistory, observe) => {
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

              // Hidden tab: interval poll skipped; returning visible <= 30s skipped; > 30s triggers "shown"
              const relBeforeHide = releaseFetches;
              env.doc.visibilityState = "hidden";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.advance(20_000);
              env.doc.visibilityState = "visible";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.flushMicrotasks();
              const shortHideIgnored = releaseFetches == relBeforeHide;

              env.doc.visibilityState = "hidden";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.advance(65_000); // passes 60s interval while hidden (must NOT poll!)
              const hiddenPollSkipped = releaseFetches == relBeforeHide;
              env.doc.visibilityState = "visible";
              env.doc.dispatchEvent({ type: "visibilitychange" });
              await env.flushMicrotasks();
              const longHideChecked = releaseFetches == relBeforeHide + 1;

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
              const pollVisOk = shortHideIgnored && hiddenPollSkipped && longHideChecked && s500NoReload && pageBuildReloaded;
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
              flushPass = true;
              await env.advance(10_000);
              await env.runIdle();
              // pagehide AFTER reloading must NOT overwrite RESTORE_KEY with hand: true!
              env.win.dispatchEvent({ type: "pagehide" });

              const savedAfter = JSON.parse(env.storage.get(RESTORE_KEY) ?? "null") as Saved | null;
              const reloadHistory = JSON.parse(env.storage.get("erga:live:reloads") ?? "[]") as number[];
              const reloadKeepOk =
                pagehideBeforeOk &&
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

              env.doc.body.append(pw, fileIn, hiddenIn, defIn, skipWrap, titleIn, chk, sel, ta, dup2, det, panel);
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
      name: "password-field-saved-caught",
      law: "client-live-restyle-safe-reload-and-state-restore",
      history: "live-save-restore-complete",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "reload" ? { ...o, value: { kind: "bad" } } : o)),
    },
  ],
});
