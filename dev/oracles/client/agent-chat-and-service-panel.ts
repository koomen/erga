// Erga Oracles for Client Agent Service Panel & Chat Transcript Renderer:
//   - client/agent/service-panel.ts
//   - client/agent/agent-chat.ts
// Imported by dev/oracles/client/client-agent.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { chat } from "../../../client/agent/agent-chat.ts";
import { createServiceAdapter, servicePanel } from "../../../client/agent/service-panel.ts";
import type {
  AgentServiceAdapter,
  AgentServiceEvent,
  AgentServiceStartResult,
  AgentServiceThreadSummary,
} from "../../../client/agent/service-adapter.ts";
import type { LogEvent, LogItem } from "../../../contracts/http/agent-log.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { el, flush, makeStubGlobals, mountEnv, withDomLock } from "./admin-dom-harness.ts";

// ============================================================================
// LAW 1: client/agent/service-panel.ts
// ============================================================================

const ServicePanelCaseSchema = Schema.Struct({
  identified: Schema.Boolean,
  storedThread: Schema.Boolean,
  activeOnLoad: Schema.Boolean,
  startMode: Schema.Literals(["queued-done", "queued-lost", "sync-events", "unauth-fail", "err-fail"]),
  approve: Schema.Boolean,
  docId: Schema.Literals(["doc-1", "home"]),
});
type ServicePanelHistory = typeof ServicePanelCaseSchema.Type;

