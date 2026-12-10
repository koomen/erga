// Adapter-agnostic browser controller for Erga's embedded agent pane when backed by an external agent service.
// Drives any `AgentServiceAdapter` (Quartermaster first; AG-UI next without changing this controller or person-agent.ts).
// Keeps one thread per (service, user, doc) in localStorage so closing and reopening a tab reattaches to background runs
// or restores finished replies, and exposes past runs (`listRuns`) + thread switching + run cancellation.

import type { LogEvent, LogItem } from "../../contracts/http/agent-log";
import type { AgentServiceKind } from "../../shared/agent-service";
import { quartermasterAdapter } from "./quartermaster";
import { connectCard, connectStep, type ConnectEvent, type ConnectState } from "./service-connect";
import {
  newServiceRun,
  serviceRunStep,
  type AgentServiceAdapter,
  type AgentServiceEvent,
  type AgentServiceStartResult,
  type AgentServiceStream,
  type AgentServiceThreadSummary,
  type ServiceRunState,
} from "./service-adapter";

export interface ServicePanelHooks {
  /** Replaces the rendered transcript (initial load, thread switch, or reset). */
  items(items: LogItem[], busy: boolean): void;
  /** Applies one incremental LogEvent from the active run or user action. */
  apply(ev: LogEvent): void;
  /**
   * Called whenever the panel cannot talk to the service (null: connected); signIn links to the service's login page,
   * and retry says that the service gave no answer, so load() again may work.
   */
  off(reason: string | null, signIn: string | undefined, retry: boolean): void;
  /** Updates the list of past runs/conversations and which threadRef is currently active. */
  runs(list: readonly AgentServiceThreadSummary[], current: string | null): void;
  /** Reports whether a remote run is currently active (enables the Stop button). */
  activeRun(runId: string | null): void;
  /** Opens the service's sign-in page in a small window of its own; null if the browser opened none. */
  open(url: string): ServiceWindow | null;
}

/** The sign-in window, as the panel needs it: whether the person closed it, and its close. */
export interface ServiceWindow {
  readonly closed: boolean;
  close(): void;
}

/** How often the panel asks the service who the browser is, while the sign-in window is open. */
export const CONNECT_POLL_MS = 1000;

export interface ServicePanel {
  readonly adapter: AgentServiceAdapter;
  load(): Promise<void>;
  /** The person pressed Connect: opens the sign-in window and waits; true once the service knows them. */
  connect(): Promise<boolean>;
  send(text: string, page: string | null, id: string): Promise<string | null>;
  cancel(): void;
  reset(): void;
  selectThread(threadRef: string): Promise<void>;
  refreshRuns(): Promise<void>;
  answer(requestId: string, approved: boolean): Promise<string | null>;
  destroy(): void;
}

/** Instantiates the adapter for `kind`. Adding a new protocol (e.g. AG-UI) adds one branch here. */
export function createServiceAdapter(kind: AgentServiceKind, baseUrl: string, name: string): AgentServiceAdapter {
  switch (kind) {
    case "quartermaster":
      return quartermasterAdapter(baseUrl, name);
  }
}

