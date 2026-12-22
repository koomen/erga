// The agent panel's explicit states, with no browser: each message sent (client/agent/sends.ts), the one "can send
// now" gate (client/agent/send-gate.ts), the panel kept from page to page and its menu (client/common/agent-panel.ts),
// and Connect an agent (client/common/connect-dialog.ts).

import { disconnectVerb, headHtml, type PickerOption } from "../../../client/agent/agent-picker";
import { expect, test } from "bun:test";
import { recoveryStep } from "../../../client/agent/pane-sends";
import { postAnswer, sendStep, steerRefusal, type SendEvent, type SendState } from "../../../client/agent/sends";
import { canSend, type SendFacts } from "../../../client/agent/send-gate";
import {
  blockedStep,
  CLOSED_PICKER,
  connectionStep,
  connectionSync,
  draftScope,
  draftStep,
  newAskStep,
  endedThreads,
  forgetDrafts,
  IDLE_BLOCKED,
  IDLE_CONNECTION,
  isLocalChoiceId,
  keepNarrow,
  narrowOpen,
  panelOpen,
  panelStep,
  panelVisit,
  pickerStep,
  savePanel,
  shouldAutoFocusAgent,
  threadEventStep,
  type DraftEvent,
  type DraftState,
  type Drawn,
} from "../../../client/common/agent-panel";
import { bridgePrompt, CONNECT_CLOSED, connectStep, tokenPrompt } from "../../../client/common/connect-dialog";

const run = (events: SendEvent[], from: SendState = "pending") =>
  events.reduce<{ state: SendState; effects: string[] }>(
    (acc, ev) => {
      const r = sendStep(acc.state, ev);
      return { state: r.state, effects: r.effect ? [...acc.effects, r.effect.t] : acc.effects };
    },
    { state: from, effects: [] }
  );

test("a message: its echo takes the dimmed one away; a failure says Not sent, and Try again sends it again", () => {
  expect(run([{ t: "echo" }])).toEqual({ state: "echoed", effects: ["remove"] });
  expect(run([{ t: "fail", reason: "x" }, { t: "retry" }, { t: "echo" }])).toEqual({
    state: "echoed",
    effects: ["show-failed", "resend", "remove"],
  });
});

test("an echo after the time ran out ends the failed message: Try again can't send it a second time", () => {
  const r = run([{ t: "fail", reason: "the server didn't answer in time" }, { t: "echo" }, { t: "retry" }]);
  expect(r).toEqual({ state: "echoed", effects: ["show-failed", "remove"] });
});

test("a steer the agent didn't confirm in time says so, with no Try again; its late receipt, late refusal or a new conversation ends it", () => {
  expect(run([{ t: "unconfirmed" }, { t: "retry" }, { t: "echo" }])).toEqual({ state: "echoed", effects: ["show-unconfirmed", "remove"] });
  expect(run([{ t: "unconfirmed" }, { t: "reset" }])).toEqual({ state: "dropped", effects: ["show-unconfirmed", "remove"] });
  // Refused late (the server's steer-refused): Not sent, and Try again sends it.
  expect(run([{ t: "unconfirmed" }, { t: "fail", reason: "no turn is running" }, { t: "retry" }])).toEqual({
    state: "pending",
    effects: ["show-unconfirmed", "show-failed", "resend"],
  });
  // The pane takes that late refusal for its own conversation only: that message, Not sent.
  expect(steerRefusal({ type: "steer-refused", thread: "t1", id: "m3", reason: "the turn has ended" }, "t1")).toEqual({
    id: "m3",
    reason: "the turn has ended",
  });
  expect(steerRefusal({ type: "steer-refused", thread: "t1", id: "m3" }, "t1")).toEqual({ id: "m3", reason: "the agent refused it" });
  expect(steerRefusal({ type: "steer-refused", thread: "t2", id: "m3" }, "t1")).toBeNull();
  expect(steerRefusal({ type: "log", thread: "t1", id: "m3" }, "t1")).toBeNull();
  // The tab's own wait for a steer's answer ran out: the agent may have it, so unconfirmed; a plain message, Not sent.
  const timeout = new DOMException("timed out", "TimeoutError");
  expect(postAnswer(true, new TypeError("network error"), null)).toEqual({ t: "unconfirmed" });
  expect(postAnswer(true, new Response(null, { status: 502 }), null)).toEqual({ t: "unconfirmed" });
  expect(postAnswer(true, new Response(null, { status: 409 }), { reason: "idle" })).toEqual({ t: "fail", reason: "idle" });
  expect(postAnswer(true, timeout, null)).toEqual({ t: "unconfirmed" });
  expect(postAnswer(false, timeout, null)).toEqual({ t: "fail", reason: "the server didn't answer in time" });
});

