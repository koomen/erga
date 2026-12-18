// Adapter-agnostic browser controller for Erga's embedded agent pane when backed by an external agent service.
// Drives any `AgentServiceAdapter` (Quartermaster first; AG-UI next without changing this controller or person-agent.ts).
// Keeps one thread per (service, user, doc) in localStorage so closing and reopening a tab reattaches to background runs
// or restores finished replies, and exposes past runs (`listRuns`) + thread switching + run cancellation.

import type { LogEvent, LogItem } from "../../contracts/http/agent-log";
import type { AgentServiceKind } from "../../shared/agent-service";
import { ms } from "../../shared/browser/timescale";
import { quartermasterAdapter } from "./quartermaster";
import {
  asPerson,
  CONNECT_CARD,
  connectCard,
  connectionCard,
  connectionLine,
  connectStep,
  switchCard,
  viaConnect,
  type ConnectEvent,
  type ConnectState,
} from "./service-connect";
import {
  newServiceRun,
  serviceRunStep,
  type AgentServiceAdapter,
  type AgentServiceConnection,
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
  /** Opens a page of the service (its sign-in, a connect address) in a small window of its own; null if the browser opened none. */
  open(url: string): ServiceWindow | null;
}

/** The window, as the panel needs it: whether the person closed it, and its close (the browser's does nothing: openServiceWindow). */
export interface ServiceWindow {
  readonly closed: boolean;
  close(): void;
}

/**
 * The browser's window for a page of the service: a small one, with no opener.
 *
 * Trap: the page in a window that has an opener can send the opener's tab to an address of its choice
 * (`opener.location = …`), and that page is the service's, then its sign-in provider's, then wherever those send the
 * person. So the window opens empty, loses its opener, and only then goes to the page. The price: the panel still
 * sees the person close the window (`closed`), but it cannot close the window itself: without the opener, `close()`
 * does nothing in Chromium (but an error in the console) and in WebKit; it works in Firefox. So `close` here does
 * nothing, in every browser, and the window stays until the person, or the service's own page, closes it. A hidden
 * frame as the opener keeps `close()` and stops the page in Chromium and WebKit, but not in Firefox
 * (`opener.top.location`). Each of these was run, 2026-12; tests/e2e/agent/service-journey.ts holds the attempts.
 * Null: the browser opened no window.
 */
export function openServiceWindow(url: string): ServiceWindow | null {
  const win = window.open("about:blank", "_blank", "popup,width=520,height=640");
  if (!win) return null;
  win.opener = null;
  win.location.replace(url);
  return {
    get closed() {
      return win.closed;
    },
    close() {},
  };
}

/** How often the panel asks the service (who the browser is; whether it runs again), while the window is open. */
export const CONNECT_POLL_MS = 1000;

export interface ServicePanel {
  readonly adapter: AgentServiceAdapter;
  load(): Promise<void>;
  send(text: string, page: string | null, id: string): Promise<string | null>;
  cancel(): void;
  reset(): void;
  selectThread(threadRef: string): Promise<void>;
  refreshRuns(): Promise<void>;
  /**
   * The person's answer to an approval, or their press on a card: Connect opens the window in this press, and the
   * answer comes when the window is gone. null: done; "": the card is as it was; else why the answer did not arrive.
   */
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

/**
 * `emails`: the Erga person's verified addresses (service-connect.ts, asPerson); `connect`: the service's connect
 * address, or "" (viaConnect).
 */
export function servicePanel(
  adapter: AgentServiceAdapter,
  doc: string | null,
  hooks: ServicePanelHooks,
  { emails, connect }: { readonly emails: readonly string[]; readonly connect: string }
): ServicePanel {
  let user: string | null = null;
  let threadRef: string | null = null;
  let activeRunId: string | null = null;
  let stream: AgentServiceStream | null = null;
  let cachedRuns: AgentServiceThreadSummary[] = [];
  let conn: ConnectState = { at: "checking" };
  let win: ServiceWindow | null = null;
  /** The connection cards that the log shows, by their id. */
  const cards = new Map<string, AgentServiceConnection>();
  const card = (c: AgentServiceConnection) => {
    const item = connectionCard(adapter.name, c, connect);
    cards.set(item.id, c);
    return item;
  };
  const shown = ({ kind: _, ...item }: ReturnType<typeof card>): LogEvent => ({ t: "tool", ...item });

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
      if (ev.type == "CONNECT_REQUEST") hooks.apply(shown(card(ev.connection)));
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
    cards.clear();
    hooks.items([...state.items, ...state.connections.map(card)], !!state.activeRunId);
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
    cards.clear();
    hooks.items([...state.items, ...state.connections.map(card)], !!state.activeRunId);
    if (state.activeRunId) follow(state.activeRunId);
  }