export function servicePanel(
  adapter: AgentServiceAdapter,
  doc: string | null,
  hooks: ServicePanelHooks,
  pollMs = CONNECT_POLL_MS
): ServicePanel {
  let user: string | null = null;
  let threadRef: string | null = null;
  let activeRunId: string | null = null;
  let stream: AgentServiceStream | null = null;
  let cachedRuns: AgentServiceThreadSummary[] = [];
  let conn: ConnectState = { at: "checking" };
  let win: ServiceWindow | null = null;

  const storageKey = () => `erga:service-thread:${adapter.kind}:${adapter.baseUrl}:${user}:${doc ?? "home"}`;
  const readStored = () => {
    try {
      return localStorage.getItem(storageKey());
    } catch {
      return null;
    }
  };
  const writeStored = (v: string | null) => {
    try {
      if (v) localStorage.setItem(storageKey(), v);
      else localStorage.removeItem(storageKey());
    } catch {
      /* private window */
    }
  };

  function setActiveRun(id: string | null) {
    activeRunId = id;
    hooks.activeRun(id);
  }

  function detach() {
    stream?.close();
    stream = null;
    setActiveRun(null);
  }

  function applyEvents(run: ServiceRunState, events: readonly AgentServiceEvent[]): ServiceRunState {
    let cur = run;
    for (const ev of events) {
      const next = serviceRunStep(cur, ev);
      cur = next.run;
      for (const out of next.out) hooks.apply(out);
    }
    return cur;
  }

  function follow(runId: string) {
    detach();
    setActiveRun(runId);
    let run = newServiceRun();
    hooks.apply({ t: "busy", busy: true });
    let handle: AgentServiceStream | null = null;
    handle = adapter.streamRun(
      runId,
      (ev) => {
        run = applyEvents(run, [ev]);
        if (run.status == "done") {
          if (stream == handle) stream = null;
          if (activeRunId == runId) setActiveRun(null);
          void refreshRuns();
        }
      },
      (reason) => {
        if (stream == handle) stream = null;
        if (activeRunId == runId) setActiveRun(null);
        if (run.status == "done") return;
        if (reason) hooks.apply({ t: "error", text: reason });
        hooks.apply({ t: "busy", busy: false });
      }
    );
    stream = handle;
  }

  function handleStart(res: Extract<AgentServiceStartResult, { ok: true }>) {
    if ("runId" in res) follow(res.runId);
    else {
      applyEvents(newServiceRun(), res.events);
      void refreshRuns();
    }
  }

  async function refreshRuns() {
    if (!user) return;
    cachedRuns = await adapter.listRuns(20).catch(() => cachedRuns);
    hooks.runs(cachedRuns, threadRef);
  }

  async function openThread(target: string) {
    detach();
    threadRef = target;
    writeStored(target);
    const state = await adapter.loadThread(target);
    hooks.runs(cachedRuns, threadRef);
    hooks.items(state.items, !!state.activeRunId);
    if (state.activeRunId) follow(state.activeRunId);
  }

  async function loadThreadOf(who: string) {
    user = who;
    threadRef = readStored() ?? `web:${user}:${crypto.randomUUID()}`;
    writeStored(threadRef);
    hooks.off(null, undefined, false);
    const [state, runs] = await Promise.all([adapter.loadThread(threadRef), adapter.listRuns(20).catch(() => [])]);
    cachedRuns = runs;
    hooks.runs(cachedRuns, threadRef);
    hooks.items(state.items, !!state.activeRunId);
    if (state.activeRunId) follow(state.activeRunId);
  }

  /** One event into the connection's state (service-connect.ts), and its effects done. */
  async function step(ev: ConnectEvent) {
    const before = conn;
    const next = connectStep(conn, ev);
    conn = next.state;
    for (const effect of next.effects) {
      if (effect == "open") {
        win = conn.at == "connecting" ? hooks.open(conn.signIn) : null;
        if (!win) await step({ t: "window-closed" });
      } else if (effect == "close") {
        win?.close();
        win = null;
      } else if (conn.at == "connected") await loadThreadOf(conn.user);
    }
    if (conn == before || conn.at == "connected" || conn.at == "checking") return;
    detach();
    hooks.off(conn.reason, conn.at == "unreachable" ? undefined : conn.signIn, conn.at == "unreachable");
    // Not signed in, with a page to sign in on: the Connect card is all the pane shows.
    if (conn.at == "signed-out" && conn.signIn && before.at != "connecting") hooks.items([connectCard(adapter.name)], false);
  }

  return {
    adapter,

    async load() {
      await step({ t: "identity", id: await adapter.identify() });
    },

    async connect() {
      await step({ t: "connect" });
      while (conn.at == "connecting") {
        await new Promise((done) => setTimeout(done, pollMs));
        if (conn.at != "connecting") break;
        // The person closed the window: one more ask, as they may have signed in before they closed it.
        if (win?.closed) await step({ t: "window-closed" });
        await step({ t: "identity", id: await adapter.identify() });
      }
      return conn.at == "connected";
    },

    async send(text, page, id) {
      if (!threadRef) return `${adapter.name} isn't connected`;
      const res = await adapter.startRun({
        threadRef,
        text,
        page,
        origin: location.origin,
        idempotencyKey: crypto.randomUUID(),
      });
      if (!res.ok) {
        if (res.unauthorized) void this.load();
        return res.reason;
      }
      hooks.apply({ t: "user", text, id });
      handleStart(res);
      return null;
    },

    cancel() {
      if (activeRunId) void adapter.cancelRun(activeRunId);
    },

    reset() {
      detach();
      if (!user) return;
      threadRef = `web:${user}:${crypto.randomUUID()}`;
      writeStored(threadRef);
      hooks.runs(cachedRuns, threadRef);
      hooks.items([], false);
    },

    async selectThread(nextRef) {
      if (!user || !nextRef) return;
      await openThread(nextRef);
    },

    refreshRuns,

    async answer(requestId, approved) {
      const res = await adapter.sendReply(requestId, approved, crypto.randomUUID());
      if (!res.ok) {
        if (res.unauthorized) void this.load();
        return res.reason;
      }
      hooks.apply({
        t: "tool",
        id: requestId,
        name: "approval",
        path: null,
        status: approved ? "done" : "error",
        detail: approved ? "Approved" : "Denied",
      });
      handleStart(res);
      return null;
    },

    destroy() {
      detach();
      // (A window left open is the person's: only a finished sign-in closes it.)
      win = null;
      conn = { at: "checking" };
    },
  };
}