test("a new conversation drops a failed message; one on its way stays", () => {
  expect(run([{ t: "fail", reason: "x" }, { t: "reset" }])).toEqual({ state: "dropped", effects: ["show-failed", "remove"] });
  expect(run([{ t: "reset" }])).toEqual({ state: "pending", effects: [] });
  expect(run([{ t: "echo" }, { t: "echo" }, { t: "fail", reason: "x" }])).toEqual({ state: "echoed", effects: ["remove"] });
});

// (The rest of the question is the page's: tests/e2e/agent/panel.ts, asksFirst.)
test("a new conversation: only New conversation while it asks starts one; asked again, it still asks", () => {
  expect(newAskStep("idle", { t: "confirm" })).toEqual({ state: "idle", start: false });
  expect(newAskStep("asking", { t: "new" })).toEqual({ state: "asking", start: false });
});

const facts = (f: Partial<SendFacts>): SendFacts => ({ off: null, reading: 0, text: "hi", files: 0, ...f });

test("no message goes while a file is still being read; the editor's own buttons send no files", () => {
  expect(canSend("box", facts({ reading: 1 }))).toBe("Reading the attached files…");
  expect(canSend("editor", facts({ reading: 1 }))).toBeNull();
});

test("the gate says why: the agent off first; nothing to send", () => {
  expect(canSend("editor", facts({ off: "The agent is off: no key." }))).toBe("The agent is off: no key.");
  expect(canSend("box", facts({ off: "The agent is off: no key.", reading: 1 }))).toBe("The agent is off: no key.");
  expect(canSend("box", facts({ text: "  " }))).toBe("Type a message to send it.");
  expect(canSend("box", facts({ text: "", files: 1 }))).toBeNull();
});

const drawn: Drawn = { person: "ada", doc: null, log: "<div>hi</div>", times: "52px", model: "script", row: null, off: 0, bottom: true };

test("a page that goes before it loaded the conversation leaves the tab's copy as it is; once loaded, it keeps its own", () => {
  expect(panelStep("as-left", { t: "leave", drawn: { ...drawn, log: "" } })).toEqual({ state: "as-left", save: null });
  const loaded = panelStep("as-left", { t: "loaded" });
  expect(loaded).toEqual({ state: "loaded", save: null });
  expect(panelStep(loaded.state, { t: "leave", drawn })).toEqual({ state: "loaded", save: drawn });
});

test("open or closed is kept for each document, and one time for the pages outside a document; a new document takes the last document's", () => {
  const kept = new Map<string, string>(),
    g = globalThis as { localStorage?: unknown },
    was = g.localStorage;
  g.localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  try {
    const shown = () => [panelOpen("a"), panelOpen("b"), panelOpen("new"), panelOpen(null)];
    expect(shown(), "with no last document, open").toEqual([true, true, true, true]);
    savePanel({ open: false });
    expect(shown(), "closed outside a document: no document follows").toEqual([true, true, true, false]);
    savePanel({ open: true }, "a");
    savePanel({ open: false }, "b");
    expect(shown(), "closed on b, the last document: a new one is closed").toEqual([true, false, false, false]);
    savePanel({ open: true });
    expect(shown(), "opened outside a document: b and a new one stay closed").toEqual([true, false, false, true]);
    panelVisit("a");
    expect(shown(), "on a again, open: a new one is open").toEqual([true, false, true, true]);
    panelVisit("new");
    expect(shown(), "a document with no value of its own changes nothing").toEqual([true, false, true, true]);
    g.localStorage = {
      getItem: () => {
        throw new Error("denied");
      },
    };
    expect(shown(), "with no storage, open").toEqual([true, true, true, true]);
    expect(() => panelVisit("a")).not.toThrow();
  } finally {
    g.localStorage = was;
  }
});

