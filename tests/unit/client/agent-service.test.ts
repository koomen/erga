// Unit tests for the AG-UI-aligned external agent-service boundary:
//   - shared/agent-service.ts validators (URL, name, logo);
//   - client/agent/service-adapter.ts pure run state machine (AG-UI sequential + Quartermaster offset dedup,
//     streaming TOOL_CALL_ARGS/END, approvals, errors, Quartermaster event & history translators);
//   - contracts/http/agent-log.ts retry collapsing only on non-null file paths;
//   - client/agent/service-panel.ts adapter-agnostic pane controller (401 sign-in, background run reattach,
//     past runs list/switch, cancel, reset, approval replies);
//   - client/agent/quartermaster.ts HTTP + SSE adapter wiring against a mocked fetch/EventSource.

import { askService } from "../../../client/agent/comment-service.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { emptyLog, planRoles, reduce, role, type LogEvent, type LogItem } from "../../../contracts/http/agent-log.ts";
import {
  AGENT_SERVICE_KINDS,
  EMBEDDED_AGENT_MODES,
  validAgentServiceLogo,
  validAgentServiceName,
  validAgentServiceUrl,
} from "../../../shared/agent-service.ts";
import { INCREMENTAL_EDITS } from "../../../shared/instructions.ts";
import {
  newServiceRun,
  qmConnectionFinder,
  qmConnections,
  qmEventToServiceEvents,
  qmHistoryConnections,
  qmHistoryToLogItems,
  qmTurnToServiceEvents,
  serviceCallOf,
  serviceRunStep,
  type AgentServiceAdapter,
  type AgentServiceEvent,
  type AgentServiceStartResult,
  type AgentServiceStream,
  type AgentServiceThreadState,
  type AgentServiceThreadSummary,
  type QmItem,
} from "../../../client/agent/service-adapter.ts";
import { quartermasterAdapter } from "../../../client/agent/quartermaster.ts";
import { servicePanel } from "../../../client/agent/service-panel.ts";
import {
  asPerson,
  CONNECT_CARD,
  connectCard,
  connectionCard,
  connectStep,
  switchCard,
  type ConnectEvent,
  type ConnectState,
} from "../../../client/agent/service-connect.ts";

// The panel asks the service once a second while a window is open: 1 ms at these tests' timescale.
const timer = globalThis.setTimeout;
beforeEach(() => void ((globalThis as { __ergaTimescale?: number }).__ergaTimescale = 0.001));
afterEach(() => {
  delete (globalThis as { __ergaTimescale?: number }).__ergaTimescale;
  globalThis.setTimeout = timer;
});

describe("shared/agent-service validators", () => {
  test("accepts valid origins, names, and logos and rejects invalid or unsafe inputs", () => {
    expect(EMBEDDED_AGENT_MODES).toEqual(["builtin", "quartermaster"]);
    expect(AGENT_SERVICE_KINDS).toEqual(["quartermaster"]);

    expect(validAgentServiceUrl("")).toEqual({ value: "" });
    expect(validAgentServiceUrl("https://agents.example.com/")).toEqual({ value: "https://agents.example.com" });
    expect(validAgentServiceUrl("http://localhost:8787")).toEqual({ value: "http://localhost:8787" });
    expect(validAgentServiceUrl("http://127.0.0.1:9001/")).toEqual({ value: "http://127.0.0.1:9001" });
    expect("problem" in validAgentServiceUrl("http://agents.example.com")).toBe(true);
    expect("problem" in validAgentServiceUrl("https://agents.example.com/api")).toBe(true);
    expect("problem" in validAgentServiceUrl("https://u:p@agents.example.com")).toBe(true);
    expect("problem" in validAgentServiceUrl("not a url")).toBe(true);

    expect(validAgentServiceName("  Quartermaster  ")).toEqual({ value: "Quartermaster" });
    expect("problem" in validAgentServiceName("a".repeat(61))).toBe(true);
    expect("problem" in validAgentServiceName("bad\nname")).toBe(true);

    expect(validAgentServiceLogo("")).toEqual({ value: "" });
    expect(validAgentServiceLogo("https://agents.example.com/logo.svg")).toEqual({ value: "https://agents.example.com/logo.svg" });
    expect(validAgentServiceLogo("data:image/svg+xml,<svg/>")).toEqual({ value: "data:image/svg+xml,<svg/>" });
    expect(validAgentServiceLogo("data:image/png;base64,AAAA")).toEqual({ value: "data:image/png;base64,AAAA" });
    expect("problem" in validAgentServiceLogo("http://agents.example.com/logo.svg")).toBe(true);
    expect("problem" in validAgentServiceLogo("javascript:alert(1)")).toBe(true);
    expect("problem" in validAgentServiceLogo("data:text/html,<script>alert(1)</script>")).toBe(true);
  });
});

