// Area Oracle for Client Agent (client/agent/*):
//   - client/agent/service-adapter.ts
//   - client/agent/quartermaster.ts
//   - client/agent/transcript-window.ts (imported from agent-attach-and-window.ts)
//   - client/agent/attach-ui.ts (imported from agent-attach-and-window.ts)
//   - client/agent/layout.ts (imported from agent-layout-and-voice.ts)
//   - client/agent/voice.ts (imported from agent-layout-and-voice.ts)
//   - client/agent/feedback-dialog.ts (imported from agent-dialogs.ts)
//   - client/agent/settings-dialog.ts (imported from agent-dialogs.ts)
//   - client/agent/service-panel.ts (imported from agent-chat-and-service-panel.ts)
//   - client/agent/agent-chat.ts (imported from agent-chat-and-service-panel.ts)
//   - client/agent/person-agent.ts (imported from agent-person.ts)

import { Arbitrary, Schema } from "effect";
import {
  type AgentServiceEvent,
  approvalAskEvent,
  newServiceRun,
  qmEventToServiceEvents,
  qmHistoryToLogItems,
  qmTurnToServiceEvents,
  serviceBriefing,
  serviceCallOf,
  serviceRunStep,
} from "../../../client/agent/service-adapter.ts";
import { quartermasterAdapter } from "../../../client/agent/quartermaster.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { flush, makeStubGlobals, withDomLock } from "./admin-dom-harness.ts";
import "./agent-attach-and-window.ts";
import "./agent-layout-and-voice.ts";
import "./agent-dialogs.ts";
import "./agent-chat-and-service-panel.ts";
import "./agent-person.ts";

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    readonly url: string,
    readonly opts?: { withCredentials?: boolean }
  ) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

const QmCaseSchema = Schema.Struct({
  authState: Schema.Literals(["ok", "unauth-relative", "unauth-evil", "err500", "offline"]),
  turnOutcome: Schema.Literals(["queued", "sync-done", "sync-failed", "unauth", "err500", "offline"]),
  sseDropOutcome: Schema.Literals(["finished", "snapshot-done", "snapshot-running", "snapshot-err"]),
  hasSession: Schema.Boolean,
});
type QmHistory = typeof QmCaseSchema.Type;