test("in a narrow window the panel opened is kept for the tab: only a reload of the same page opens with it", () => {
  const kept = new Map<string, string>(),
    g = globalThis as { sessionStorage?: unknown },
    was = g.sessionStorage,
    entries = performance.getEntriesByType;
  let nav = "reload";
  g.sessionStorage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
  performance.getEntriesByType = ((type: string) => (type == "navigation" ? [{ type: nav }] : [])) as unknown as typeof entries;
  try {
    expect(narrowOpen("a"), "nothing kept: closed").toBe(false);
    keepNarrow(true, "a");
    expect(narrowOpen("a"), "the same page loaded again").toBe(true);
    expect(narrowOpen("b"), "another document's page loaded again").toBe(false);
    expect(narrowOpen(null), "a page outside a document loaded again").toBe(false);
    nav = "navigate";
    expect(narrowOpen("a"), "the same document opened afresh in the tab").toBe(false);
    nav = "back_forward";
    expect(narrowOpen("a"), "back to it").toBe(false);
    nav = "reload";
    keepNarrow(false, "a");
    expect(narrowOpen("a"), "closed again, then loaded again").toBe(false);
    keepNarrow(true, null);
    expect([narrowOpen(null), narrowOpen("a")], "kept outside a document: only there").toEqual([true, false]);
  } finally {
    g.sessionStorage = was;
    performance.getEntriesByType = entries;
  }
});

test("blockedStep auto-expands a collapsed panel once per blocked call, never fights dismissal, and resets when cleared", () => {
  // Collapsed panel + new asking call -> expands.
  let r = blockedStep(IDLE_BLOCKED, { t: "sync", asking: ["c1"], open: false });
  expect(r).toEqual({ state: { at: "blocked", seen: ["c1"] }, expand: true });
  // User collapses panel while c1 is still asking; subsequent syncs do NOT re-open it.
  r = blockedStep(r.state, { t: "sync", asking: ["c1"], open: false });
  expect(r).toEqual({ state: { at: "blocked", seen: ["c1"] }, expand: false });
  // A new asking call c2 arrives while collapsed -> expands again.
  r = blockedStep(r.state, { t: "sync", asking: ["c1", "c2"], open: false });
  expect(r).toEqual({ state: { at: "blocked", seen: ["c1", "c2"] }, expand: true });
  // Clearing all asking calls returns to idle; a later call reusing the same id ("c1") expands again.
  r = blockedStep(r.state, { t: "sync", asking: [], open: false });
  expect(r).toEqual({ state: IDLE_BLOCKED, expand: false });
  r = blockedStep(r.state, { t: "sync", asking: ["c1"], open: false });
  expect(r).toEqual({ state: { at: "blocked", seen: ["c1"] }, expand: true });
  // Already-open panel records seen IDs without requesting an expand.
  r = blockedStep(IDLE_BLOCKED, { t: "sync", asking: ["c3"], open: true });
  expect(r).toEqual({ state: { at: "blocked", seen: ["c3"] }, expand: false });
  r = blockedStep(r.state, { t: "sync", asking: ["c3"], open: false });
  expect(r).toEqual({ state: { at: "blocked", seen: ["c3"] }, expand: false });
});

test("threadEventStep guards against cross-thread event leaks and detects thread swaps", () => {
  expect(isLocalChoiceId("local:agy-1")).toBe(true);
  expect(isLocalChoiceId("local:")).toBe(false);
  expect(isLocalChoiceId("embedded")).toBe(false);

  expect(threadEventStep(null, { t: "sync", thread: "embedded" })).toEqual({
    thread: "embedded",
    effect: { action: "swap", switched: false },
  });
  expect(threadEventStep("embedded", { t: "sync", thread: "local:agy:s1" })).toEqual({
    thread: "local:agy:s1",
    effect: { action: "swap", switched: true },
  });
  expect(threadEventStep("embedded", { t: "agent", thread: "local:agy:s1" })).toEqual({
    thread: "embedded",
    effect: { action: "resync" },
  });
  expect(threadEventStep("local:agy:s1", { t: "agent", thread: "local:agy:s1" })).toEqual({
    thread: "local:agy:s1",
    effect: { action: "apply" },
  });
});

