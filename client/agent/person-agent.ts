// Each person's agent panel, on every page for someone signed in (server/pages/agent.ts has its markup; the circle grows
// into it: client/inline/agent-toggle.ts). The panel is the editor's (the same markup, styles and conversation,
// agent-chat.ts), talking to the person's own agent in their PersonAgent object (agents/person/agent.ts,
// agents/person/sessions.ts):
//
//   GET  /api/agent              the state: on or off (and why), the model, the conversation so far (?fresh: the
//                                settings read now, after a key changed; else they may be up to 5 s old)
//   POST /api/agent              { text, context, page? }: a message; context is the page note (the page open, what is
//                                selected), page the editor's context for a feedback (the setting feedback_context)
//   (each of them with ?doc=<the document's id> on a page of a document: that document's thread)
//   POST /api/agent/reset|model|approve|deny
//   /api/agent/events            { type: "agent", ev } for this person's agent (a WebSocket)
//   GET|DELETE /api/agent/conversation   the conversation, kept on the server (read on mount); a new one
//   POST /api/agent/disconnect   { model }: a connected agent of the menu, disconnected from here
//
// The panel shows one thread: the document's own, on a page of a document (DOC), and one for the rest of Erga on
// every other page. Each request names the document (?doc=), so a page hears and changes only its thread; a turn that
// runs in another thread goes on there, and this panel shows nothing of it. A thread follows the person from browser
// to browser and sign-in to sign-in: the server keeps it. Built by client/build.ts to agent.js.

import { chat, END, type Place } from "./agent-chat";
import { classify, fileRefs, type Attachment } from "../../shared/attach";
import { attachments } from "./attach-ui";
import { canSend, type SendPath } from "./send-gate";
import { turnEnded, type Log, type LogEvent } from "../../contracts/http/agent-log";
import type { AgentState } from "../../contracts/http/agent";
import { live } from "../live/client";
import { liveSocket } from "../live/socket";
import { restoredFor } from "../live/restore";
import { createAgentLoader } from "./agent-sync";
import { COALESCE_DEBOUNCE_MS, COALESCE_MAX_WAIT_MS, createCoalescer } from "../../shared/coalesce";
import { AGENT_CONNECTED, CONNECT_AGENT } from "../common/agent-prompt";
import { asUser } from "../common/tools";
import { ms } from "../../shared/browser/timescale";
import {
  blockedStep,
  connectionStep,
  connectionSync,
  draftScope,
  draftStep,
  draftThreads,
  endedThreads,
  IDLE_BLOCKED,
  IDLE_CONNECTION,
  isLocalChoiceId,
  pageDoc,
  panelStep,
  savePanel,
  newAskStep,
  threadEventStep,
  type BlockedState,
  type NewAsk,
  type NewAskEvent,
  type DraftEvent,
  type DraftState,
  type ConnectionEvent,
  type ConnectionState,
  type PanelPhase,
} from "../common/agent-panel";
import { watchViewport } from "../../shared/browser/viewport";
import { mountLayout } from "./layout";
import { mountPicker, type PickerOption } from "./agent-picker";
import { mountPaneZoom } from "./pane-zoom";
import { showLogo, showName } from "../common/agent-logo";
import { createServiceAdapter, openServiceWindow, servicePanel, type ServicePanel } from "./service-panel";
import { context, feedbackContext, mountDialogs, store, VERBS } from "./panel-parts";
import { CONNECT_CARD } from "./service-connect";
import type { AgentServiceThreadSummary } from "./service-adapter";
import { mountTurn, type TurnFacts } from "./turn-summary";
import { mountVoice, type VoiceControl } from "./voice";
import { paneSends } from "./pane-sends";
import { steerRefusal } from "./sends";

const $ = (id: string) => document.getElementById(id)!;
watchViewport();
/** The document the page has open, if any: its thread is the panel's, and its document tools' own when the agent names none. */
const DOC = pageDoc();
// Where the panel sits and how wide: its inner edge is a grip on every page; on a document's page its head docks it
// at the other side (layout.ts).
mountLayout($("agent"), !!DOC);
mountPaneZoom($("agent"));
/** A path of the agent's API, for this page's thread. */
const inThread = (path: string) => (DOC ? `${path}${path.includes("?") ? "&" : "?"}doc=${encodeURIComponent(DOC)}` : path);
/** A request to the agent's API about this page's thread, as whoever this tab is. */
const call = (path: string, init?: RequestInit) => fetch(asUser(inThread(path)), { ...init, credentials: "same-origin" });

/** Its host, for someone who may edit it (meta erga-base): the agent's edits there, which Undo takes back. */
const BASE = document.querySelector<HTMLMetaElement>('meta[name="erga-base"]')?.content ?? null;
const input = $("agent-input") as HTMLTextAreaElement,
  send = $("agent-send") as HTMLButtonElement,
  stopBtn = $("agent-stop") as HTMLButtonElement,
  hint = $("agent-hint"),
  banner = $("agent-banner");