describe("serviceRunStep AG-UI state machine and Quartermaster translators", () => {
  test("handles standard AG-UI sequential text, reasoning, streaming tool args, approvals, and terminal lock", () => {
    let run = newServiceRun();
    const out: LogEvent[] = [];
    const feed = (ev: AgentServiceEvent) => {
      const next = serviceRunStep(run, ev);
      run = next.run;
      out.push(...next.out);
    };

    feed({ type: "RUN_STARTED", runId: "r1" });
    feed({ type: "REASONING_MESSAGE_CONTENT", delta: "Checking index.html" });
    feed({ type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "erga__edit" });
    feed({ type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: '{"op":"edit",' });
    feed({ type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: '"path":"index.html","document":"ada/notes"}' });
    feed({ type: "TOOL_CALL_END", toolCallId: "c1" });
    feed({ type: "TOOL_CALL_RESULT", toolCallId: "c1", content: "ok" });
    feed({ type: "TEXT_MESSAGE_START", messageId: "m1" });
    feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Updated " });
    feed({ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "index.html." });
    feed({ type: "TEXT_MESSAGE_END", messageId: "m1" });
    feed({ type: "APPROVAL_REQUEST", approval: { requestId: "req-1", summary: "Run deploy" } });
    feed({ type: "RUN_FINISHED", runId: "r1" });
    // Post-terminal events are ignored.
    feed({ type: "TEXT_MESSAGE_CONTENT", delta: "ignored" });

    expect(run.status).toBe("done");
    expect(out).toEqual([
      { t: "busy", busy: true },
      { t: "thinking", delta: "Checking index.html" },
      { t: "tool", id: "c1", name: "edit", path: null, status: "running", detail: undefined },
      { t: "tool", id: "c1", name: "edit", path: "index.html", status: "running", detail: "ada/notes" },
      { t: "tool", id: "c1", name: "edit", path: "index.html", status: "done", detail: "ada/notes" },
      { t: "text", delta: "Updated " },
      { t: "text", delta: "index.html." },
      { t: "tool", id: "req-1", name: "approval", path: null, status: "asking", detail: "Run deploy" },
      { t: "busy", busy: false },
    ]);
  });

  test("deduplicates replayed Quartermaster SSE text deltas by offset and appends only missing final tail", () => {
    let run = newServiceRun();
    const out: LogEvent[] = [];
    const feedQm = (ev: Parameters<typeof qmEventToServiceEvents>[0]) => {
      for (const norm of qmEventToServiceEvents(ev, "r1")) {
        const next = serviceRunStep(run, norm);
        run = next.run;
        out.push(...next.out);
      }
    };

    feedQm({ type: "RUN_STARTED", runId: "r1" });
    feedQm({ type: "CUSTOM", name: "delta", value: { offset: 0, delta: "Hello " } });
    // Simulated SSE reconnect replays from offset 0 with overlap:
    feedQm({ type: "CUSTOM", name: "delta", value: { offset: 0, delta: "Hello world" } });
    feedQm({ type: "CUSTOM", name: "delta", value: { offset: 6, delta: "world" } });
    feedQm({ type: "CUSTOM", name: "run", value: { status: "done", result: { status: "done", reply: "Hello world!" } } });

    expect(out).toEqual([
      { t: "busy", busy: true },
      { t: "text", delta: "Hello " },
      { t: "text", delta: "world" },
      { t: "text", delta: "!" },
      { t: "busy", busy: false },
    ]);
  });

  test("adds what the stream did not give of a run's answer, and never cuts it", () => {
    const after = (text: string, reply: string) =>
      serviceRunStep(serviceRunStep(newServiceRun(), { type: "TEXT_MESSAGE_CONTENT", delta: text }).run, { type: "REPLY", text: reply })
        .out;
    const added = (delta: string) => [{ t: "text", delta }] as LogEvent[];
    expect(after("Looking.\n\nAll the pa", "All the pages are tidy.")).toEqual(added("ges are tidy."));
    // The service writes its own host into its answer's links.
    expect(after("Done: [the page](/files/a).", "Done: [the page](https://agent.example.com/files/a).")).toEqual([]);
    // The same characters by chance: at the text's end, and at the start of an earlier line.
    expect(after("Now **the title**", "**Done:** both.")).toEqual(added("\n\n**Done:** both."));
    expect(after("I have updated the document index.", "I have updated the document, and the title.")).toEqual(
      added("\n\nI have updated the document, and the title.")
    );
  });

  test("a long run's text, whose start the service no longer has, goes on where it was", () => {
    let run = newServiceRun();
    const says = (partial: string, partialStartOffset: number) =>
      qmEventToServiceEvents({
        type: "CUSTOM",
        name: "run",
        value: { status: "running", result: null, partial, partialStartOffset },
      }).flatMap((ev) => {
        const next = serviceRunStep(run, ev);
        run = next.run;
        return next.out;
      });
    expect(says("the middle", 100)).toEqual([{ t: "text", delta: "the middle" }]);
    expect(says("middle, the end", 104)).toEqual([{ t: "text", delta: ", the end" }]);
  });

  test("extracts Erga tool ops and file paths from MCP and catalog calls, and only collapses retries on the same file", () => {
    expect(serviceCallOf("erga__documents", { args: { op: "read", path: "notes.html", document: "ada/doc" } })).toEqual({
      name: "read",
      path: "notes.html",
      detail: "ada/doc",
    });
    expect(serviceCallOf("erga", { operation: "search", query: "edit" })).toEqual({
      name: "search",
      path: null,
      detail: "edit",
    });
    expect(serviceCallOf("erga", { operation: "invoke", tool: "edit", arguments: { op: "edit", path: "a.html" } })).toEqual({
      name: "edit",
      path: "a.html",
      detail: undefined,
    });

    // Pathless failed tool calls stay visible as errors even when a later pathless call succeeds.
    const log = emptyLog();
    reduce(log, { t: "tool", id: "1", name: "search", path: null, status: "error", detail: "boom" });
    reduce(log, { t: "tool", id: "2", name: "search", path: null, status: "done" });
    expect(role(log, 0)).toBe("line");
    expect(planRoles(log)).toEqual(["line", "step"]);

    // File-scoped failed call collapses to a step when a later call on the SAME file succeeds.
    const log2 = emptyLog();
    reduce(log2, { t: "tool", id: "1", name: "edit", path: "a.html", status: "error", detail: "miss" });
    reduce(log2, { t: "tool", id: "2", name: "edit", path: "a.html", status: "done" });
    expect(role(log2, 0)).toBe("step");
    expect(planRoles(log2)).toEqual(["step", "step"]);
  });

  test("translates Quartermaster history items, skips hidden/overheard/duplicate narration, and appends pending approvals", () => {
    const items: QmItem[] = [
      { seq: 2, kind: "AgentMessage", text: "Working on it" },
      { seq: 1, kind: "UserMessage", text: "Fix the title" },
      { seq: 3, kind: "UserMessage", text: "ignored", body: { overheard: true } },
      { seq: 4, kind: "ToolCall", callId: "t1", tool: "erga__edit", body: { args: { op: "edit", path: "index.html" } } },
      { seq: 5, kind: "ToolResult", callId: "t1", isError: false },
      { seq: 6, kind: "Reasoning", text: "Looks good" },
      { seq: 7, kind: "AgentMessage", text: "Done!" },
      { seq: 8, kind: "AgentMessage", text: "Done!" },
      { seq: 9, kind: "AgentMessage", text: "files", variant: "files_delivered" },
      { seq: 10, kind: "Error", text: "Rate limited" },
    ];
    const logItems = qmHistoryToLogItems(items, [{ requestId: "ap-1", command: "rm -rf /tmp/x" }]);
    expect(logItems).toEqual([
      { kind: "user", text: "Fix the title", id: "history:1" },
      { kind: "assistant", text: "Working on it" },
      { kind: "tool", id: "t1", name: "edit", path: "index.html", status: "done", detail: undefined },
      { kind: "thinking", text: "Looks good" },
      { kind: "assistant", text: "Done!" },
      { kind: "error", text: "Rate limited" },
      { kind: "tool", id: "ap-1", name: "approval", path: null, status: "asking", detail: "rm -rf /tmp/x" },
    ]);

    expect(qmTurnToServiceEvents({ status: "failed", reason: "timeout" })).toEqual([{ type: "RUN_ERROR", message: "timeout" }]);
  });
});