test("shouldAutoFocusAgent skips auto-focus on touch FAB taps while keeping desktop and keyboard shortcut focus", () => {
  expect(shouldAutoFocusAgent("fab", true)).toBe(false);
  expect(shouldAutoFocusAgent("fab", false)).toBe(true);
  expect(shouldAutoFocusAgent("key", true)).toBe(true);
  expect(shouldAutoFocusAgent("blocked", true)).toBe(true);
});

test("connectionStep tracks connect -> disconnect -> dismiss/remind -> reconnect -> timeout and manual switch", () => {
  const sync = (disconnected: boolean, updating?: boolean) =>
    ({ t: "sync", choice: "local:agy-1", label: "Antigravity", disconnected, ...(updating ? { updating } : {}) }) as const;
  const down = { at: "disconnected", choice: "local:agy-1", label: "Antigravity" } as const;
  // Connect to local agent.
  let r = connectionStep(IDLE_CONNECTION, sync(false));
  expect(r).toEqual({ state: { at: "connected", choice: "local:agy-1", label: "Antigravity" }, effect: null });

  // A disconnect shows nothing for a while (a bridge's socket drops for 1-2 s at each release): back by then, it never showed.
  r = connectionStep(r.state, sync(true));
  expect(r).toEqual({ state: { ...down, dismissed: false, shown: false, updating: false }, effect: { t: "schedule-show", after: 5_000 } });
  r = connectionStep(r.state, sync(false));
  expect(r).toEqual({ state: { at: "connected", choice: "local:agy-1", label: "Antigravity" }, effect: { t: "cancel-clear" } });

  // Down for longer: the notice shows; dismiss hides it; remind brings it back.
  r = connectionStep(r.state, sync(true));
  r = connectionStep(r.state, { t: "show" });
  expect(r).toEqual({ state: { ...down, dismissed: false, shown: true, updating: false }, effect: null });
  r = connectionStep(r.state, { t: "dismiss" });
  expect(r.state).toEqual({ ...down, dismissed: true, shown: true, updating: false });
  // Repeated disconnect sync preserves dismissed flag for the same bridge.
  r = connectionStep(r.state, sync(true));
  expect(r).toEqual({ state: { ...down, dismissed: true, shown: true, updating: false }, effect: null });
  r = connectionStep(r.state, { t: "remind" });
  expect(r.state).toEqual({ ...down, dismissed: false, shown: true, updating: false });

  // Reconnect flashes reconnected banner and schedules auto-clear; duplicate sync keeps it.
  r = connectionStep(r.state, sync(false));
  expect(r).toEqual({
    state: { at: "reconnected", choice: "local:agy-1", label: "Antigravity" },
    effect: { t: "schedule-clear" },
  });
  r = connectionStep(r.state, sync(false));
  expect(r).toEqual({ state: { at: "reconnected", choice: "local:agy-1", label: "Antigravity" }, effect: null });
  r = connectionStep(r.state, { t: "reconnected-timeout" });
  expect(r).toEqual({ state: { at: "connected", choice: "local:agy-1", label: "Antigravity" }, effect: null });

  // A bridge that restarts for an update says so; a reminder (Send while it's down) shows the notice at once.
  r = connectionStep(r.state, sync(true, true));
  expect(r).toEqual({ state: { ...down, dismissed: false, shown: false, updating: true }, effect: { t: "schedule-show", after: 5_000 } });
  r = connectionStep(r.state, { t: "remind" });
  expect(r).toEqual({ state: { ...down, dismissed: false, shown: true, updating: true }, effect: { t: "cancel-clear" } });
  // A late timer changes nothing.
  expect(connectionStep(r.state, { t: "show" }).state).toEqual(r.state);

  // Manual switch to embedded model clears disconnected or reconnected state and cancels timer.
  r = connectionStep(r.state, sync(false));
  r = connectionStep(r.state, sync(true));
  r = connectionStep(r.state, { t: "sync", choice: "sonnet", label: "Claude Sonnet", disconnected: false });
  expect(r).toEqual({ state: IDLE_CONNECTION, effect: { t: "cancel-clear" } });

  // canSend blocks both box and editor paths when disconnected.
  expect(canSend("box", facts({ disconnected: "Antigravity is disconnected" }))).toBe("Antigravity is disconnected");
  expect(canSend("editor", facts({ disconnected: "Antigravity is disconnected" }))).toBe("Antigravity is disconnected");
});

