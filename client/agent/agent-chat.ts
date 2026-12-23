// The agent panel's conversation, as both agents' panels draw it: the
// editor's and the admin's, on every admin page.
// It renders the transcript into the panel's log, keeps it
// following the agent's output as a terminal does, and shows a message the
// moment it's sent, dimmed until the agent's host echoes it back (or with
// "Not sent" and a way to try again, or "Delivery unconfirmed"): sends.ts has each message's states. The
// styles are style.css's (.agent-log, .msg-*), so both panels look the same.
//
// While the agent works and the log's last line does not show it (contracts/http/agent-log.ts, showsWork), the log ends with
// "Working…": from the moment a message is sent, before the server has it, until the answer's first word, its first
// call, or its failure.
//
// Long transcripts (transcript-window.ts) omit folded steps and mount only the visible viewport window + overscan as
// direct children of `#agent-log` with top/bottom spacers, keeping DOM size, typing latency, scroll frame times,
// streaming updates, and `sessionStorage` snapshots O(visible window) regardless of total conversation length.

import {
  asked,
  emptyLog,
  endOf,
  lastLine,
  reduce,
  showsWork,
  type Log,
  type LogEvent,
  type LogItem,
  type Waiting,
} from "../../contracts/http/agent-log";
import type { FileRef } from "../../shared/attach";
import { fileChip } from "./attach-ui";
import { sendStep, type SendEvent, type SendState } from "./sends";
import { esc } from "../../shared/html";
import { markdown } from "../../shared/browser/markdown";
import {
  BOTTOM_PX,
  buildRows,
  computeOffsets,
  computeWindow,
  DRAWN_MAX_ROWS,
  followStep,
  GAP_PX,
  initialFollow,
  WINDOW_THRESHOLD,
  type FollowEvent,
  type FollowState,
  type LayoutMetrics,
  type RowSpec,
  type WindowRange,
} from "./transcript-window";