describe("servicePanel adapter-agnostic controller", () => {
  function fakeStorage() {
    const map = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    (globalThis as Record<string, unknown>).location = { origin: "https://erga.example.com" };
    return map;
  }

  test("handles 401 sign-in, background run reattach, past-run switching, cancel, reset, and approvals via any adapter", async () => {
    fakeStorage();
    let authed = false;
    let cancelled: string[] = [];
    let activeStreamClosed = 0;
    let emitStream: ((ev: AgentServiceEvent) => void) | null = null;
    const threads = new Map<string, AgentServiceThreadState>();
    let runs: AgentServiceThreadSummary[] = [{ id: "s-old", threadRef: "web:ada:old", title: "Previous chat" }];
    threads.set("web:ada:old", {
      items: [
        { kind: "user", text: "Old question" },
        { kind: "assistant", text: "Old answer" },
      ],
      activeRunId: null,
      said: [],
      heard: [],
      connections: [],
    });

    const adapter: AgentServiceAdapter = {
      kind: "quartermaster",
      baseUrl: "https://agents.example.com",
      name: "Team Agent",
      async identify() {
        if (!authed)
          return { ok: false, reason: "You are not signed in to Team Agent", signInUrl: "https://agents.example.com/auth/login" };
        return { ok: true, user: "ada" };
      },
      async listRuns() {
        return runs;
      },
      async loadThread(ref) {
        return threads.get(ref) ?? { items: [], activeRunId: null, said: [], heard: [], connections: [] };
      },
      async startRun(input): Promise<AgentServiceStartResult> {
        runs = [{ id: "s-new", threadRef: input.threadRef, title: input.text }, ...runs];
        return { ok: true, runId: "run-42" };
      },
      streamRun(_runId, onEvent): AgentServiceStream {
        emitStream = onEvent;
        return {
          close() {
            activeStreamClosed++;
            emitStream = null;
          },
        };
      },
      async sendReply(_reqId, approved): Promise<AgentServiceStartResult> {
        return {
          ok: true,
          events: [
            { type: "TEXT_MESSAGE_CONTENT", delta: approved ? "Continued." : "Stopped." },
            { type: "RUN_FINISHED", runId: "" },
          ],
        };
      },
      async cancelRun(runId) {
        cancelled.push(runId);
        return true;
      },
    };

    const applied: LogEvent[] = [];
    const seen: {
      items: { items: LogItem[]; busy: boolean } | null;
      off: { reason: string | null; signIn?: string } | null;
      runs: { list: readonly AgentServiceThreadSummary[]; current: string | null } | null;
      activeRun: string | null;
    } = { items: null, off: null, runs: null, activeRun: null };

    const panel = servicePanel(
      adapter,
      "doc123",
      {
        items: (items, busy) => (seen.items = { items, busy }),
        apply: (ev) => applied.push(ev),
        off: (reason, signIn) => (seen.off = { reason, signIn }),
        runs: (list, current) => (seen.runs = { list, current }),
        activeRun: (runId) => (seen.activeRun = runId),
        open: () => null,
      },
      { emails: [], connector: "erga" }
    );

    // 1. Unauthenticated surfaces sign-in URL.
    await panel.load();
    expect(seen.off).toEqual({
      reason: "You are not signed in to Team Agent",
      signIn: "https://agents.example.com/connect/erga/self-connect",
    });

    // 2. Signed in loads thread and past runs.
    authed = true;
    await panel.load();
    expect(seen.off).toEqual({ reason: null, signIn: undefined });
    expect(seen.runs?.list.map((r) => r.threadRef)).toEqual(["web:ada:old"]);
    const firstThread = seen.runs!.current!;

    // 3. Sending starts a background run and streams AG-UI events.
    expect(await panel.send("Edit intro", "Open: Doc", "msg-1")).toBeNull();
    expect(seen.activeRun).toBe("run-42");
    emitStream!({ type: "TEXT_MESSAGE_CONTENT", delta: "Working…" });
    expect(applied).toContainEqual({ t: "user", text: "Edit intro", id: "msg-1" });
    expect(applied).toContainEqual({ t: "text", delta: "Working…" });

    // 4. Cancel calls adapter.cancelRun without killing thread.
    panel.cancel();
    expect(cancelled).toEqual(["run-42"]);

    // 5. Closing tab (destroy) detaches stream without cancelling, and reopening reattaches to activeRunId!
    panel.destroy();
    expect(activeStreamClosed).toBe(1);
    expect(cancelled).toEqual(["run-42"]);

    threads.set(firstThread, {
      items: [{ kind: "user", text: "Edit intro" }],
      activeRunId: "run-42",
      said: [],
      heard: [],
      connections: [],
    });
    await panel.load();
    expect(seen.items?.busy).toBe(true);
    expect(seen.activeRun).toBe("run-42");
    emitStream!({ type: "RUN_FINISHED", runId: "run-42" });
    expect(seen.activeRun).toBeNull();

    // 6. Switching to a past conversation loads its transcript.
    await panel.selectThread("web:ada:old");
    expect(seen.items?.items).toEqual([
      { kind: "user", text: "Old question" },
      { kind: "assistant", text: "Old answer" },
    ]);

    // 7. Answering an approval calls sendReply and applies returned events.
    expect(await panel.answer("req-9", true)).toBeNull();
    expect(applied).toContainEqual({ t: "tool", id: "req-9", name: "approval", path: null, status: "done", detail: "Approved" });
    expect(applied).toContainEqual({ t: "text", delta: "Continued." });

    // 8. Reset mints a brand-new threadRef and clears the transcript.
    panel.reset();
    expect(seen.runs?.current).not.toBe("web:ada:old");
    expect(seen.items).toEqual({ items: [], busy: false });
  });
});