test("the panel's menu: each choice closes it; Disconnect asks a second time only for an agent at work", () => {
  let r = pickerStep(CLOSED_PICKER, { t: "toggle" });
  expect(r).toEqual({ state: { open: "agents", sure: null }, effect: null });

  // An idle agent: one press. The one in use, or another: the same.
  expect(pickerStep(r.state, { t: "disconnect", id: "local:one", working: false })).toEqual({
    state: CLOSED_PICKER,
    effect: { t: "disconnect", id: "local:one" },
  });
  // An agent at work: the first press asks (the menu stays), the second one does it.
  r = pickerStep(r.state, { t: "disconnect", id: "local:one", working: true });
  expect(r).toEqual({ state: { open: "agents", sure: "local:one" }, effect: null });
  expect(pickerStep(r.state, { t: "disconnect", id: "local:one", working: true })).toEqual({
    state: CLOSED_PICKER,
    effect: { t: "disconnect", id: "local:one" },
  });
  // Closed and opened again, it asks again.
  expect(pickerStep(pickerStep(r.state, { t: "close" }).state, { t: "toggle" }).state).toEqual({ open: "agents", sure: null });

  // A row: the one in use changes nothing; another switches to it. Connect your agent… opens the dialog.
  expect(pickerStep(r.state, { t: "pick", id: "sonnet", current: "sonnet" })).toEqual({ state: CLOSED_PICKER, effect: null });
  expect(pickerStep(r.state, { t: "pick", id: "sonnet", current: "local:one" })).toEqual({
    state: CLOSED_PICKER,
    effect: { t: "pick", id: "sonnet" },
  });
  expect(pickerStep(r.state, { t: "connect" })).toEqual({ state: CLOSED_PICKER, effect: { t: "connect" } });
});

test("Connect an agent: one row is open at a time, the bridge's copy waits for its agent, and each prompt names this server", () => {
  let s = connectStep(CONNECT_CLOSED, { t: "way", way: "bridge" });
  expect(s).toEqual({ open: "bridge", hours: 12, waiting: false });
  s = connectStep(s, { t: "copied", way: "bridge" });
  expect(s.waiting).toBe(true);
  // Another row: the first one closes, and nothing waits. A second press closes the row.
  s = connectStep(s, { t: "way", way: "token" });
  expect(s).toEqual({ open: "token", hours: 12, waiting: false });
  s = connectStep(connectStep(s, { t: "hours", hours: 24 }), { t: "copied", way: "token" });
  expect(s).toEqual({ open: "token", hours: 24, waiting: false });
  expect(connectStep(s, { t: "way", way: "token" }).open).toBeNull();
  // Closed: the rows are closed the next time; the time picked stays.
  expect(connectStep(s, { t: "closed" })).toEqual({ open: null, hours: 24, waiting: false });

  const at = "https://erga.example.com";
  expect(bridgePrompt(at, "/ada/trip/day-2")).toBe(
    `Connect to this Erga document with the Erga Bridge:\ncurl -fsSL ${at}/bridge/install.sh | sh\nerga-bridge connect ${at}/ada/trip`
  );
  expect(bridgePrompt(at, null)).toBe(
    `Connect to Erga with the Erga Bridge:\ncurl -fsSL ${at}/bridge/install.sh | sh\nerga-bridge connect --server ${at}`
  );
  expect(tokenPrompt({ origin: at, address: "/ada/trip/day-2", token: "a.b.c", scope: "document", hours: 24 })).toBe(
    `Use Erga's API to work on ${at}/ada/trip.\nHeader: Authorization: Bearer a.b.c (valid 1 day)\nGET ${at}/api/tools lists tools; POST ${at}/api/tools/<name> runs one.`
  );
  expect(tokenPrompt({ origin: at, address: "/documents", token: "a.b.c", scope: "documents", hours: 1 })).toStartWith(
    `Use Erga's API to work on my documents at ${at}.\nHeader: Authorization: Bearer a.b.c (valid 1 hour)`
  );
  expect(tokenPrompt({ origin: at, address: "/admin", token: "a.b.c", scope: "admin", hours: 168 })).toStartWith(
    `Use Erga's API at ${at}, with my admin access.\nHeader: Authorization: Bearer a.b.c (valid 7 days)`
  );
});