/** Provider diagnostics sometimes include request headers, credentials or signed links. */
export const safeReason = (text: string) =>
  text
    .replace(/(https?:\/\/)(?:[^/\s]+@)?([^?#\s]+)[?#]\S+/gi, "$1$2?[hidden]")
    .replace(/(https?:\/\/)[^/\s]+@/gi, "$1[hidden]@")
    .replace(/((?:authorization|cookie|api[-_ ]?key|access[-_ ]?token|password|secret|token)["']?\s*[:=]\s*)[^\r\n]+/gi, "$1[hidden]")
    .replace(/\b(?:(?:Bearer|Basic)\s+\S+|(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]{8,})/gi, "[hidden]");
const details = (reason: string) => `<details class="agent-detail"><summary>Details</summary>${esc(safeReason(reason))}</details>`;

/** A message that the agent may not have, or doesn't: it has not stopped (agents/person/waiting.ts, service-panel.ts). */
const undelivered = (text: string) =>
  / (?:may not have (?:read )?|was disconnected before it got |didn't get )your last message[.:]/.test(text);
export const errorTitle = (text: string, name = "Your agent") =>
  undelivered(text) ? "Check your last message" : text.startsWith("Couldn't stop ") ? `${name} is still working` : `${name} stopped`;

/** Keep the next action visible, with long provider diagnostics under Details. */
export function errorLine(reason: string) {
  const text = safeReason(reason);
  if (undelivered(text)) return esc(text);
  const instruction = /(?:Check the API key and its account|Erga sent a request that|Say "go on" to )/.exec(text);
  if (
    /^(Couldn't stop |Your agent used |The agent stopped after |The model declined |The model's answer |The connection to the model )/.test(
      text
    ) ||
    (instruction && text.length < 100)
  )
    return esc(text);
  if (instruction) return esc(text.slice(instruction.index)) + details(text.slice(0, instruction.index).trim());
  return "The agent stopped. Check its last step before trying again." + details(text);
}

/**
 * A tool call's line, as HTML: what it does, its file, its detail and its picture. A call with no verb of its own
 * shows its name, which an agent service or an outside agent chose, as do its file, detail and picture: each one is
 * escaped (tests/unit/client/agent-chat.test.ts).
 */
export function toolLine(
  item: Extract<LogItem, { kind: "tool" }>,
  verbs: Record<string, [string, string]>,
  opts: { imageAlt?: string; externalTip?: string } = {}
): string {
  const [doing, done] = Object.hasOwn(verbs, item.name) ? verbs[item.name] : [esc(item.name), esc(item.name)];
  const what = item.path ? ` <code>${esc(item.path)}</code>` : "";
  const via =
    item.via == "external"
      ? `<span class="via" title="${esc(opts.externalTip ?? "An outside agent, working as your agent")}">External agent:</span> `
      : "";
  if (item.status === "error" && item.detail === "Not approved.")
    return `<span>${via}${doing}${what}<span class="detail">Not approved.</span></span>`;
  if (item.status === "error") return `<div>${via}${doing} failed${what}.${item.detail ? details(item.detail) : ""}</div>`;
  return `<span>${via}${item.status == "running" ? doing : done}${what}${item.detail ? `<span class="detail">${esc(item.detail)}</span>` : ""}${item.image ? `<img class="shot" alt="${esc(opts.imageAlt ?? "What the agent saw")}" src="${esc(item.image)}">` : ""}</span>`;
}

/** What the person's message waits for, as the message says it. `busy`: the agent works. */
const waitsFor = (waiting: Waiting, busy: boolean) =>
  waiting == "step"
    ? "Waiting. The agent reads it when this step ends."
    : waiting == "sent"
      ? "Waiting for the agent to confirm it."
      : busy
        ? "Queued. Will send when this turn ends."
        : "Queued. Will send when the agent reconnects.";

export interface ChatOptions {
  /** The log's element (#agent-log) and its "Jump to latest" button. */
  logEl: HTMLElement;
  checkStatus?: () => Promise<void> | undefined;
  jump: HTMLButtonElement;
  /** What a tool call says while it runs, and once done: [doing, done]; others show their name. */
  verbs: Record<string, [string, string]>;
  /** The tooltip on a call an outside agent made (the share button's), as "External agent:". */
  externalTip?: string;
  /** The person's click on a choice button (Approve/Deny/Always allow), for the tool call `id` that waits for it. */
  answer?: (id: string, approve: boolean, choice?: string) => void;
  /** The alt text of a picture a tool returned. */
  imageAlt?: string;
}

/**
 * A place in the log: at its end (`bottom`), or the row at the log's top (its key: data-row, `row`) and the px of it
 * above the log's top (`off`). A long thread has only the rows near the view in the page (transcript-window.ts), so a
 * place in px is no place in another page's log, nor in this one after the thread is drawn again.
 */
export interface Place {
  row: string | null;
  off: number;
  bottom: boolean;
}

/** The end of the log. */
export const END: Place = { row: null, off: 0, bottom: true };

export interface Chat {
  /** The transcript as drawn. */
  readonly log: Log;
  /**
   * Draws the whole log again (a tab that just loaded, a reset): at `at` (another thread's place, as it was left: kept()),
   * else at its place (the end, or the row read back to). A log already drawn the same (as the tab's last page left it)
   * stays as it is, at its scroll place. A row that isn't in the log is the end.
   */
  render(at?: Place): void;
  /** The transcript's markup as drawn (the rows around the place: at most DRAWN_MAX_ROWS), without the messages on their way. */
  drawn(): string;
  /** The place as the person left it: at the end (following), or the row read back to, as the last scroll left it. */
  kept(): Place;
  /** One event from the agent's host: the transcript and the log follow it. */
  apply(ev: LogEvent): void;
  /** Follow the output (on), or stop (reading back). */
  follow(on: boolean): void;
  /** Keeps the log at the bottom while following. */
  pin(): void;
  /**
   * A message just sent (with what's attached), with the tab's id for it: shown dimmed until the transcript has a
   * message with that id. `resend` sends it again, with the same id (Try again).
   */
  pending(id: string, text: string, files: FileRef[] | undefined, resend: (recover: boolean) => void): void;
  /** The message `id` wasn't sent: it says so, with Try again. */
  failed(id: string, reason: string, session?: boolean): void;
  /** The tab is the only copy until the server has it. */
  unsent(): boolean;
  recovering(): boolean;
  /** Sends refused at sign-in. A late echo or reset removes the action with the row. */
  refused(): { note: HTMLElement; retry: () => void }[];
  /** The message `id` may or may not have reached the agent: it says so, with no Try again. */
  unconfirmed(id: string): void;
  /** The log's last line says `text` ("Reconnecting…"), whatever the agent shows; null: "Working…" again, where it's due. */
  status(text: string | null): void;
  /** A message is on its way: sent, and the transcript doesn't have it yet. */
  sending(): boolean;
  /** Drops pending/failed outgoing bubbles when switching to a different thread. */
  clearPending(forgetParked?: boolean): void;
  /** Park this service thread's outgoing rows until the same account and thread return. */
  serviceScope(key: string | null): void;
}

const CACHE_MAX = 80;

export function chat(opts: ChatOptions): Chat {
  const { logEl, jump, verbs } = opts;
  const log: Log = emptyLog();
  /** Items with streamed deltas (`text` or `thinking`) waiting for the next animation frame (`drawLater`). */
  const later = new Set<number>();
  /** An answer's blocks as drawn, by its element. */
  const blocks = new WeakMap<HTMLElement, string[]>();
  /** The answer that was drawn as the end of a reply that streams (markdown.ts holds back its last marks), or -1. */
  let tail = -1;
  const streams = (i: number) => log.busy && i == endOf(log) - 1;

  // A line's time of day, in the browser's own form: "2:03 PM", "14:03". The times make one column, as wide as the
  // widest time of a day in that form (--time-w), each at its right edge.
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  function column() {
    const probe = Object.assign(document.createElement("span"), { className: "msg-time-probe" });
    document.body.append(probe);
    let w = 0;
    for (let h = 0; h < 24; h++) {
      probe.textContent = clock.format(new Date(2026, 0, 1, h, 44));
      w = Math.max(w, probe.getBoundingClientRect().width);
    }
    probe.remove();
    const width = `${Math.ceil(w)}px`;
    if (w && logEl.style.getPropertyValue("--time-w") != width) logEl.style.setProperty("--time-w", width);
  }
  if (!logEl.style.getPropertyValue("--time-w")) column();
  const fonts = () => {
    column();
    if (isFollowing()) pin();
  };
  void document.fonts?.ready.then(fonts);
  document.fonts?.addEventListener("loadingdone", fonts);

  /** The stretches that the person opened, each by its first step. A new page, or a new thread, has none open. */
  const open = new Set<number>();
  let rows: readonly RowSpec[] = [];
  let rowOfItem: readonly number[] = [];
  let metrics: LayoutMetrics = { offsets: [0], total: 0 };
  let win: WindowRange = { start: 0, end: 0, topPad: 0, bottomPad: 0, virtualized: false };

  /** Currently mounted row elements keyed by `RowSpec.key`, and what spec rendered each mounted element. */
  const mounted = new Map<string, HTMLElement>();
  const mountedSpec = new Map<string, string>();
  /** Bounded LRU of recently unmounted row elements so scrolling back and forth skips re-parsing Markdown. */
  const cache = new Map<string, { el: HTMLElement; sig: string }>();
  /** Measured pixel heights by `RowSpec.key`. */
  const heights = new Map<string, number>();

  const topSpacer = Object.assign(document.createElement("div"), { className: "msg-spacer" });
  topSpacer.setAttribute("aria-hidden", "true");
  const bottomSpacer = Object.assign(document.createElement("div"), { className: "msg-spacer" });
  bottomSpacer.setAttribute("aria-hidden", "true");

  function cachePut(key: string, el: HTMLElement, sig: string) {
    cache.delete(key);
    cache.set(key, { el, sig });
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  function rowSig(row: RowSpec): string {
    if (row.kind == "day") return `d:${row.text}`;
    if (row.kind == "worked") return `w:${row.open ? 1 : 0}:${row.text}`;
    const item = log.items[row.index];
    return `i:${row.as}:${row.pull ? 1 : 0}:${item.kind == "user" && item.waiting ? `${item.waiting}${log.busy ? 1 : 0}` : ""}`;
  }

  /** Draws the answer `i` into `el`: only its blocks from the first that differs from what `el` shows. */
  function answer(el: HTMLElement, i: number) {
    const item = log.items[i];
    const next = item.kind == "assistant" ? markdown(item.text, streams(i)) : [];
    const old = blocks.get(el);
    let same = 0;
    if (!old) el.textContent = "";
    else while (same < old.length && old[same] == next[same]) same++;
    while (el.children.length > same) el.lastElementChild!.remove();
    el.insertAdjacentHTML("beforeend", next.slice(same).join(""));
    blocks.set(el, next);
  }
  /** An answer that was a reply's end as it streamed, and is not now (the reply is whole, or went on): drawn whole. */
  function settle() {
    const end = endOf(log) - 1;
    const now = log.busy && log.items[end]?.kind == "assistant" ? end : -1;
    if (tail >= 0 && tail != now && log.items[tail]?.kind == "assistant") {
      const el = mounted.get(`i:${tail}`);
      if (el) answer(el, tail);
    }
    tail = now;
  }

  /** A message of yours: its text, and what was attached, as chips (thumbnails for images); its time. */
  function userMessage(el: HTMLElement, text: string, files: FileRef[] | undefined, at: number | undefined) {
    if (at != null) el.dataset.time = clock.format(at);
    if (text) el.append(text);
    if (!files?.length) return;
    const list = document.createElement("span");
    list.className = "msg-files";
    for (const f of files) list.append(fileChip(f));
    el.append(list);
  }

  /** A line under a message of yours: what became of it. */
  const note = (text: string) => Object.assign(document.createElement("span"), { className: "send-unconfirmed", textContent: text });

  function renderItem(item: LogItem, i: number, as: "line" | "step" | "whole" | "hidden"): HTMLElement {
    const el = document.createElement("div");
    el.className = "msg-" + item.kind;
    if (as != "line") el.classList.add("step");
    el.hidden = as == "hidden";
    if (item.kind == "user") {
      userMessage(el, item.text, item.files, item.at);
      if (item.waiting) el.append(note(waitsFor(item.waiting, log.busy)));
      return el;
    }
    if (item.at != null && !(item.kind == "tool" && item.status == "asking")) el.dataset.time = clock.format(item.at);
    if (item.kind === "error") {
      el.innerHTML = errorLine(item.text);
    } else if (item.kind == "assistant") answer(el, i);
    else if (item.kind == "thinking") {
      el.classList.toggle("whole", as == "whole");
      el.append(Object.assign(document.createElement("span"), { textContent: as == "whole" ? item.text.trim() : lastLine(item.text) }));
    } else {
      if (item.status == "asking") {
        el.classList.add("asking");
        const { says, head, args } = asked(item);
        const lines = args.map(
          (a) =>
            `<div class="arg"><span class="key">${esc(a.key)}:</span> ${
              a.cut == null
                ? esc(a.text)
                : `<details><summary><span class="cut">${esc(a.cut)}… </span><span class="all">Show all ${a.text.length.toLocaleString("en-US")} characters</span><span class="less">Show less</span></summary><div>${esc(a.text)}</div></details>`
            }</div>`
        );
        const hasAlways = !!item.choices?.some((c) => c.kind == "always");
        const acts = item.choices?.length
          ? item.choices
              .map((c, idx) => {
                const ans = c.kind == "deny" ? "deny" : "approve";
                const primary = c.kind == "always" || (!hasAlways && ans == "approve" && idx == item.choices!.length - 1);
                return `<button type="button"${primary ? ' class="run"' : ""} data-answer="${ans}" data-call="${esc(item.id)}" data-choice="${esc(c.id)}">${esc(c.label)}</button>`;
              })
              .join("")
          : `<button type="button" data-answer="deny" data-call="${esc(item.id)}">Deny</button><button type="button" class="run" data-answer="approve" data-call="${esc(item.id)}">Approve</button>`;
        // The service pane's Connect card (client/agent/service-connect.ts) asks for no call: its words, and its button.
        const [line, ...more] = (item.detail ?? "").split("\n");
        el.innerHTML =
          item.name == "connect"
            ? `<span>${esc(line)}<span class="detail">${esc(more.join(" "))}</span></span><span class="ask-acts">${acts}</span>`
            : `<span>${says ? `Your agent asks to:<span class="detail">${esc(says)}</span>` : "Your agent asks to run:"}<div class="call"><div class="head">${esc(head)}</div>${lines.join("")}</div></span><span class="ask-acts">${acts}</span>`;
      } else {
        el.classList.add(item.status);
        el.innerHTML = toolLine(item, verbs, opts);
      }
    }
    return el;
  }

  /** A row's element, with its key (data-row): a place is a row (Place). */
  function renderRow(row: RowSpec): HTMLElement {
    let el: HTMLElement;
    if (row.kind == "day") el = Object.assign(document.createElement("div"), { className: "msg-day", textContent: row.text });
    else if (row.kind == "worked") {
      el = Object.assign(document.createElement("button"), { type: "button", className: "msg-worked", textContent: row.text });
      el.dataset.from = String(row.from);
      el.setAttribute("aria-expanded", String(row.open));
    } else {
      el = renderItem(log.items[row.index], row.index, row.as);
      if (row.pull) el.classList.add("pull");
    }
    el.dataset.row = row.key;
    return el;
  }

  /**
   * A row's height in the log with its margins (a "Worked" line's, a pulled step's: agent.css), to the fraction of a px:
   * the rows' offsets are the page's, so a window that comes in a person's scroll moves no row under them.
   */
  function footprint(el: HTMLElement): number {
    const s = getComputedStyle(el);
    return el.getBoundingClientRect().height + parseFloat(s.marginTop) + parseFloat(s.marginBottom);
  }

  /** The row at the log's top now, and the px of it above the log's top. */
  function place(): { row: string | null; off: number } {
    const top = logEl.getBoundingClientRect().top;
    for (const el of logEl.children as HTMLCollectionOf<HTMLElement>) {
      const r = el.getBoundingClientRect();
      if (el.dataset.row && r.bottom > top) return { row: el.dataset.row, off: top - r.top };
    }
    return { row: null, off: 0 };
  }

  /**
   * The place at the log's last scroll, or as backAt put it (a page on its way out may have its log drawn otherwise); at
   * first, the place the tab's last page left (data-back: client/inline/agent-toggle.ts).
   */
  let seen: { row: string | null; off: number } | null = logEl.dataset.back ? JSON.parse(logEl.dataset.back) : null;

  /**
   * The log at `at` again, the row at the log's top as far above it, if the log has that row: the place a person read
   * back to, from the tab's copy (a long thread's copy has only rows near it), the log drawn before, or the thread before
   * another (a connected agent's bridge that comes back shows a thread of its own first). Pete's, 11 December: kept in
   * px, a place in a long thread came back near the thread's top.
   */
  function backAt(at: { row: string | null; off: number }): boolean {
    const i = at.row == null ? -1 : rows.findIndex((r) => r.key == at.row);
    if (i < 0) return false;
    if (win.virtualized) {
      setScrollTop(Math.round(metrics.offsets[i] + at.off));
      reconcile(false, true);
    }
    const row = mounted.get(rows[i].key);
    if (!row) return false;
    setScrollTop(logEl.scrollTop + row.getBoundingClientRect().top - logEl.getBoundingClientRect().top + at.off);
    seen = at;
    showJump();
    return true;
  }

  function updateRowInPlace(el: HTMLElement, row: RowSpec): HTMLElement {
    if (row.kind == "day") {
      if (el.textContent != row.text) el.textContent = row.text;
      return el;
    }
    if (row.kind == "worked") {
      if (el.textContent != row.text) el.textContent = row.text;
      const exp = String(row.open);
      if (el.getAttribute("aria-expanded") != exp) el.setAttribute("aria-expanded", exp);
      return el;
    }
    return renderRow(row);
  }

  // Stick-to-bottom state (transcript-window.ts, followStep): any upward user gesture (wheel/trackpad up, touch drag
  // up, ArrowUp/PageUp/Home, scrollbar drag, or upward `scroll`) unpins immediately and never snaps back even within
  // `BOTTOM_PX`. Re-pins only on explicit `follow(true)` or when a user downward scroll reaches the bottom.
  const distFromBottom = () => Math.max(0, logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight);
  const atBottom = () => distFromBottom() <= BOTTOM_PX;
  const atTail = () => !win.virtualized || win.end >= rows.length;
  let followState: FollowState = initialFollow(!logEl.hasAttribute("data-back"), logEl.scrollTop);
  const isFollowing = () => followState.mode == "following";
  let pendingProgTop: number | null = null;
  let scrollFrame = 0;

  /** Programmatically writes `scrollTop` without letting its async `scroll` event flip `followState`. */
  function setScrollTop(target: number) {
    logEl.scrollTop = target;
    const actual = logEl.scrollTop;
    pendingProgTop = actual;
    followState = { ...followState, lastTop: actual };
  }

  function dispatchFollow(ev: FollowEvent) {
    const next = followStep(followState, ev);
    followState = next.state;
    if (next.effects.includes("pin")) pin();
    else showJump();
  }
  /**
   * "Jump to latest" shows whenever the log is read back from its end, and only then: as the person scrolls up, not
   * only when more comes below (Pete, 15 December: at the top of a long thread, with no way back down but the scroll).
   */
  function showJump() {
    jump.hidden = isFollowing() || (atBottom() && atTail());
  }

  function pin() {
    if (isFollowing()) {
      if (win.virtualized && win.end < rows.length) reconcile();
      const maxTop = Math.max(0, logEl.scrollHeight - logEl.clientHeight);
      if (Math.abs(maxTop - logEl.scrollTop) >= 1) setScrollTop(logEl.scrollHeight);
    }
    showJump();
  }
  function follow(on: boolean) {
    if (on && win.virtualized && win.end < rows.length) {
      followState = { mode: "following", lastTop: logEl.scrollTop, leaving: false };
      reconcile();
    }
    dispatchFollow({ t: "set", on, scrollTop: logEl.scrollTop });
  }
  if (isFollowing()) pin();

  logEl.addEventListener(
    "wheel",
    (e) => {
      if (logEl.scrollHeight <= logEl.clientHeight) return;
      if (e.deltaY < 0) dispatchFollow({ t: "intent-up" });
      else if (e.deltaY > 0) dispatchFollow({ t: "intent-down", atBottom: atBottom(), atTail: atTail() });
    },
    { passive: true }
  );
  let touchY: number | null = null;
  logEl.addEventListener(
    "touchstart",
    (e) => {
      touchY = e.touches[0]?.clientY ?? null;
    },
    { passive: true }
  );
  logEl.addEventListener(
    "touchmove",
    (e) => {
      const y = e.touches[0]?.clientY;
      if (y == null) return;
      if (touchY != null) {
        // Finger moving down drags content down (scrolling up); finger moving up scrolls down.
        if (y > touchY + 1) dispatchFollow({ t: "intent-up" });
        else if (y < touchY - 1) dispatchFollow({ t: "intent-down", atBottom: atBottom(), atTail: atTail() });
        touchY = y;
      } else if (!atBottom()) {
        dispatchFollow({ t: "intent-up" });
      }
    },
    { passive: true }
  );
  logEl.addEventListener(
    "touchend",
    () => {
      touchY = null;
    },
    { passive: true }
  );
  // Grabbing the scrollbar track on `#agent-log` unpins immediately so streaming cannot yank the thumb during drag.
  logEl.addEventListener(
    "pointerdown",
    (e) => {
      if (e.target !== logEl || logEl.scrollHeight <= logEl.clientHeight) return;
      const rect = logEl.getBoundingClientRect();
      if (e.clientX >= rect.left + logEl.clientWidth - 16) dispatchFollow({ t: "intent-up" });
    },
    { passive: true }
  );
  logEl.addEventListener("keydown", (e) => {
    if (["ArrowUp", "PageUp", "Home"].includes(e.key)) dispatchFollow({ t: "intent-up" });
    else if (["ArrowDown", "PageDown", "End"].includes(e.key)) dispatchFollow({ t: "intent-down", atBottom: atBottom(), atTail: atTail() });
  });
  logEl.addEventListener(
    "scroll",
    () => {
      const top = logEl.scrollTop;
      const dist = distFromBottom();
      const programmatic = pendingProgTop != null && Math.abs(top - pendingProgTop) <= 1;
      pendingProgTop = null;
      dispatchFollow({ t: "scroll", scrollTop: top, dist, atBottom: dist <= BOTTOM_PX, atTail: atTail(), programmatic });
      if (logEl.children.length) seen = place();
      // (Not for a scroll of our own: a window's anchor puts the log back a few px, and that scroll's window again
      // could take the row above out, put it back, and so on, every frame.)
      if (win.virtualized && !scrollFrame && !programmatic) {
        scrollFrame = requestAnimationFrame(() => {
          scrollFrame = 0;
          reconcile(false, true);
        });
      }
    },
    { passive: true }
  );

  let prevH = logEl.clientHeight;
  let prevW = logEl.clientWidth;
  let prevWinH = innerHeight;
  new ResizeObserver(() => {
    const h = logEl.clientHeight;
    const w = logEl.clientWidth;
    const widthChanged = prevW > 0 && w > 0 && Math.abs(w - prevW) > 1;
    if (widthChanged) {
      heights.clear();
      if (win.virtualized) {
        for (const [key, el] of mounted) {
          if (el.isConnected && !el.hidden && el.offsetHeight > 0) heights.set(key, footprint(el));
        }
        metrics = computeOffsets(rows, log.items, heights);
      }
    }
    // A window that gets shorter (a phone's keyboard) keeps the log's last line in view; a line under the log (the
    // bridge gone) takes no line read back to out of it.
    if (isFollowing()) pin();
    else if (prevH > 0 && h < prevH && innerHeight < prevWinH) setScrollTop(logEl.scrollTop + (prevH - h));
    prevWinH = innerHeight;
    if (win.virtualized && (Math.abs(h - prevH) > 40 || widthChanged)) reconcile();
    prevH = h;
    prevW = w;
  }).observe(logEl);
  logEl.addEventListener("load", () => pin(), true);
  jump.addEventListener("click", () => follow(true));

  logEl.addEventListener("click", (e) => {
    const line = (e.target as Element).closest<HTMLButtonElement>("button.msg-worked");
    if (line) {
      const from = Number(line.dataset.from);
      if (!open.delete(from)) open.add(from);
      dispatchFollow({ t: "set", on: false, scrollTop: logEl.scrollTop });
      rebuildPlan();
      reconcile();
      if (atBottom() && atTail()) dispatchFollow({ t: "intent-down", atBottom: true, atTail: true });
      return;
    }
    const b = (e.target as Element).closest<HTMLButtonElement>("button[data-answer]");
    if (!b || !e.isTrusted) return;
    for (const x of b.parentElement!.querySelectorAll("button")) x.disabled = true;
    opts.answer?.(b.dataset.call ?? "", b.dataset.answer == "approve", b.dataset.choice || undefined);
  });

  // "Working…", the agent's last line while it works with nothing else to show for it; or what `status` says. The
  // messages that wait for the agent are below it.
  const working = Object.assign(document.createElement("div"), { className: "msg-working", textContent: "Working…" });
  let awaited = false;
  let told: string | null = null;
  const works = () => told != null || sending() || ((log.busy || awaited) && !showsWork(log));
  const firstWaiting = () => mounted.get(`i:${endOf(log)}`) ?? null;
  function mark() {
    const atTail = !win.virtualized || win.end >= rows.length;
    if (atTail && works()) {
      const next = firstWaiting();
      if (!working.isConnected || working.nextElementSibling != next) logEl.insertBefore(working, next);
    } else working.remove();
  }

  function rebuildPlan() {
    const planned = buildRows(log, open, Date.now());
    rows = planned.rows;
    rowOfItem = planned.rowOfItem;
    metrics = computeOffsets(rows, log.items, heights);
  }

  /**
   * Reconciles `#agent-log`'s direct children to the active `[start, end)` window, reusing mounted and cached DOM
   * elements in place and anchoring scrollTop when scrolling upward into variable-height items.
   */
  function reconcile(force = false, scrollOnly = false) {
    const following = isFollowing();
    const nextWin = computeWindow({
      metrics,
      count: rows.length,
      scrollTop: logEl.scrollTop,
      clientHeight: logEl.clientHeight,
      following,
    });
    if (scrollOnly && !force && win.virtualized && nextWin.virtualized && nextWin.start == win.start && nextWin.end == win.end) {
      return;
    }

    // Record scroll anchor before mutating DOM so mounting taller/shorter rows above the viewport never jumps.
    let anchorEl: HTMLElement | null = null;
    let anchorOffset = 0;
    // (Also as a person's scroll comes to the end: they scroll, the log is not pinned under them.)
    if ((!following || scrollOnly) && nextWin.virtualized && mounted.size) {
      const viewTop = logEl.getBoundingClientRect().top;
      for (let i = win.start; i < win.end && i < rows.length; i++) {
        const el = mounted.get(rows[i].key);
        const r = el?.isConnected ? el.getBoundingClientRect() : null;
        if (r && r.bottom >= viewTop) {
          anchorEl = el!;
          anchorOffset = r.top;
          break;
        }
      }
    }

    const wantKeys = new Set<string>();
    for (let i = nextWin.start; i < nextWin.end; i++) wantKeys.add(rows[i].key);

    // Unmount rows leaving the active window, recording their measured height and keeping them in the LRU cache:
    // all the heights first, then the removals, so a window that drops a thousand rows lays the page out once.
    const leaving = [...mounted].filter(([key]) => !wantKeys.has(key));
    for (const [key, el] of leaving) if (el.isConnected && !el.hidden) heights.set(key, footprint(el));
    for (const [key, el] of leaving) {
      const sig = mountedSpec.get(key) ?? "";
      el.remove();
      mounted.delete(key);
      mountedSpec.delete(key);
      cachePut(key, el, sig);
    }

    // Build exact ordered list of direct children for the active window.
    const desired: HTMLElement[] = [];
    if (nextWin.topPad > 0) {
      topSpacer.style.height = `${nextWin.topPad}px`;
      desired.push(topSpacer);
    }
    const newlyMounted: { key: string; el: HTMLElement }[] = [];
    for (let i = nextWin.start; i < nextWin.end; i++) {
      const row = rows[i];
      const sig = rowSig(row);
      let el = mounted.get(row.key);
      if (el) {
        if (mountedSpec.get(row.key) != sig) {
          const updated = updateRowInPlace(el, row);
          if (updated !== el) {
            el.replaceWith(updated);
            el = updated;
            mounted.set(row.key, el);
          }
          mountedSpec.set(row.key, sig);
        }
      } else {
        const cached = cache.get(row.key);
        if (cached && cached.sig == sig) {
          cache.delete(row.key);
          el = cached.el;
        } else {
          el = renderRow(row);
        }
        mounted.set(row.key, el);
        mountedSpec.set(row.key, sig);
        newlyMounted.push({ key: row.key, el });
      }
      desired.push(el);
    }
    if (nextWin.bottomPad > 0) {
      bottomSpacer.style.height = `${nextWin.bottomPad}px`;
      desired.push(bottomSpacer);
    } else {
      bottomSpacer.remove();
    }
    if (nextWin.topPad <= 0) topSpacer.remove();

    const atTail = !nextWin.virtualized || nextWin.end >= rows.length;
    if (atTail) {
      for (const m of sends.values()) desired.push(m.el);
      const next = firstWaiting();
      if (works()) desired.splice(next ? desired.indexOf(next) : desired.length, 0, working);
      else working.remove();
    } else {
      for (const m of sends.values()) m.el.remove();
      working.remove();
    }

    // Patch `#agent-log` children minimally in order so already-mounted nodes (and user text selections) stay intact.
    const sameOrder = !force && desired.length == logEl.children.length && desired.every((el, idx) => logEl.children[idx] === el);
    if (!sameOrder) {
      // Remove any stray children not in `desired`.
      const desiredSet = new Set(desired);
      for (const child of [...logEl.children] as HTMLElement[]) {
        if (!desiredSet.has(child)) child.remove();
      }
      let cursor: ChildNode | null = logEl.firstChild;
      for (const el of desired) {
        if (cursor === el) {
          cursor = cursor.nextSibling;
        } else {
          logEl.insertBefore(el, cursor);
        }
      }
    }

    win = nextWin;

    // Measure newly mounted rows so future scroll offsets converge to exact heights.
    let measuredChanged = false;
    for (const { key, el } of newlyMounted) {
      if (!el.hidden) {
        const h = footprint(el);
        if (el.offsetHeight > 0 && heights.get(key) != h) {
          heights.set(key, h);
          measuredChanged = true;
        }
      }
    }
    if (measuredChanged && win.virtualized) {
      metrics = computeOffsets(rows, log.items, heights);
      const nextTop = win.start > 0 ? Math.max(0, metrics.offsets[win.start] - GAP_PX) : 0;
      const nextBot = win.end < rows.length ? Math.max(0, metrics.total - metrics.offsets[win.end]) : 0;
      if (nextTop > 0) topSpacer.style.height = `${nextTop}px`;
      if (nextBot > 0) bottomSpacer.style.height = `${nextBot}px`;
      win = { ...win, topPad: nextTop, bottomPad: nextBot };
    }

    if (isFollowing() && !scrollOnly) {
      const maxTop = Math.max(0, logEl.scrollHeight - logEl.clientHeight);
      if (Math.abs(maxTop - logEl.scrollTop) >= 1) setScrollTop(logEl.scrollHeight);
    } else if (anchorEl?.isConnected) {
      const moved = anchorEl.getBoundingClientRect().top - anchorOffset;
      if (Math.abs(moved) >= 1) setScrollTop(Math.max(0, logEl.scrollTop + moved));
    }
  }

  function render(to?: Place) {
    later.clear();
    awaited = false;
    open.clear();
    mounted.clear();
    mountedSpec.clear();
    cache.clear();
    heights.clear();
    tail = -1;
    // The place to keep: the one given, else this log's.
    if (to) {
      followState = { mode: to.bottom ? "following" : "reading", lastTop: logEl.scrollTop, leaving: false };
      seen = null;
    }
    const at = isFollowing() ? null : (to ?? seen ?? place());
    rebuildPlan();
    for (const it of log.items) if (it.kind == "user" && it.id) step(it.id, { t: "echo" });

    // For short threads already drawn identically by `agent-toggle.ts` before first paint, keep the existing DOM nodes
    // untouched so scroll position and focus don't flicker.
    if (!sends.size && log.items.length <= WINDOW_THRESHOLD) {
      const built = rows.map((r) => renderRow(r));
      const now = ([...logEl.children] as HTMLElement[]).filter((el) => el != working && !el.classList.contains("msg-spacer"));
      if (now.length == built.length && built.every((el, idx) => el.isEqualNode(now[idx]))) {
        for (let i = 0; i < rows.length; i++) {
          mounted.set(rows[i].key, now[i]);
          mountedSpec.set(rows[i].key, rowSig(rows[i]));
        }
        win = { start: 0, end: rows.length, topPad: 0, bottomPad: 0, virtualized: false };
        settle();
        mark();
        return;
      }
      logEl.textContent = "";
      for (let i = 0; i < rows.length; i++) {
        mounted.set(rows[i].key, built[i]);
        mountedSpec.set(rows[i].key, rowSig(rows[i]));
      }
      win = { start: 0, end: rows.length, topPad: 0, bottomPad: 0, virtualized: false };
      settle();
      logEl.append(...built, ...[...sends.values()].map((m) => m.el));
      mark();
      if (!at || !backAt(at)) follow(true);
      return;
    }

    // Long transcript: mount only the active viewport window.
    logEl.textContent = "";
    win = { start: 0, end: 0, topPad: 0, bottomPad: 0, virtualized: rows.length > WINDOW_THRESHOLD };
    if (isFollowing()) {
      reconcile(true);
      settle();
      follow(true);
    } else {
      reconcile(true);
      if (!at || !backAt(at)) follow(true);
      settle();
      mark();
    }
  }

  // Outgoing messages shown dimmed until echoed by the host (sends.ts).
  let sends = new Map<string, { state: SendState; el: HTMLElement; resend: (recover: boolean) => void; session?: boolean }>();
  const parked = new Map<string, typeof sends>();
  let scope: string | null = null;
  function serviceScope(key: string | null) {
    if (key === scope) return;
    if (scope && sends.size) parked.set(scope, sends);
    sends = (key && parked.get(key)) || new Map();
    if (key) parked.delete(key);
    scope = key;
    awaited = false;
  }
  const sending = () => !log.busy && [...sends.values()].some((m) => m.state == "pending");
  function step(id: string, ev: SendEvent) {
    const rows = sends.has(id) ? sends : [...parked.values()].find((group) => group.has(id));
    const m = rows?.get(id);
    if (!m || !rows || (ev.t === "retry" && rows !== sends)) return;
    const { state, effect } = sendStep(m.state, ev);
    m.state = state;
    if (state == "echoed" || state == "dropped") rows.delete(id);
    if (effect?.t == "remove") m.el.remove();
    else if (effect?.t == "show-failed") {
      m.el.classList.remove("pending");
      m.el.classList.add("failed");
      const note = document.createElement("div");
      note.className = "send-failed";
      note.textContent = "Not sent. ";
      if (effect.reason) note.insertAdjacentHTML("beforeend", details(effect.reason));
      const again = Object.assign(document.createElement("button"), { type: "button", textContent: "Try again" });
      again.addEventListener("click", () => step(id, { t: "retry" }));
      note.append(again);
      m.el.append(note);
      pin();
    } else if (effect?.t == "show-unconfirmed") {
      // We can't offer another retry or wait forever for a receipt that might never come.
      m.session = false;
      m.el.classList.replace("pending", "unconfirmed");
      const line = note("Delivery unconfirmed. ");
      const check = opts.checkStatus;
      if (check) {
        const button = Object.assign(document.createElement("button"), { type: "button", textContent: "Check status" });
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            await check();
          } finally {
            button.disabled = false;
            button.textContent = "Check again";
          }
        });
        line.append(button);
      }
      m.el.append(line);
      pin();
    } else if (effect?.t == "resend") {
      m.el.querySelector(".send-failed")?.remove();
      m.el.classList.replace("failed", "pending");
      logEl.append(m.el);
      follow(true);
      m.resend(!!m.session);
    }
    mark();
  }

  /** Updates a single mounted item in place (used by rAF-throttled streaming deltas and item edits). */
  function updateItem(i: number) {
    const key = `i:${i}`;
    let el = mounted.get(key);
    const item = log.items[i];
    if (!el || !item) return;
    if (item.kind == "assistant") {
      answer(el, i);
    } else if (item.kind == "thinking") {
      const whole = el.classList.contains("whole");
      const span = el.firstElementChild;
      const text = whole ? item.text.trim() : lastLine(item.text);
      if (span) span.textContent = text;
      else el.textContent = text;
    } else {
      const rIdx = rowOfItem[i];
      if (rIdx >= 0) {
        const fresh = renderRow(rows[rIdx]);
        el.replaceWith(fresh);
        mounted.set(key, fresh);
        mountedSpec.set(key, rowSig(rows[rIdx]));
        el = fresh;
      }
    }
    // The row as it is now: the old one, out of the page, has no margins, and its height would be NaN.
    if (el.isConnected && !el.hidden) heights.set(key, footprint(el));
  }

  function drawLater() {
    for (const i of later) updateItem(i);
    later.clear();
    if (win.virtualized) metrics = computeOffsets(rows, log.items, heights);
    pin();
  }

  function apply(ev: LogEvent) {
    if (ev.t == "user" && ev.id) {
      awaited ||= sends.has(ev.id) && !log.busy && !ev.waiting;
      step(ev.id, { t: "echo" });
    } else if (ev.t == "read") step(ev.id, { t: "echo" });
    else if (ev.t == "busy" || ev.t == "error" || ev.t == "reset") awaited = false;
    const before = log.items.length;
    const last = log.items[endOf(log) - 1];
    const prevThinking = ev.t == "thinking" && last?.kind == "thinking" && last.text.trim().length > 0;
    const i = reduce(log, ev);
    if (ev.t == "reset") {
      for (const id of [...sends.keys()]) step(id, { t: "reset" });
      render();
      return;
    }

    // Fast path: streaming text delta or non-empty thinking delta into an existing item updates only that element once
    // per animation frame — never re-planning or scanning the whole transcript.
    if (i >= 0 && log.items.length == before && (ev.t == "text" || (ev.t == "thinking" && prevThinking))) {
      cache.delete(`i:${i}`);
      if (!document.hidden) {
        later.add(i);
        if (later.size == 1) requestAnimationFrame(drawLater);
        settle();
        mark();
      } else {
        updateItem(i);
        settle();
        mark();
        pin();
      }
      return;
    }

    // Structural change (new item, tool status update, or busy toggle): rebuild row list in O(N) and patch only the
    // visible window.
    // (A new line goes above the messages that wait, and moves them: their rows are drawn again.)
    const moved = log.items.length != before || ev.t == "read" || ev.t == "busy";
    for (let j = i; j >= 0 && j < (moved ? log.items.length : i + 1); j++) {
      const key = `i:${j}`;
      later.delete(j);
      cache.delete(key);
      heights.delete(key);
      if (!moved) continue;
      mounted.get(key)?.remove();
      mounted.delete(key);
      mountedSpec.delete(key);
    }
    rebuildPlan();
    if (i >= 0 && mounted.has(`i:${i}`)) {
      updateItem(i);
    }
    reconcile();
    settle();
    mark();
    pin();
  }

  function pending(id: string, text: string, files: FileRef[] | undefined, resend: (recover: boolean) => void) {
    sends.get(id)?.el.remove();
    const el = document.createElement("div");
    el.className = "msg-user pending";
    userMessage(el, text, files, Date.now());
    sends.set(id, { state: "pending", el, resend });
    if (!win.virtualized || win.end >= rows.length) logEl.append(el);
    mark();
    follow(true);
  }

  const drawn = () => {
    if (later.size) drawLater();
    const mine = new Set<HTMLElement>([...mounted.values()]);
    const visible = ([...logEl.children] as HTMLElement[]).filter((el) => mine.has(el));
    // The last rows, at the end; read back, the rows from the place on (the place must be in the copy).
    const at = isFollowing() ? -1 : visible.findIndex((el) => el.dataset.row == (seen ?? place()).row);
    const from = Math.max(0, at < 0 ? visible.length - DRAWN_MAX_ROWS : Math.min(at, visible.length - DRAWN_MAX_ROWS));
    const slice = visible.slice(from, from + DRAWN_MAX_ROWS);
    return slice.map((el) => el.outerHTML).join("");
  };

  function clearPending(forgetParked = true) {
    for (const m of sends.values()) m.el.remove();
    sends.clear();
    if (forgetParked) parked.clear();
    awaited = false;
  }

  return {
    log,
    render,
    drawn,
    kept: () => (isFollowing() ? END : { ...(seen ?? place()), bottom: false }),
    apply,
    follow,
    pin,
    pending,
    failed(id, reason, session) {
      const m = sends.get(id);
      if (m) m.session = session;
      step(id, { t: "fail", reason });
    },
    unsent: () => [...sends.values()].some((m) => m.state == "pending" || m.session),
    recovering: () => [...sends.values()].some((m) => m.session),
    refused() {
      const rows = [];
      for (const [id, m] of sends) {
        if (!m.session || m.state != "failed") continue;
        const note = m.el.querySelector<HTMLElement>(".send-failed")!;
        rows.push({ note, retry: () => step(id, { t: "retry" }) });
      }
      return rows;
    },
    unconfirmed: (id) => step(id, { t: "unconfirmed" }),
    status(text) {
      told = text;
      working.textContent = text ?? "Working…";
      mark();
      pin();
    },
    sending,
    clearPending,
    serviceScope,
  };
}