describe("an agent service that can't be reached", () => {
  test("the adapter says so apart from a sign-in, and the panel passes it on for Try again", async () => {
    const origFetch = globalThis.fetch;
    let mode: "down" | "signed-out" | "up" = "down";
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (mode == "down") throw new TypeError("Failed to fetch");
      const u = String(url);
      if (mode == "signed-out") return Response.json({ loginUrl: "/auth/login" }, { status: 401 });
      if (u.endsWith("/me")) return Response.json({ user: "ada" });
      if (u.endsWith("/api/sessions")) return Response.json({ sessions: [] });
      if (u.includes("/api/runs/active")) return Response.json({ runId: null });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const map = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    try {
      const adapter = quartermasterAdapter("https://agents.example.com", "Team Agent");
      expect(await adapter.identify()).toEqual({ ok: false, reason: "Couldn't reach Team Agent", unreachable: true });
      const offs: unknown[] = [];
      const panel = servicePanel(
        adapter,
        "doc123",
        {
          items: () => {},
          apply: () => {},
          off: (reason, signIn, retry) => offs.push({ reason, signIn, retry }),
          runs: () => {},
          activeRun: () => {},
          open: () => null,
        },
        { emails: [], connector: "erga" }
      );
      await panel.load();
      expect(offs.at(-1)).toEqual({ reason: "Couldn't reach Team Agent", signIn: undefined, retry: true });
      // Signed out is not a fault of the service's: a link to sign in, no Try again.
      mode = "signed-out";
      await panel.load();
      expect(offs.at(-1)).toEqual({
        reason: "You are not signed in to Team Agent",
        signIn: "https://agents.example.com/connect/erga/self-connect",
        retry: false,
      });
      mode = "up";
      await panel.load();
      expect(offs.at(-1)).toEqual({ reason: null, signIn: undefined, retry: false });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("the Connect card and its sign-in window", () => {
  const signedOut = {
    ok: false as const,
    reason: "You are not signed in to Team Agent",
    signInUrl: "https://agents.example.com/auth/login",
  };

  test("connectStep: Connect opens the window, the window stays until the service knows the person, a closed window gives the card back", () => {
    let s = { at: "checking" } as ConnectState;
    const go = (ev: ConnectEvent) => {
      const r = connectStep(s, ev);
      s = r.state;
      return r.effects;
    };
    expect(go({ t: "connect" })).toEqual([]);
    expect(go({ t: "identity", id: signedOut })).toEqual([]);
    expect(s).toEqual({ at: "signed-out", reason: signedOut.reason, signIn: signedOut.signInUrl });
    expect(go({ t: "connect" })).toEqual(["open"]);
    expect(s.at).toBe("connecting");
    // Still signed out, or no answer for a moment: the window stays open.
    expect(go({ t: "identity", id: signedOut })).toEqual([]);
    expect(go({ t: "identity", id: { ok: false, reason: "Couldn't reach Team Agent", unreachable: true } })).toEqual([]);
    expect(s.at).toBe("connecting");
    expect(go({ t: "window-closed" })).toEqual([]);
    expect(s).toEqual({ at: "signed-out", reason: signedOut.reason, signIn: signedOut.signInUrl });
    expect(go({ t: "connect" })).toEqual(["open"]);
    expect(go({ t: "identity", id: { ok: true, user: "ada" } })).toEqual(["close", "load"]);
    expect(s).toEqual({ at: "connected", user: "ada" });
    // A service with no sign-in page of its own has no window to open.
    s = { at: "signed-out", reason: "No" };
    expect(go({ t: "connect" })).toEqual([]);
  });

  test("the panel shows the card, opens one window on Connect, closes it when the person is signed in, and loads their conversation", async () => {
    const map = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    let authed = false;
    let asked = 0;
    let signsInAt = -1;
    const adapter: AgentServiceAdapter = {
      kind: "quartermaster",
      baseUrl: "https://agents.example.com",
      name: "Team Agent",
      async identify() {
        if (++asked == signsInAt) authed = true;
        return authed ? { ok: true, user: "ada" } : signedOut;
      },
      listRuns: async () => [],
      loadThread: async () => ({
        items: [{ kind: "assistant", text: "Welcome back" }],
        activeRunId: null,
        said: [],
        heard: [],
        connections: [],
      }),
      startRun: async () => ({ ok: false, reason: "no" }),
      streamRun: () => ({ close() {} }),
      sendReply: async () => ({ ok: false, reason: "no" }),
      cancelRun: async () => true,
    };
    const opened: string[] = [];
    const win = {
      closed: false,
      closes: 0,
      close() {
        this.closes++;
        this.closed = true;
      },
    };
    let items: LogItem[] = [];
    let off: string | null = "?";
    const panel = servicePanel(
      adapter,
      "doc123",
      {
        items: (list) => (items = list),
        apply: () => {},
        off: (reason) => (off = reason),
        runs: () => {},
        activeRun: () => {},
        open: (url) => {
          opened.push(url);
          win.closed = false;
          return win;
        },
      },
      { emails: [], connector: "erga" }
    );
    await panel.load();
    expect(items).toEqual([connectCard("Team Agent")]);
    expect(items[0]).toMatchObject({ id: CONNECT_CARD, status: "asking", choices: [{ label: "Connect Team Agent" }] });
    expect(off).toBe(signedOut.reason);

    // The person closes the window without signing in: the card stays, and Connect opens the window again.
    const waits: number[] = [];
    globalThis.setTimeout = ((f: () => void, t: number) => (waits.push(t), timer(f, t))) as typeof setTimeout;
    const first = panel.answer(CONNECT_CARD, true);
    expect(opened).toEqual(["https://agents.example.com/connect/erga/self-connect"]);
    win.closed = true;
    expect(await first).toBe("");
    globalThis.setTimeout = timer;
    expect(waits).toEqual([1]);
    expect(items).toEqual([connectCard("Team Agent")]);

    // They sign in in the window, after the panel asked twice in vain: it closes the window and shows their conversation.
    signsInAt = asked + 3;
    const second = panel.answer(CONNECT_CARD, true);
    expect(opened.length).toBe(2);
    expect(await second).toBeNull();
    expect(asked).toBe(signsInAt);
    expect(win.closes).toBe(1);
    expect(off).toBeNull();
    expect(items).toEqual([{ kind: "assistant", text: "Welcome back" }]);
  });
});

describe("connection cards: a run that needs a connection", () => {
  const BASE = "https://agents.example.com";
  const google = { url: `${BASE}/connect/redeem/4f1c9a7e2b?p=google`, what: "Google" };
  const docs = { url: `${BASE}/keychain/docs`, what: "Team Docs" };

  test("a connect address is known by its shape, once, and no other address is one", () => {
    expect(qmConnections(BASE, `Open this link, tap Allow, then come back and tell me: ${google.url}`)).toEqual([google]);
    expect(qmConnections(BASE, `{"provider":"google","connectUrl":"${google.url}"}\nOpen ${google.url}.`)).toEqual([google]);
    expect(qmConnections(BASE, `Sign in to Team Docs first: [Connect Team Docs](${docs.url}). Then try again.`)).toEqual([docs]);
    // With no link's words, the connector's own name.
    expect(qmConnections(BASE, `See ${BASE}/keychain/team-docs`)).toEqual([{ url: `${BASE}/keychain/team-docs`, what: "Team docs" }]);
    for (const not of [
      "https://elsewhere.example.com/connect/redeem/4f1c9a7e2b?p=google",
      `${BASE}.evil.example.com/keychain/docs`,
      `${BASE}/keychain`,
      `${BASE}/keychain/docs/more`,
      `${BASE}/connect/redeem`,
      `${BASE}/sessions/123`,
      "no address at all",
    ])
      expect(qmConnections(BASE, `Open ${not} now`)).toEqual([]);
  });

  test("a run that ends asks for the connections its tools and its answer named; a failed run asks for none", () => {
    const find = qmConnectionFinder(BASE);
    const result: AgentServiceEvent = { type: "TOOL_CALL_RESULT", toolCallId: "c1", content: `{"connectUrl":"${google.url}"}` };
    expect(find([result])).toEqual([result]);
    // (The answer comes in pieces, and whole again at the end: one text.)
    find([{ type: "TEXT_MESSAGE_CONTENT", delta: "Sign in first: [Connect Team", offset: 0 }]);
    const whole: AgentServiceEvent = { type: "TEXT_MESSAGE_CONTENT", delta: `Sign in first: [Connect Team Docs](${docs.url}).`, offset: 0 };
    const end: AgentServiceEvent = { type: "RUN_FINISHED", runId: "r1" };
    expect(find([whole, end])).toEqual([
      whole,
      { type: "CONNECT_REQUEST", connection: docs },
      { type: "CONNECT_REQUEST", connection: google },
      end,
    ]);
    const failed = qmConnectionFinder(BASE);
    const error: AgentServiceEvent = { type: "RUN_ERROR", message: "No" };
    expect(failed([result, error])).toEqual([result, error]);
    // The pane's run state takes the event as nothing: the panel shows the card.
    expect(serviceRunStep(newServiceRun(), { type: "CONNECT_REQUEST", connection: google }).out).toEqual([]);
  });

  test("a thread's history asks only for what its last answer needs", () => {
    const asks: QmItem[] = [
      { seq: 1, kind: "UserMessage", text: "Add my meetings" },
      { seq: 2, kind: "ToolResult", callId: "c1", text: `{"connectUrl":"${google.url}"}` },
      { seq: 3, kind: "AgentMessage", text: "I need your calendar for that." },
    ];
    expect(qmHistoryConnections(BASE, asks)).toEqual([google]);
    // The run that went on after the person connected, or the person's next message: no card.
    expect(
      qmHistoryConnections(BASE, [
        ...asks,
        { seq: 4, kind: "ToolResult", callId: "c2", text: "3 events" },
        { seq: 5, kind: "AgentMessage", text: "Added three meetings." },
      ])
    ).toEqual([]);
    expect(qmHistoryConnections(BASE, [...asks, { seq: 4, kind: "UserMessage", text: "Never mind" }])).toEqual([]);
    expect(qmHistoryConnections(BASE, [])).toEqual([]);
  });

  test("connectStep: a card's Connect opens the window; it closes when the service goes on; a closed window leaves the card", () => {
    let s = { at: "connected", user: "ada" } as ConnectState;
    const go = (ev: ConnectEvent) => {
      const r = connectStep(s, ev);
      s = r.state;
      return r.effects;
    };
    expect(go({ t: "went-on" })).toEqual([]);
    expect(go({ t: "card", url: google.url })).toEqual(["open"]);
    expect(s).toEqual({ at: "adding", user: "ada", url: google.url });
    // One window: a second card waits for the first.
    expect(go({ t: "card", url: docs.url })).toEqual([]);
    expect(go({ t: "identity", id: { ok: true, user: "ada" } })).toEqual([]);
    expect(go({ t: "went-on" })).toEqual(["close", "reload"]);
    expect(s).toEqual({ at: "connected", user: "ada" });
    expect(go({ t: "card", url: google.url })).toEqual(["open"]);
    expect(go({ t: "window-closed" })).toEqual([]);
    expect(s).toEqual({ at: "connected", user: "ada" });
    // Signed out at the service meanwhile: the window goes, and the Connect card is next.
    go({ t: "card", url: google.url });
    expect(go({ t: "identity", id: { ok: false, reason: "No", signInUrl: `${BASE}/auth/login` } })).toEqual(["close"]);
    expect(s.at).toBe("signed-out");
    // Not connected to the service: no card's window.
    expect(go({ t: "card", url: google.url })).toEqual([]);
  });

  test("the panel shows a card for each connection, opens its window, and goes on when the service does", async () => {
    const map = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    (globalThis as Record<string, unknown>).location = { origin: "https://erga.example.com" };
    const asks: LogItem = { kind: "assistant", text: "I need your calendar." };
    const added: LogItem = { kind: "assistant", text: "Added three meetings." };
    // What the service's thread holds: at look number `goesOnAt` it runs again, or has said more.
    let looks = 0;
    let goesOnAt = -1;
    let then: Partial<AgentServiceThreadState> = {};
    let thread: AgentServiceThreadState = { items: [asks], activeRunId: null, said: [], heard: [], connections: [] };
    const followed: string[] = [];
    const adapter: AgentServiceAdapter = {
      kind: "quartermaster",
      baseUrl: BASE,
      name: "Team Agent",
      identify: async () => ({ ok: true, user: "ada" }),
      listRuns: async () => [],
      loadThread: async () => {
        if (++looks == goesOnAt) thread = { ...thread, ...then };
        return thread;
      },
      startRun: async () => ({
        ok: true,
        events: [
          { type: "TEXT_MESSAGE_CONTENT", delta: "Sign in first." },
          { type: "CONNECT_REQUEST", connection: docs },
          { type: "RUN_FINISHED", runId: "" },
        ],
      }),
      streamRun: (runId) => {
        followed.push(runId);
        return { close() {} };
      },
      sendReply: async () => ({ ok: false, reason: "not an approval" }),
      cancelRun: async () => true,
    };
    const opened: string[] = [];
    const win = {
      closed: false,
      closes: 0,
      close() {
        this.closes++;
        this.closed = true;
      },
    };
    let items: LogItem[] = [];
    const applied: LogEvent[] = [];
    const panel = servicePanel(
      adapter,
      "doc123",
      {
        items: (list) => (items = list),
        apply: (ev) => applied.push(ev),
        off: () => {},
        runs: () => {},
        activeRun: () => {},
        open: (url) => {
          opened.push(url);
          win.closed = false;
          return win;
        },
      },
      { emails: [], connector: "erga" }
    );
    // The thread's history ends on a connection: its card, after the answer.
    thread = { ...thread, connections: [google] };
    await panel.load();
    const card = connectionCard("Team Agent", google, "");
    expect(card).toMatchObject({
      status: "asking",
      detail: "Team Agent asks to connect:\nGoogle",
      choices: [{ label: "Not now" }, { label: "Connect" }],
    });
    expect(items).toEqual([asks, card]);

    // Connect, and the person closes the window with nothing done: the card is as it was ("": its buttons work again).
    const closed = panel.answer(card.id, true);
    expect(opened).toEqual([google.url]);
    win.closed = true;
    expect(await closed).toBe("");
    expect(applied).toEqual([]);
    expect(items).toEqual([asks, card]);

    // Connect, and at the panel's third look the service runs on the thread again: the window closes, the card is a
    // line, and the panel follows the run.
    goesOnAt = looks + 3;
    then = { activeRunId: "run-2", connections: [] };
    expect(await panel.answer(card.id, true)).toBeNull();
    expect(win.closes).toBe(1);
    expect(followed).toEqual(["run-2"]);
    expect(items).toEqual([asks]);
    expect(applied).toContainEqual({ t: "tool", id: card.id, name: "Connected", path: null, status: "done", detail: "Google" });
    // The card is answered: its id is no card's now.
    expect(await panel.answer(card.id, true)).toBe("not an approval");

    // A run so short that no look saw it: the thread's end is not what it was, so the window closes and the thread shows.
    thread = { items: [asks], activeRunId: null, said: [], heard: [], connections: [google] };
    await panel.selectThread("web:ada:other");
    goesOnAt = looks + 3;
    then = { items: [asks, added], connections: [] };
    expect(await panel.answer(card.id, true)).toBeNull();
    expect(win.closes).toBe(2);
    expect(items).toEqual([asks, added]);
    expect(followed).toEqual(["run-2"]);

    // A run's own request shows its card as the run ends; Not now makes it a line, and opens nothing.
    expect(await panel.send("Open the team's notes", null, "m1")).toBeNull();
    const second = connectionCard("Team Agent", docs, "");
    const { kind: _, ...shown } = second;
    expect(applied).toContainEqual({ t: "tool", ...shown });
    expect(await panel.answer(second.id, false)).toBeNull();
    expect(applied.at(-1)).toEqual({ t: "tool", id: second.id, name: "Not connected", path: null, status: "done", detail: "Team Docs" });
    expect(opened.length).toBe(3);
  });
});

describe("one person on both sides", () => {
  const BASE = "https://agents.example.com";
  const MINE = ["ada@example.com", "ada@work.example.com"];
  const other = { ok: false as const, reason: "Team Agent is signed in as someone else", signInUrl: BASE, other: "carol@example.com" };

  test("an account at the service that is none of the person's addresses is not signed in, for the pane", () => {
    const as = (user: string, emails = MINE) => asPerson({ ok: true, user }, emails, "Team Agent", BASE);
    expect(as("carol@example.com")).toEqual(other);
    for (const mine of ["ada@example.com", "Ada@Work.Example.com"]) expect(as(mine)).toEqual({ ok: true, user: mine });
    // Nothing to compare: a person with no verified address, an account that is no address.
    expect(as("carol@example.com", [])).toEqual({ ok: true, user: "carol@example.com" });
    expect(as("carol")).toEqual({ ok: true, user: "carol" });
    // An answer that is no account stays as it is.
    const down = { ok: false as const, reason: "Couldn't reach Team Agent", unreachable: true as const };
    expect(asPerson(down, MINE, "Team Agent", BASE)).toBe(down);
  });

  test("connectStep keeps the other account through the window, until the service knows the person", () => {
    let s = { at: "checking" } as ConnectState;
    const go = (ev: ConnectEvent) => {
      const r = connectStep(s, ev);
      s = r.state;
      return r.effects;
    };
    expect(go({ t: "identity", id: other })).toEqual([]);
    expect(s).toEqual({ at: "signed-out", reason: other.reason, signIn: BASE, other: "carol@example.com" });
    expect(go({ t: "connect" })).toEqual(["open"]);
    expect(s).toEqual({ at: "connecting", reason: other.reason, signIn: BASE, other: "carol@example.com" });
    expect(go({ t: "identity", id: other })).toEqual([]);
    expect(go({ t: "window-closed" })).toEqual([]);
    expect(s).toEqual({ at: "signed-out", reason: other.reason, signIn: BASE, other: "carol@example.com" });
    go({ t: "connect" });
    expect(go({ t: "identity", id: { ok: true, user: "ada@example.com" } })).toEqual(["close", "load"]);
    expect(s).toEqual({ at: "connected", user: "ada@example.com" });
  });

  test("the panel shows no conversation of another account: a card, a window on the service, and the person's own thread after the switch", async () => {
    const map = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    let asked = 0;
    let switchesAt = -1;
    let loads = 0;
    const adapter: AgentServiceAdapter = {
      kind: "quartermaster",
      baseUrl: BASE,
      name: "Team Agent",
      identify: async () => ({ ok: true, user: ++asked >= switchesAt && switchesAt > 0 ? "Ada@example.com" : "carol@example.com" }),
      listRuns: async () => [],
      loadThread: async () => {
        loads++;
        return { items: [{ kind: "assistant", text: "Ada's thread" }], activeRunId: null, said: [], heard: [], connections: [] };
      },
      startRun: async () => ({ ok: false, reason: "no" }),
      streamRun: () => ({ close() {} }),
      sendReply: async () => ({ ok: false, reason: "no" }),
      cancelRun: async () => true,
    };
    const opened: string[] = [];
    const win = {
      closed: false,
      closes: 0,
      close() {
        this.closes++;
        this.closed = true;
      },
    };
    let items: LogItem[] = [];
    let off: string | null = "?";
    const panel = servicePanel(
      adapter,
      "doc123",
      {
        items: (list) => (items = list),
        apply: () => {},
        off: (reason) => (off = reason),
        runs: () => {},
        activeRun: () => {},
        open: (url) => {
          opened.push(url);
          win.closed = false;
          return win;
        },
      },
      { emails: MINE, connector: "erga" }
    );
    await panel.load();
    const card = switchCard("Team Agent", "carol@example.com", "ada@example.com");
    expect(card).toMatchObject({
      id: CONNECT_CARD,
      status: "asking",
      detail: "Team Agent is signed in as someone else.\nTeam Agent: carol@example.com. Erga: ada@example.com.",
      choices: [{ label: "Switch account" }],
    });
    expect(items).toEqual([card]);
    expect(off).toBe("Team Agent is signed in as someone else");
    // Carol's thread is never read, and nothing can be sent.
    expect(loads).toBe(0);
    expect(await panel.send("Hello", null, "m1")).toBe("Team Agent isn't connected");

    // Switch account opens the service in the window; when the service knows the browser as Ada, it closes.
    switchesAt = asked + 3;
    expect(await panel.answer(CONNECT_CARD, true)).toBeNull();
    expect(opened).toEqual([BASE]);
    expect(win.closes).toBe(1);
    expect(off).toBeNull();
    expect(items).toEqual([{ kind: "assistant", text: "Ada's thread" }]);
  });

  test("a sign-in as another account inside the Connect window does not connect: no thread is read, the window stays, the card names both accounts", async () => {
    (globalThis as Record<string, unknown>).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    let asked = 0;
    let loads = 0;
    const win = { closed: false, closes: 0, close: () => void win.closes++ };
    const during: { closes: number; loads: number }[] = [];
    const adapter: AgentServiceAdapter = {
      kind: "quartermaster",
      baseUrl: BASE,
      name: "Team Agent",
      // Nobody at first; in the window the browser signs in as Carol; after three such answers the person closes the window.
      identify: async () => {
        if (++asked == 1) return { ok: false, reason: "Sign in to Team Agent", signInUrl: `${BASE}/auth/login` };
        // What the pane did after the answer before this one: with Carol at the service, nothing.
        if (asked > 2) during.push({ closes: win.closes, loads });
        if (asked == 4) win.closed = true;
        return { ok: true, user: "carol@example.com" };
      },
      listRuns: async () => [],
      loadThread: async () => {
        loads++;
        return { items: [{ kind: "assistant", text: "Carol's thread" }], activeRunId: null, said: [], heard: [], connections: [] };
      },
      startRun: async () => ({ ok: false, reason: "no" }),
      streamRun: () => ({ close() {} }),
      sendReply: async () => ({ ok: false, reason: "no" }),
      cancelRun: async () => true,
    };
    let items: LogItem[] = [];
    let off: string | null = "?";
    const panel = servicePanel(
      adapter,
      "doc123",
      {
        items: (list) => (items = list),
        apply: () => {},
        off: (reason) => (off = reason),
        runs: () => {},
        activeRun: () => {},
        open: () => win,
      },
      { emails: MINE, connector: "erga" }
    );
    await panel.load();
    expect(items).toEqual([connectCard("Team Agent")]);
    // While the window is open and the service says Carol: not connected, the window not closed, nothing read.
    expect(await panel.answer(CONNECT_CARD, true)).toBe("");
    expect(during.slice(0, 2)).toEqual([
      { closes: 0, loads: 0 },
      { closes: 0, loads: 0 },
    ]);
    expect(await panel.send("Hello", null, "m1")).toBe("Team Agent isn't connected");
    expect(loads).toBe(0);
    expect(win.closes).toBe(0);
    expect(off).toBe("Team Agent is signed in as someone else");
    expect(items).toEqual([switchCard("Team Agent", "carol@example.com", "ada@example.com")]);
  });
});

describe("quartermasterAdapter HTTP/SSE wire mapping", () => {
  test("calls Quartermaster endpoints with credentials:include and translates SSE + abort", async () => {
    const calls: { method: string; url: string; credentials?: RequestCredentials; body?: unknown }[] = [];
    const origFetch = globalThis.fetch;
    const origEs = globalThis.EventSource;

    const esBox: {
      cur: { url: string; opts?: EventSourceInit; onmessage?: (e: { data: string }) => void; closed: boolean } | null;
    } = { cur: null };
    class MockEventSource {
      static CLOSED = 2;
      readyState = 1;
      closed = false;
      onmessage?: (e: { data: string }) => void;
      onerror?: () => void;
      constructor(
        public url: string,
        public opts?: EventSourceInit
      ) {
        esBox.cur = this;
      }
      close() {
        this.closed = true;
        this.readyState = 2;
      }
    }
    (globalThis as Record<string, unknown>).EventSource = MockEventSource;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({
        method: init?.method ?? "GET",
        url: u,
        credentials: init?.credentials,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (u.endsWith("/me")) return Response.json({ user: "ada", displayName: "Ada" });
      if (u.endsWith("/api/sessions")) return Response.json({ sessions: [{ id: "s1", threadRef: "web:ada:1", title: "Doc review" }] });
      if (u.includes("/api/sessions/row")) return Response.json({ session: { id: "s1" } });
      if (u.includes("/api/sessions/s1/approvals")) return Response.json({ approvals: [] });
      if (u.includes("/api/sessions/s1?")) return Response.json({ items: [{ seq: 1, kind: "UserMessage", text: "Hi" }] });
      if (u.includes("/api/runs/active")) return Response.json({ runId: null });
      if (u.endsWith("/api/turn")) return Response.json({ status: "queued", runId: "r99" });
      if (u.endsWith("/api/runs/r99/signal")) return Response.json({ ok: true });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const qm = quartermasterAdapter("https://qm.example.com/", "Quartermaster");
      expect(await qm.identify()).toEqual({ ok: true, user: "ada", displayName: "Ada" });
      expect(await qm.listRuns()).toEqual([{ id: "s1", threadRef: "web:ada:1", title: "Doc review" }]);
      const loaded = await qm.loadThread("web:ada:1");
      expect(loaded).toEqual({
        items: [{ kind: "user", text: "Hi", id: "history:1" }],
        activeRunId: null,
        said: [],
        heard: [{ text: "Hi", at: 0 }],
        connections: [],
      });

      const started = await qm.startRun({
        threadRef: "web:ada:1",
        text: "Hello",
        page: "Open: Notes",
        origin: "https://erga.example.com",
        connector: "erga",
        idempotencyKey: "k1",
      });
      expect(started).toEqual({ ok: true, runId: "r99" });
      const { surfaceBriefing } = calls.at(-1)!.body as { surfaceBriefing: { instructions: string; state: string } };
      expect(surfaceBriefing.state).toBe("Open: Notes");
      expect(surfaceBriefing.instructions).toContain(INCREMENTAL_EDITS);

      const seen: AgentServiceEvent[] = [];
      const stream = qm.streamRun(
        "r99",
        (ev) => seen.push(ev),
        () => {},
        () => {}
      );
      expect(esBox.cur?.url).toBe("https://qm.example.com/api/runs/r99/events");
      expect(esBox.cur?.opts).toEqual({ withCredentials: true });
      esBox.cur!.onmessage!({ data: JSON.stringify({ type: "CUSTOM", name: "delta", value: { offset: 0, delta: "Hi!" } }) });
      esBox.cur!.onmessage!({ data: JSON.stringify({ type: "RUN_FINISHED", runId: "r99" }) });
      expect(seen).toEqual([
        { type: "TEXT_MESSAGE_CONTENT", delta: "Hi!", offset: 0 },
        { type: "RUN_FINISHED", runId: "r99" },
      ]);
      expect(esBox.cur!.closed).toBe(true);
      stream.close();

      await qm.cancelRun("r99");
      expect(calls.every((c) => c.credentials == "include")).toBe(true);
      expect(calls.at(-1)).toMatchObject({ method: "POST", url: "https://qm.example.com/api/runs/r99/signal", body: { kind: "abort" } });
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as Record<string, unknown>).EventSource = origEs;
    }
  });
});

test("a saved comment only goes to the verified service and a missing receipt never retries", async () => {
  const g = globalThis as Record<string, unknown>,
    old = { window: g.window, location: g.location, fetch };
  const address = "https://example.com";
  const task = { author: "ada", address, request: "c1", text: "@qm question", context: "page" };
  try {
    g.window = {};
    g.location = new URL("https://erga.example.com");
    for (const mode of ["account", "service", "signed-out", "refused", "unknown"]) {
      let sends = 0;
      g.fetch = async (url: string) => {
        if (url.startsWith("/api/agent?"))
          return Response.json({
            person: mode === "account" ? "bob" : "ada",
            service: {
              url: mode === "service" ? "https://another.example.com" : address,
              name: "Desk",
              kind: "quartermaster",
              emails: ["ada@example.com"],
            },
          });
        if (url === address + "/me") return Response.json({ user: "ada@example.com" }, { status: mode === "signed-out" ? 401 : 200 });
        sends++;
        return Response.json({ reason: "no" }, { status: mode === "refused" ? 403 : 503 });
      };
      const res = await askService("doc", "t1", task);
      expect(sends).toBe(mode === "refused" || mode === "unknown" ? 1 : 0);
      if (mode === "unknown") expect(res).toMatchObject({ message: expect.stringContaining("unconfirmed") });
      else expect(res).toHaveProperty("reason");
    }
  } finally {
    Object.assign(g, old);
  }
});