test("the head's title names the agent in use: a connected agent with its dot, a built-in model as Erga Agent", () => {
  const local = (label: string, disconnected = false): PickerOption => ({ id: "local:a", label, group: "local", disconnected });
  const view = (choice: string | null, options: PickerOption[], label = "") => headHtml({ label, choice, options });
  for (const agent of ["codex", "codex-app-server"])
    expect(view("local:a", [{ ...local("Agent pane"), agent }])).toContain("<b>Agent pane</b> (Codex)");
  const DOT = `<span class="dot"></span>`;
  expect(view("local:a", [local('Antigravity ("erga")')])).toBe(`${DOT}<b>Antigravity</b> (&quot;erga&quot;)`);
  expect(view("local:a", [local("Claude Code (manager)")])).toBe(`${DOT}<b>Claude Code</b> (manager)`);
  expect(view("local:a", [local("Antigravity")])).toBe(`${DOT}<b>Antigravity</b>`);
  expect(view("local:a", [local('Antigravity ("erga")', true)])).toBe(`${DOT}<b>Antigravity</b> (&quot;erga&quot;) <i>(disconnected)</i>`);
  expect([disconnectVerb({}), disconnectVerb({ attached: true }), disconnectVerb({ attached: true, disconnected: true })]).toEqual([
    "Disconnect",
    "Detach",
    "Remove",
  ]);
  expect(view("opus", [{ id: "opus", label: "Opus 5.5", group: "embedded" }])).toBe("<b>Erga Agent</b>");
  expect(view("opus", [{ id: "opus", label: "Opus 5.5", group: "embedded", key: "own" }])).toBe("<b>Erga Agent</b>");
  // No option in use: the server's own word ("off"), or none.
  expect(view(null, [], "off")).toBe("<b>Erga Agent</b> (off)");
  expect(view(null, [])).toBe("<b>Erga Agent</b>");
});

// Pete's report: "When I have a partially typed message to the embedded agent, it seems to persist across tabs,
// between different agent sessions. ... It should persist only in the session it was typed in."
test("a message half typed is its session's own: another session's box shows that session's; a sent one and an ended session clear only their own", () => {
  const [A, B] = [draftScope("doc-a", "ada") + "embedded", draftScope("doc-a", "ada") + "local:x:1"];
  /** The effects of the events, in order: "keep <key>=<text>" and "show <text>". */
  const run = (from: DraftState, ...events: DraftEvent[]) => {
    const out: string[] = [];
    const state = events.reduce((s, ev) => {
      const r = draftStep(s, ev);
      out.push(...r.effects.map((e) => (e.t == "keep" ? `keep ${e.key}=${e.text}` : `show ${e.text}`)));
      return r.state;
    }, from);
    return { state, out };
  };
  expect(
    new Set([A, B, draftScope("doc-b", "ada") + "embedded", draftScope(null, "ada") + "embedded", draftScope("doc-a", "bo") + "embedded"])
      .size
  ).toBe(5);
  // The first session a page knows: its kept message shows; what was typed before the page knew is the session's.
  expect(run(null, { t: "typed", text: "early" })).toEqual({ state: null, out: [] });
  expect(run(null, { t: "session", key: A, box: "", kept: "kept" })).toEqual({ state: A, out: ["show kept"] });
  expect(run(null, { t: "session", key: A, box: "early", kept: "kept" })).toEqual({ state: A, out: [`keep ${A}=early`] });
  // Typing keeps it for the session in view; the other session shows its own (nothing, or what was typed for it).
  expect(
    run(
      A,
      { t: "typed", text: "for A" },
      { t: "session", key: B, box: "for A", kept: null },
      { t: "typed", text: "for B" },
      { t: "session", key: A, box: "for B", kept: "for A" }
    )
  ).toEqual({ state: A, out: [`keep ${A}=for A`, "show ", `keep ${B}=for B`, "show for A"] });
  expect(run(A, { t: "session", key: A, box: "for A", kept: "older" })).toEqual({ state: A, out: [] });
  expect(run(A, { t: "session", key: B, box: "", kept: null })).toEqual({ state: B, out: [] });
  // Sent: the box is empty, and nothing is kept for its session.
  expect(run(A, { t: "typed", text: "" })).toEqual({ state: A, out: [`keep ${A}=null`] });
  // Another tab: the same session follows; another one does not.
  expect(run(A, { t: "kept", key: A, text: "from a tab" }, { t: "kept", key: A, text: null }, { t: "kept", key: B, text: "B's" })).toEqual({
    state: A,
    out: ["show from a tab", "show "],
  });
  // A session ended: its message goes, from the box too when it is the one in view.
  expect(run(A, { t: "ended", key: B }, { t: "ended", key: A })).toEqual({ state: A, out: [`keep ${B}=null`, `keep ${A}=null`, "show "] });

  // The threads that ended, by the menu: an agent that left, and an older thread of the agent in use.
  const threads = ["embedded", "local:x:1", "local:x:2", "local:y:1", "local:gone:1"];
  expect(endedThreads(threads, "local:x:2", ["local:x", "local:y"])).toEqual(["local:x:1", "local:gone:1"]);
  expect(endedThreads(threads, "embedded", ["local:x", "local:y"])).toEqual(["local:gone:1"]);
  expect(endedThreads(threads, "embedded", [])).toEqual(["local:x:1", "local:x:2", "local:y:1", "local:gone:1"]);

  // A deleted document's go; a sign-out's all go.
  const g = globalThis as { localStorage?: unknown },
    was = g.localStorage,
    kept: Record<string, string> = {};
  g.localStorage = Object.defineProperty(kept, "removeItem", { value: (k: string) => void delete kept[k] });
  try {
    for (const k of [A, draftScope("doc-b", "ada") + "embedded", draftScope(null, "ada") + "embedded", "erga:agent:v1"]) kept[k] = "x";
    forgetDrafts("doc-a");
    expect(Object.keys(kept)).toEqual([draftScope("doc-b", "ada") + "embedded", draftScope(null, "ada") + "embedded", "erga:agent:v1"]);
    forgetDrafts();
    expect(Object.keys(kept)).toEqual(["erga:agent:v1"]);
  } finally {
    g.localStorage = was;
  }
});

