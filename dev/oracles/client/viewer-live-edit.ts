// Oracle for client/viewer/live.ts (`client.viewer.live`). It holds the fixes for the reload race and stale tab titles.
// Imported by dev/oracles/client/viewer-laws.ts.
//
// Survivors: 214 of the 227 faults that gaps.ts plants in live.ts are caught.
//   - `"?erga-v=" + targetVer` and `base + "/api/room?watch=view"` (2): the tool plants a fault only in a sum of
//     numbers, never in the joining of two texts. The histories read both whole addresses all the same.
//   - `removeEventListener("message", heard)` (1): an answer that is heard twice resolves a promise that has
//     resolved; nothing shows.
//   - `return reload()` as undefined (1): reload() runs all the same, and nobody reads what show() gives back.
//   - the three `valid` checks of an answer as `r` (3): contracts/page/messages.ts has made every other answer
//     "reload" before live.ts reads it.
//   - `Promise.resolve("skip")` as "" (1): only "reload" is asked for.
//   - `?? ""` after the erga-pages meta (1): the document's page always has that meta (server/documents/view.ts).
//   - `if (!pill) return` (1): the first change makes the pill, and no timer runs before a change.
//   - `text ?? ""` (1): a browser shows a textContent of null as "", and the pill is hidden then.
//   - (by hand, oracle-layout 2026-12-11) the pages origin joined to the page's folder as releaseFile's origin: the folder
//     that comes here is a path ("/…", no control character: decodePageProblem refuses any other), so the origin of
//     the two joined is the pages origin all the same. tests/unit/client/problems.test.ts holds the other three callers.
//   - `typeof e.data != "string"` (1): JSON.parse of what is no text fails, and the catch below drops it.
//   - `if (want == active) return` (1): a start of a socket that runs, or a stop of one that is stopped, does nothing
//     (shared/socket-phase.ts).

import { Arbitrary, Schema } from "effect";
import { DONE_MS, QUIET_MS } from "../../../client/common/writer-phase.ts";
import { viewerLive } from "../../../client/viewer/live.ts";
import { DELETED_NOTE, PING } from "../../../contracts/room/socket.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { createViewerEnv, makeEvent } from "./viewer-dom-harness.ts";

// ================================================================ 1. client/viewer/live.ts

const LiveCaseSchema = Schema.Literals([
  "skip-sibling-page",
  "check-css-skip",
  "check-css-restyled",
  "check-css-reload",
  "patch-html-only-ok",
  "patch-html-and-css-ok",
  "patch-html-ok-css-unused",
  "patch-html-ok-css-reload",
  "patch-timeout-reloads",
  "reload-script-and-throttle",
  "digest-reconnect-diff",
  "digest-lost-and-found",
  "odd-socket-messages",
  "hidden-catches-up-on-visible",
  "commenting-pauses-live",
  "edit-race-while-patch-in-flight",
  "nav-race-while-patch-in-flight",
  "close-4404-deleted",
  "close-4403-unshared",
]);

const LiveHistorySchema = Schema.Struct({
  kind: LiveCaseSchema,
  queueProblemOffline: Schema.Boolean,
});
type LiveHistory = typeof LiveHistorySchema.Type;

const PAGES = "https://d-live.pages.example/";
const WATCH = "wss://erga.example.com/d/d-live/api/room?watch=view";
const WRITING = "Ada is writing… (on)";
const UPDATED = "Updated now";
const filesAsk = (id: number, ...paths: string[]) => ({ type: "erga-files", paths, files: PAGES, id });
const patchAsk = (id: number) => ({ type: "erga-patch", page: "guide.html", files: PAGES, id });
/** A file of the page's own (`path`; "" on another site) that didn't load: the page's problem. */
const imageFrame = (path: string, url: string) => ({
  type: "problem",
  kind: "resource",
  path,
  line: 0,
  message: `Failed to load image "${url}"`,
  page: "guide.html",
});
const problemFrame = (message: string, line: number) => ({
  type: "problem",
  kind: "script",
  path: "app.js",
  line,
  message,
  page: "guide.html",
});