let service: ServicePanel | null = null;
let serviceKey = "";
let serviceSignIn: string | null = null;
// The service gave no answer: the pane offers Try again, and asks again by itself when the tab or the network comes back.
let serviceRetry = false;
let serviceRuns: readonly AgentServiceThreadSummary[] = [];
let serviceThread: string | null = null;
const talk = chat({
  logEl: $("agent-log"),
  jump: $("agent-jump") as HTMLButtonElement,
  verbs: VERBS,
  imageAlt: "The screenshot the agent looked at",
  externalTip: "An agent you shared this page with, working as your agent",
  answer: async (id, approve, choice) => {
    const refused = (reason: string) => {
      const card = $("agent-log").querySelector(`.asking:has(button[data-call="${CSS.escape(id)}"])`);
      if (!card) return;
      for (const button of card.querySelectorAll<HTMLButtonElement>("button[data-answer]")) button.disabled = false;
      card.querySelector(".msg-error")?.remove();
      if (reason) card.append(Object.assign(document.createElement("div"), { className: "msg-error", role: "alert", textContent: reason }));
    };
    if (service) {
      const err = await service.answer(id, approve);
      if (err != null) refused(err);
      return;
    }
    const r = await call(`/api/agent/${approve ? "approve" : "deny"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, ...(choice ? { choice } : {}) }),
    }).catch(() => null);
    if (r?.ok) return;
    const a = (await r?.json().catch(() => null)) as { reason?: string } | null;
    refused(a?.reason ?? "The server didn't answer. Try again.");
  },
});
const log = talk.log;
const sends = paneSends({
  talk,
  call,
  update: applyState,
  refresh: renderBusy,
  pause() {
    loader.dispose();
    events.stop();
    begun = false;
  },
  resume: begin,
  forget() {
    pendingDrafts.clear();
    service?.destroy();
    input.value = "";
    att.clear();
    savePanel({ drawn: null });
  },
});
/** The agent in use takes a message into the turn that runs (AgentState.steer); else a message during its turn is refused. */
let steerable = false;
let off: string | null = "Connecting to the agent…";
let hintTimer = 0;
/** The alert for a turn that failed while the panel was closed: it goes when the panel opens. */
const TURN_FAILED = "agent:turn";
// Files to go with the next message: dropped on the panel, pasted, or picked.
const att = attachments({
  pane: $("agent"),
  form: $("agent-form"),
  input,
  hint: (t) => showHint(t),
  // In the editor, a file that a message can't take (a PDF, a video) can go into the document's files, where the
  // agent reads it: an alert offers that (client/shell/uploads.ts sends it). Its path goes into the message.
  refuse(file, name) {
    const alerts = window.ergaAlerts,
      uploads = window.ergaUploads;
    if (!alerts || !uploads) return false;
    const key = `attach:${name}`;
    alerts.raise(
      {
        key,
        kind: "error",
        source: "agent",
        title: `“${name}” is not attached`,
        detail: classify(name, file.type) ? "it is too large for a message." : "a message takes images and text files only.",
        actions: [
          { id: "add", label: "Add it to the document for the agent", primary: true },
          { id: "remove", label: "Remove" },
        ],
      },
      (action) => {
        if (action == "add") {
          const [path] = uploads.addIn(file.type.startsWith("image/") ? "images" : "files", [new File([file], name, { type: file.type })]);
          input.value = `${input.value}${input.value && !/\s$/.test(input.value) ? " " : ""}${path} `;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
        }
        if (action == "add" || action == "remove") alerts.end(key);
      }
    );
    return true;
  },
  changed: () => renderBusy(),
});

// The end of a turn: what it changed here, with "See changes" and "Undo the turn" (turn-summary.ts).
const turn = BASE
  ? mountTurn({
      el: $("agent-turn"),
      diff: async () => {
        const r = await fetch(`${BASE}${asUser("/api/turn-diff")}`);
        if (!r.ok) throw new Error("Couldn't read the changes. Try again.");
        return ((await r.json()) as { diff: string }).diff;
      },
      undo: async () => {
        const r = await fetch(`${BASE}${asUser("/api/undo-turn")}`, { method: "POST" });
        return r.ok ? ((await r.json()) as { undone: number }).undone : 0;
      },
      changed: () => void readUndo(),
      hint: (t) => showHint(t),
    })
  : null;
let wasBusy: boolean | null = null;
/** The agent started or stopped (renderBusy calls it): the turn's line follows, with the counts as the turn left them. */
function busyChanged() {
  if (log.busy == wasBusy) return;
  // A turn that ended: the comment box hears it, for a thread that waits for a reply (client/common/comment-box.ts).
  if (wasBusy && !log.busy) window.dispatchEvent(new CustomEvent("erga:agent-turn-end", { detail: turnEnded(log) }));
  wasBusy = log.busy;
  turn?.busy(log.busy);
  if (!log.busy) void readUndo();
}
function showHint(text: string, sticky = false, error = false) {
  clearTimeout(hintTimer);
  delete hint.dataset.off;
  delete hint.dataset.voice;
  hint.textContent = text;
  hint.hidden = false;
  hint.classList.toggle("sticky", sticky);
  hint.classList.toggle("error", error);
  if (!sticky) hintTimer = window.setTimeout(hideHint, 2600);
}
function hideHint() {
  clearTimeout(hintTimer);
  if (hint.hidden && !hint.dataset.off && !hint.dataset.voice) return;
  delete hint.dataset.off;
  delete hint.dataset.voice;
  hint.hidden = true;
  hint.classList.remove("sticky", "error");
}
let voice: VoiceControl | null = null;
let blocked: BlockedState = IDLE_BLOCKED;
let conn: ConnectionState = IDLE_CONNECTION;
let connTimer = 0;
let hasEmbeddedModels = false;
const RECONNECTED_MS = 3_000;
const disconnectedReason = (): string | null => (!service && conn.at == "disconnected" ? `${conn.label} is disconnected` : null);
function renderBanner() {
  $("agent-fab").classList.toggle("disconnected", conn.at == "disconnected" && conn.shown);
  const isDisc = conn.at == "disconnected" && conn.shown && !conn.dismissed;
  const isRe = conn.at == "reconnected";
  if (!isDisc && !isRe) {
    banner.hidden = true;
    banner.className = "agent-banner";
    banner.textContent = "";
    return;
  }
  const label = conn.at == "disconnected" || conn.at == "reconnected" ? conn.label : "";
  banner.hidden = false;
  banner.className = `agent-banner ${isDisc ? "disconnected" : "reconnected"}`;
  banner.textContent = "";
  const dot = document.createElement("span");
  dot.className = "b-dot";
  dot.setAttribute("aria-hidden", "true");
  const body = document.createElement("span");
  body.className = "b-body";
  const title = document.createElement("span");
  title.className = "b-title";
  const updating = conn.at == "disconnected" && conn.updating;
  title.textContent = updating ? `Updating ${label} connection…` : isDisc ? `Disconnected from ${label}` : `Reconnected to ${label}`;
  body.append(title);
  if (isDisc && !updating) {
    const detail = document.createElement("span");
    detail.className = "b-detail";
    if (hasEmbeddedModels) {
      detail.textContent = "Waiting to reconnect. Switch models above to use another agent.";
    } else {
      detail.append("Waiting to reconnect, or ");
      const link = document.createElement("a");
      link.href = "#settings";
      link.textContent = "add an LLM provider key";
      detail.append(link, ".");
    }
    body.append(detail);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "b-close";
  close.textContent = "×";
  close.setAttribute("aria-label", "Dismiss");
  close.addEventListener("click", () => syncConnection({ t: "dismiss" }));
  banner.append(dot, body, close);
}
function syncConnection(ev: ConnectionEvent) {
  const res = connectionStep(conn, ev);
  conn = res.state;
  if (res.effect?.t == "cancel-clear") {
    clearTimeout(connTimer);
    connTimer = 0;
  } else if (res.effect) {
    const next = res.effect.t == "schedule-show" ? ({ t: "show" } as const) : ({ t: "reconnected-timeout" } as const);
    clearTimeout(connTimer);
    connTimer = window.setTimeout(
      () => {
        connTimer = 0;
        syncConnection(next);
      },
      res.effect.t == "schedule-show" ? ms(res.effect.after) : RECONNECTED_MS
    );
  }
  renderBanner();
}
/** Why a message can't go by this path now (send-gate.ts), or null if it can. */
const gate = (path: SendPath, text: string) =>
  sends.locked()
    ? "Check sign-in first."
    : canSend(path, { off, disconnected: disconnectedReason(), reading: att.reading, text, files: att.files.length });
/** Why Send can't send right now, or null if it can. */
const blocker = () => gate("box", input.value);
let lastSendDisabled = "";
let lastSendTitle = "";
let lastFabBusy: boolean | null = null;
/** Updates only the Send button's disabled state and tooltip (called on every keystroke without scanning `log.items`). */
function renderSend(busy = log.busy || talk.sending(), disc = disconnectedReason()) {
  const why = off ?? disc ?? blocker();
  const disabled = String(!!why);
  const title = why ?? (busy && steerable && !service ? "Steer (Enter): into this turn, now" : "Send (Enter)");
  if (disabled != lastSendDisabled) {
    lastSendDisabled = disabled;
    send.setAttribute("aria-disabled", disabled);
  }
  if (title != lastSendTitle) {
    lastSendTitle = title;
    send.title = title;
  }
}
function renderBusy() {
  sends.render();
  busyChanged();
  // At work: as the server says, or a message of this tab's on its way to it.
  const busy = log.busy || talk.sending();
  // (The Connect card waits for no answer of a turn's: a closed pane stays closed.)
  const askingIds = log.items.flatMap((it) => (it.kind == "tool" && it.status == "asking" && it.id != CONNECT_CARD ? [it.id] : []));
  const asking = askingIds.length > 0;
  const nextBlocked = blockedStep(blocked, { t: "sync", asking: askingIds, open: !!window.ergaAgent?.open() });
  blocked = nextBlocked.state;
  if (nextBlocked.expand) window.ergaAgent?.show(true, { focus: false, persist: false });
  const disc = disconnectedReason();
  // The button is always Send, never Stop: a second click of a double-click meets an empty box, and does nothing. A
  // message typed while the agent works steers its turn at once (ask), or is refused: it never waits for the turn's end.
  renderSend(busy, disc);
  if (busy != lastFabBusy) {
    lastFabBusy = busy;
    $("agent-fab").classList.toggle("busy", busy);
  }
  const placeholder = off
    ? service
      ? serviceSignIn
        ? "Connect to start"
        : `${service.adapter.name} is unavailable`
      : "The agent is off"
    : disc
      ? disc
      : busy && !service
        ? steerable
          ? "Steer the agent's turn…"
          : "This agent can't be steered during a turn"
        : service
          ? `Ask ${service.adapter.name}…`
          : "Ask the agent…";
  // (Drawn again only when it changed: the key field below it keeps what's typed.)
  // (Not signed in at the service: its Connect card says so, in the log.)
  if (off && !serviceSignIn) {
    const offKey = serviceRetry ? `${off}\nretry` : off;
    if (hint.dataset.off != offKey || hint.hidden) {
      showHint(off, true);
      hint.dataset.off = offKey;
      if (serviceRetry) {
        // Fixed where it shows: no reload. The button is off while it asks, so a second press asks nothing twice.
        hint.textContent = "";
        const again = document.createElement("button");
        again.type = "button";
        again.textContent = "Try again";
        again.addEventListener("click", () => {
          again.disabled = true;
          void service?.load().finally(() => (again.disabled = false));
        });
        hint.append(`${off}. `, again, ".");
      }
    }
    if (!service) noKeyLinks();
  } else if (hint.dataset.off) hideHint();
  voice?.sync({ placeholder, busy, asking, off: off ?? disc, readingFiles: att.reading, files: att.files.length });
}

/**
 * The agent is off for want of a key (none it can use, or one this server can't open): the panel says so, with two
 * links. "add an LLM provider key" opens Settings (client/agent/settings-dialog.ts), where the person pastes their own;
 * "connect your own agent" opens Connect an agent (client/common/connect-dialog.ts), as the menu's last row does.
 */
function noKeyLinks() {
  if (!off || !/API key/.test(off) || hint.querySelector(".agent-no-key")) return;
  hint.textContent = "";
  hint.insertAdjacentHTML(
    "beforeend",
    `<span class="agent-no-key">To enable the agent, <a href="#settings">add an LLM provider key</a>. Or <a href="#connect" class="agent-connect-link">connect your own agent</a>.</span>`
  );
  hint.querySelector(".agent-connect-link")!.addEventListener("click", (e) => {
    e.preventDefault();
    window.dispatchEvent(new Event(CONNECT_AGENT));
  });
}

/** Sends a message, with the tab's own id for it (sends.ts): Try again sends it again with the same id. */
function ask(text: string, ctx: string | null, files: Attachment[] = []) {
  const id = crypto.randomUUID();
  if (service) {
    if (files.length) showHint("File attachments aren't sent to external agent services yet.");
    const target = activeThread;
    const post = () => {
      if (target !== activeThread || !service) return talk.failed(id, "The conversation changed");
      void service
        .send(text, ctx, id)
        .catch(() => undefined)
        .then((err) => {
          if (err === undefined) talk.unconfirmed(id);
          else if (err) talk.failed(id, err);
          renderBusy();
        });
    };
    talk.pending(id, text, undefined, post);
    post();
    renderBusy();
    return;
  }
  const body = { text, context: ctx, files, id, page: feedbackContext() };
  const original = { thread: activeThread ?? "embedded", choice, first: log.items[0]?.at ?? null };
  // A message during a turn steers it. A retry after sign-in must stay an ordinary send,
  // even when a later turn began before the person returned.
  let steer = log.busy || talk.awaiting();
  talk.pending(
    id,
    text,
    fileRefs(files),
    (recover) => {
      steer = !recover && log.busy;
      void sends.send(body, original, steer, recover);
      renderBusy();
    },
    () => steer
  );
  begin();
  void sends.send(body, original, steer, false);
  renderBusy();
}
function sendPrompt(text: string, clearInput = false): boolean {
  const files = att.files;
  const why = gate("box", text);
  if (why || (!text && !files.length)) {
    // Off or disconnected: surface the panel's status directly.
    if (off) {
      delete hint.dataset.off;
      renderBusy();
    } else if (disconnectedReason()) {
      syncConnection({ t: "remind" });
    } else showHint(why ?? "Type a message to send it.");
    return false;
  }
  let ctx: string | null;
  try {
    ctx = context();
  } catch {
    showHint("Couldn’t prepare the message. Your draft is still here.", false, true);
    return false;
  }
  if (service) ask(text, ctx, files);
  if (clearInput) {
    voice?.manualSend();
    input.value = "";
  }
  draft({ t: "typed", text: input.value });
  att.clear();
  if (clearInput) sizeInput();
  if (!service) ask(text, ctx, files);
  else renderSend();
  return true;
}
function sendNow() {
  if (!sendPrompt(input.value.trim(), true)) input.focus();
}

// The box sizes itself with field-sizing: content, and its wrapper eases to the new height (as in the editor).
const field = $("agent-field");
const fieldSizing = CSS.supports("field-sizing", "content");
function sizeInput() {
  if (!fieldSizing) {
    if (!input.value) input.style.height = "";
    else {
      input.style.height = "auto";
      input.style.height = input.scrollHeight + 2 + "px";
    }
  }
  renderSend();
}
// Persistent Voice Mode (client/agent/voice.ts): waveform button, Google's transcription (else Web Speech), turns, and queue.
voice = mountVoice({
  form: $("agent-form"),
  field,
  input,
  sendBtn: send,
  send: (text) => {
    sendPrompt(text);
  },
  onInput: (committed) => {
    draft({ t: "typed", text: committed ?? "" });
    sizeInput();
  },
  hint: (text, sticky, error) => {
    showHint(text, sticky, error);
    if (sticky) hint.dataset.voice = "1";
  },
  clearVoiceHint: () => {
    if (hint.dataset.voice) hideHint();
  },
  lastReply: () => [...$("agent-log").querySelectorAll(".msg-assistant")].at(-1)?.textContent ?? "",
});

// (In the next frame, not in the observer's own call: the wrapper's height changes the log's, which has an observer too
// (agent-chat.ts), and a size that an observer's call changes gives the window an error event, "ResizeObserver loop
// completed with undelivered notifications", in every browser.)
new ResizeObserver(() =>
  requestAnimationFrame(() => {
    const h = Math.ceil(input.getBoundingClientRect().height);
    if (h) field.style.height = h + "px";
  })
).observe(input);

// A message half typed is its session's own: this person's thread with one agent, on this document (draftStep,
// client/common/agent-panel.ts). Writes to localStorage coalesce via shared/coalesce.ts so rapid typing never triggers
// per-keystroke synchronous storage writes or cross-tab storage event storms, flushing immediately on blur, hide, send,
// or thread switch.
const DRAFTS = draftScope(DOC, $("agent").dataset.person ?? "");
const pendingDrafts = new Map<string, string | null>();
const draftWriter = createCoalescer({
  debounceMs: COALESCE_DEBOUNCE_MS,
  maxWaitMs: COALESCE_MAX_WAIT_MS,
  immediate: () => document.hidden,
  write: () => {
    for (const [k, v] of pendingDrafts) store.set(k, v);
    pendingDrafts.clear();
  },
});
const flushDrafts = () => void draftWriter.flush();
window.addEventListener("pagehide", flushDrafts);
window.addEventListener("blur", flushDrafts);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) flushDrafts();
});
let drafted: DraftState = null;
function draft(ev: DraftEvent) {
  const r = draftStep(drafted, ev);
  drafted = r.state;
  for (const e of r.effects) {
    if (e.t == "keep") {
      pendingDrafts.set(e.key, e.text);
      draftWriter.dirty(ev.t != "typed" || !e.text);
    } else {
      input.value = e.text;
      sizeInput();
      voice?.inputEdited(e.text);
    }
  }
}
input.addEventListener("input", () => {
  if (voice?.writing) return;
  if (!hint.hidden && !hint.classList.contains("sticky")) hideHint();
  sizeInput();
  draft({ t: "typed", text: input.value });
  voice?.inputEdited(input.value);
});
window.addEventListener("storage", (e) => {
  if (e.storageArea == localStorage && e.key) {
    pendingDrafts.delete(e.key);
    draft({ t: "kept", key: e.key, text: e.newValue });
  }
});
input.addEventListener("keydown", (e) => {
  if (e.key == "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendNow();
  }
});
$("agent-form").addEventListener("submit", (e) => {
  e.preventDefault();
  sendNow();
});
// The second click of a double-click on Send does nothing: the first one sent the message, and the box is empty.
send.addEventListener("click", (e) => {
  if (e.detail > 1) e.preventDefault();
});
stopBtn.addEventListener("click", () => service?.cancel());
// New conversation (the +, and the row of a service's menu): a conversation with messages asks first, in a dialog over
// the panel (#agent-ask), and says whether this one can be opened again. The focus stays in it: Enter on its button
// starts it; Cancel, Esc, a click on the dimmed panel, or a click or the focus anywhere else keeps the conversation.
const askEl = $("agent-ask"),
  resetBtn = $("agent-reset");
let newAsk: NewAsk = "idle";
function newConversation(ev: NewAskEvent) {
  const res = newAskStep(newAsk, ev);
  newAsk = res.state;
  askEl.hidden = newAsk == "idle";
  if (newAsk == "asking") {
    // (Only a service keeps a list, and only of the conversations that it has.)
    const kept = serviceRuns.some((r) => r.threadRef == serviceThread);
    $("agent-ask-q").textContent =
      `Start a new conversation? This one ${kept ? "stays under Recent conversations" : "can't be opened again"}.`;
    askEl.querySelector<HTMLElement>(".go")!.focus();
  }
  if (!res.start) return;
  voice?.resetConversation();
  if (service) service.reset();
  else {
    const failed = () => showHint("Couldn't start a new conversation.");
    call("/api/agent/conversation", { method: "DELETE" }).then((r) => {
      if (!r.ok) failed();
    }, failed);
  }
  // (A finger's tap opens no keyboard: the focus stays on the +, not in the question that went.)
  (matchMedia("(pointer: coarse)").matches ? resetBtn : input).focus();
}
function askNewConversation() {
  if (disconnectedReason()) return syncConnection({ t: "remind" });
  newConversation({ t: "new", empty: !log.items.length && !$("agent-log").querySelector(".msg-user") });
}
resetBtn.addEventListener("click", askNewConversation);
askEl.addEventListener("click", (e) => {
  const at = e.target as Element,
    button = at.closest("button");
  // (A click on the dimmed panel cancels; one in the dialog, off its buttons, does nothing.)
  if (!button && at != askEl) return;
  const go = !!button?.classList.contains("go");
  newConversation({ t: go ? "confirm" : "cancel" });
  if (!go) resetBtn.focus();
});
askEl.addEventListener("keydown", (e) => {
  if (e.key != "Tab") return;
  // The focus stays in the dialog: Tab goes from one of its two buttons to the other.
  e.preventDefault();
  askEl.querySelector<HTMLElement>(document.activeElement?.classList.contains("go") ? ".cancel" : ".go")!.focus();
});
for (const type of ["pointerdown", "focusin"])
  document.addEventListener(
    type,
    (e) => {
      if (newAsk == "asking" && !askEl.contains(e.target as Node)) newConversation({ t: "cancel" });
    },
    true
  );
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key != "Escape" || newAsk == "idle") return;
    // The question closes, not the panel (client/inline/agent-toggle.ts; the editor leaves it the key: client/shell/main.ts).
    e.preventDefault();
    e.stopPropagation();
    newConversation({ t: "cancel" });
    resetBtn.focus();
  },
  true
);
window.addEventListener("erga:agent-shown", (e) => {
  talk.follow(true);
  if ((e as CustomEvent<{ focus?: boolean }>).detail?.focus !== false) input.focus();
  window.ergaAlerts?.end(TURN_FAILED);
});

let activeThread: string | null = null;
/** The panel is on `thread` (null: not known yet): its box shows what was typed for it. */
function onThread(thread: string | null) {
  activeThread = thread;
  if (!thread) return;
  flushDrafts();
  $("agent").dataset.thread = thread;
  draft({ t: "session", key: DRAFTS + thread, box: input.value, kept: store.get(DRAFTS + thread) });
}
// (The thread of the tab's last page, until the server says: client/inline/agent-toggle.ts.)
onThread($("agent").dataset.thread || null);
/** Forgets what was typed for the threads that ended, by the menu that the server answered with. */
function sweepDrafts(options: readonly PickerOption[]) {
  const agents = options.filter((o) => o.group == "local").map((o) => o.id);
  for (const t of endedThreads(draftThreads(DRAFTS), activeThread ?? "", agents)) draft({ t: "ended", key: DRAFTS + t });
}

/** The log `l`, drawn: at `at` (another thread's place), else at the panel's place. */
function swapLog(l: Log, at?: Place) {
  log.items = l.items;
  log.busy = l.busy;
  log.undoable = l.undoable;
  talk.render(at);
}

/**
 * Where each thread was read to on this page, as the panel left it for another. Back on it, there again: a connected
 * agent's bridge that comes back (35 s to minutes after a restart) shows a thread of its own first, then the thread.
 */
const places = new Map<string, Place>();

function updateThreadChrome(choice?: string | null, label?: string | null, disconnected = false) {
  const isLocal = isLocalChoiceId(choice);
  const head = $("agent").querySelector(".agent-head");
  head?.classList.toggle("is-local", isLocal);
  head?.classList.toggle("is-disconnected", isLocal && disconnected);
  const logEl = $("agent-log");
  if (isLocal && label && !disconnected) logEl.dataset.threadNote = `Connected to ${label} · New thread`;
  else delete logEl.dataset.threadNote;
}

function applyThreadState(
  nextThread: string | undefined,
  nextLog: Log | undefined,
  choice?: string | null,
  label?: string | null,
  disconnected = false
) {
  const target = nextThread ?? activeThread ?? "embedded";
  const res = threadEventStep(activeThread, { t: "sync", thread: target });
  const switched = res.effect.action == "swap" && res.effect.switched;
  if (switched && activeThread) places.set(activeThread, talk.kept());
  onThread(res.thread);
  if (switched) {
    blocked = IDLE_BLOCKED;
    talk.clearPending();
    if (!hint.dataset.off && !hint.dataset.voice) hideHint();
    turn?.facts(null);
    void readUndo();
  }
  updateThreadChrome(choice, label, disconnected);
  if (nextLog) {
    if (switched) wasBusy = nextLog.busy;
    swapLog(nextLog, switched ? (res.thread && places.get(res.thread)) || END : undefined);
  }
}

// Which agent the panel talks to: the menu in its head (agent-picker.ts), with the connected local agents and the
// built-in models. A choice there, or a Disconnect, asks the server, and the panel shows what it answers.
const picker = mountPicker({
  slot: $("agent-model"),
  card: $("agent").querySelector<HTMLElement>(".agent-card")!,
  working: () => log.busy,
  pick: (o) =>
    void change("model", o, "Couldn't switch models.", () => (log.busy ? `${o.label}: from your next message` : `Switched to ${o.label}`)),
  disconnect(o) {
    const inView = o.id == choice;
    const past = o.disconnected ? "Removed" : o.attached ? "Detached" : "Disconnected";
    const fail = o.attached ? "detach" : "disconnect";
    void change(
      "disconnect",
      o,
      `Couldn't ${fail} ${o.label}.`,
      (r) => `${past} ${o.label}.${inView && r.model ? ` Now using ${r.model}.` : ""}`
    );
  },
  connect: () => window.dispatchEvent(new Event(CONNECT_AGENT)),
  pickRun: (ref) => void service?.selectThread(ref),
  newRun: askNewConversation,
});
function renderServicePicker() {
  if (!service) return;
  picker.render({
    label: service.adapter.name,
    choice: null,
    options: [],
    service: { name: service.adapter.name, runs: serviceRuns, current: serviceThread },
  });
}
/** The option in use, and the connected agents of the menu (null: not drawn yet): a new one connected just now. */
let choice: string | null = null,
  locals: string[] | null = null;