defineOracle({
  id: "client.agent.service-adapter-and-quartermaster",
  owns: ["client/agent/service-adapter.ts", "client/agent/quartermaster.ts"],
  law: {
    id: "client-agent-service-adapter-and-quartermaster-safety",
    statement:
      "serviceCallOf unwraps MCP args and catalog search/describe/invoke operations while stripping namespaces and truncating detail to 120 chars; serviceRunStep deduplicates SSE TEXT_MESSAGE_CONTENT replay offsets, buffers and parses TOOL_CALL_ARGS on TOOL_CALL_END, truncates tool errors to 200 chars, emits approval asking events, and becomes an absorbing terminal state after RUN_FINISHED or RUN_ERROR; qmHistoryToLogItems sorts by seq, drops hidden/overheard/retracted/files_delivered/(stopped)/duplicate entries, updates ToolCall status from ToolResult, and appends non-duplicate pending approvals; quartermasterAdapter sends credentials:include on all requests and EventSource, restricts 401 signInUrl strictly to baseUrl's origin (rejecting external loginUrl to /auth/login), parses session lists and thread history/approvals, streams SSE while closing on terminal events, and recovers or calls onLost on EventSource.CLOSED.",
    authority: "client/agent/service-adapter.ts, client/agent/quartermaster.ts",
  },
  arbitrary: Arbitrary.schema(QmCaseSchema),
  histories: {
    fixedSeeds: [5201, 5202],
    runs: 8,
    fixed: [
      {
        name: "qm-ok-queued-finished-session",
        enters: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
        history: { authState: "ok", turnOutcome: "queued", sseDropOutcome: "finished", hasSession: true },
      },
      {
        name: "qm-unauth-evil-sync-fail-snapshot-done",
        enters: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
        history: { authState: "unauth-evil", turnOutcome: "sync-failed", sseDropOutcome: "snapshot-done", hasSession: false },
      },
      {
        name: "qm-unauth-rel-sync-done-snapshot-running",
        enters: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
        history: { authState: "unauth-relative", turnOutcome: "sync-done", sseDropOutcome: "snapshot-running", hasSession: true },
      },
      {
        name: "qm-offline-err500-snapshot-err",
        enters: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
        history: { authState: "offline", turnOutcome: "err500", sseDropOutcome: "snapshot-err", hasSession: false },
      },
      {
        name: "qm-err500-unauth-turn",
        enters: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
        history: { authState: "err500", turnOutcome: "unauth", sseDropOutcome: "snapshot-done", hasSession: true },
      },
      {
        name: "qm-ok-offline-turn",
        enters: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
        history: { authState: "ok", turnOutcome: "offline", sseDropOutcome: "finished", hasSession: false },
      },
    ],
  },
  states: ["qm:pure-adapter", "qm:identify", "qm:thread-and-turn", "qm:sse-and-actions"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: QmHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          // ============================================================ 1. Pure service-adapter.ts checks
          const cSearch = serviceCallOf("catalog", { args: { operation: "search", query: "find docs" } });
          const cDescribe = serviceCallOf("catalog", { operation: "describe", tool: "erga__edit" });
          const cInvoke = serviceCallOf("catalog", {
            operation: "invoke",
            tool: "files",
            arguments: { op: "write", path: "a.html", document: "doc-1" },
          });
          const cInvokeNoOp = serviceCallOf("catalog", {
            operation: "invoke",
            tool: "run_cmd",
            arguments: { command: "X".repeat(150) },
          });
          const cPlain = serviceCallOf("mcp__erga__read", { url: "  https://example.com  " });
          const cDoc = serviceCallOf("t", { path: 123, doc: "doc-2" });
          const cQuery = serviceCallOf("t", { query: "find-me" });
          const cTitle = serviceCallOf("t", { title: "My Doc" });
          const cEmpty = serviceCallOf("bare", undefined);
          const callsOk =
            cSearch.name == "search" &&
            cSearch.detail == "find docs" &&
            cSearch.path === null &&
            cDescribe.name == "describe" &&
            cDescribe.detail == "erga__edit" &&
            cInvoke.name == "write" &&
            cInvoke.path == "a.html" &&
            cInvoke.detail == "doc-1" &&
            cInvokeNoOp.name == "run_cmd" &&
            cInvokeNoOp.detail == "X".repeat(120) &&
            cPlain.name == "read" &&
            cPlain.detail == "https://example.com" &&
            cDoc.path === null &&
            cDoc.detail == "doc-2" &&
            cQuery.detail == "find-me" &&
            cTitle.detail == "My Doc" &&
            cEmpty.name == "bare" &&
            cEmpty.detail === undefined;

          const appDefault = approvalAskEvent({ requestId: "r0" });
          const appSummary = approvalAskEvent({ requestId: "r1", summary: "Run deploy", command: "deploy" });
          const appCommand = approvalAskEvent({ requestId: "r2", command: "rm -rf" });
          const appReason = approvalAskEvent({ requestId: "r3", reason: "Needs write" });
          const approvalsEvOk =
            appDefault.t == "tool" &&
            appDefault.name == "approval" &&
            appDefault.status == "asking" &&
            appDefault.detail == "The agent asks to go on" &&
            appSummary.t == "tool" &&
            appSummary.detail == "Run deploy" &&
            appCommand.t == "tool" &&
            appCommand.detail == "rm -rf" &&
            appReason.t == "tool" &&
            appReason.detail == "Needs write";

          // serviceRunStep full lifecycle + SSE replay offset dedup + tool args buffering + terminal absorption!
          let r = newServiceRun();
          const idleInitOk = r.status == "idle";
          const step = (ev: AgentServiceEvent) => {
            const next = serviceRunStep(r, ev);
            r = next.run;
            return next.out;
          };
          const outStart = step({ type: "RUN_STARTED", runId: "run-1" });
          const runningAfterStartOk = r.status == "running";
          const idleToRunningText = serviceRunStep(newServiceRun(), { type: "TEXT_MESSAGE_CONTENT", delta: "hi" });
          const outMsgStart = step({ type: "TEXT_MESSAGE_START", messageId: "m1" });
          const outText1 = step({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello ", offset: 0 });
          const outTextDup = step({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello ", offset: 0 }); // fully replayed -> []
          const outTextOverlap = step({ type: "TEXT_MESSAGE_CONTENT", delta: "lo world", offset: 3 }); // partial overlap -> "world"
          const outTextNoOff = step({ type: "TEXT_MESSAGE_CONTENT", delta: "!" });
          const outThinkEmpty = step({ type: "REASONING_MESSAGE_CONTENT", delta: "" });
          const outThink = step({ type: "REASONING_MESSAGE_CONTENT", delta: "ponder" });
          const outToolStart = step({ type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "erga__files" });
          step({ type: "TOOL_CALL_ARGS", toolCallId: "unknown", delta: "{}" }); // ignored
          step({ type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '{"op":"edit",' });
          step({ type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '"path":"index.html"}' });
          const outToolEnd = step({ type: "TOOL_CALL_END", toolCallId: "t1" });
          // Bad JSON & array args on t2 do not crash or emit
          step({ type: "TOOL_CALL_START", toolCallId: "t2", toolCallName: "bad" });
          const outToolEndEmpty = step({ type: "TOOL_CALL_END", toolCallId: "t2" });
          step({ type: "TOOL_CALL_ARGS", toolCallId: "t2", delta: "{not-json" });
          const outToolEndBad = step({ type: "TOOL_CALL_END", toolCallId: "t2" });
          step({ type: "TOOL_CALL_START", toolCallId: "t3", toolCallName: "arr" });
          step({ type: "TOOL_CALL_ARGS", toolCallId: "t3", delta: "[1,2]" });
          const outToolEndArr = step({ type: "TOOL_CALL_END", toolCallId: "t3" });
          const outToolResOk = step({ type: "TOOL_CALL_RESULT", toolCallId: "t1", content: "ok" });
          const outToolResErr = step({ type: "TOOL_CALL_RESULT", toolCallId: "missing", content: "E".repeat(250), isError: true });
          const outAsk = step({ type: "APPROVAL_REQUEST", approval: { requestId: "a1", summary: "Approve?" } });
          const outFin = step({ type: "RUN_FINISHED", runId: "run-1" });
          const outAfterDone = step({ type: "TEXT_MESSAGE_CONTENT", delta: "late" });
          // Also test RUN_ERROR terminal transition with empty message fallback
          const errRun = serviceRunStep(newServiceRun(), { type: "RUN_ERROR", message: "" });
          const runStepOk =
            idleInitOk &&
            runningAfterStartOk &&
            idleToRunningText.run.status == "running" &&
            idleToRunningText.out[0]?.t == "text" &&
            outStart.length == 1 &&
            outStart[0]!.t == "busy" &&
            outStart[0]!.busy === true &&
            outMsgStart.length == 0 &&
            outText1[0]?.t == "text" &&
            outText1[0].delta == "Hello " &&
            outTextDup.length == 0 &&
            outTextOverlap[0]?.t == "text" &&
            outTextOverlap[0].delta == "world" &&
            outTextNoOff[0]?.t == "text" &&
            outTextNoOff[0].delta == "!" &&
            r.textLen == 12 &&
            outThinkEmpty.length == 0 &&
            outThink[0]?.t == "thinking" &&
            outToolStart[0]?.t == "tool" &&
            outToolStart[0].status == "running" &&
            outToolEnd[0]?.t == "tool" &&
            outToolEnd[0].status == "running" &&
            outToolEnd[0].name == "edit" &&
            outToolEnd[0].path == "index.html" &&
            outToolEndEmpty.length == 0 &&
            outToolEndBad.length == 0 &&
            outToolEndArr.length == 0 &&
            outToolResOk[0]?.t == "tool" &&
            outToolResOk[0].status == "done" &&
            outToolResOk[0].name == "edit" &&
            outToolResOk[0].detail === undefined &&
            outToolResErr[0]?.t == "tool" &&
            outToolResErr[0].name == "tool" &&
            outToolResErr[0].status == "error" &&
            outToolResErr[0].detail == "E".repeat(200) &&
            outAsk[0]?.t == "tool" &&
            outAsk[0].status == "asking" &&
            outFin[0]?.t == "busy" &&
            outFin[0].busy === false &&
            r.status == "done" &&
            outAfterDone.length == 0 &&
            errRun.run.status == "done" &&
            errRun.out[0]?.t == "error" &&
            errRun.out[0].text == "The agent stopped" &&
            errRun.out[1]?.t == "busy" &&
            errRun.out[1].busy === false;

          // serviceBriefing & QM translators (qmTurnToServiceEvents, qmEventToServiceEvents, qmHistoryToLogItems)
          const briefWithPage = serviceBriefing("https://app.example.com", "P".repeat(25_000));
          const briefNoPage = serviceBriefing("https://app.example.com", null);
          const qmEvStart = qmEventToServiceEvents({ type: "RUN_STARTED", runId: "r1" }, "r1");
          const qmEvDelta = qmEventToServiceEvents({ type: "CUSTOM", name: "delta", value: { delta: "dx", offset: 2 } }, "r1");
          const qmEvPartial = qmEventToServiceEvents(
            { type: "CUSTOM", name: "run", value: { status: "running", result: null, partial: "so far" } },
            "r1"
          );
          const qmEvEmptyRun = qmEventToServiceEvents({ type: "CUSTOM", name: "run", value: { status: "running", result: null } }, "r1");
          const qmEvFail = qmTurnToServiceEvents({ status: "failed", reason: "" }, "r1");
          const qmEvErr = qmTurnToServiceEvents({ status: "error", reason: "boom" }, "r1");
          const qmEvComp = qmTurnToServiceEvents({ status: "completed", pendingApprovals: [{ requestId: "pa1", summary: "ok?" }] }, "r1");
          const histItems = qmHistoryToLogItems(
            [
              { seq: 5, kind: "AgentMessage", text: "Answer" },
              { seq: 6, kind: "AgentMessage", text: "Answer" }, // duplicate consecutive skipped!
              { seq: 7, kind: "AgentMessage", text: "(stopped)" }, // skipped
              { seq: 8, kind: "AgentMessage", text: "delivered", variant: "files_delivered" }, // skipped
              { seq: 9, kind: "AgentMessage", text: "retracted", body: { retracted: true } }, // skipped
              { seq: 1, kind: "UserMessage", text: "raw", body: { display: "Shown user" } },
              { seq: 2, kind: "SteeringMessage", text: "overheard", body: { overheard: true } }, // skipped
              { seq: 3, kind: "ToolCall", callId: "c1", tool: "erga__read", body: { path: "a.html" } },
              { seq: 3, kind: "ToolCall", callId: "c1", tool: "erga__read", body: { path: "a.html" } }, // dup callId skipped
              { seq: 4, kind: "ToolResult", callId: "c1", isError: true },
              { seq: 10, kind: "Reasoning", text: "think" },
              { seq: 11, kind: "Error", text: "" },
              { seq: 12, kind: "UserMessage", text: "secret", hidden: true },
              { seq: 13, kind: "UserMessage", text: "secret2", body: { hidden: true } },
            ],
            [
              { requestId: "c1", summary: "dup skipped" },
              { requestId: "p1", command: "run build" },
            ]
          );
          const translatorsOk =
            briefWithPage.name == "Erga agent panel" &&
            briefWithPage.state?.length == 20_000 &&
            briefWithPage.instructions.includes("https://app.example.com/mcp") &&
            !("state" in briefNoPage) &&
            qmEvStart[0]?.type == "RUN_STARTED" &&
            qmEvDelta[0]?.type == "TEXT_MESSAGE_CONTENT" &&
            qmEvDelta[0].delta == "dx" &&
            qmEvDelta[0].offset == 2 &&
            qmEvPartial[0]?.type == "TEXT_MESSAGE_CONTENT" &&
            qmEvPartial[0].delta == "so far" &&
            qmEvEmptyRun.length == 0 &&
            qmEvFail[0]?.type == "RUN_ERROR" &&
            qmEvFail[0].message == "The agent stopped" &&
            qmEvErr[0]?.type == "RUN_ERROR" &&
            qmEvErr[0].message == "boom" &&
            qmEvComp.some((e) => e.type == "APPROVAL_REQUEST" && e.approval.requestId == "pa1") &&
            qmEvComp.some((e) => e.type == "RUN_FINISHED") &&
            !qmEvComp.some((e) => e.type == "RUN_ERROR") &&
            histItems.length == 6 &&
            histItems[0]?.kind == "user" &&
            histItems[0].text == "Shown user" &&
            histItems[1]?.kind == "tool" &&
            histItems[1].status == "error" &&
            histItems[2]?.kind == "assistant" &&
            histItems[2].text == "Answer" &&
            histItems[3]?.kind == "thinking" &&
            histItems[4]?.kind == "error" &&
            histItems[4].text == "The agent stopped" &&
            histItems[5]?.kind == "tool" &&
            histItems[5].id == "p1" &&
            histItems[5].status == "asking" &&
            histItems[5].detail == "run build";

          const pureOk =
            check("callsOk", callsOk) &&
            check("approvalsEvOk", approvalsEvOk) &&
            check("runStepOk", runStepOk) &&
            check("translatorsOk", translatorsOk);
          if (pureOk) observe("reach", "qm:pure-adapter");

          // ============================================================ 2. Quartermaster adapter IO + security checks
          FakeEventSource.instances = [];
          const fetchCalls: Array<{ url: string; method: string; credentials?: RequestCredentials; body?: unknown }> = [];
          const stubs = makeStubGlobals(["fetch", "EventSource"]);
          stubs.set("EventSource", FakeEventSource);
          stubs.set("fetch", async (url: string | URL, init?: RequestInit) => {
            const u = String(url);
            const method = init?.method ?? "GET";
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            fetchCalls.push({ url: u, method, credentials: init?.credentials, body });

            if (u.endsWith("/me")) {
              if (h.authState == "offline") throw new Error("ECONNREFUSED");
              if (h.authState == "ok") return Response.json({ user: "ada", displayName: "Ada" });
              if (h.authState == "unauth-relative") return Response.json({ loginUrl: "/sso/start" }, { status: 401 });
              if (h.authState == "unauth-evil") return Response.json({ loginUrl: "https://evil.example.com/phish" }, { status: 401 });
              return Response.json({ message: "Maintenance" }, { status: 500 });
            }
            if (u.endsWith("/api/sessions")) {
              return Response.json({
                sessions: [
                  { id: "s1", threadRef: "t1", title: "First", updatedAt: 1700000000000 },
                  { id: "s2", threadRef: "t2", createdAt: "2026-01-01T00:00:00Z" },
                  { id: "", threadRef: "bad" }, // skipped
                  { id: "s3", threadRef: "t3", title: "Over limit" },
                ],
              });
            }
            if (u.includes("/api/sessions/row")) {
              return h.hasSession ? Response.json({ session: { id: "sess/1" } }) : Response.json({}, { status: 404 });
            }
            if (u.includes("/api/runs/active")) {
              return Response.json({ runId: h.hasSession ? "run-active" : null });
            }
            if (u.includes("/api/sessions/sess%2F1/approvals")) {
              return Response.json({ approvals: [{ requestId: "req-1", summary: "Deploy?" }] });
            }
            if (u.includes("/api/sessions/sess%2F1?tailTurns=30")) {
              return Response.json({ items: [{ seq: 1, kind: "UserMessage", text: "Hi" }] });
            }
            if (u.endsWith("/api/turn")) {
              if (h.turnOutcome == "offline") throw new Error("net");
              if (h.turnOutcome == "unauth") return Response.json({}, { status: 401 });
              if (h.turnOutcome == "err500") return Response.json({ reason: "Overloaded" }, { status: 500 });
              if (h.turnOutcome == "queued") return Response.json({ status: "queued", runId: "run-9" });
              if (h.turnOutcome == "sync-failed") return Response.json({ status: "failed", reason: "Bad tool" });
              return Response.json({ status: "done", reply: "All set!" });
            }
            if (u.includes("/api/runs/run-9") && method == "GET") {
              if (h.sseDropOutcome == "snapshot-err") throw new Error("timeout");
              if (h.sseDropOutcome == "snapshot-done")
                return Response.json({ status: "done", result: { status: "done", reply: "Recovered!" } });
              return Response.json({ status: "running", result: null });
            }
            if (u.includes("/api/approvals/")) {
              return Response.json({ status: "done", reply: "Approved!" });
            }
            if (u.includes("/signal")) {
              return Response.json({ ok: true });
            }
            return Response.json({}, { status: 404 });
          });

          try {
            const qm = quartermasterAdapter("https://qm.example.com///", "QM");
            const id = await qm.identify();
            const identifyOk =
              qm.kind == "quartermaster" &&
              qm.baseUrl == "https://qm.example.com" &&
              qm.name == "QM" &&
              (h.authState == "ok"
                ? id.ok && id.user == "ada" && id.displayName == "Ada"
                : h.authState == "unauth-relative"
                  ? !id.ok && id.signInUrl == "https://qm.example.com/sso/start"
                  : h.authState == "unauth-evil"
                    ? !id.ok && id.signInUrl == "https://qm.example.com/auth/login"
                    : h.authState == "err500"
                      ? !id.ok && id.reason == "Maintenance"
                      : !id.ok && id.reason == "Couldn't reach QM");
            if (check("identifyOk", identifyOk)) observe("reach", "qm:identify");

            const runs = await qm.listRuns(2);
            const listRunsOk =
              runs.length == 2 &&
              runs[0]?.id == "s1" &&
              runs[0]?.updatedAt == 1700000000000 &&
              runs[1]?.id == "s2" &&
              typeof runs[1]?.updatedAt == "number";

            const thread = await qm.loadThread("erga:doc-1");
            const loadThreadOk = h.hasSession
              ? thread.activeRunId == "run-active" &&
                thread.pendingApprovals.length == 1 &&
                thread.items.length == 2 &&
                thread.items[0]?.kind == "user" &&
                thread.items[1]?.kind == "tool"
              : thread.activeRunId === null && thread.items.length == 0 && thread.pendingApprovals.length == 0;

            const turn = await qm.startRun({
              threadRef: "erga:doc-1",
              text: "Hello",
              page: "index.html",
              origin: "https://app.example.com",
              idempotencyKey: "k-1",
            });
            const turnOk =
              h.turnOutcome == "queued"
                ? turn.ok && "runId" in turn && turn.runId == "run-9"
                : h.turnOutcome == "sync-done"
                  ? turn.ok && "events" in turn && turn.events.some((e) => e.type == "TEXT_MESSAGE_CONTENT" && e.delta == "All set!")
                  : h.turnOutcome == "sync-failed"
                    ? turn.ok && "events" in turn && turn.events.some((e) => e.type == "RUN_ERROR" && e.message == "Bad tool")
                    : h.turnOutcome == "unauth"
                      ? !turn.ok && turn.unauthorized === true
                      : h.turnOutcome == "err500"
                        ? !turn.ok && turn.reason == "Overloaded"
                        : !turn.ok && turn.reason == "Couldn't reach QM";
            if (check("listRunsOk", listRunsOk) && check("loadThreadOk", loadThreadOk) && check("turnOk", turnOk)) {
              observe("reach", "qm:thread-and-turn");
            }

            // SSE streamRun + malformed JSON ignore + transient vs CLOSED error recovery + sendReply + cancelRun + credentials:include!
            const sseEvents: AgentServiceEvent[] = [];
            const sseLost: Array<string | undefined> = [];
            const stream = qm.streamRun(
              "run-9",
              (ev) => sseEvents.push(ev),
              (reason) => sseLost.push(reason)
            );
            const es = FakeEventSource.instances.at(-1)!;
            const esCredentialsOk = es.opts?.withCredentials === true && es.url == "https://qm.example.com/api/runs/run-9/events";
            es.onmessage?.({ data: "{not-json" }); // ignored!
            es.onmessage?.({ data: JSON.stringify({ type: "RUN_STARTED", runId: "run-9" }) });
            es.onmessage?.({ data: JSON.stringify({ type: "CUSTOM", name: "delta", value: { offset: 0, delta: "Hi" } }) });
            // Transient error while readyState != CLOSED is ignored!
            es.onerror?.();
            const transientIgnored = !es.closed && sseLost.length == 0;

            if (h.sseDropOutcome == "finished") {
              es.onmessage?.({ data: JSON.stringify({ type: "RUN_FINISHED", runId: "run-9" }) });
              es.onmessage?.({ data: JSON.stringify({ type: "CUSTOM", name: "delta", value: { offset: 2, delta: "after" } }) });
            } else {
              es.readyState = FakeEventSource.CLOSED;
              es.onerror?.();
              await flush(30);
            }
            const sseOutcomeOk =
              es.closed &&
              (h.sseDropOutcome == "finished"
                ? sseEvents.some((e) => e.type == "RUN_FINISHED") &&
                  !sseEvents.some((e) => e.type == "TEXT_MESSAGE_CONTENT" && e.delta == "after")
                : h.sseDropOutcome == "snapshot-done"
                  ? sseEvents.some((e) => e.type == "TEXT_MESSAGE_CONTENT" && e.delta == "Recovered!") && sseLost.length == 0
                  : h.sseDropOutcome == "snapshot-running"
                    ? sseLost.length == 1 && (sseLost[0]?.includes("Lost QM's run") ?? false)
                    : sseLost.length == 1 && sseLost[0] === undefined);
            stream.close();

            const replyRes = await qm.sendReply("req/1", true, "rk-1");
            await qm.cancelRun("run/9");
            const actionsOk =
              replyRes.ok &&
              "events" in replyRes &&
              fetchCalls.some((c) => c.url.endsWith("/api/approvals/req%2F1") && c.method == "POST") &&
              fetchCalls.some((c) => c.url.endsWith("/api/runs/run%2F9/signal") && (c.body as { kind?: string })?.kind == "abort") &&
              fetchCalls.every((c) => c.credentials == "include");
            if (
              check("esCredentialsOk", esCredentialsOk) &&
              check("transientIgnored", transientIgnored) &&
              check("sseOutcomeOk", sseOutcomeOk) &&
              check("actionsOk", actionsOk)
            ) {
              observe("reach", "qm:sse-and-actions");
            }
          } finally {
            stubs.restore();
          }
          return bad;
        });
        observe("qm", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "qm")?.value;
    return differs("client-agent-service-adapter-and-quartermaster-safety", "qm", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "evil-external-login-url-accepted-caught",
      law: "client-agent-service-adapter-and-quartermaster-safety",
      history: "qm-unauth-evil-sync-fail-snapshot-done",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "qm" ? { ...o, value: { failed: ["identifyOk"] } } : o)),
    },
  ],
});
