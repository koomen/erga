// Sibling laws for client/viewer/{live,comment,tree,edit-boot}.ts.
// Imported by dev/oracles/client/client-viewer.oracle.test.ts.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { DONE_MS, QUIET_MS } from "../../../client/common/writer-phase.ts";
import { mountComment } from "../../../client/viewer/comment.ts";
import { mountEditBoot } from "../../../client/viewer/edit-boot.ts";
import { viewerLive } from "../../../client/viewer/live.ts";
import { mountTree } from "../../../client/viewer/tree.ts";
import { DELETED_NOTE } from "../../../contracts/room/socket.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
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

// ================================================================ 2. client/viewer/comment.ts

const CommentHistorySchema = Schema.Struct({
  initialSendOk: Schema.Boolean,
  httpsOrigin: Schema.Boolean,
  events: Schema.Literals(["nav-then-hello", "hello-alone", "commenting-and-signout"]),
});
type CommentHistory = typeof CommentHistorySchema.Type;

defineOracle({
  id: "client.viewer.comment",
  owns: ["client/viewer/comment.ts"],
  law: {
    id: "viewer-comment-relay",
    statement:
      "mountComment opens a read-only relay ShellRoom with comments=1, sends exact erga-mode commenter payload with MessagePort transfer, deduplicates erga-hello immediately after erga-nav, tracks erga-commenting class, closes ports if send fails, and stops cleanly sending erga-out on sign-out.",
    authority: "client/viewer/comment.ts",
  },
  arbitrary: Arbitrary.schema(CommentHistorySchema),
  histories: {
    fixedSeeds: [3403, 3404],
    runs: 15,
    fixed: [
      {
        name: "comment-nav-then-hello-dedups-port",
        enters: ["comment:port-transferred", "comment:nav-deduped"],
        history: { initialSendOk: true, httpsOrigin: true, events: "nav-then-hello" },
      },
      {
        name: "comment-hello-alone-http-fresh-port",
        enters: ["comment:port-transferred", "comment:hello-port"],
        history: { initialSendOk: true, httpsOrigin: false, events: "hello-alone" },
      },
      {
        name: "comment-send-fails-then-signout",
        enters: ["comment:send-failed", "comment:signed-out"],
        history: { initialSendOk: false, httpsOrigin: true, events: "commenting-and-signout" },
      },
    ],
  },
  states: ["comment:port-transferred", "comment:nav-deduped", "comment:hello-port", "comment:send-failed", "comment:signed-out"],
  model: (h: CommentHistory) => ({
    modeCount: h.events == "nav-then-hello" ? 3 : h.events == "hello-alone" ? 2 : 1,
    modePayloadOk: true,
    portsTransferred:
      h.events == "nav-then-hello"
        ? h.initialSendOk
          ? 2
          : 1
        : h.events == "hello-alone"
          ? h.initialSendOk
            ? 2
            : 1
          : h.initialSendOk
            ? 1
            : 0,
    commentingClassAtEnd: h.events == "commenting-and-signout",
    relayWsUrlOk: true,
    signedOutSentOut: h.events == "commenting-and-signout",
    noModeAfterSignOut: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const realTimer = globalThis.setTimeout;
        const realSleep = (ms: number) => new Promise((r) => realTimer(r, ms));
        const origin = h.httpsOrigin ? "https://erga.example.com" : "http://erga.example.com";
        const env = createViewerEnv({
          origin,
          docId: "d-com",
          page: "guide.html",
          mockWs: true,
          fakeTimers: true,
        });
        try {
          env.sendReturns = h.initialSendOk;
          mountComment("/d/d-com", { user: "bob", name: "Bob", color: "#09f" });
          for (let i = 0; i < 100 && !env.sockets.length; i++) await realSleep(1);

          if (h.initialSendOk) observe("reach", "comment:port-transferred");
          else observe("reach", "comment:send-failed");

          // Untrusted messages must be ignored
          env.dispatchPageMessage({ type: "erga-commenting" }, false);
          env.dispatchPageMessage({ type: "erga-nav", path: "bad.html" }, false);

          env.sendReturns = true;
          if (h.events == "nav-then-hello") {
            env.dispatchPageMessage({ type: "erga-commenting" });
            env.dispatchPageMessage({ type: "erga-nav", path: "p2.html" });
            env.dispatchPageMessage({ type: "erga-hello", deep: false });
            observe("reach", "comment:nav-deduped");
          } else if (h.events == "hello-alone") {
            env.dispatchPageMessage({ type: "erga-hello", deep: false });
            observe("reach", "comment:hello-port");
          } else {
            env.dispatchPageMessage({ type: "erga-commenting" });
            env.triggerSignedOut();
            env.dispatchPageMessage({ type: "erga-hello", deep: false });
            observe("reach", "comment:signed-out");
          }

          const modes = env.sent.filter((s) => (s.msg as { type: string }).type == "erga-mode");
          const firstMode = modes[0]?.msg as {
            mode?: string;
            comment?: boolean;
            doc?: string;
            me?: { user?: string; name?: string; color?: string; kind?: string };
            path?: string;
            tab?: string;
            notes?: number;
            corners?: number[];
          };
          const modePayloadOk =
            firstMode?.mode == "edit" &&
            firstMode.comment === true &&
            firstMode.doc == `${origin}/d/d-com` &&
            firstMode.me?.user == "bob" &&
            firstMode.me.name == "Bob" &&
            firstMode.me.color == "#09f" &&
            firstMode.me.kind == "person" &&
            firstMode.path == "guide.html" &&
            typeof firstMode.tab == "string" &&
            firstMode.tab.length > 0 &&
            firstMode.notes === 0 &&
            firstMode.corners?.[0] === 0 &&
            firstMode.corners?.[1] === 0;
          const portsTransferred = modes.filter((s, idx) => {
            const sentOk = idx > 0 || h.initialSendOk;
            return sentOk && Boolean(s.transfer?.length);
          }).length;
          const wsUrl = env.sockets[0]?.url ?? "";
          const wantPrefix = `${h.httpsOrigin ? "wss:" : "ws:"}//erga.example.com/d/d-com/api/room?`;
          const relayWsUrlOk =
            wsUrl.startsWith(wantPrefix) &&
            wsUrl.includes("events=1") &&
            wsUrl.includes("shell=1") &&
            wsUrl.includes("relay=1") &&
            wsUrl.includes("comments=1");
          const signedOutSentOut = env.sent.some((s) => (s.msg as { type: string }).type == "erga-out");
          const outIdx = env.sent.findIndex((s) => (s.msg as { type: string }).type == "erga-out");
          const noModeAfterSignOut = outIdx < 0 || !env.sent.slice(outIdx + 1).some((s) => (s.msg as { type: string }).type == "erga-mode");

          observe("comment", {
            modeCount: modes.length,
            modePayloadOk,
            portsTransferred,
            commentingClassAtEnd: env.doc.body.classList.contains("erga-commenting"),
            relayWsUrlOk,
            signedOutSentOut,
            noModeAfterSignOut,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "comment")?.value;
    return differs("viewer-comment-relay", "comment", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "duplicate-port-after-nav-hello-caught",
      law: "viewer-comment-relay",
      history: "comment-nav-then-hello-dedups-port",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "comment" ? { ...o, value: { ...(o.value as Record<string, unknown>), portsTransferred: 3 } } : o
        ),
    },
  ],
});

// ================================================================ 3. client/viewer/tree.ts

const TreeHistorySchema = Schema.Struct({
  scriptFails: Schema.Boolean,
  editingAtIdle: Schema.Boolean,
  readyAtLoad: Schema.Boolean,
  closeVia: Schema.Literals(["escape", "outside-click", "frame-blur", "button-toggle"]),
});
type TreeHistory = typeof TreeHistorySchema.Type;

defineOracle({
  id: "client.viewer.tree",
  owns: ["client/viewer/tree.ts"],
  law: {
    id: "viewer-tree-dropdown",
    statement:
      "mountTree skips idle preload while editing, caches ls responses in sessionStorage with 2s throttle, loads the tree script once with retry on error, passes exact tree config, and closes on click, Escape, outside pointerdown (excluding .et-menu), and blur into #frame.",
    authority: "client/viewer/tree.ts",
  },
  arbitrary: Arbitrary.schema(TreeHistorySchema),
  histories: {
    fixedSeeds: [3405, 3406],
    runs: 12,
    fixed: [
      {
        name: "tree-happy-open-refresh-escape",
        enters: ["tree:mounted", "tree:closed"],
        history: { scriptFails: false, editingAtIdle: false, readyAtLoad: true, closeVia: "escape" },
      },
      {
        name: "tree-editing-idle-skip-outside-click",
        enters: ["tree:mounted", "tree:closed"],
        history: { scriptFails: false, editingAtIdle: true, readyAtLoad: false, closeVia: "outside-click" },
      },
      {
        name: "tree-script-fails-shows-error",
        enters: ["tree:load-error"],
        history: { scriptFails: true, editingAtIdle: true, readyAtLoad: true, closeVia: "frame-blur" },
      },
      {
        name: "tree-button-toggle-and-blur",
        enters: ["tree:mounted", "tree:closed"],
        history: { scriptFails: false, editingAtIdle: false, readyAtLoad: false, closeVia: "button-toggle" },
      },
    ],
  },
  states: ["tree:mounted", "tree:closed", "tree:load-error"],
  model: (h: TreeHistory) => ({
    lsCalledAtIdle: !h.editingAtIdle,
    hoverReadThrottledOk: true,
    mountedOk: !h.scriptFails,
    mountOptsOk: !h.scriptFails,
    cachedInSession: true,
    errorShown: h.scriptFails,
    refreshedOnReopen: !h.scriptFails,
    nonClosingEventsKeptOpen: true,
    closedHidden: true,
    buttonFocusedOnEscape: h.closeVia == "escape",
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const realTimer = globalThis.setTimeout;
        const realSleep = (ms: number) => new Promise((r) => realTimer(r, ms));
        const tmpDir = mkdtempSync(join(tmpdir(), "erga-tree-mod-"));
        const modPath = join(tmpDir, "fake-tree.mjs");
        writeFileSync(modPath, "export const loaded = true;\n");
        let lsCalls = 0;
        const env = createViewerEnv({
          docId: "d-tree",
          title: "Handbook",
          address: "/ada/handbook",
          readyState: h.readyAtLoad ? "complete" : "loading",
          fakeTimers: true,
          fetchHandler: async (url) => {
            if (url.includes("/api/tools/ls")) {
              lsCalls++;
              return Response.json({ ok: true, result: { entries: [{ path: "index.html" }], canEdit: true } });
            }
            return new Response("not found", { status: 404 });
          },
        });
        try {
          if (h.editingAtIdle) env.doc.body.classList.add("erga-editing");
          const btn = env.doc.createElement("button");
          btn.className = "erga-tree-btn";
          env.doc.body.appendChild(btn);
          const card = env.doc.createElement("div");
          card.id = "erga-tree";
          card.hidden = true;
          env.doc.body.appendChild(card);

          let mountCalls = 0;
          let refreshCalls = 0;
          let closeMenuCalls = 0;
          let setCurrentCalls = 0;
          let mountOptsOk = false;
          (globalThis as Record<string, unknown>).ergaTree = {
            pageAt: () => "index.html",
            mountTree: (
              _el: unknown,
              opts: {
                id: string;
                base: string;
                editing: boolean;
                query: string;
                rootTitle: string;
                label: string;
                onChange(a: { entries: unknown[]; canEdit: boolean }): void;
              }
            ) => {
              mountCalls++;
              mountOptsOk =
                opts.id == "d-tree" &&
                opts.base == "/ada/handbook" &&
                opts.editing === false &&
                opts.query == "?q=1" &&
                opts.rootTitle == "Handbook" &&
                opts.label == "Pages of Handbook";
              const handle = {
                refresh: () => {
                  refreshCalls++;
                },
                focus: () => {},
                closeMenu: () => {
                  closeMenuCalls++;
                },
                setCurrent: () => {
                  setCurrentCalls++;
                },
              };
              opts.onChange({ entries: [{ path: "index.html" }], canEdit: true });
              return handle;
            },
          };

          const scriptUrl = h.scriptFails ? join(tmpDir, "missing-module.mjs") : modPath;
          mountTree(scriptUrl, "d-tree", "/ada/handbook", "?q=1");
          if (!h.readyAtLoad) env.dispatchWindow(makeEvent("load"));
          env.flushIdle();
          await Promise.resolve();
          await Promise.resolve();
          const lsCalledAtIdle = lsCalls > 0;

          // pointerenter triggers read (throttled within 2000ms)
          const lsBeforeHover = lsCalls;
          btn.dispatchEvent(makeEvent("pointerenter"));
          btn.dispatchEvent(makeEvent("focus"));
          const lsAfterRapidHover = lsCalls;
          const hoverReadThrottledOk = h.editingAtIdle ? lsAfterRapidHover == lsBeforeHover + 1 : lsAfterRapidHover == lsBeforeHover;

          // Open tree via click
          btn.dispatchEvent(makeEvent("click"));
          for (let i = 0; i < 100 && mountCalls == 0 && card.children[0]?.textContent == "Loading pages…"; i++) await realSleep(1);
          await Promise.resolve();

          const mountedOk = mountCalls == 1 && !card.hidden && btn.getAttribute("aria-expanded") == "true";
          const errorShown =
            h.scriptFails &&
            card.children[0]?.className == "erga-tree-wait" &&
            card.children[0]?.textContent == "Couldn't load the pages: check your connection and try again.";
          if (mountedOk) observe("reach", "tree:mounted");
          if (errorShown) observe("reach", "tree:load-error");

          // Non-closing interactions must leave card open
          const etMenu = env.doc.createElement("div");
          etMenu.className = "et-menu";
          env.doc.body.appendChild(etMenu);
          env.doc.dispatchEvent(makeEvent("pointerdown", { target: etMenu }));
          env.doc.dispatchEvent(makeEvent("pointerdown", { target: card }));
          env.doc.dispatchEvent(makeEvent("pointerdown", { target: btn }));
          card.dispatchEvent(makeEvent("keydown", { key: "Escape", defaultPrevented: true }));
          card.dispatchEvent(makeEvent("keydown", { key: "Enter" }));
          env.doc.activeElement = env.doc.body;
          env.dispatchWindow(makeEvent("blur"));
          env.advanceTimers(10);
          const nonClosingEventsKeptOpen = !card.hidden;

          const btnFocusBefore = btn.focused;
          if (h.closeVia == "escape") {
            card.dispatchEvent(makeEvent("keydown", { key: "Escape" }));
          } else if (h.closeVia == "outside-click") {
            env.doc.dispatchEvent(makeEvent("pointerdown", { target: env.doc.body }));
          } else if (h.closeVia == "button-toggle") {
            btn.dispatchEvent(makeEvent("click"));
          } else {
            env.doc.activeElement = env.frameEl;
            env.dispatchWindow(makeEvent("blur"));
            env.advanceTimers(10);
          }

          const closedHidden = card.hidden && btn.getAttribute("aria-expanded") == "false" && (h.scriptFails || closeMenuCalls >= 1);
          if (closedHidden) observe("reach", "tree:closed");
          const buttonFocusedOnEscape = btn.focused > btnFocusBefore;

          // Re-open mounted tree -> calls refresh()
          let refreshedOnReopen = false;
          if (!h.scriptFails) {
            btn.dispatchEvent(makeEvent("click"));
            refreshedOnReopen = refreshCalls == 1 && !card.hidden;
          }

          const cachedInSession = env.sessionStorage.has("erga:docs-tree:d-tree") && (h.scriptFails || setCurrentCalls >= 0);

          observe("tree", {
            lsCalledAtIdle,
            hoverReadThrottledOk,
            mountedOk,
            mountOptsOk,
            cachedInSession,
            errorShown,
            refreshedOnReopen,
            nonClosingEventsKeptOpen,
            closedHidden,
            buttonFocusedOnEscape,
          });
        } finally {
          env.teardown();
          rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "tree")?.value;
    return differs("viewer-tree-dropdown", "tree", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "idle-preload-during-edit-caught",
      law: "viewer-tree-dropdown",
      history: "tree-editing-idle-skip-outside-click",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "tree" ? { ...o, value: { ...(o.value as Record<string, unknown>), lsCalledAtIdle: true } } : o)),
    },
  ],
});

// ================================================================ 4. client/viewer/edit-boot.ts

const EditBootCaseSchema = Schema.Literals([
  "prefetch-click-ready-exit",
  "shortcut-and-script-error",
  "hover-warm-and-cancel-close",
  "cross-page-reload",
  "restored-ready-and-unrestore",
  "restored-timeout",
  "popstate-sync",
]);

const EditBootHistorySchema = Schema.Struct({
  kind: EditBootCaseSchema,
  reducedMotion: Schema.Boolean,
});
type EditBootHistory = typeof EditBootHistorySchema.Type;

defineOracle({
  id: "client.viewer.edit-boot",
  owns: ["client/viewer/edit-boot.ts"],
  law: {
    id: "viewer-edit-boot-lifecycle",
    statement:
      "mountEditBoot prefetches editor assets on idle/hover, loads editor scripts/modulepreload once on pencil click or shortcut, updates body classes/inert/aria-pressed/aria-label/pencil href, syncs renamed title on exit after 420ms close delay, shows an alert on load error, reloads on different page, and clears or times out erga-restored cleanly.",
    authority: "client/viewer/edit-boot.ts",
  },
  arbitrary: Arbitrary.schema(EditBootHistorySchema),
  histories: {
    fixedSeeds: [3407, 3408],
    runs: 15,
    fixed: [
      {
        name: "edit-boot-full-enter-ready-exit",
        enters: ["edit:prefetched", "edit:loaded", "edit:ready", "edit:exited"],
        history: { kind: "prefetch-click-ready-exit", reducedMotion: false },
      },
      {
        name: "edit-boot-shortcut-and-script-error",
        enters: ["edit:loaded", "edit:failed"],
        history: { kind: "shortcut-and-script-error", reducedMotion: true },
      },
      {
        name: "edit-boot-hover-warm-cancel-close",
        enters: ["edit:prefetched", "edit:loaded", "edit:ready"],
        history: { kind: "hover-warm-and-cancel-close", reducedMotion: false },
      },
      {
        name: "edit-boot-cross-page-reload",
        enters: ["edit:reloaded"],
        history: { kind: "cross-page-reload", reducedMotion: false },
      },
      {
        name: "edit-boot-restored-ready",
        enters: ["edit:loaded", "edit:unrestored"],
        history: { kind: "restored-ready-and-unrestore", reducedMotion: false },
      },
      {
        name: "edit-boot-restored-timeout",
        enters: ["edit:loaded", "edit:timed-out"],
        history: { kind: "restored-timeout", reducedMotion: false },
      },
      {
        name: "edit-boot-popstate",
        enters: ["edit:loaded"],
        history: { kind: "popstate-sync", reducedMotion: true },
      },
    ],
  },
  states: [
    "edit:prefetched",
    "edit:loaded",
    "edit:ready",
    "edit:exited",
    "edit:failed",
    "edit:reloaded",
    "edit:unrestored",
    "edit:timed-out",
  ],
  model: (h: EditBootHistory) => ({
    prefetchCount: h.kind == "prefetch-click-ready-exit" || h.kind == "hover-warm-and-cancel-close" ? 2 : 0,
    bootedOnce: h.kind != "cross-page-reload",
    loadArtifactsOk: h.kind != "cross-page-reload",
    readyReached:
      h.kind == "prefetch-click-ready-exit" || h.kind == "hover-warm-and-cancel-close" || h.kind == "restored-ready-and-unrestore",
    titleSyncedOnExit: h.kind == "prefetch-click-ready-exit",
    errorAlertShown: h.kind == "shortcut-and-script-error",
    reloadedForDifferentPage: h.kind == "cross-page-reload",
    restoredCleared: h.kind == "restored-ready-and-unrestore" || h.kind == "restored-timeout",
    modifiedClickIgnored: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const fetchedUrls: string[] = [];
        const isRestored = h.kind == "restored-ready-and-unrestore" || h.kind == "restored-timeout";
        const env = createViewerEnv({
          docId: "d-eb",
          base: "/d/d-eb",
          address: "/ada/doc",
          page: "p1.html",
          pathname: "/ada/doc",
          fakeTimers: true,
          reducedMotion: h.reducedMotion,
          ergaRestored: isRestored,
          fetchHandler: async (url) => {
            fetchedUrls.push(url);
            return new Response("ok", { status: 200 });
          },
        });
        try {
          if (isRestored) env.doc.body.classList.add("erga-editing", "erga-restored", "no-motion");
          const wrap = env.doc.createElement("div");
          wrap.id = "erga-editor";
          env.doc.body.appendChild(wrap);

          const pencil = env.doc.createElement("a");
          pencil.className = "erga-edit-button";
          pencil.href = "https://erga.example.com/ada/doc?edit";
          env.doc.body.appendChild(pencil);

          const crumbs = env.doc.createElement("nav");
          crumbs.className = "erga-crumbs";
          const here = env.doc.createElement("span");
          here.className = "erga-here";
          const hereSpan = env.doc.createElement("span");
          hereSpan.textContent = "Old Title";
          here.appendChild(hereSpan);
          crumbs.appendChild(here);
          env.doc.body.appendChild(crumbs);

          const docTitle = env.doc.createElement("span");
          docTitle.id = "doc-title-text";
          docTitle.textContent = "Renamed Title";
          env.doc.body.appendChild(docTitle);

          const editToggles: boolean[] = [];
          if (h.kind == "cross-page-reload") {
            (globalThis as Record<string, unknown>).ergaPage = {
              pagePath: "other-page.html",
              setEditing: (on: boolean) => editToggles.push(on),
            };
          }

          mountEditBoot(["/_erga/main.js", "/_erga/chunk.js"], { main: "/_erga/main.js" });

          // Modified click on pencil must NOT preventDefault or toggle edit
          const modClick = makeEvent("click", { target: pencil, metaKey: true, button: 0 });
          env.doc.dispatchEvent(modClick);
          const modifiedClickIgnored = !modClick.defaultPrevented;

          let prefetchCount = 0;
          let readyReached = false;
          let titleSyncedOnExit = false;
          let errorAlertShown = false;
          let restoredCleared = false;

          if (h.kind == "prefetch-click-ready-exit") {
            env.flushIdle();
            prefetchCount = env.doc.head.querySelectorAll('link[rel="prefetch"]').length;
            if (prefetchCount == 2 && fetchedUrls.some((u) => u.includes("/d/d-eb/api/doc"))) observe("reach", "edit:prefetched");
            pencil.click();
            if (env.bootCalls.connect == 1 && env.bootCalls.style == 1 && env.bootCalls.controls == 1) observe("reach", "edit:loaded");
            (globalThis as Record<string, unknown>).ergaPage = {
              pagePath: "p1.html",
              setEditing: (on: boolean) => editToggles.push(on),
            };
            (globalThis as unknown as { ergaShell: { ready(): void } }).ergaShell.ready();
            readyReached =
              env.doc.body.classList.contains("erga-editor-ready") &&
              !wrap.inert &&
              pencil.getAttribute("aria-pressed") == "true" &&
              pencil.getAttribute("aria-label") == "Editing: stop, and view the page";
            if (readyReached) observe("reach", "edit:ready");
            // Exit editor
            pencil.click();
            env.advanceTimers(450);
            titleSyncedOnExit =
              hereSpan.textContent == "Renamed Title" &&
              !env.doc.body.classList.contains("erga-editing") &&
              pencil.getAttribute("aria-pressed") == "false" &&
              pencil.getAttribute("aria-label") == "Edit" &&
              editToggles.includes(false);
            if (titleSyncedOnExit) observe("reach", "edit:exited");
          } else if (h.kind == "hover-warm-and-cancel-close") {
            env.doc.dispatchEvent(makeEvent("pointerover", { target: pencil }));
            prefetchCount = env.doc.head.querySelectorAll('link[rel="prefetch"]').length;
            if (prefetchCount == 2) observe("reach", "edit:prefetched");
            if (env.bootCalls.connect == 1) observe("reach", "edit:loaded");
            (globalThis as Record<string, unknown>).ergaPage = {
              pagePath: "p1.html",
              setEditing: (on: boolean) => editToggles.push(on),
            };
            (globalThis as unknown as { ergaShell: { ready(): void } }).ergaShell.ready();
            env.dispatchPageMessage({ type: "erga-edit-key" });
            readyReached = env.doc.body.classList.contains("erga-editor-ready") && !wrap.inert;
            if (readyReached) observe("reach", "edit:ready");
            // Exit and immediately re-enter during 420ms close animation -> cancels close!
            pencil.click();
            pencil.click();
            env.advanceTimers(450);
            readyReached = readyReached && env.doc.body.classList.contains("erga-editing") && editToggles.includes(true);
          } else if (h.kind == "shortcut-and-script-error") {
            env.dispatchWindow(makeEvent("keydown", { key: "e", shiftKey: true, metaKey: isMac, ctrlKey: !isMac }));
            if (env.bootCalls.connect == 1) observe("reach", "edit:loaded");
            const modScript = env.doc.body.querySelector("script");
            modScript?.onerror?.();
            const alertEl = env.doc.querySelector(".erga-edit-failed");
            errorAlertShown =
              Boolean(alertEl) &&
              alertEl!.getAttribute("role") == "alert" &&
              alertEl!.textContent == "The editor didn't load. Click the pencil to try again.";
            if (errorAlertShown) observe("reach", "edit:failed");
          } else if (h.kind == "cross-page-reload") {
            pencil.click();
            if (env.locationReloads == 1) observe("reach", "edit:reloaded");
          } else if (h.kind == "restored-ready-and-unrestore") {
            if (env.bootCalls.connect == 1) observe("reach", "edit:loaded");
            (globalThis as unknown as { ergaShell: { ready(): void } }).ergaShell.ready();
            readyReached = env.doc.body.classList.contains("erga-editor-ready");
            env.flushRaf();
            env.flushRaf();
            restoredCleared = !env.doc.body.classList.contains("erga-restored") && !env.doc.body.classList.contains("no-motion");
            if (restoredCleared) observe("reach", "edit:unrestored");
          } else if (h.kind == "restored-timeout") {
            if (env.bootCalls.connect == 1) observe("reach", "edit:loaded");
            env.advanceTimers(8000);
            env.flushRaf();
            env.flushRaf();
            restoredCleared = !env.doc.body.classList.contains("erga-restored");
            if (restoredCleared) observe("reach", "edit:timed-out");
          } else if (h.kind == "popstate-sync") {
            env.locationObj.search = "?edit";
            env.dispatchWindow(makeEvent("popstate"));
            if (env.bootCalls.connect == 1) observe("reach", "edit:loaded");
          }

          const modScript = env.doc.body.querySelector("script");
          const preloads = env.doc.head.querySelectorAll('link[rel="modulepreload"]');
          const loadArtifactsOk =
            env.bootCalls.connect == 1 &&
            env.bootCalls.style == 1 &&
            env.bootCalls.controls == 1 &&
            env.sent.some((s) => (s.msg as { type: string }).type == "erga-warm") &&
            preloads.length == 1 &&
            preloads[0]?.href == "/_erga/chunk.js" &&
            modScript?.type == "module" &&
            modScript?.src == "/_erga/main.js" &&
            (globalThis as { ergaBuilt?: Record<string, string> }).ergaBuilt?.main == "/_erga/main.js";

          observe("editBoot", {
            prefetchCount,
            bootedOnce: env.bootCalls.connect == 1,
            loadArtifactsOk,
            readyReached,
            titleSyncedOnExit,
            errorAlertShown,
            reloadedForDifferentPage: env.locationReloads == 1,
            restoredCleared,
            modifiedClickIgnored,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "editBoot")?.value;
    return differs("viewer-edit-boot-lifecycle", "editBoot", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "missing-error-alert-on-script-fail-caught",
      law: "viewer-edit-boot-lifecycle",
      history: "edit-boot-shortcut-and-script-error",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "editBoot" ? { ...o, value: { ...(o.value as Record<string, unknown>), errorAlertShown: false } } : o
        ),
    },
  ],
});
