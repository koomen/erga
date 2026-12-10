// Adapter-agnostic browser controller for Erga's embedded agent pane when backed by an external agent service.
// Drives any `AgentServiceAdapter` (Quartermaster first; AG-UI next without changing this controller or person-agent.ts).
// Keeps one thread per (service, user, doc) in localStorage so closing and reopening a tab reattaches to background runs
// or restores finished replies, and exposes past runs (`listRuns`) + thread switching + run cancellation.

import type { LogEvent, LogItem } from "../../contracts/http/agent-log";
import type { AgentServiceKind } from "../../shared/agent-service";
import { quartermasterAdapter } from "./quartermaster";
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
}

export interface ServicePanel {
  readonly adapter: AgentServiceAdapter;
  load(): Promise<void>;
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

export function servicePanel(adapter: AgentServiceAdapter, doc: string | null, hooks: ServicePanelHooks): ServicePanel {
  let user: string | null = null;
  let threadRef: string | null = null;
  let activeRunId: string | null = null;
  let stream: AgentServiceStream | null = null;
  let cachedRuns: AgentServiceThreadSummary[] = [];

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

  return {
    adapter,

    async load() {
      const id = await adapter.identify();
      if (!id.ok) {
        detach();
        hooks.off(id.reason, id.signInUrl, !!id.unreachable);
        return;
      }
      user = id.user;
      threadRef = readStored() ?? `web:${user}:${crypto.randomUUID()}`;
      writeStored(threadRef);
      hooks.off(null, undefined, false);
      const [state, runs] = await Promise.all([adapter.loadThread(threadRef), adapter.listRuns(20).catch(() => [])]);
      cachedRuns = runs;
      hooks.runs(cachedRuns, threadRef);
      hooks.items(state.items, !!state.activeRunId);
      if (state.activeRunId) follow(state.activeRunId);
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
    },
  };
}