function renderModel(m: AgentState | null) {
  const options = m?.enabled ? (m.models ?? []) : [];
  hasEmbeddedModels = options.some((o) => o.group != "local");
  choice = m?.enabled ? (m.choice ?? null) : null;
  picker.render({ label: m?.enabled ? (m.model ?? "") : "off", choice, options });
  const now = options.filter((o) => o.group == "local" && !o.disconnected).map((o) => o.id);
  // (Connect an agent, if it is open, closes: client/common/connect-dialog.ts.)
  if (locals && now.some((id) => !locals!.includes(id))) window.dispatchEvent(new Event(AGENT_CONNECTED));
  locals = now;
}
/** The panel as the server's state `m` has it: the menu, the notice of a dropped agent, the thread and its conversation. */
function applyState(m: Partial<AgentState>) {
  if (!sends.accept(m)) return;
  const on = m.enabled !== false;
  if (m.log) phase = panelStep(phase, { t: "loaded" }).state;
  loader.supersede(phase == "as-left" && !m.log);
  off = on ? null : `The agent is off: ${m.reason ?? "the server did not start it"}.`;
  steerable = on && !!m.steer;
  renderModel(on ? { ...m, enabled: true } : null);
  syncConnection(connectionSync(m));
  applyThreadState(on ? m.thread : "embedded", m.log, on ? m.choice : null, on ? m.model : null, on && !!m.disconnected);
  if (!on || m.models) sweepDrafts(on ? m.models! : []);
  window.dispatchEvent(new Event("erga:agent-state"));
  renderBusy();
}
/** Asks the server to switch to `o` or to disconnect it, and shows the panel as it answers, with a line that says so. */
async function change(what: "model" | "disconnect", o: PickerOption, failed: string, done: (r: AgentState) => string) {
  const r = (await call(`/api/agent/${what}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: o.id }),
  })
    .then((r) => r.json())
    .catch(() => ({ ok: false }))) as AgentState & { ok: boolean };
  if (!r.ok) return showHint(failed);
  applyState(r);
  // (Off, with its last agent gone: the panel's own line says how to turn it on.)
  if (r.enabled !== false) showHint(done(r));
}

/** The conversation in the panel: as the tab's last page left it, until load() reads it. */
let phase: PanelPhase = "as-left";
// Events heard: one that comes while load() asks for the conversation may be newer than its answer, so load() asks again (up to 5 times).
let heard = 0;
const loader = createAgentLoader({
  call,
  isService: () => !!service,
  heard: () => heard,
  async onService(a, signal) {
    if (!sends.accept(a)) return;
    events.stop();
    syncConnection({ t: "sync", choice: null, label: null, disconnected: false });
    updateThreadChrome(null, null, false);
    showLogo(a.logo ?? null);
    showName(a.service!.name);
    const nextKey = serviceKeyOf(a);
    if (!service || serviceKey != nextKey) {
      service?.destroy();
      off = "Connecting to the agent…";
      serviceKey = nextKey;
      serviceSignIn = null;
      serviceRetry = false;
      serviceRuns = [];
      serviceThread = null;
      stopBtn.hidden = true;
      service = servicePanel(
        createServiceAdapter(a.service!.kind, a.service!.url, a.service!.name),
        DOC,
        {
          items(items, busy) {
            wasBusy = busy;
            swapLog({ items, busy, undoable: 0 });
            renderBusy();
          },
          apply(ev) {
            talk.apply(ev);
            if (ev.t != "text" && ev.t != "thinking") renderBusy();
            if (ev.t == "error" && !document.body.classList.contains("agent-open"))
              window.ergaAlerts?.raise(
                {
                  key: TURN_FAILED,
                  kind: "error",
                  source: "agent",
                  title: `${service?.adapter.name ?? "Your agent"} stopped`,
                  detail: ev.text,
                  actions: [{ id: "show", label: "Show" }],
                },
                (action) => {
                  if (action == "show") window.ergaAgent?.show(true);
                }
              );
            if (ev.t == "tool" && ev.status != "running") window.dispatchEvent(new Event("erga:agent-tool"));
          },
          off(reason, signIn, retry) {
            off = reason;
            serviceSignIn = signIn ?? null;
            serviceRetry = retry;
            renderBusy();
          },
          runs(list, current, scope) {
            serviceRuns = list;
            serviceThread = current;
            talk.serviceScope(scope);
            if (scope) onThread(`service:${scope}`);
            else {
              flushDrafts();
              drafted = null;
              onThread(null);
              input.value = "";
              sizeInput();
            }
            renderServicePicker();
          },
          activeRun(runId) {
            stopBtn.hidden = !runId;
          },
          open: openServiceWindow,
        },
        a.service!
      );
    }
    renderServicePicker();
    await service.load();
    if (signal.aborted) return;
    phase = panelStep(phase, { t: "loaded" }).state;
    window.dispatchEvent(new Event("erga:agent-state"));
    renderBusy();
  },
  onState(a, l) {
    if (!sends.accept(a)) return;
    if (service) {
      service.destroy();
      service = null;
      serviceKey = "";
      serviceSignIn = null;
      serviceRetry = false;
      serviceRuns = [];
      serviceThread = null;
      stopBtn.hidden = true;
    }
    showLogo(a.logo ?? null);
    showName(null);
    off = a.enabled ? null : `The agent is off: ${a.reason ?? "the server did not start it"}.`;
    steerable = a.enabled && !!a.steer;
    // The editor's buttons that ask the agent (an alert's fix: client/shell/alerts.ts) follow its state.
    window.dispatchEvent(new Event("erga:agent-state"));
    renderModel(a);
    syncConnection(connectionSync(a));
    applyThreadState(a.thread, l, a.enabled ? a.choice : null, a.enabled ? a.model : null, !!a.disconnected);
    // (Off may be the server out of reach: only its own menu says that an agent left.)
    if (a.enabled && a.models) sweepDrafts(a.models);
    phase = panelStep(phase, { t: "loaded" }).state;
    renderBusy();
  },
});
const load = (tries = 0, fresh = false) => (sends.paused() ? undefined : loader.load(tries, fresh));

// The agent's events, to this person only; a reconnect reads the whole conversation again. They come over a
// WebSocket, not an EventSource: over HTTP/1.1 an EventSource holds one of the browser's six connections to the host
// while the page is open, and with a few tabs open every later request waits. A socket that closes (the server
// restarts) is made again, a little later each time.
const events = liveSocket({
  name: "agent",
  path: inThread("/api/agent/events"),
  ping: true,
  up: () => void load(),
  message(e) {
    if (service || sends.paused()) return;
    let m: { type?: string; ev?: LogEvent; id?: string; reason?: string } & Partial<AgentState>;
    try {
      m = JSON.parse(String(e.data));
    } catch {
      return;
    }
    // The model or connected local agent changed (a bridge connected/disconnected, or switched in another tab).
    if (m.type == "model") {
      heard++;
      applyState(m);
    }
    // (An unconfirmed steer, refused late.)
    const refusal = steerRefusal(m, activeThread);
    if (refusal) talk.failed(refusal.id, refusal.reason);
    if (m.type == "log" && m.log) {
      heard++;
      const step = threadEventStep(activeThread, { t: "log", thread: m.thread });
      if (step.effect.action == "resync") {
        void load();
        return;
      }
      onThread(step.thread);
      swapLog(m.log);
      renderBusy();
    }
    if (m.type == "agent" && m.ev) {
      if (m.ev.t == "reset" && !sends.accept({ enabled: false })) return;
      heard++;
      // A new conversation: what was typed for the old one goes with it.
      const ended = m.thread ?? activeThread;
      if (m.ev.t == "reset" && ended) draft({ t: "ended", key: DRAFTS + ended });
      const step = threadEventStep(activeThread, { t: "agent", thread: m.thread });
      if (step.effect.action == "resync") {
        void load();
        return;
      }
      onThread(step.thread);
      talk.apply(m.ev);
      if (m.ev.t != "text" && m.ev.t != "thinking") renderBusy();
      // The agent stopped on an error, with its panel closed: in the editor, an alert says so (client/shell/alerts.ts).
      if (m.ev.t == "error" && !document.body.classList.contains("agent-open"))
        window.ergaAlerts?.raise(
          {
            key: TURN_FAILED,
            kind: "error",
            source: "agent",
            title: "Your agent stopped",
            detail: m.ev.text,
            actions: [{ id: "show", label: "Show" }],
          },
          (action) => {
            if (action == "show") window.ergaAgent?.show(true);
          }
        );
      // A tool call done: the document open may have changed (Undo's count).
      if (m.ev.t == "tool" && m.ev.status != "running") window.dispatchEvent(new Event("erga:agent-tool"));
    }
  },
});
// The start. The socket's opening reads the conversation (`up`): what the agent did before the socket heard it.
// With the panel closed, that is the one read, and it waits until the page has loaded and the browser is idle, or
// until the panel opens: the page never waits for a panel nobody looks at. With the panel open, the conversation is
// read at once too; the socket still waits for the idle browser, so the editor's own sockets connect first (a browser
// opens its sockets to one host one at a time).
let begun = false;
function begin() {
  if (begun || service || sends.paused()) return;
  begun = true;
  events.start();
}
/** The service's settings in `a`, as one text; "": no service. */
const serviceKeyOf = (a: AgentState) => (a.service ? [a.service.kind, a.service.url, a.service.name, a.service.connect].join("\n") : "");
// The person is back at the tab: an admin's change to the service's settings shows now, with no reload (asked only
// of a service's pane, or one that is off); else a pane that waits for the service asks it again.
const serviceAgain = async () => {
  if (sends.paused() || (!service && !off)) return;
  const a = await call("/api/agent?fresh")
    .then((r) => r.json() as Promise<AgentState>)
    .catch(() => null);
  if (a && serviceKeyOf(a) != serviceKey) void load(0, true);
  else if (service && (serviceSignIn || serviceRetry)) void service.load();
};
window.addEventListener("focus", serviceAgain);
window.addEventListener("online", serviceAgain);
if (document.body.classList.contains("agent-open")) void load();
else
  new MutationObserver((_, o) => {
    if (!document.body.classList.contains("agent-open")) return;
    o.disconnect();
    begin();
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
{
  const idle = () => (window.requestIdleCallback ?? setTimeout)(begin);
  if (document.readyState == "complete") idle();
  else addEventListener("load", idle, { once: true });
}

// The panel as this page leaves it, for the tab's next page: client/inline/agent-toggle.ts draws it there before the
// page paints, so the conversation doesn't empty and come back from page to page. Until this page has loaded the
// conversation, its panel shows the tab's copy, which stays as it is (client/common/agent-panel.ts).
window.addEventListener("pagehide", () => {
  loader.dispose();
  // A snapshot keyed by Erga login alone cannot prove the service account on the next page.
  if (service) {
    service.destroy();
    savePanel({ drawn: null });
    return;
  }
  if (sends.locked()) return;
  const l = $("agent-log"),
    model = $("agent-model");
  const { save } = panelStep(phase, {
    t: "leave",
    drawn: {
      person: $("agent").dataset.person ?? "",
      doc: DOC,
      log: talk.drawn(),
      times: l.style.getPropertyValue("--time-w"),
      model: model.innerHTML,
      thread: activeThread ?? undefined,
      ...talk.kept(),
    },
  });
  if (save) savePanel({ drawn: save });
});

// Draft text already has a person and thread (draftScope), so the generic live field snapshot
// skips the box. Bind its files to that person too. Never persist a failed send's files here.
interface Kept {
  person: string;
  files: Attachment[];
}
live((l) => {
  l.hold(() => (voice?.armed ? "Voice Mode is on" : att.reading ? "files are being read" : null));
  // (By hand too, where the editor's shell is: it keeps its page by hand already. Elsewhere, an admin page's fields show
  // the server's state, and a reload by hand that kept them would show the old ones.)
  l.keep("agent", (): Kept => ({ person: $("agent").dataset.person!, files: sends.locked() ? [] : att.files }), {
    everyReload: () => window.ergaPage != null,
  });
});
const back = restoredFor<Kept>("agent");
if (back?.files.length && back.person == $("agent").dataset.person) att.restore(back.files);

// ---------------------------------------------------------------- the document open

// Undo takes back the agent's last change to the document open (one tool call), whoever has typed since: your own ⌘Z
// never undoes the agent's edits. Redo puts back what Undo took back, until the agent changes the document again. The
// document's host keeps each person's agent's changes (document/api/host.ts).
const undoBtn = $("agent-undo") as HTMLButtonElement,
  redoBtn = $("agent-redo") as HTMLButtonElement;
let undoable = 0,
  redoable = 0;
function renderUndo() {
  const why = !undoable ? "Your agent hasn't changed this document since it opened" : null;
  undoBtn.setAttribute("aria-disabled", String(!!why));
  undoBtn.dataset.tip = why ?? `Undo the agent's last change (${undoable} to go)`;
  const whyNot = !redoable ? "Nothing to redo" : null;
  redoBtn.setAttribute("aria-disabled", String(!!whyNot));
  redoBtn.dataset.tip = whyNot ?? `Redo the agent's last undone change (${redoable} to go)`;
}
async function readUndo() {
  if (!BASE) return;
  const a = (await fetch(`${BASE}${asUser("/api/undo")}`).then(
    (r) => (r.ok ? r.json() : null),
    () => null
  )) as { count?: number; redo?: number; turn?: TurnFacts | null } | null;
  undoable = a?.count ?? 0;
  redoable = a?.redo ?? 0;
  renderUndo();
  turn?.facts(a?.turn ?? null);
}
undoBtn.hidden = redoBtn.hidden = !BASE;
if (BASE) {
  const wire = (btn: HTMLButtonElement, which: "undo" | "redo", count: () => number) =>
    btn.addEventListener("click", async () => {
      if (!count()) {
        showHint(btn.dataset.tip ?? "");
        return;
      }
      const r = await fetch(`${BASE}${asUser(`/api/${which}`)}`, { method: "POST" }).catch(() => null);
      // (It can't now: another agent edits the document's source, say. The document says why.)
      const why = r?.ok ? ((await r.json().catch(() => null)) as { why?: string } | null)?.why : null;
      if (!r?.ok || why) showHint(why ?? `Couldn't ${which} the agent's change. Try again.`);
      void readUndo();
    });
  wire(undoBtn, "undo", () => undoable);
  wire(redoBtn, "redo", () => redoable);
  // After each of the agent's tool calls, and as the panel opens. The first time: when the conversation is in
  // (busyChanged), one request, which also has a turn that ended while the page loaded.
  window.addEventListener("erga:agent-tool", () => void readUndo());
  window.addEventListener("erga:agent-shown", () => void readUndo());
}

// ---------------------------------------------------------------- for the editor

declare global {
  interface Window {
    /** The panel, for the editor's own "Fix with agent" buttons (client/shell/). */
    ergaAgentPanel?: {
      ask(text: string, context: string | null): void;
      readonly off: string | null;
      readonly busy: boolean;
      readonly unsent: boolean;
    };
  }
}
window.ergaAgentPanel = {
  ask: (text, ctx) => {
    window.ergaAgent?.show(true);
    const why = gate("editor", text);
    if (why && why == disconnectedReason()) syncConnection({ t: "remind" });
    else if (why) showHint(why, why == off);
    else ask(text, ctx ?? context());
  },
  get off() {
    return off ?? disconnectedReason();
  },
  get unsent() {
    return talk.unsent();
  },
  get busy() {
    return log.busy;
  },
};

mountDialogs();
window.addEventListener("erga:agent-keys", () => void load(0, true));