defineOracle({
  id: "client.viewer.live",
  owns: ["client/viewer/live.ts"],
  law: {
    id: "viewer-live-updates-and-race-safety",
    statement:
      "viewerLive watches <base>/api/room?watch=view (a ping as it opens), follows document renames on the root while keeping a subpage’s own title, scopes version updates (skip/check/patch/reload) and reloads only on the frame's word or its 3 s of silence, diffs digests across reconnects, throttles reloads by 2s, names the writer for QUIET_MS and says 'Updated now' for DONE_MS, pauses in hidden tabs and edit/comment mode, sends the frame's own page problems in the document's terms (at most 10 kept while offline, flushed on connect), clears cache on 4403/4404, and never reloads the frame after entering edit/comment mode or navigating away while an async frame check is in flight.",
    authority: "client/viewer/live.ts",
  },
  arbitrary: Arbitrary.schema(LiveHistorySchema),
  histories: {
    fixedSeeds: [3401, 3402],
    runs: 25,
    fixed: [
      {
        name: "live-skip-sibling-page",
        enters: ["live:skipped"],
        history: { kind: "skip-sibling-page", queueProblemOffline: true },
      },
      {
        name: "live-check-css-skip",
        enters: ["live:checked-no-reload"],
        history: { kind: "check-css-skip", queueProblemOffline: false },
      },
      {
        name: "live-check-css-restyled",
        enters: ["live:checked-no-reload"],
        history: { kind: "check-css-restyled", queueProblemOffline: false },
      },
      {
        name: "live-check-css-reload",
        enters: ["live:reloaded"],
        history: { kind: "check-css-reload", queueProblemOffline: false },
      },
      {
        name: "live-patch-html-only-ok",
        enters: ["live:patched"],
        history: { kind: "patch-html-only-ok", queueProblemOffline: true },
      },
      {
        name: "live-patch-html-and-css-ok",
        enters: ["live:patched"],
        history: { kind: "patch-html-and-css-ok", queueProblemOffline: false },
      },
      {
        name: "live-patch-html-ok-css-unused",
        enters: ["live:patched"],
        history: { kind: "patch-html-ok-css-unused", queueProblemOffline: false },
      },
      {
        name: "live-patch-html-ok-css-reload",
        enters: ["live:reloaded"],
        history: { kind: "patch-html-ok-css-reload", queueProblemOffline: false },
      },
      {
        name: "live-patch-timeout-reloads",
        enters: ["live:reloaded"],
        history: { kind: "patch-timeout-reloads", queueProblemOffline: false },
      },
      {
        name: "live-reload-script-and-throttle",
        enters: ["live:reloaded", "live:throttled"],
        history: { kind: "reload-script-and-throttle", queueProblemOffline: false },
      },
      {
        name: "live-digest-reconnect-diff",
        enters: ["live:patched"],
        history: { kind: "digest-reconnect-diff", queueProblemOffline: false },
      },
      {
        name: "live-digest-lost-and-found",
        enters: ["live:patched", "live:reloaded"],
        history: { kind: "digest-lost-and-found", queueProblemOffline: false },
      },
      {
        name: "live-odd-socket-messages",
        enters: ["live:ignored", "live:reloaded"],
        history: { kind: "odd-socket-messages", queueProblemOffline: true },
      },
      {
        name: "live-hidden-catches-up",
        enters: ["live:reloaded"],
        history: { kind: "hidden-catches-up-on-visible", queueProblemOffline: false },
      },
      {
        name: "live-commenting-pauses",
        enters: ["live:commenting-paused"],
        history: { kind: "commenting-pauses-live", queueProblemOffline: false },
      },
      {
        name: "live-edit-race-while-patch-in-flight",
        enters: ["live:race-aborted"],
        history: { kind: "edit-race-while-patch-in-flight", queueProblemOffline: false },
      },
      {
        name: "live-nav-race-while-patch-in-flight",
        enters: ["live:race-aborted"],
        history: { kind: "nav-race-while-patch-in-flight", queueProblemOffline: false },
      },
      {
        name: "live-4404-deleted",
        enters: ["live:ended"],
        history: { kind: "close-4404-deleted", queueProblemOffline: false },
      },
      {
        name: "live-4403-unshared",
        enters: ["live:ended"],
        history: { kind: "close-4403-unshared", queueProblemOffline: false },
      },
    ],
  },
  states: [
    "live:skipped",
    "live:checked-no-reload",
    "live:patched",
    "live:reloaded",
    "live:throttled",
    "live:ignored",
    "live:commenting-paused",
    "live:race-aborted",
    "live:ended",
  ],
  model: (h: LiveHistory) => {
    const k = h.kind;
    const paused = k == "commenting-pauses-live";
    const ended = k == "close-4404-deleted" || k == "close-4403-unshared";
    const noisy = !paused && (h.queueProblemOffline || (!ended && k != "edit-race-while-patch-in-flight"));
    const patchAndCss = k == "patch-html-and-css-ok" || k == "patch-html-ok-css-unused" || k == "patch-html-ok-css-reload";
    return {
      // The watch socket: one as the page opens, one more when the editor closes again. None for a commenter.
      sockets: paused ? [] : [WATCH, WATCH],
      connections: paused ? [] : ["view"],
      titles: paused ? [] : ["Reconnected", "Renamed", "Guide", "Renamed again"],
      firstFrame: paused ? null : PING,
      reloads:
        k == "check-css-reload" || k == "patch-html-ok-css-reload" || k == "patch-timeout-reloads" || k == "odd-socket-messages"
          ? ["?erga-v=v2"]
          : k == "reload-script-and-throttle"
            ? ["?erga-v=v2", "?erga-v=v3"]
            : k == "hidden-catches-up-on-visible"
              ? ["?erga-v=v3"]
              : k == "digest-lost-and-found"
                ? ["?erga-v=v4", "?erga-v=v5"]
                : [],
      // What the frame is asked, in order.
      asks:
        k == "check-css-skip" || k == "check-css-restyled" || k == "check-css-reload"
          ? [filesAsk(1, "style.css")]
          : k == "patch-html-only-ok" ||
              k == "patch-timeout-reloads" ||
              k == "edit-race-while-patch-in-flight" ||
              k == "nav-race-while-patch-in-flight"
            ? [patchAsk(1)]
            : patchAndCss
              ? [patchAsk(1), filesAsk(2, "style.css")]
              : k == "digest-reconnect-diff"
                ? [filesAsk(1, "old.css", "style.css"), patchAsk(2)]
                : k == "digest-lost-and-found"
                  ? [filesAsk(1, "style.css"), patchAsk(2)]
                  : [],
      // What the pill says at each look (see the drive): the writer until QUIET_MS after the last reload, then
      // "Updated now" for DONE_MS, then nothing.
      pill:
        k == "check-css-reload"
          ? [WRITING, WRITING, UPDATED, UPDATED, ""]
          : k == "reload-script-and-throttle"
            ? [WRITING, WRITING, WRITING, UPDATED, UPDATED, ""]
            : k == "patch-html-ok-css-reload" || k == "hidden-catches-up-on-visible" || k == "digest-lost-and-found"
              ? [WRITING]
              : [],
      pillElement:
        k == "check-css-reload" ||
        k == "reload-script-and-throttle" ||
        k == "patch-html-ok-css-reload" ||
        k == "hidden-catches-up-on-visible" ||
        k == "digest-lost-and-found"
          ? ["P", "status"]
          : null,
      // The first 10 problems of the frame's own page, kept until the socket opens; then each as it comes.
      queuedProblems: h.queueProblemOffline && !paused ? Array.from({ length: 10 }, (_, i) => problemFrame(`Err ${i}`, i + 1)) : [],
      onlineProblems:
        !ended && !paused && k != "edit-race-while-patch-in-flight"
          ? [problemFrame("OnlineErr", 9), imageFrame("img/pic.png", "img/pic.png"), imageFrame("", "https://cdn.example.com/_erga/lib.js")]
          : [],
      clearedDocCache: ended ? 1 : 0,
      endedNote:
        k == "close-4404-deleted" ? DELETED_NOTE : k == "close-4403-unshared" ? "This document is no longer shared with you." : null,
      socketStoppedOnEdit: true,
      // The page's word that one of Erga's files didn't load (see the drive's noise) is only that, of the file on the pages
      // origin, at the page's folder; one whose folder names another server is nothing.
      liveSaid: noisy ? ["pageMissed"] : [],
      liveMissed: noisy ? [`${PAGES}_erga/frame-aaaa1111.js`] : [],
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const env = createViewerEnv({
          docId: "d-live",
          ver: "v1",
          page: "guide.html",
          title: "Old",
          pagesOrigin: PAGES,
          fakeTimers: true,
          mockWs: true,
        });
        try {
          // The browser tells an observer only of the changes it asked for: here, a change of the body's class.
          const observers: { cb: () => void; target: unknown; opts: MutationObserverInit }[] = [];
          class ClassObserver {
            constructor(private cb: () => void) {}
            observe(target: unknown, opts: MutationObserverInit = {}) {
              observers.push({ cb: this.cb, target, opts });
            }
            disconnect() {}
          }
          Object.defineProperty(globalThis, "MutationObserver", { value: ClassObserver, configurable: true, writable: true });
          const setBodyClass = (name: string, on: boolean) => {
            env.doc.body.classList.toggle(name, on);
            for (const o of observers) {
              const hears = o.opts.attributes ?? Boolean(o.opts.attributeFilter);
              if (o.target == env.doc.body && hears && (!o.opts.attributeFilter || o.opts.attributeFilter.includes("class"))) o.cb();
            }
          };
          const settle = async () => {
            for (let i = 0; i < 8; i++) await Promise.resolve();
          };
          const view = (m: Record<string, unknown>) => ws?.emitMessage(JSON.stringify({ type: "view", ...m }));
          const asked = (type: string) =>
            env.sent
              .map((s) => s.msg as { type: string; id: number })
              .filter((m) => m.type == type && !answered.has(m.id))
              .at(-1);
          const answered = new Set<number>();
          // The frame's answer to the last question of that kind (none, when the question was never asked).
          const answer = (type: "erga-files" | "erga-patch", result: string, trusted = true) => {
            const ask = asked(type);
            if (!ask) return;
            if (trusted) answered.add(ask.id);
            env.dispatchPageMessage({ type: `${type}-done`, id: ask.id, result }, trusted);
          };
          const pillLog: string[] = [];
          const lookAtPill = () => {
            const p = env.doc.getElementById("erga-writer");
            pillLog.push(!p || p.hidden ? "" : `${p.textContent}${p.classList.contains("on") ? " (on)" : ""}`);
          };
          const problem = (message: string, line: number, trusted = true, file = `${PAGES}app.js`) =>
            env.dispatchPageMessage({ type: "erga-problem", base: "/", problem: { kind: "script", message, file, line } }, trusted);
          // A problem that says nothing (another site's script), a stranger's, one of the viewer's own script (a file
          // in its folder) and a message of no known kind: none of them goes to the document.
          const noise = () => {
            env.dispatchPageMessage({
              type: "erga-problem",
              base: "/",
              problem: { kind: "script", message: "Script error.", file: "", line: 0 },
            });
            problem("A stranger's", 1, false);
            problem("The viewer's own", 2, true, new URL("../../../client/viewer/frames.js", import.meta.url).href);
            // A file of Erga's that didn't load, in a folder that names another server after the pages origin: the
            // tab is told of a file on the pages origin, or nothing (oracle-layout, 2026-12-11).
            for (const base of [".evil.example/", "@evil.example/", "0/", "//evil.example/"])
              env.dispatchPageMessage({ type: "erga-problem", base, problem: { kind: "resource", tag: "script", url: "_erga/x.js" } });
            // The page says one of Erga's files didn't load in it: true or not (a document's own script can say it),
            // it is the page's word (pageMissed: the tab asks for the file itself), never a miss the tab saw (missed),
            // which would reload the page of a file that is there.
            env.dispatchPageMessage({
              type: "erga-problem",
              base: "/d/",
              problem: { kind: "resource", tag: "script", url: "../_erga/frame-aaaa1111.js" },
            });
            env.dispatchPageMessage({ type: "erga-unknown" });
          };
          const problemsSent = (from: number) =>
            (ws?.sent.slice(from) ?? []).filter((s) => s != PING).map((s) => (typeof s == "string" ? JSON.parse(s) : s));

          if (h.kind == "commenting-pauses-live") env.doc.body.classList.add("erga-commenting");
          viewerLive("/d/d-live");
          const ws = env.sockets[0];

          // 12 problems BEFORE the socket opens: the first 10 are kept.
          if (h.queueProblemOffline && ws) {
            noise();
            for (let i = 0; i < 12; i++) problem(`Err ${i}`, i + 1);
          }
          ws?.emitOpen();
          const titles: string[] = [];
          if (ws) {
            const page = env.doc.querySelector('meta[name="erga-page"]')!;
            const name = (title: string) => ws.emitMessage(JSON.stringify({ type: "name", name: { title, titleSet: true } }));
            page.content = "index.html";
            env.doc.documentElement.dataset.pageTitle = "Old";
            view({ ver: "v1", name: { title: "Reconnected", titleSet: true } });
            titles.push(env.doc.title);
            name("Renamed");
            titles.push(env.doc.title);
            page.content = "guide.html";
            env.doc.documentElement.dataset.pageTitle = "Guide";
            env.doc.title = "Guide";
            name("Renamed again");
            titles.push(env.doc.title, env.doc.querySelector('meta[name="erga-title"]')!.content);
          }
          const firstFrame = ws?.sent[0] ?? null;
          const queuedProblems = problemsSent(0);

          if (h.kind == "commenting-pauses-live") {
            if (!ws) observe("reach", "live:commenting-paused");
          } else if (ws && h.kind == "skip-sibling-page") {
            view({ ver: "v2", by: "Ada", paths: ["other.html"] });
            if (env.sent.length == 0 && env.reloads.length == 0) observe("reach", "live:skipped");
          } else if (ws && (h.kind == "check-css-skip" || h.kind == "check-css-restyled")) {
            view({ ver: "v2", by: "Ada", paths: ["style.css"] });
            // A stranger's answer, an answer to another kind of question and an unknown message are not the answer.
            answer("erga-files", "reload", false);
            env.dispatchPageMessage({ type: "erga-patch-done", id: asked("erga-files")?.id, result: "reload" });
            env.dispatchPageMessage({ type: "erga-unknown" });
            answer("erga-files", h.kind == "check-css-skip" ? "skip" : "restyled");
            await settle();
            // The frame has answered: its 3 s of silence don't come.
            env.advanceTimers(3000);
            await settle();
            observe("reach", "live:checked-no-reload");
          } else if (ws && h.kind == "check-css-reload") {
            view({ ver: "v2", by: "Ada", paths: ["style.css"] });
            answer("erga-files", "reload");
            await settle();
            lookAtPill();
            env.advanceTimers(QUIET_MS - 1);
            lookAtPill();
            env.advanceTimers(1);
            lookAtPill();
            env.advanceTimers(DONE_MS - 1);
            lookAtPill();
            env.advanceTimers(1);
            lookAtPill();
            observe("reach", "live:reloaded");
          } else if (ws && (h.kind == "patch-html-only-ok" || h.kind == "patch-html-and-css-ok" || h.kind == "patch-html-ok-css-unused")) {
            view({ ver: "v2", by: "Ada", paths: h.kind == "patch-html-only-ok" ? ["guide.html"] : ["guide.html", "style.css"] });
            answer("erga-patch", "patched");
            answer("erga-files", h.kind == "patch-html-ok-css-unused" ? "skip" : "restyled");
            await settle();
            env.advanceTimers(3000);
            await settle();
            observe("reach", "live:patched");
          } else if (ws && h.kind == "patch-html-ok-css-reload") {
            // The page's text is patched, but a file it uses needs the page again.
            view({ ver: "v2", by: "Ada", paths: ["guide.html", "style.css"] });
            answer("erga-patch", "patched");
            answer("erga-files", "reload");
            await settle();
            lookAtPill();
            observe("reach", "live:reloaded");
          } else if (ws && h.kind == "patch-timeout-reloads") {
            view({ ver: "v2", paths: ["guide.html"] });
            env.advanceTimers(3000);
            await settle();
            observe("reach", "live:reloaded");
          } else if (ws && h.kind == "reload-script-and-throttle") {
            view({ ver: "v2", by: "Ada" });
            lookAtPill();
            view({ ver: "v3", by: "Ada" });
            env.advanceTimers(1999);
            if (env.reloads.length == 1) observe("reach", "live:throttled");
            env.advanceTimers(1);
            lookAtPill();
            // The second reload is a change too: the pill's wait starts again from it.
            env.advanceTimers(QUIET_MS - 1);
            lookAtPill();
            env.advanceTimers(1);
            lookAtPill();
            env.advanceTimers(DONE_MS - 1);
            lookAtPill();
            env.advanceTimers(1);
            lookAtPill();
            if (env.reloads.length == 2) observe("reach", "live:reloaded");
          } else if (ws && h.kind == "digest-reconnect-diff") {
            // A greet with every file's digest; a change that names its files (one gone, one new text, one other
            // page); then, as after a reconnect, every digest again: only this page's file differs from what is known.
            view({ ver: "v1", digests: { "guide.html": "d1", "old.css": "o1", "style.css": "s1", "other.html": "x0" } });
            view({
              ver: "v1b",
              paths: ["old.css", "style.css", "other.html"],
              digests: { "old.css": null, "style.css": "s2", "other.html": "x1" },
            });
            answer("erga-files", "skip");
            await settle();
            view({ ver: "v2", digests: { "guide.html": "d2", "style.css": "s2", "other.html": "x1" } });
            answer("erga-patch", "patched");
            await settle();
            if (env.reloads.length == 0) observe("reach", "live:patched");
          } else if (ws && h.kind == "digest-lost-and-found") {
            // A change that names its files without digests leaves the known digests as they are: the next full set
            // still tells what changed.
            view({ ver: "v1", digests: { "guide.html": "d1", "other.html": "x1" } });
            view({ ver: "v2", paths: ["style.css"] });
            answer("erga-files", "skip");
            await settle();
            view({ ver: "v3", digests: { "guide.html": "d2", "other.html": "x1" } });
            answer("erga-patch", "patched");
            await settle();
            if (env.reloads.length == 0) observe("reach", "live:patched");
            // A change that says neither files nor digests: what changed is not known (reload), and the digests
            // known are worth nothing, so the next full set can't be compared either (reload again, 2 s later).
            view({ ver: "v4", by: "Ada" });
            lookAtPill();
            view({ ver: "v5", digests: { "guide.html": "d2", "other.html": "x2" } });
            env.advanceTimers(2000);
            if (env.reloads.length == 2) observe("reach", "live:reloaded");
          } else if (ws && h.kind == "odd-socket-messages") {
            // Not text, not JSON, another type with a version, a view without one: the page stays as it is.
            ws.emitMessage(new Uint8Array([123, 125]));
            ws.emitMessage("{not json");
            ws.emitMessage(JSON.stringify({ type: "hello", ver: "v9" }));
            view({});
            if (env.reloads.length == 0 && env.sent.length == 0) observe("reach", "live:ignored");
            // An author that is no text is no author: the change still shows, with no pill.
            view({ ver: "v2", by: 7 });
            if (env.reloads.length == 1) observe("reach", "live:reloaded");
          } else if (ws && h.kind == "hidden-catches-up-on-visible") {
            // Two changes while the tab is hidden; the second doesn't say who. One reload when it shows, of the last
            // version, and the pill names the writer it knows.
            env.doc.hidden = true;
            view({ ver: "v2", by: "Ada" });
            view({ ver: "v3" });
            const beforeShow = env.reloads.length;
            env.doc.hidden = false;
            env.doc.dispatchEvent(makeEvent("visibilitychange"));
            lookAtPill();
            if (beforeShow == 0 && env.reloads.length == 1) observe("reach", "live:reloaded");
          } else if (ws && h.kind == "edit-race-while-patch-in-flight") {
            view({ ver: "v2", by: "Ada", paths: ["guide.html"] });
            setBodyClass("erga-editing", true);
            answer("erga-patch", "reload");
            await settle();
            if (env.reloads.length == 0) observe("reach", "live:race-aborted");
          } else if (ws && h.kind == "nav-race-while-patch-in-flight") {
            view({ ver: "v2", by: "Ada", paths: ["guide.html"] });
            env.dispatchPageMessage({ type: "erga-nav", path: "other.html" });
            env.advanceTimers(3000);
            await settle();
            if (env.reloads.length == 0) observe("reach", "live:race-aborted");
          } else if (ws && h.kind == "close-4404-deleted") {
            ws.emitClose(4404);
            observe("reach", "live:ended");
          } else if (ws && h.kind == "close-4403-unshared") {
            ws.emitClose(4403);
            observe("reach", "live:ended");
          }

          // A problem while the socket is open and the page is not edited goes at once.
          const sentBeforeOnline = ws ? ws.sent.length : 0;
          if (ws && ws.readyState == 1 && !env.doc.body.classList.contains("erga-editing")) {
            noise();
            problem("OnlineErr", 9);
            // A file of the page's own that didn't load, and one of another site's: the page's problems, as they come,
            // never a file of Erga's for live.ts to ask for.
            for (const url of ["img/pic.png", "https://cdn.example.com/_erga/lib.js"])
              env.dispatchPageMessage({ type: "erga-problem", base: "/", problem: { kind: "resource", tag: "img", url } });
          }
          const onlineProblems = problemsSent(sentBeforeOnline);

          // The editor opens in this page (the body's class): the watch socket closes. It opens again as the editor closes.
          setBodyClass("erga-editing", true);
          const socketStoppedOnEdit = !ws || ws.readyState == 3;
          setBodyClass("erga-editing", false);
          const pillEl = env.doc.getElementById("erga-writer");
          const goneConn = env.liveConnections.find((c) => c.state == "gone");

          observe("live", {
            sockets: env.sockets.map((s) => s.url),
            connections: [...new Set(env.liveConnections.map((c) => c.name))],
            titles,
            firstFrame,
            reloads: env.reloads,
            asks: env.sent.map((s) => s.msg),
            pill: pillLog,
            pillElement: pillEl ? [pillEl.tagName, pillEl.getAttribute("role")] : null,
            queuedProblems,
            onlineProblems,
            clearedDocCache: env.clearedDocCache,
            endedNote: goneConn?.note ?? null,
            socketStoppedOnEdit,
            liveMissed: [...new Set(env.liveMissed)],
            liveSaid: [...new Set(env.liveSaid)],
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "live")?.value;
    return differs("viewer-live-updates-and-race-safety", "live", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "reload-during-edit-race-caught",
      law: "viewer-live-updates-and-race-safety",
      history: "live-edit-race-while-patch-in-flight",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "live" ? { ...o, value: { ...(o.value as Record<string, unknown>), reloads: ["?erga-v=v2"] } } : o
        ),
    },
  ],
});
