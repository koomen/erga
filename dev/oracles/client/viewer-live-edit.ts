// Oracle for client/viewer/live.ts (`client.viewer.live`). It holds the fix of the reload race.
// Imported by dev/oracles/client/client-viewer.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { DONE_MS, QUIET_MS } from "../../../client/common/writer-phase.ts";
import { viewerLive } from "../../../client/viewer/live.ts";
import { DELETED_NOTE } from "../../../contracts/room/socket.ts";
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
  "patch-timeout-reloads",
  "reload-script-and-throttle",
  "digest-reconnect-diff",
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

defineOracle({
  id: "client.viewer.live",
  owns: ["client/viewer/live.ts"],
  law: {
    id: "viewer-live-updates-and-race-safety",
    statement:
      "viewerLive scopes version updates (skip/check/patch/reload), diffs digests across reconnects, throttles reloads by 2s, pauses in hidden tabs and edit/comment mode, caps offline queued page problems at 10 and flushes on connect, clears cache on 4403/4404, and never reloads the frame after entering edit/comment mode or navigating away while an async frame check is in flight.",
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
        enters: ["live:reloaded", "live:writer-pill"],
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
    "live:writer-pill",
    "live:commenting-paused",
    "live:race-aborted",
    "live:ended",
  ],
  model: (h: LiveHistory) => ({
    reloads:
      h.kind == "check-css-reload" || h.kind == "patch-timeout-reloads" || h.kind == "hidden-catches-up-on-visible"
        ? ["?erga-v=v2"]
        : h.kind == "reload-script-and-throttle"
          ? ["?erga-v=v2", "?erga-v=v3"]
          : [],
    askFilesSent:
      h.kind == "check-css-skip" || h.kind == "check-css-restyled" || h.kind == "check-css-reload" || h.kind == "patch-html-and-css-ok"
        ? 1
        : 0,
    writerPillLifecycleOk: h.kind == "check-css-reload" || h.kind == "reload-script-and-throttle",
    writerPillHiddenAfterDone: true,
    queuedProblemsFlushed: h.queueProblemOffline && h.kind != "commenting-pauses-live" ? 10 : 0,
    onlineProblemSent:
      h.kind != "close-4404-deleted" &&
      h.kind != "close-4403-unshared" &&
      h.kind != "commenting-pauses-live" &&
      h.kind != "edit-race-while-patch-in-flight",
    clearedDocCache: h.kind == "close-4404-deleted" || h.kind == "close-4403-unshared" ? 1 : 0,
    endedNote:
      h.kind == "close-4404-deleted"
        ? DELETED_NOTE
        : h.kind == "close-4403-unshared"
          ? "This document is no longer shared with you."
          : null,
    socketStoppedOnEdit: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const env = createViewerEnv({
          docId: "d-live",
          ver: "v1",
          page: "guide.html",
          pagesOrigin: "https://d-live.pages.example/",
          fakeTimers: true,
          mockWs: true,
        });
        try {
          if (h.kind == "commenting-pauses-live") env.doc.body.classList.add("erga-commenting");
          viewerLive("/d/d-live");
          const ws = env.sockets[0];

          // Queue 12 problems BEFORE socket opens -> cap must hold exactly 10!
          if (h.queueProblemOffline && ws) {
            for (let i = 0; i < 12; i++) {
              env.dispatchPageMessage({
                type: "erga-problem",
                base: "https://d-live.pages.example/",
                problem: { kind: "script", message: `Err ${i}`, file: "https://d-live.pages.example/app.js", line: i + 1 },
              });
            }
            // Untrusted & unknown & unnormalized problems ignored
            env.dispatchPageMessage(
              { type: "erga-problem", base: "", problem: { kind: "script", message: "bad", file: "", line: 1 } },
              false
            );
            env.dispatchPageMessage({ type: "erga-unknown" });
          }
          ws?.emitOpen();
          const queuedProblemsFlushed = ws ? ws.sent.filter((s) => typeof s == "string" && s.includes('"type":"problem"')).length : 0;

          let writerPillLifecycleOk = false;
          if (h.kind == "commenting-pauses-live") {
            if (!ws) observe("reach", "live:commenting-paused");
          } else if (ws && h.kind == "skip-sibling-page") {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada", paths: ["other.html"] }));
            if (env.sent.length == 0 && env.reloads.length == 0) observe("reach", "live:skipped");
          } else if (ws && (h.kind == "check-css-skip" || h.kind == "check-css-restyled")) {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada", paths: ["style.css"] }));
            const ask = env.sent.find((s) => (s.msg as { type: string }).type == "erga-files")?.msg as { id: number };
            // Untrusted reply and wrong-type reply must be ignored before real reply
            env.dispatchPageMessage({ type: "erga-files-done", id: ask.id, result: "reload" }, false);
            env.dispatchPageMessage({ type: "erga-patch-done", id: ask.id, result: "reload" });
            env.dispatchPageMessage({ type: "erga-files-done", id: ask.id, result: h.kind == "check-css-skip" ? "skip" : "restyled" });
            await Promise.resolve();
            observe("reach", "live:checked-no-reload");
          } else if (ws && h.kind == "check-css-reload") {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada", paths: ["style.css"] }));
            const ask = env.sent.find((s) => (s.msg as { type: string }).type == "erga-files")?.msg as { id: number };
            env.dispatchPageMessage({ type: "erga-files-done", id: ask.id, result: "reload" });
            await Promise.resolve();
            const pill = env.doc.getElementById("erga-writer");
            const sawWriting =
              Boolean(pill) &&
              pill!.tagName == "P" &&
              pill!.getAttribute("role") == "status" &&
              !pill!.hidden &&
              pill!.classList.contains("on") &&
              pill!.textContent.includes("Ada");
            env.advanceTimers(QUIET_MS);
            const sawDone = Boolean(pill) && !pill!.hidden && !pill!.classList.contains("on") && pill!.textContent == "Updated now";
            env.advanceTimers(DONE_MS);
            writerPillLifecycleOk = sawWriting && sawDone && Boolean(pill?.hidden);
            if (writerPillLifecycleOk) observe("reach", "live:writer-pill");
            observe("reach", "live:reloaded");
          } else if (ws && (h.kind == "patch-html-only-ok" || h.kind == "patch-html-and-css-ok")) {
            const paths = h.kind == "patch-html-only-ok" ? ["guide.html"] : ["guide.html", "style.css"];
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada", paths }));
            const pAsk = env.sent.find((s) => (s.msg as { type: string }).type == "erga-patch")?.msg as { id: number };
            const fAsk = env.sent.find((s) => (s.msg as { type: string }).type == "erga-files")?.msg as { id: number } | undefined;
            env.dispatchPageMessage({ type: "erga-patch-done", id: pAsk.id, result: "patched" });
            if (fAsk) env.dispatchPageMessage({ type: "erga-files-done", id: fAsk.id, result: "restyled" });
            await Promise.resolve();
            await Promise.resolve();
            observe("reach", "live:patched");
          } else if (ws && h.kind == "patch-timeout-reloads") {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", paths: ["guide.html"] }));
            env.advanceTimers(3000);
            await Promise.resolve();
            await Promise.resolve();
            observe("reach", "live:reloaded");
          } else if (ws && h.kind == "reload-script-and-throttle") {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada" }));
            const pill = env.doc.getElementById("erga-writer");
            const sawWriting = Boolean(pill && !pill.hidden && pill.classList.contains("on") && pill.textContent.includes("Ada"));
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v3", by: "Ada" }));
            const throttled = env.reloads.length == 1;
            if (throttled) observe("reach", "live:throttled");
            env.advanceTimers(2000);
            env.advanceTimers(QUIET_MS);
            const sawDone = Boolean(pill && !pill.hidden && pill.textContent == "Updated now");
            env.advanceTimers(DONE_MS);
            writerPillLifecycleOk = sawWriting && sawDone && Boolean(pill?.hidden);
            if (env.reloads.length == 2) observe("reach", "live:reloaded");
          } else if (ws && h.kind == "digest-reconnect-diff") {
            // Greet with digests -> delta update deleting & adding -> full digest reconnect diffing only guide.html!
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v1", digests: { "guide.html": "d1", "old.html": "o1" } }));
            ws.emitMessage(
              JSON.stringify({ type: "view", ver: "v1b", paths: ["old.html"], digests: { "old.html": null, "other.html": "x1" } })
            );
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", digests: { "guide.html": "d2", "other.html": "x1" } }));
            const pAsk = env.sent.find((s) => (s.msg as { type: string }).type == "erga-patch")?.msg as { id: number } | undefined;
            if (pAsk) {
              env.dispatchPageMessage({ type: "erga-patch-done", id: pAsk.id, result: "patched" });
              await Promise.resolve();
              await Promise.resolve();
              observe("reach", "live:patched");
            }
          } else if (ws && h.kind == "hidden-catches-up-on-visible") {
            env.doc.hidden = true;
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2" }));
            const beforeShow = env.reloads.length;
            env.doc.hidden = false;
            env.doc.dispatchEvent(makeEvent("visibilitychange"));
            if (beforeShow == 0 && env.reloads.length == 1) observe("reach", "live:reloaded");
          } else if (ws && h.kind == "edit-race-while-patch-in-flight") {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada", paths: ["guide.html"] }));
            const pAsk = env.sent.find((s) => (s.msg as { type: string }).type == "erga-patch")?.msg as { id: number };
            env.doc.body.classList.add("erga-editing");
            env.triggerMutation();
            env.dispatchPageMessage({ type: "erga-patch-done", id: pAsk.id, result: "reload" });
            await Promise.resolve();
            await Promise.resolve();
            if (env.reloads.length == 0) observe("reach", "live:race-aborted");
          } else if (ws && h.kind == "nav-race-while-patch-in-flight") {
            ws.emitMessage(JSON.stringify({ type: "view", ver: "v2", by: "Ada", paths: ["guide.html"] }));
            env.dispatchPageMessage({ type: "erga-nav", path: "other.html" });
            env.advanceTimers(3000);
            await Promise.resolve();
            await Promise.resolve();
            if (env.reloads.length == 0) observe("reach", "live:race-aborted");
          } else if (ws && h.kind == "close-4404-deleted") {
            ws.emitClose(4404);
            observe("reach", "live:ended");
          } else if (ws && h.kind == "close-4403-unshared") {
            ws.emitClose(4403);
            observe("reach", "live:ended");
          }

          // Online problem send when socket is open and not editing
          const sentBeforeOnline = ws ? ws.sent.length : 0;
          if (ws && ws.readyState == 1 && !env.doc.body.classList.contains("erga-editing")) {
            env.dispatchPageMessage({
              type: "erga-problem",
              base: "https://d-live.pages.example/",
              problem: { kind: "script", message: "OnlineErr", file: "https://d-live.pages.example/app.js", line: 9 },
            });
          }
          const onlineProblemSent =
            Boolean(ws && ws.sent.length > sentBeforeOnline) &&
            Boolean(ws?.sent.slice(sentBeforeOnline).some((s) => typeof s == "string" && s.includes("OnlineErr")));

          // Toggle erga-editing stops socket cleanly
          if (!env.doc.body.classList.contains("erga-editing")) {
            env.doc.body.classList.add("erga-editing");
            env.triggerMutation();
          }
          const socketStoppedOnEdit = !ws || ws.readyState == 3;
          const pillEnd = env.doc.getElementById("erga-writer");
          const writerPillHiddenAfterDone = !pillEnd || pillEnd.hidden;
          const goneConn = env.liveConnections.find((c) => c.state == "gone");
          const askFilesSent = env.sent.filter((s) => (s.msg as { type: string }).type == "erga-files").length;

          observe("live", {
            reloads: env.reloads,
            askFilesSent,
            writerPillLifecycleOk,
            writerPillHiddenAfterDone,
            queuedProblemsFlushed,
            onlineProblemSent,
            clearedDocCache: env.clearedDocCache,
            endedNote: goneConn?.note ?? null,
            socketStoppedOnEdit,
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