defineOracle({
  id: "client.agent.service-panel",
  owns: ["client/agent/service-panel.ts"],
  law: {
    id: "client-agent-service-panel-safety",
    statement:
      "createServiceAdapter instantiates quartermasterAdapter; servicePanel refuses send() before load() with '<name> isn't connected', calls hooks.off(reason, signInUrl) and detaches on failed identify(), persists per-(kind,baseUrl,user,doc) threadRef in localStorage (surviving storage exceptions), restores or creates web:<user>:<uuid> threadRef on load() and follows any activeRunId; handles queued SSE runs, synchronous event runs, stream drops before vs after terminal status, cancel() only when active, reset() creating a new threadRef, selectThread() detaching and loading target thread, answer() emitting approval done/error tool events and reloading on unauthorized responses, and destroy() closing active streams.",
    authority: "client/agent/service-panel.ts",
  },
  arbitrary: Arbitrary.schema(ServicePanelCaseSchema),
  histories: {
    fixedSeeds: [5401, 5402],
    runs: 8,
    fixed: [
      {
        name: "sp-unidentified-sign-in",
        enters: ["sp:unauth"],
        history: {
          identified: false,
          storedThread: false,
          activeOnLoad: false,
          startMode: "queued-done",
          approve: true,
          docId: "doc-1",
        },
      },
      {
        name: "sp-stored-active-queued-done-approve",
        enters: ["sp:load", "sp:send-and-stream", "sp:actions"],
        history: {
          identified: true,
          storedThread: true,
          activeOnLoad: true,
          startMode: "queued-done",
          approve: true,
          docId: "doc-1",
        },
      },
      {
        name: "sp-fresh-queued-lost-deny",
        enters: ["sp:load", "sp:send-and-stream", "sp:actions"],
        history: {
          identified: true,
          storedThread: false,
          activeOnLoad: false,
          startMode: "queued-lost",
          approve: false,
          docId: "home",
        },
      },
      {
        name: "sp-sync-events-and-switch",
        enters: ["sp:load", "sp:send-and-stream", "sp:actions"],
        history: {
          identified: true,
          storedThread: false,
          activeOnLoad: false,
          startMode: "sync-events",
          approve: true,
          docId: "doc-1",
        },
      },
      {
        name: "sp-send-unauth-reloads",
        enters: ["sp:load", "sp:send-and-stream", "sp:actions"],
        history: {
          identified: true,
          storedThread: true,
          activeOnLoad: false,
          startMode: "unauth-fail",
          approve: false,
          docId: "home",
        },
      },
      {
        name: "sp-send-err-fail",
        enters: ["sp:load", "sp:send-and-stream", "sp:actions"],
        history: {
          identified: true,
          storedThread: false,
          activeOnLoad: false,
          startMode: "err-fail",
          approve: true,
          docId: "doc-1",
        },
      },
    ],
  },
  states: ["sp:unauth", "sp:load", "sp:send-and-stream", "sp:actions"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ServicePanelHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          const env = mountEnv();
          try {
            const factoryAdapter = createServiceAdapter("quartermaster", "https://qm.example.com/", "QM");
            const factoryOk =
              factoryAdapter.kind == "quartermaster" && factoryAdapter.baseUrl == "https://qm.example.com" && factoryAdapter.name == "QM";

            const doc = h.docId == "home" ? null : h.docId;
            const storageKey = `erga:service-thread:quartermaster:https://qm.example.com:alice:${doc ?? "home"}`;
            if (h.storedThread) env.localStore.set(storageKey, "web:alice:saved-1");

            let identifyCalls = 0;
            const loadedThreads: string[] = [];
            const cancelledRuns: string[] = [];
            const streams: Array<{
              runId: string;
              closed: boolean;
              onEvent: (ev: AgentServiceEvent) => void;
              onLost: (reason?: string) => void;
            }> = [];
            const sampleRuns: AgentServiceThreadSummary[] = [
              { id: "r1", threadRef: "web:alice:other", title: "Other thread", updatedAt: 100 },
            ];
            let nextStartFail = false;

            const fakeAdapter: AgentServiceAdapter = {
              kind: "quartermaster",
              name: "Quartermaster",
              baseUrl: "https://qm.example.com",
              async identify() {
                identifyCalls++;
                if (!h.identified) return { ok: false, reason: "Sign in required", signInUrl: "https://qm.example.com/login" };
                return { ok: true, user: "alice" };
              },
              async loadThread(ref) {
                loadedThreads.push(ref);
                const activeRunId = h.activeOnLoad && loadedThreads.length == 1 ? "run-load-1" : null;
                return {
                  items: [{ kind: "user", text: `history:${ref}` }],
                  activeRunId,
                  pendingApprovals: [],
                };
              },
              async listRuns() {
                return sampleRuns;
              },
              async startRun() {
                if (h.startMode == "unauth-fail") return { ok: false, reason: "Session expired", unauthorized: true };
                if (h.startMode == "err-fail") return { ok: false, reason: "Busy now" };
                if (h.startMode == "sync-events") {
                  return {
                    ok: true,
                    events: [
                      { type: "TEXT_MESSAGE_CONTENT", delta: "sync reply", offset: 0 },
                      { type: "RUN_FINISHED", runId: "sync-1" },
                    ],
                  };
                }
                return { ok: true, runId: "run-send-1" };
              },
              streamRun(runId, onEvent, onLost) {
                const rec = { runId, closed: false, onEvent, onLost };
                streams.push(rec);
                return {
                  close() {
                    rec.closed = true;
                  },
                };
              },
              async cancelRun(runId) {
                cancelledRuns.push(runId);
              },
              async sendReply(_reqId, _approved): Promise<AgentServiceStartResult> {
                if (nextStartFail) return { ok: false, reason: "Expired", unauthorized: true };
                return { ok: true, events: [{ type: "RUN_FINISHED", runId: "rep-1" }] };
              },
            };

            const itemsCalls: Array<{ items: LogItem[]; busy: boolean }> = [];
            const applied: LogEvent[] = [];
            const offCalls: Array<{ reason: string | null; signIn?: string }> = [];
            const runsCalls: Array<{ list: readonly AgentServiceThreadSummary[]; current: string | null }> = [];
            const activeRunCalls: Array<string | null> = [];

            const panel = servicePanel(fakeAdapter, doc, {
              items: (items, busy) => itemsCalls.push({ items, busy }),
              apply: (ev) => applied.push(ev),
              off: (reason, signIn) => offCalls.push({ reason, signIn }),
              runs: (list, current) => runsCalls.push({ list, current }),
              activeRun: (runId) => activeRunCalls.push(runId),
            });

            // Before load(): send() fails with not-connected; cancel/reset/selectThread are safe no-ops!
            const earlySend = await panel.send("hi", null, "m0");
            panel.cancel();
            panel.reset();
            await panel.selectThread("web:alice:other");
            const beforeLoadOk =
              factoryOk && earlySend == "Quartermaster isn't connected" && cancelledRuns.length == 0 && loadedThreads.length == 0;

            await panel.load();

            if (!h.identified) {
              const unauthOk =
                beforeLoadOk &&
                offCalls.length == 1 &&
                offCalls[0]!.reason == "Sign in required" &&
                offCalls[0]!.signIn == "https://qm.example.com/login" &&
                itemsCalls.length == 0;
              if (check("unauthOk", unauthOk)) observe("reach", "sp:unauth");
              return bad;
            }

            const expectedRef = h.storedThread ? "web:alice:saved-1" : env.localStore.get(storageKey);
            const loadOk =
              beforeLoadOk &&
              offCalls.some((o) => o.reason === null) &&
              !!expectedRef &&
              expectedRef.startsWith("web:alice:") &&
              env.localStore.get(storageKey) == expectedRef &&
              loadedThreads[0] == expectedRef &&
              itemsCalls[0]?.busy === h.activeOnLoad &&
              (h.activeOnLoad ? activeRunCalls.includes("run-load-1") && streams.length == 1 : streams.length == 0);
            if (check("loadOk", loadOk)) observe("reach", "sp:load");

            // Cancel active run if loaded active
            if (h.activeOnLoad) {
              panel.cancel();
              check("cancelActiveOk", cancelledRuns.includes("run-load-1"));
            }

            // Send a message and exercise queued-done / queued-lost / sync-events / unauth-fail / err-fail!
            const prevIdentify = identifyCalls;
            const sendErr = await panel.send("Hello QM", "page ctx", "m1");
            await flush(20);
            let sendStreamOk = false;
            if (h.startMode == "unauth-fail") {
              sendStreamOk = sendErr == "Session expired" && identifyCalls > prevIdentify;
            } else if (h.startMode == "err-fail") {
              sendStreamOk = sendErr == "Busy now" && identifyCalls == prevIdentify;
            } else if (h.startMode == "sync-events") {
              sendStreamOk =
                sendErr === null &&
                applied.some((e) => e.t == "user" && e.id == "m1") &&
                applied.some((e) => e.t == "text" && e.delta == "sync reply") &&
                applied.some((e) => e.t == "busy" && e.busy === false);
            } else {
              const s = streams[streams.length - 1]!;
              if (h.startMode == "queued-done") {
                s.onEvent({ type: "TEXT_MESSAGE_CONTENT", delta: "streamed", offset: 0 });
                s.onEvent({ type: "RUN_FINISHED", runId: s.runId });
                // Late onLost after terminal status MUST NOT emit error!
                const errCountBefore = applied.filter((e) => e.t == "error").length;
                s.onLost("late drop");
                const errCountAfter = applied.filter((e) => e.t == "error").length;
                sendStreamOk =
                  sendErr === null &&
                  applied.some((e) => e.t == "text" && e.delta == "streamed") &&
                  activeRunCalls[activeRunCalls.length - 1] === null &&
                  errCountAfter == errCountBefore;
              } else {
                // queued-lost: onLost before done emits error + busy:false!
                s.onLost("Stream closed");
                sendStreamOk =
                  sendErr === null &&
                  applied.some((e) => e.t == "error" && e.text == "Stream closed") &&
                  applied[applied.length - 1]?.t == "busy" &&
                  (applied[applied.length - 1] as Extract<LogEvent, { t: "busy" }>).busy === false &&
                  activeRunCalls[activeRunCalls.length - 1] === null;
              }
            }
            if (check("sendStreamOk", sendStreamOk)) observe("reach", "sp:send-and-stream");

            // Actions: answer (approve/deny + unauth error), selectThread, reset, destroy!
            const ansErr = await panel.answer("req-1", h.approve);
            const ansEv = applied.find((e) => e.t == "tool" && e.id == "req-1") as Extract<LogEvent, { t: "tool" }> | undefined;
            nextStartFail = true;
            const prevId2 = identifyCalls;
            const ansFail = await panel.answer("req-2", true);
            await flush(20);
            const answerOk =
              ansErr === null &&
              ansEv?.status == (h.approve ? "done" : "error") &&
              ansEv?.detail == (h.approve ? "Approved" : "Denied") &&
              ansFail == "Expired" &&
              identifyCalls > prevId2;

            await panel.selectThread(""); // empty ignored
            await panel.selectThread("web:alice:other");
            const switchedOk = env.localStore.get(storageKey) == "web:alice:other" && loadedThreads.includes("web:alice:other");

            const refBeforeReset = env.localStore.get(storageKey);
            panel.reset();
            const refAfterReset = env.localStore.get(storageKey);
            const resetOk =
              !!refAfterReset &&
              refAfterReset != refBeforeReset &&
              itemsCalls[itemsCalls.length - 1]!.items.length == 0 &&
              itemsCalls[itemsCalls.length - 1]!.busy === false;

            panel.destroy();
            const destroyOk = activeRunCalls[activeRunCalls.length - 1] === null;

            if (
              check("answerOk", answerOk) &&
              check("switchedOk", switchedOk) &&
              check("resetOk", resetOk) &&
              check("destroyOk", destroyOk)
            ) {
              observe("reach", "sp:actions");
            }
            return bad;
          } finally {
            env.restore();
          }
        });
        observe("sp", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "sp")?.value;
    return differs("client-agent-service-panel-safety", "sp", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "send-before-load-accepted-caught",
      law: "client-agent-service-panel-safety",
      history: "sp-stored-active-queued-done-approve",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "sp" ? { ...o, value: { failed: ["loadOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: client/agent/agent-chat.ts
// ============================================================================

const ChatCaseSchema = Schema.Struct({
  longTranscript: Schema.Boolean,
  docHidden: Schema.Boolean,
  customChoices: Schema.Boolean,
  clickTrusted: Schema.Boolean,
});
type ChatHistory = typeof ChatCaseSchema.Type;

defineOracle({
  id: "client.agent.chat",
  owns: ["client/agent/agent-chat.ts"],
  law: {
    id: "client-agent-chat-safety",
    statement:
      "chat() renders user (with file chips), assistant (incremental markdown diffing + streaming settle), thinking (lastLine vs whole), error, and tool (running/done/error/external/image/asking with default or custom choices) items; enforces e.isTrusted on approval buttons (ignoring untrusted synthetic clicks and disabling sibling buttons + invoking opts.answer on trusted clicks); manages worked-stretch open/close toggles; virtualizes long transcripts (> WINDOW_THRESHOLD) with spacers and LRU cache while preserving scroll anchors and capping drawn() to DRAWN_MAX_ROWS; unpins on upward wheel/touch/scrollbar-pointerdown/ArrowUp and re-pins via jump/follow(true); tracks outgoing pending/failed/retry/echoed messages with Working… indicator and clears them on reset or clearPending().",
    authority: "client/agent/agent-chat.ts",
  },
  arbitrary: Arbitrary.schema(ChatCaseSchema),
  histories: {
    fixedSeeds: [5403, 5404],
    runs: 6,
    fixed: [
      {
        name: "chat-short-visible-trusted-custom",
        enters: ["chat:render-and-stream", "chat:approval-guard", "chat:scroll-and-pending"],
        history: { longTranscript: false, docHidden: false, customChoices: true, clickTrusted: true },
      },
      {
        name: "chat-short-hidden-untrusted-default",
        enters: ["chat:render-and-stream", "chat:approval-guard", "chat:scroll-and-pending"],
        history: { longTranscript: false, docHidden: true, customChoices: false, clickTrusted: false },
      },
      {
        name: "chat-long-virtualized-trusted",
        enters: ["chat:render-and-stream", "chat:approval-guard", "chat:scroll-and-pending"],
        history: { longTranscript: true, docHidden: false, customChoices: false, clickTrusted: true },
      },
    ],
  },
  states: ["chat:render-and-stream", "chat:approval-guard", "chat:scroll-and-pending"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ChatHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          const env = mountEnv();
          const resizeCbs: Array<() => void> = [];
          const roStub = makeStubGlobals(["ResizeObserver"]);
          roStub.set(
            "ResizeObserver",
            class CaptureRO {
              constructor(cb: () => void) {
                resizeCbs.push(cb);
              }
              observe() {}
              unobserve() {}
              disconnect() {}
            }
          );

          try {
            env.doc.hidden = h.docHidden;
            const logEl = el("div", { id: "agent-log" });
            logEl.clientHeight = 400;
            logEl.clientWidth = 360;
            logEl.scrollHeight = 1200;
            logEl.rect = { left: 0, right: 360, top: 0, bottom: 400, width: 360, height: 400 };
            const jump = el("button", { id: "agent-jump", hidden: true });
            env.body.append(logEl, jump);

            const answers: Array<{ id: string; approve: boolean; choice?: string }> = [];
            const c = chat({
              logEl: logEl as unknown as HTMLElement,
              jump: jump as unknown as HTMLButtonElement,
              verbs: { read: ["Reading", "Read"], edit: ["Editing", "Edited"] },
              externalTip: "Shared agent",
              imageAlt: "Agent view",
              answer: (id, approve, choice) => answers.push({ id, approve, choice }),
            });

            // 1. Render items: --time-w column width, short vs long virtualized transcript + streaming + tool verbs!
            const timeColOk = logEl.style.getPropertyValue("--time-w") == "120px";
            const now = Date.UTC(2026, 11, 10, 12, 0, 0);
            if (h.longTranscript) {
              for (let i = 0; i < 95; i++) {
                c.log.items.push(
                  i % 2 == 0 ? { kind: "user", text: `Prompt ${i}`, at: now } : { kind: "assistant", text: `Reply **${i}**`, at: now }
                );
              }
              c.render();
              // Virtualized: spacers exist & drawn() is capped at DRAWN_MAX_ROWS (40)!
              const hasSpacer = logEl.querySelectorAll(".msg-spacer").length >= 1;
              const drawnHtml = c.drawn();
              check("virtualizedOk", timeColOk && hasSpacer && drawnHtml.length > 0 && logEl.children.length < 95);
              // Scroll up & trigger rAF reconcile + ResizeObserver width change, then return to tail!
              logEl.scrollTop = 100;
              logEl.dispatch("wheel", { deltaY: -40 });
              logEl.dispatch("scroll");
              env.flushRaf();
              logEl.clientWidth = 420;
              for (const cb of resizeCbs) cb();
              c.follow(true);
            } else {
              c.log.items.push(
                { kind: "user", text: "Hello", files: [{ kind: "text", name: "a.ts", size: 42 }], at: now },
                { kind: "thinking", text: "line 1\nline 2", at: now },
                {
                  kind: "tool",
                  id: "t1",
                  name: "read",
                  path: "index.html",
                  status: "done",
                  via: "external",
                  image: "data:image/png;base64,AA",
                  at: now,
                },
                { kind: "assistant", text: "Initial reply", at: now },
                { kind: "error", text: "Minor warning", at: now }
              );
              c.render();
              // Re-render identical short log preserves exact DOM node (isEqualNode fast path)!
              const firstChildBefore = logEl.children[0];
              c.render();
              const reusedDom = logEl.children[0] === firstChildBefore;
              // Toggle worked stretch open and inspect rendered tool/thinking/error details!
              const workedBtn = logEl.querySelector("button.msg-worked")!;
              workedBtn.click();
              const openedWorked = logEl.querySelector("button.msg-worked")?.getAttribute("aria-expanded") == "true";
              const toolRow = logEl.querySelector(".msg-tool.done")!;
              const detailsOk =
                toolRow.querySelector("code")?.textContent == "index.html" &&
                toolRow.querySelector(".via")?.title == "Shared agent" &&
                toolRow.querySelector("img.shot")?.getAttribute("alt") == "Agent view" &&
                logEl.querySelector(".msg-error")?.textContent == "Minor warning" &&
                logEl.querySelector(".msg-user")?.dataset.time != null &&
                logEl.querySelector(".msg-thinking.whole span")?.textContent == "line 1\nline 2";
              logEl.querySelector("button.msg-worked")?.click();
              check(
                "shortRenderOk",
                timeColOk && reusedDom && openedWorked && detailsOk && logEl.querySelector(".msg-user .file-chip") != null
              );
            }

            // Streaming text + thinking + running/error tool verb transitions + settle on busy:false
            c.apply({ t: "busy", busy: true });
            c.apply({ t: "tool", id: "t-run", name: "edit", path: "app.ts", status: "running" });
            const runningVerbOk = logEl.querySelector(".msg-tool.running")?.innerHTML.includes("Editing") === true;
            c.apply({ t: "tool", id: "t-run", name: "edit", path: "app.ts", status: "error", detail: "disk full" });
            const errVerbOk =
              logEl.querySelector(".msg-tool.error")?.innerHTML.includes("Editing failed:") === true &&
              logEl.querySelector(".msg-tool.error .detail")?.textContent == "disk full";
            c.apply({ t: "thinking", delta: "pondering" });
            c.apply({ t: "thinking", delta: "\nmore detail" });
            c.apply({ t: "text", delta: "Stream " });
            c.apply({ t: "text", delta: "**done**" });
            if (!h.docHidden) env.flushRaf();
            c.apply({ t: "busy", busy: false });
            const streamRenderedOk =
              runningVerbOk &&
              errVerbOk &&
              logEl.querySelectorAll(".msg-assistant").some((n) => n.querySelector("strong")?.textContent == "done");
            if (check("streamRenderedOk", streamRenderedOk)) observe("reach", "chat:render-and-stream");

            // 2. Approval tool item + SECURITY LAW: e.isTrusted guard on Approve/Deny buttons!
            c.apply({
              t: "tool",
              id: "ask-1",
              name: "run_cmd",
              path: null,
              status: "asking",
              call: { tool: "run_cmd", args: { cmd: "rm -rf /tmp/x", long: "L".repeat(260) } },
              detail: "Run command",
              at: now,
              ...(h.customChoices
                ? {
                    choices: [
                      { id: "deny", label: "No", kind: "deny" },
                      { id: "once", label: "Once", kind: "allow" },
                      { id: "always", label: "Always", kind: "always" },
                    ],
                  }
                : {}),
            });
            const askRow = logEl.querySelector(".msg-tool.asking")!;
            const askMarkupOk =
              askRow.dataset.time === undefined &&
              askRow.querySelector("details .all")?.textContent.includes("260") === true &&
              askRow.querySelector('button[data-answer="deny"]') != null;
            const approveBtn = askRow.querySelector('button[data-answer="approve"].run')!;
            const allBtns = askRow.querySelectorAll("button[data-answer]");
            approveBtn.bubble("click", { isTrusted: h.clickTrusted });
            const approvalGuardOk =
              askMarkupOk &&
              (h.clickTrusted
                ? answers.length == 1 &&
                  answers[0]!.id == "ask-1" &&
                  answers[0]!.approve === true &&
                  answers[0]!.choice == (h.customChoices ? "always" : undefined) &&
                  allBtns.every((b) => b.disabled === true)
                : answers.length == 0 && allBtns.every((b) => b.disabled === false));
            if (check("approvalGuardOk", approvalGuardOk)) observe("reach", "chat:approval-guard");

            // 3. Follow/unpin gestures (wheel, touch, scrollbar pointerdown, keydown, jump) + pending/failed/retry/echoed/reset!
            logEl.scrollTop = 800;
            logEl.dispatch("wheel", { deltaY: -20 });
            logEl.scrollTop = 400;
            c.pin();
            const jumpShownWhenReading = jump.hidden === false;
            jump.click();
            const jumpRePinned = jump.hidden === true;

            // Each unpin gesture (touch drag down, ArrowUp, scrollbar track pointerdown) MUST unpin so c.pin() shows jump!
            logEl.scrollTop = 400;
            logEl.dispatch("touchstart", { touches: [{ clientY: 100 }] });
            logEl.dispatch("touchmove", { touches: [{ clientY: 130 }] });
            logEl.dispatch("touchend", {});
            c.pin();
            const touchUnpinned = jump.hidden === false;
            c.follow(true);

            logEl.scrollTop = 400;
            logEl.dispatch("keydown", { key: "ArrowUp" });
            c.pin();
            const keyUnpinned = jump.hidden === false;
            logEl.scrollTop = 800;
            logEl.dispatch("keydown", { key: "ArrowDown" });
            const keyDownRePinned = jump.hidden === true;

            logEl.scrollTop = 400;
            logEl.dispatch("pointerdown", { target: logEl, clientX: logEl.clientWidth - 5 });
            c.pin();
            const scrollbarUnpinned = jump.hidden === false;
            c.follow(true);

            // Pending -> Failed -> Retry -> Echoed -> Working… -> Reset -> clearPending!
            let resent = 0;
            c.pending("out-1", "Queued msg", [{ kind: "text", name: "f.txt", size: 5 }], () => resent++);
            const pendingActive =
              c.sending() === true && logEl.querySelector(".msg-user.pending") != null && logEl.querySelector(".msg-working") != null;
            c.failed("out-1", "Offline");
            const failedShown =
              c.sending() === false &&
              logEl.querySelector(".msg-user.failed .send-failed")?.textContent.includes("Not sent: Offline") === true;
            logEl.querySelector(".msg-user.failed .send-failed button")!.click();
            const retriedOk = resent == 1 && c.sending() === true && logEl.querySelector(".msg-user.pending") != null;
            c.apply({ t: "user", text: "Queued msg", id: "out-1" });
            const echoedOk = c.sending() === false && logEl.querySelector(".msg-user.pending") == null;
            c.pending("out-2", "Drop me", undefined, () => {});
            c.clearPending();
            const clearedPendingOk = c.sending() === false && logEl.querySelector(".msg-user.pending") == null;
            c.apply({ t: "reset" });
            const resetClearedOk = c.log.items.length == 0;

            if (
              check("jumpShownWhenReading", jumpShownWhenReading) &&
              check("jumpRePinned", jumpRePinned) &&
              check("gesturesUnpinOk", touchUnpinned && keyUnpinned && keyDownRePinned && scrollbarUnpinned) &&
              check("pendingActive", pendingActive) &&
              check("failedShown", failedShown) &&
              check("retriedOk", retriedOk) &&
              check("echoedOk", echoedOk) &&
              check("clearedPendingOk", clearedPendingOk) &&
              check("resetClearedOk", resetClearedOk)
            ) {
              observe("reach", "chat:scroll-and-pending");
            }
            return bad;
          } finally {
            env.restore();
            roStub.restore();
          }
        });
        observe("chat", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "chat")?.value;
    return differs("client-agent-chat-safety", "chat", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "untrusted-synthetic-approval-click-accepted-caught",
      law: "client-agent-chat-safety",
      history: "chat-short-hidden-untrusted-default",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "chat" ? { ...o, value: { failed: ["approvalGuardOk"] } } : o)),
    },
  ],
});