test("switching from a disconnected local bridge to external service mode clears the connection state", () => {
  const disc = connectionStep(IDLE_CONNECTION, {
    t: "sync",
    choice: "local:bridge-1",
    label: "Erga live check",
    disconnected: true,
  });
  expect(disc.state).toEqual({
    at: "disconnected",
    choice: "local:bridge-1",
    label: "Erga live check",
    dismissed: false,
    shown: false,
    updating: false,
  });
  // (Its notice's timer goes too.)
  const cleared = connectionStep(disc.state, { t: "sync", choice: null, label: null, disconnected: false });
  expect(cleared).toEqual({ state: IDLE_CONNECTION, effect: { t: "cancel-clear" } });
});

test("connectionSync reads the server's panel state: off says nothing, and a bridge restarting for an update says so", () => {
  const state = { enabled: true, choice: "local:cc-1", model: "Claude Code", disconnected: true, updating: true };
  expect(connectionSync(state)).toEqual({ t: "sync", choice: "local:cc-1", label: "Claude Code", disconnected: true, updating: true });
  expect(connectionSync({ ...state, updating: undefined })).toEqual({
    t: "sync",
    choice: "local:cc-1",
    label: "Claude Code",
    disconnected: true,
    updating: false,
  });
  expect(connectionSync({ ...state, enabled: false })).toEqual({
    t: "sync",
    choice: null,
    label: null,
    disconnected: false,
    updating: false,
  });
  // A part of the state with no word of `enabled` (an update of the model alone) counts as on.
  expect(connectionSync({ choice: "local:cc-1", model: "Claude Code" })).toEqual({
    t: "sync",
    choice: "local:cc-1",
    label: "Claude Code",
    disconnected: false,
    updating: false,
  });
});

test("a return that meets another 401 stays private, a stale answer can't undo a switch or sign-out", () => {
  const left = recoveryStep("signin", "leave");
  expect(left).toBe("away");
  const checking = recoveryStep(left, "check");
  expect(recoveryStep(checking, "401")).toBe("away");
  for (const stop of ["changed", "denied", "out"] as const) {
    const state = recoveryStep(checking, stop);
    expect(recoveryStep(state, "verified")).toBe(stop);
  }
  expect(recoveryStep("out", "check")).toBe("out");
  expect(recoveryStep("ready", "empty")).toBe("normal");
});