  /** One event into the connection's state (service-connect.ts), and its effects done. */
  async function step(ev: ConnectEvent) {
    const before = conn;
    const next = connectStep(conn, ev);
    conn = next.state;
    for (const effect of next.effects) {
      if (effect == "open") {
        win = conn.at == "connecting" ? hooks.open(conn.signIn) : conn.at == "adding" ? hooks.open(conn.url) : null;
        if (!win) await step({ t: "window-closed" });
      } else if (effect == "close") {
        win?.close();
        win = null;
      } else if (effect == "reload") {
        if (threadRef) await openThread(threadRef);
      } else if (conn.at == "connected") await loadThreadOf(conn.user);
    }
    if (conn == before || conn.at == "connected" || conn.at == "checking" || conn.at == "adding") return;
    detach();
    hooks.off(conn.reason, conn.at == "unreachable" ? undefined : conn.signIn, conn.at == "unreachable");
    // Not signed in, with a page to sign in on: the Connect card is all the pane shows.
    if (conn.at == "signed-out" && conn.signIn && before.at != "connecting")
      hooks.items([conn.other ? switchCard(adapter.name, conn.other, emails[0]) : connectCard(adapter.name, !!connect)], false);
  }

  /** Who the browser is at the service, for this pane: nobody, when it is not the Erga person. */
  const identity = async () => asPerson(viaConnect(await adapter.identify(), connect), emails, adapter.name, adapter.baseUrl);

  const tick = () => new Promise((done) => setTimeout(done, ms(CONNECT_POLL_MS)));

  /** The Connect card's press: the sign-in window, until the service knows the person or the window is gone. */
  async function signIn() {
    await step({ t: "connect" });
    while (conn.at == "connecting") {
      await tick();
      if (conn.at != "connecting") break;
      // The person closed the window: one more ask, as they may have signed in before they closed it.
      if (win?.closed) await step({ t: "window-closed" });
      await step({ t: "identity", id: await identity() });
    }
    return conn.at == "connected";
  }

  function settle(id: string, c: AgentServiceConnection, connected: boolean) {
    cards.delete(id);
    hooks.apply(shown(connectionLine(id, c, connected)));
  }

  /**
   * A connection card's Connect: its window, until the service goes on in the thread or the window is gone. The
   * service went on when it runs on the thread again, or when the thread's end is no longer what it was when the
   * window opened (a short run can start and end between two looks).
   */
  async function add(id: string, c: AgentServiceConnection) {
    await step({ t: "card", url: c.url });
    const ref = threadRef;
    let was: string | null = null;
    while (conn.at == "adding" && ref) {
      const state = await adapter.loadThread(ref).catch(() => null);
      if (conn.at != "adding") break;
      const end = state && `${state.items.length} ${JSON.stringify(state.items.at(-1))}`;
      if (state?.activeRunId || (was != null && end != null && end != was)) {
        await step({ t: "went-on" });
        if (state?.activeRunId) settle(id, c, true);
        return true;
      }
      was ??= end;
      if (win?.closed) await step({ t: "window-closed" });
      else await tick();
    }
    return false;
  }

  return {
    adapter,

    async load() {
      await step({ t: "identity", id: await identity() });
    },

    async send(text, page, id) {
      if (!threadRef) return `${adapter.name} isn't connected`;
      const res = await adapter.startRun({
        threadRef,
        text,
        page,
        origin: location.origin,
        connect,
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
      cards.clear();
      hooks.items([], false);
    },

    async selectThread(nextRef) {
      if (!user || !nextRef) return;
      await openThread(nextRef);
    },

    refreshRuns,

    async answer(requestId, approved) {
      if (requestId == CONNECT_CARD) return (await signIn()) ? null : "";
      const c = cards.get(requestId);
      if (c) {
        if (approved) return (await add(requestId, c)) ? null : "";
        settle(requestId, c, false);
        return null;
      }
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
      cards.clear();
    },
  };
}
