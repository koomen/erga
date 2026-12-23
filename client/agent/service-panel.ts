// Adapter-agnostic browser controller for Erga's embedded agent pane when backed by an external agent service.
// Drives any `AgentServiceAdapter` (Quartermaster first; AG-UI next without changing this controller or person-agent.ts).
// Keeps one thread per (service, user, doc) in localStorage so closing and reopening a tab reattaches to background runs
// or restores finished replies, and exposes past runs (`listRuns`) + thread switching + run cancellation.
//
// A message sent while a run goes joins it (`steer`), and waits in the log until the service says that its agent read it
// (MESSAGES_READ). A run can end with one unread: the service then gives it a run of its own, which the pane follows
// (`goOn`). The tab keeps the waiting messages (sessionStorage), as the service lists them nowhere: a reload shows them.

import { historyStep, joinHistory, localMessage, type Reading, type HistoryEvent } from "./service-history";
import { emptyLog, reduce, type LogEvent, type LogItem } from "../../contracts/http/agent-log";
import { type AgentServiceKind, quartermasterConnect } from "../../shared/agent-service";
import { ms } from "../../shared/browser/timescale";
import { quartermasterAdapter } from "./quartermaster";
import {
  asPerson,
  CONNECT_CARD,
  connectCard,
  connectionCard,
  connectionLine,
  connectStep,
  direct,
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
  type ServiceMessage,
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
  runs(list: readonly AgentServiceThreadSummary[], current: string | null, scope: string | null): void;
  /** The remote run that is active (enables the Stop button), and what the pane says of it (null: that it works). */
  activeRun(runId: string | null, status: string | null): void;
  /** Opens a page of the service (its sign-in, a connection) in a small window of its own; null if the browser opened none. */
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
/** How many times, a second apart, the panel looks for the run that takes on a message the last run never read. */
const GO_ON_TRIES = 20;
const STOPPING = "Stopping…";
/** How far this machine's clock and the service's may be apart (ms). */
const CLOCK_SKEW_MS = 60_000;

/**
 * A message of this tab's that the service's agent may not have read. `ts`: the service's mark for it; null: its receipt
 * was lost. `at`: the service recorded it then or later (ms).
 */
interface Sent {
  readonly id: string;
  readonly text: string;
  readonly ts: string | null;
  readonly at: number;
  /** The runs that earlier messages began: the history and the run's stream both tell of each one. */
  readonly used?: readonly string[];
}

/** `m`, which the service's agent has read, is `s`: by its mark, or, where one has none (a new run's), by its words since then. */
const isSent = (s: Sent, m: ServiceMessage) =>
  s.ts && m.ts ? s.ts === m.ts : s.text.trim() === m.text.trim() && m.at >= s.at && !(m.run && s.used?.includes(m.run));
/** Those of `sent` that `messages` has, and the rest. Each message is one of them at most: a person can send the same words twice. */
function heardOf(sent: readonly Sent[], messages: readonly ServiceMessage[]) {
  const read: Sent[] = [];
  let left = sent;
  for (const m of messages) {
    const s = left.find((s) => isSent(s, m));
    if (!s) continue;
    read.push(s);
    left = left.flatMap((x) => (x === s ? [] : m.run ? { ...x, used: [...(x.used ?? []), m.run] } : x));
  }
  return { read, left };
}

export interface ServicePanel {
  readonly adapter: AgentServiceAdapter;
  load(): Promise<void>;
  /** null: accepted. A reason: refused. undefined: no confirmation, so do not retry. */
  send(text: string, page: string | null, id: string): Promise<string | null | undefined>;
  /** Asks the service to stop the run; the pane says when it can't. */
  cancel(): Promise<void>;
  reset(): void;
  selectThread(threadRef: string): Promise<void>;
  /** The person is back at the tab: a run that the service began meanwhile shows. */
  look(): Promise<void>;
  refreshRuns(): Promise<void>;
  /**
   * The person's answer to an approval, or their press on a card: Connect opens the window in this press, and the
   * answer comes when the window is gone. null: done; "": the card is as it was; else why the answer did not arrive.
   */
  answer(requestId: string, approved: boolean): Promise<string | null>;
  destroy(): void;
}

/** Instantiates the adapter for `kind`. Adding a new protocol (e.g. AG-UI) adds one branch here. */
export function createServiceAdapter(kind: AgentServiceKind, baseUrl: string, name: string, signal?: AbortSignal): AgentServiceAdapter {
  switch (kind) {
    case "quartermaster":
      return quartermasterAdapter(baseUrl, name, signal);
  }
}

/**
 * `emails`: the Erga person's verified addresses (service-connect.ts, asPerson); `connector`: the ID that the service has
 * this Erga under.
 */
export function servicePanel(
  adapter: AgentServiceAdapter,
  doc: string | null,
  hooks: ServicePanelHooks,
  { emails, connector }: { readonly emails: readonly string[]; readonly connector: string }
): ServicePanel {
  const connect = quartermasterConnect(adapter.baseUrl, connector);
  type Thread = {
    scope: string;
    log: ReturnType<typeof emptyLog>;
    reading: Reading;
    version: number;
    run: { id: string; state: ServiceRunState } | null;
    cards: Map<string, AgentServiceConnection>;
    sent: readonly Sent[];
    /** What the service's agent has read, as last heard. */
    heard: readonly ServiceMessage[];
  };
  const threads = new Map<string, Thread>();
  let current: Thread | null = null;
  let generation = 0,
    checking = 0,
    listing = 0;
  let user: string | null = null;
  let threadRef: string | null = null;
  let activeRunId: string | null = null;
  let stream: AgentServiceStream | null = null;
  let stopping = false;
  /** Messages go one at a time, in the order the person sent them. */
  let line: Promise<unknown> = Promise.resolve();
  let cachedRuns: AgentServiceThreadSummary[] = [];
  let conn: ConnectState = { at: "checking" };
  let win: ServiceWindow | null = null;
  /** The connection cards that the log shows, by their id. */
  let cards = new Map<string, AgentServiceConnection>();
  const card = (asked: AgentServiceConnection, on = cards) => {
    const c = direct(asked, connector, connect);
    const item = connectionCard(adapter.name, c, connect);
    on.set(item.id, c);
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

  const sentKey = (scope: string) => `erga:service-sent:${scope}`;
  function readSent(scope: string): readonly Sent[] {
    try {
      return JSON.parse(sessionStorage.getItem(sentKey(scope)) ?? "[]") as Sent[];
    } catch {
      return [];
    }
  }
  /** The messages that wait, kept for this tab's next page. (One with a lost receipt is its row's: agent-chat.ts.) */
  function setSent(thread: Thread, sent: readonly Sent[]) {
    thread.sent = sent;
    try {
      const kept = sent.filter((s) => s.ts);
      if (kept.length) sessionStorage.setItem(sentKey(thread.scope), JSON.stringify(kept));
      else sessionStorage.removeItem(sentKey(thread.scope));
    } catch {
      /* private window */
    }
  }
  const waits = (thread: Thread) => thread.sent.some((s) => s.ts);

  /** The service's agent has read `messages`: each one of this tab's takes its place in the log. */
  function read(thread: Thread, messages: readonly ServiceMessage[]) {
    thread.heard = messages;
    const { read, left } = heardOf(thread.sent, messages);
    if (read.length) setSent(thread, left);
    for (const s of read) apply(thread, s.ts ? { t: "read", id: s.id } : { t: "user", text: s.text, id: s.id });
  }

  function setActiveRun(id: string | null) {
    activeRunId = id;
    stopping = false;
    hooks.activeRun(id, null);
  }

  function detach() {
    stream?.close();
    stream = null;
    setActiveRun(null);
  }

  // The visible pane and the conversation the POST belongs to can diverge while it is out.
  function apply(thread: Thread, ev: LogEvent) {
    reduce(thread.log, ev);
    if (current === thread) hooks.apply(ev);
  }

  function applyEvents(thread: Thread, run: ServiceRunState, events: readonly AgentServiceEvent[]): ServiceRunState {
    let cur = run;
    for (const ev of events) {
      if (ev.type == "CONNECT_REQUEST") {
        apply(thread, shown(card(ev.connection, thread.cards)));
      }
      if (ev.type == "MESSAGES_READ") read(thread, ev.messages);
      const next = serviceRunStep(cur, ev);
      cur = next.run;
      // (With a message unread, the work goes on: goOn.)
      for (const out of next.out) if (out.t != "busy" || out.busy || !waits(thread)) apply(thread, out);
    }
    return cur;
  }

  /** The run ended before it read a message, and the service gives that message a run of its own: finds it. */
  async function goOn(thread: Thread) {
    const ticket = generation;
    let began = false;
    for (let n = 0; n < GO_ON_TRIES; n++) {
      if (n) await tick();
      if (ticket !== generation || activeRunId || !waits(thread)) return;
      const state = await adapter.loadThread(threadRef!);
      if (ticket !== generation || activeRunId) return;
      // (A run that has the message and isn't active began as this looked, or is over: the next look tells.)
      const has = state.heard.some((m) => thread.sent.some((s) => isSent(s, m)));
      if (state.activeRunId || (began && has))
        return history(thread, { t: "read", snapshot: { generation, version: thread.version, checked: true, state } });
      began = has;
    }
    const last = thread.sent.filter((s) => s.ts).at(-1);
    if (last) {
      apply(thread, { t: "read", id: last.id });
      apply(thread, { t: "error", text: `${adapter.name} may not have read your last message. Check before you send it again.` });
    }
    setSent(thread, []);
    apply(thread, { t: "busy", busy: false });
  }

  function follow(runId: string, said?: readonly string[]) {
    const thread = current!;
    if (stream && activeRunId === runId) return;
    const run = thread.run?.id === runId ? thread.run : { id: runId, state: newServiceRun(said) };
    thread.run = run;
    detach();
    setActiveRun(runId);
    apply(thread, { t: "busy", busy: true });
    let handle: AgentServiceStream | null = null;
    handle = adapter.streamRun(
      runId,
      (ev) => {
        if (stream !== handle || current !== thread) return;
        run.state = applyEvents(thread, run.state, [ev]);
        if (run.state.status == "done") {
          thread.run = null;
          stream = null;
          setActiveRun(null);
          void refreshRuns();
          if (waits(thread)) void goOn(thread);
        }
      },
      (reason) => {
        if (stream !== handle || current !== thread) return;
        thread.run = null;
        stream = null;
        setActiveRun(null);
        apply(thread, { t: "error", text: reason });
        apply(thread, { t: "busy", busy: false });
      },
      (up) => {
        if (stream !== handle || current !== thread) return;
        hooks.activeRun(runId, up ? (stopping ? STOPPING : null) : "Reconnecting…");
      }
    );
    stream = handle;
  }

  function handleStart(thread: Thread, res: Extract<AgentServiceStartResult, { ok: true }>) {
    thread.version++;
    if ("runId" in res) {
      if (thread === current) follow(res.runId);
    } else {
      applyEvents(thread, newServiceRun(), res.events);
      if (thread === current) void refreshRuns();
    }
  }

  async function refreshRuns() {
    if (!user) return;
    const ticket = ++listing;
    const runs = await adapter.listRuns(20).catch(() => cachedRuns);
    if (ticket !== listing || !current) return;
    cachedRuns = runs;
    hooks.runs(cachedRuns, threadRef, current.scope);
  }

  function paint(thread: Thread) {
    // The pane's reducer edits streaming text in place.
    hooks.items(
      thread.log.items.map((m) => ({ ...m })),
      thread.log.busy
    );
  }

  function history(thread: Thread, event: HistoryEvent) {
    if (event.t === "read" && event.snapshot.generation !== generation) return;
    const { next, show } = historyStep(thread.reading, event);
    thread.reading = next;
    if (!show || thread !== current || show.generation !== generation) return;
    const { state } = show;
    const stale = show.version !== thread.version;
    // The POST can settle on either side of the read. If its question also appears
    // in the snapshot, take one more look after acceptance. Never repeat the POST.
    const first = thread.log.items.find(localMessage);
    if (stale && !show.checked && first?.kind === "user" && state.items.some((m) => m.kind === "user" && m.text === first.text)) {
      void adapter
        .loadThread(threadRef!)
        .then((fresh) => history(thread, { t: "read", snapshot: { ...show, checked: true, state: fresh.items.length ? fresh : state } }));
      return;
    }
    // (The messages that wait go on again below.)
    const items = joinHistory(
      thread.log.items.filter((m) => m.kind != "user" || !thread.sent.some((s) => s.id === m.id)),
      state.items
    );
    const run = stale ? activeRunId : state.activeRunId;
    if (state.items.length && !items.some(localMessage)) {
      cards.clear();
      items.push(...state.connections.map((c) => card(c)));
      // The log is the service's now: its stream goes on from there.
      if (!activeRunId) thread.run = null;
    }
    const { read: known, left } = heardOf(thread.sent, state.heard);
    thread.heard = state.heard;
    setSent(thread, left);
    for (const { id, text, ts } of thread.sent) if (ts) items.push({ kind: "user", text, id, waiting: "step" });
    thread.log.items = items;
    if (!run) thread.run = null;
    thread.log.busy = !!run || waits(thread);
    paint(thread);
    // (The history has the message now: its row, unsure until here, goes.)
    for (const { id } of known) hooks.apply({ t: "read", id });
    if (run && !activeRunId) follow(run, state.said);
    else if (!run && waits(thread)) void goOn(thread);
  }

  function select(target: string) {
    generation++;
    if (conn.at === "adding") {
      conn = connectStep(conn, { t: "window-closed" }).state;
      win = null;
    }
    detach();
    threadRef = target;
    writeStored(target);
    const scope = JSON.stringify([adapter.kind, adapter.baseUrl, user, target]);
    const thread: Thread = threads.get(scope) ?? {
      scope,
      log: emptyLog(),
      reading: { at: "ready" },
      version: 0,
      run: null,
      cards: new Map(),
      sent: readSent(scope),
      heard: [],
    };
    threads.set(scope, thread);
    current = thread;
    cards = thread.cards;
    hooks.runs(cachedRuns, target, scope);
    paint(thread);
    return thread;
  }

  async function openThread(target: string) {
    const thread = select(target);
    const read = { generation, version: thread.version, checked: false };
    const state = await adapter.loadThread(target);
    history(thread, { t: "read", snapshot: { ...read, state } });
  }

  async function loadThreadOf(who: string) {
    const target = user === who ? threadRef : null;
    if (!target) cachedRuns = [];
    user = who;
    const read = openThread(target ?? readStored() ?? `web:${user}:${crypto.randomUUID()}`);
    hooks.off(null, undefined, false);
    await Promise.all([read, refreshRuns()]);
  }

  function leave() {
    generation++;
    listing++;
    checking++;
    detach();
    current = null;
    cards = new Map();
    user = threadRef = null;
    cachedRuns = [];
    hooks.runs([], null, null);
    hooks.items([], false);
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
    if (current) leave();
    hooks.off(conn.reason, conn.at == "unreachable" ? undefined : conn.signIn, conn.at == "unreachable");
    // Not signed in, with a page to sign in on: the Connect card is all the pane shows.
    if (conn.at == "signed-out" && conn.signIn && before.at != "connecting")
      hooks.items([conn.other ? switchCard(adapter.name, conn.other, emails[0]) : connectCard(adapter.name)], false);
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
      const ticket = ++checking;
      const id = await identity();
      if (ticket === checking) await step({ t: "identity", id });
    }
    return conn.at == "connected";
  }

  function settle(id: string, c: AgentServiceConnection, connected: boolean) {
    cards.delete(id);
    if (current) apply(current, shown(connectionLine(id, c, connected)));
  }

  /**
   * A connection card's Connect: its window, until the service goes on in the thread or the window is gone. The
   * service went on when it runs on the thread again, or when the thread's end is no longer what it was when the
   * window opened (a short run can start and end between two looks).
   */
  async function add(id: string, c: AgentServiceConnection) {
    const ticket = generation;
    await step({ t: "card", url: c.url });
    if (ticket !== generation) return false;
    const ref = threadRef;
    let was: string | null = null;
    while (conn.at == "adding" && ref) {
      const state = await adapter.loadThread(ref).catch(() => null);
      if (conn.at != "adding" || ticket !== generation) break;
      const end = state && `${state.items.length} ${JSON.stringify(state.items.at(-1))}`;
      if (state?.activeRunId || (was != null && end != null && end != was)) {
        await step({ t: "went-on" });
        if (state?.activeRunId && ref === threadRef) settle(id, c, true);
        return true;
      }
      was ??= end;
      if (win?.closed) await step({ t: "window-closed" });
      else await tick();
    }
    return false;
  }

  async function load() {
    const ticket = ++checking;
    const id = await identity();
    if (ticket === checking) await step({ t: "identity", id });
  }

  /** Sends one message to `target`, the thread that the pane had when the person sent it. */
  async function post(thread: Thread, who: string | null, target: string, text: string, page: string | null, id: string) {
    // The browser may have changed service accounts in another tab. This check
    // covers an explicit retry too, which must never follow the new sign-in.
    const account = await identity();
    if (thread !== current) return "The conversation changed";
    if (!account.ok || account.user !== who) {
      if (account.ok || !account.unreachable) await step({ t: "identity", id: account });
      return account.ok ? "The account changed" : account.reason;
    }
    const began = Math.max(Date.now() - CLOCK_SKEW_MS, ...thread.heard.map((m) => m.at + 1));
    const res = await adapter.startRun({ threadRef: target, text, page, origin: location.origin, connector, idempotencyKey: id });
    if (!res.ok && !res.unconfirmed) {
      if (res.unauthorized && current === thread) void load();
      return res.reason;
    }
    // A call that waited for the person's answer: the message was the answer, and it was no.
    for (const m of thread.log.items.filter((m) => m.kind == "tool" && m.status == "asking" && !thread.cards.has(m.id)))
      if (res.ok && m.kind == "tool")
        apply(thread, { t: "tool", id: m.id, name: m.name, path: m.path, status: "error", detail: "Not approved." });
    const steer = res.ok && "runId" in res ? res.steer : undefined;
    const ts = steer?.ts ?? null;
    const sent: Sent = { id, text, ts, at: steer?.at || began };
    // (The run's stream may have said that its agent read it, before this answer came.)
    const unread = (!res.ok || ts) && !thread.heard.some((m) => isSent(sent, m));
    if (unread) setSent(thread, [...thread.sent, sent]);
    if (!res.ok && unread) return undefined;
    apply(thread, { t: "user", text, id, ...(unread ? { waiting: "step" as const } : {}) });
    if (res.ok) handleStart(thread, res);
    return null;
  }

  return {
    adapter,
    load,

    async send(text, page, id) {
      const thread = current;
      if (!threadRef || !thread) return `${adapter.name} isn't connected`;
      const who = user,
        target = threadRef;
      history(thread, { t: "post" });
      const sent = line.then(() => post(thread, who, target, text, page, id));
      line = sent.catch(() => undefined);
      try {
        return await sent;
      } finally {
        history(thread, { t: "settled" });
      }
    },

    async look() {
      const thread = current;
      if (!thread || !threadRef || activeRunId || conn.at != "connected") return;
      const read = { generation, version: thread.version, checked: false };
      const state = await adapter.loadThread(threadRef);
      if (state.activeRunId && !activeRunId) history(thread, { t: "read", snapshot: { ...read, state } });
    },

    async cancel() {
      const id = activeRunId,
        thread = current;
      if (!id || !thread) return;
      stopping = true;
      hooks.activeRun(id, STOPPING);
      const took = await adapter.cancelRun(id);
      if (took || activeRunId !== id) return;
      stopping = false;
      hooks.activeRun(id, null);
      apply(thread, { t: "error", text: `Couldn't stop ${adapter.name}. It's still working.` });
    },

    reset() {
      if (user) select(`web:${user}:${crypto.randomUUID()}`);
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
      const thread = current;
      if (!thread) return "";
      const ticket = generation;
      const res = await adapter.sendReply(requestId, approved, crypto.randomUUID());
      if (ticket !== generation) return null;
      if (!res.ok) {
        if (res.unauthorized) void load();
        return res.reason;
      }
      apply(thread, {
        t: "tool",
        id: requestId,
        name: "approval",
        path: null,
        status: approved ? "done" : "error",
        detail: approved ? "Approved" : "Denied",
      });
      handleStart(thread, res);
      return null;
    },

    destroy() {
      leave();
      threads.clear();
      // (A window left open is the person's: only a finished sign-in closes it.)
      win = null;
      conn = { at: "checking" };
    },
  };
}
